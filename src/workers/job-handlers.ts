import { getJobRunContext } from '../utils/job-progress.js';
import { Job, UnrecoverableError } from 'bullmq';
import type { z } from 'zod';
import {
  ImageSize,
  NonEmptyArray,
  isTransformableUrl,
  pickTarget,
  probeImageSize,
  sameSize,
  withGeometry,
} from '../utils/image-geometry.js';
import { MEDIA_INPUT_DESCRIPTION, absoluteMediaUrl, isUuid, parseAllowedUrl } from '../utils/media-input.js';
import { httpStatusOf, messageOf } from '../utils/errors.js';
import { fetchBounded } from '../utils/bounded-fetch.js';
import { IMAGE_FETCH_LIMITS } from '../config/image.config.js';
import { DEFORUM_MAX_FRAMES, DEFORUM_SETTINGS, DEFORUM_VIDEO_SETTINGS } from '../config/deforum.config.js';
import {
  DeforumVideoSource,
  deforumFrameSize,
  deforumVideoInputSettings,
  deforumVideoSource,
  isDeforumReadableVideo,
  pickDeforumVideoUrl,
} from '../utils/deforum-video-input.js';
import { deforumBlankFrameUrl } from '../services/deforum-blank-frame.service.js';
import { DISCO_SETTINGS } from '../config/disco.config.js';
import { MINIMAX_H3_SETTINGS, MinimaxH3Settings } from '../config/minimax-h3.config.js';
import { SettingsSchema, listKeys, parseSettings } from '../utils/settings-parser.js';
import env from '../shared/env.js';
import { endpoints } from '../config/runpod.config.js';
import { StatusHandlerService } from '../services/status-handler.service.js';
import { submitOrResumeRunpodJob } from '../services/runpod-job.service.js';
import { VideoServiceClient } from '../services/video-service.client.js';
import { canIngestImageLocally, ingestImageLocally } from '../services/image-ingest.service.js';
import { UnsupportedLocalImageError } from '../services/image-normalize.service.js';

const statusHandler = new StatusHandlerService();
const videoServiceClient = new VideoServiceClient();

const JOB_CONTROL_KEYS: ReadonlySet<string> = new Set([
  'dream_uuid',
  'user_id',
  'use_global_key',
  'infinidream_algorithm',
  'auto_upload',
  'previous_dream_status',
  'run_id',
  'run_started_at',
  'runpod_id',
  'fal_request_id',
  'cancelled_by_user',
  'cancel_runpod',
]);

const isFrameKey = (key: string): boolean => /^\d+$/.test(key);

/** How much of each source frame an AnimateDiff render over a video redraws. */
const ANIMATEDIFF_VIDEO_DENOISE = 0.6;

async function parseJobSettings<Schema extends SettingsSchema>(
  job: Job,
  input: Readonly<Record<string, unknown>>,
  schema: Schema,
  label: string
): Promise<z.output<Schema>> {
  const userSettings = Object.fromEntries(Object.entries(input).filter(([key]) => !JOB_CONTROL_KEYS.has(key)));
  const parsed = parseSettings(userSettings, schema);

  if (parsed.success === false) {
    throw new UnrecoverableError(`Invalid ${label} settings: ${listKeys(parsed.invalid)}`);
  }
  if (parsed.ignored.length > 0) {
    await job.log(`${new Date().toISOString()}: Ignored unsupported ${label} settings: ${listKeys(parsed.ignored)}`);
  }

  return parsed.settings;
}

interface Wan22T2V720Params {
  prompt: string;
  size?: string;
  width?: number;
  height?: number;
  duration?: number;
  num_inference_steps?: number;
  seed?: number;
  negative_prompt?: string;
  temperature?: number;
  flow_shift?: number;
  max_tokens?: number;
  enable_prompt_optimization?: boolean;
  enable_safety_checker?: boolean;
}

interface Wan22I2V720Params {
  prompt: string;
  image: string;
  size?: string;
  width?: number;
  height?: number;
  duration?: number;
  num_inference_steps?: number;
  seed?: number;
  negative_prompt?: string;
  temperature?: number;
  flow_shift?: number;
  max_tokens?: number;
  enable_prompt_optimization?: boolean;
  enable_safety_checker?: boolean;
}

interface LoRAConfig {
  path: string;
  scale: number;
}

interface Wan22I2VLoraParams {
  prompt: string;
  image?: string;
  last_image?: string;
  duration?: number;
  seed?: number;
  loras?: LoRAConfig[];
  high_noise_loras?: LoRAConfig[];
  low_noise_loras?: LoRAConfig[];
  enable_base64_output?: boolean;
  enable_sync_mode?: boolean;
  enable_safety_checker?: boolean;
}

interface LtxI2VParams {
  prompt: string;
  source_dream_uuid: string;
  end_source_uuid?: string;
  negative_prompt?: string;
  duration?: number;
  guidance?: number;
  seed?: number;
  width?: number;
  height?: number;
  lora?: string;
  lora_strength?: number;
  high_noise_loras?: LoRAConfig[];
  low_noise_loras?: LoRAConfig[];
}

interface NvidiaVsrParams {
  video_url?: string;
  video_uuid?: string;
  upscale_factor?: number;
  quality?: 'LOW' | 'MEDIUM' | 'HIGH' | 'ULTRA';
}

interface QwenImageParams {
  prompt: string;
  size?: string;
  seed?: number;
  negative_prompt?: string;
  enable_safety_checker?: boolean;
}

type ZImageTurboSize =
  '512*512' | '768*768' | '1024*1024' | '1280*1280' | '1024*768' | '768*1024' | '1280*720' | '720*1280';

type ZImageTurboOutputFormat = 'png' | 'jpeg' | 'webp';

interface ZImageTurboParams {
  prompt: string;
  image?: string;
  size?: ZImageTurboSize;
  strength?: number;
  seed?: number;
  output_format?: ZImageTurboOutputFormat;
  enable_safety_checker?: boolean;
}

export async function handleVideoIngestJob(job: Job): Promise<any> {
  const { dream_uuid, extension, type = 'video' } = job.data;

  if (!dream_uuid) {
    throw new Error('dream_uuid is required');
  }

  const input: Record<string, unknown> = {
    type,
    dream_uuid,
  };

  if (extension) {
    input.extension = extension;
  }

  if (type === 'image' && canIngestImageLocally(extension)) {
    try {
      return await ingestImageLocally(job);
    } catch (error) {
      if (!(error instanceof UnsupportedLocalImageError)) throw error;
      await job.log(`${new Date().toISOString()}: Local image ingest failed, using RunPod: ${error.message}`);
    }
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.videoingest, { input }, 30000);
  return statusHandler.handleStatus(endpoints.videoingest, runpodId, job);
}

export async function handleImageJob(job: Job): Promise<any> {
  const { prompt = 'A walk in the park', seed = 1337, steps = 20, width = 512, height = 512 } = job.data;
  const filenamePrefix = String(job.id);

  const runpodId = await submitOrResumeRunpodJob(
    job,
    endpoints.animatediff,
    {
      input: {
        workflow: {
          '3': {
            inputs: {
              seed,
              steps,
              cfg: 8,
              sampler_name: 'euler',
              scheduler: 'normal',
              denoise: 1,
              model: ['4', 0],
              positive: ['6', 0],
              negative: ['7', 0],
              latent_image: ['5', 0],
            },
            class_type: 'KSampler',
          },
          '4': {
            inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' },
            class_type: 'CheckpointLoaderSimple',
          },
          '5': {
            inputs: { width, height, batch_size: 1 },
            class_type: 'EmptyLatentImage',
          },
          '6': {
            inputs: { text: prompt, clip: ['4', 1] },
            class_type: 'CLIPTextEncode',
          },
          '7': {
            inputs: { text: 'text, watermark', clip: ['4', 1] },
            class_type: 'CLIPTextEncode',
          },
          '8': {
            inputs: { samples: ['3', 0], vae: ['4', 2] },
            class_type: 'VAEDecode',
          },
          '9': {
            inputs: { filename_prefix: filenamePrefix, images: ['8', 0] },
            class_type: 'SaveImage',
          },
        },
      },
    },
    30000
  );
  return statusHandler.handleStatus(endpoints.animatediff, runpodId, job);
}

export async function handleVideoJob(job: Job): Promise<any> {
  const {
    prompts = {},
    seed = 832386334143550,
    steps = 30,
    width = 960,
    height = 544,
    pre_text = 'highly detailed, 4k, masterpiece',
    app_text = '(Masterpiece, best quality:1.2) walking towards camera, full body closeup shot',
    frame_count = 64,
    frame_rate = 8,
    motion_scale = 1,
    source_dream_uuid,
    denoise = ANIMATEDIFF_VIDEO_DENOISE,
    dream_uuid,
    auto_upload = true,
  } = job.data;

  const promptsJson = JSON.stringify(prompts);
  if (!promptsJson) {
    throw new Error(`Prompts data is missing or invalid: ${JSON.stringify(job.data)}`);
  }

  const prompt = promptsJson.substring(1, promptsJson.length - 1);
  const filenamePrefix = String(job.id);
  const hasSource = source_dream_uuid !== undefined && source_dream_uuid !== null && source_dream_uuid !== '';

  const runpodId = await submitOrResumeRunpodJob(
    job,
    endpoints.animatediff,
    async () => ({
      input: {
        workflow: createAnimatediffWorkflow({
          seed,
          steps,
          width,
          height,
          prompt,
          pre_text,
          app_text,
          frame_count,
          frame_rate,
          motion_scale,
          filenamePrefix,
          source: hasSource
            ? { url: (await resolveDeforumVideoSource(source_dream_uuid)).url, denoise: Number(denoise) }
            : undefined,
        }),
      },
    }),
    30000
  );
  const result = await statusHandler.handleStatus(endpoints.animatediff, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleVideoJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

export async function handleHunyuanVideoJob(job: Job): Promise<any> {
  const {
    prompt: promptData,
    seed = 6,
    steps = 30,
    width = 640,
    height = 368,
    frame_count = 85,
    frame_rate = 16,
  } = job.data;

  const promptJson = JSON.stringify(promptData);
  const prompt =
    promptJson.substring(1, promptJson.length - 1) ||
    "foreground: a three dimensional sensual liquid spins, pulses, and morphs like a nudibranch. it's made of sparks and prismatic beams of light and covered kind of advanced biomimicry technology. \n\nbackground: dark sky with nebula and stars\n\nstyle is realistic and detailed with bokeh, but with exagerated colors and lines.";

  const filenamePrefix = String(job.id);

  const runpodId = await submitOrResumeRunpodJob(
    job,
    endpoints.hunyuan,
    {
      input: {
        workflow: createHunyuanWorkflow({
          width,
          height,
          frame_count,
          steps,
          seed,
          prompt,
          frame_rate,
          filenamePrefix,
        }),
      },
    },
    30000
  );
  return statusHandler.handleStatus(endpoints.hunyuan, runpodId, job);
}

export async function handleDeforumVideoJob(job: Job): Promise<any> {
  const { dream_uuid, auto_upload = true, source_dream_uuid, ...promptData } = job.data;

  const maxFrames = Number(promptData.max_frames);
  if (maxFrames > DEFORUM_MAX_FRAMES) {
    throw new UnrecoverableError(
      `Deforum renders are limited to ${DEFORUM_MAX_FRAMES} frames for now (requested ${maxFrames}), longer renders run out of memory`
    );
  }

  const numberedPrompts: Record<string, unknown> = {};
  const options: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(promptData)) {
    (isFrameKey(key) ? numberedPrompts : options)[key] = value;
  }

  const hasSource = source_dream_uuid !== undefined && source_dream_uuid !== null && source_dream_uuid !== '';
  const userSettings = await parseJobSettings(
    job,
    { ...options, prompts: options.prompts ?? numberedPrompts },
    hasSource ? DEFORUM_VIDEO_SETTINGS : DEFORUM_SETTINGS,
    'Deforum'
  );

  const runpodId = await submitOrResumeRunpodJob(
    job,
    endpoints.deforum,
    async () => {
      const settings = hasSource ? await deforumVideoInput(source_dream_uuid, userSettings) : userSettings;
      return { input: { settings: { ...settings, batch_name: String(job.id) } } };
    },
    30000
  );
  const result = await statusHandler.handleStatus(endpoints.deforum, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  }

  return result;
}

export async function handleEnhanceVideoJob(job: Job): Promise<any> {
  const {
    video_url,
    video_uuid,
    upscale_factor = 2,
    interpolation_factor = 2,
    output_fps,
    rife_scale,
    output_format = 'mp4',
    tile_size = 1024,
    tile_padding = 10,
    quality = 'high',
    dream_uuid,
    auto_upload = true,
  } = job.data || {};

  if (upscale_factor === 1 && interpolation_factor === 1) {
    throw new Error("'upscale_factor' and 'interpolation_factor' cannot both be 1, that would be a no-op");
  }

  const input: Record<string, unknown> = {
    upscale_factor,
    interpolation_factor,
    output_format,
    tile_size,
    tile_padding,
    quality,
  };

  if (typeof output_fps === 'number') {
    input.output_fps = output_fps;
  }

  // RIFE's working scale: 0.5 follows fast motion, 2 fine detail, 0 lets the container choose
  if (typeof rife_scale === 'number') {
    input.rife_scale = rife_scale;
  }

  if (Boolean(video_url) === Boolean(video_uuid)) {
    throw new UnrecoverableError("Provide exactly one of 'video_url' or 'video_uuid'");
  }

  if (video_url) {
    input.video_url = requireAllowedUrl(String(video_url), 'Video');
  } else {
    if (typeof video_uuid !== 'string' || !isUuid(video_uuid)) {
      throw new UnrecoverableError("'video_uuid' must be a dream UUID");
    }
    input.video_uuid = video_uuid;
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.enhance, { input }, 30000);
  const result = await statusHandler.handleStatus(endpoints.enhance, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleEnhanceVideoJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

export async function handleWanT2VJob(job: Job): Promise<any> {
  const {
    prompt,
    size,
    width,
    height,
    duration = 8,
    num_inference_steps = 30,
    seed = -1,
    negative_prompt = '',
    temperature,
    flow_shift = 5,
    max_tokens,
    enable_prompt_optimization = false,
    enable_safety_checker = true,
    dream_uuid,
    auto_upload = true,
  } = job.data as Wan22T2V720Params & { dream_uuid?: string; auto_upload?: boolean };

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required and must be a string');
  }

  // Build input parameters
  const input: Record<string, unknown> = {
    prompt,
    duration,
    num_inference_steps,
    seed,
    negative_prompt,
    flow_shift,
    enable_prompt_optimization,
    enable_safety_checker,
  };

  if (size) {
    if (typeof size !== 'string') {
      throw new Error('size must be a string in format "1280*720"');
    }
    input.size = size;
  } else if (width || height) {
    if (width && typeof width === 'number') {
      input.width = width;
    }
    if (height && typeof height === 'number') {
      input.height = height;
    }
  }

  // Add optional parameters only if they are provided
  if (temperature !== undefined && temperature !== null) {
    input.temperature = temperature;
  }
  if (max_tokens !== undefined && max_tokens !== null) {
    input.max_tokens = max_tokens;
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.wanT2V, { input });
  const result = await statusHandler.handleStatus(endpoints.wanT2V, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleWanT2VJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

export async function handleWanI2VJob(job: Job): Promise<any> {
  const {
    prompt,
    image,
    size,
    width,
    height,
    duration = 5,
    num_inference_steps = 30,
    seed = -1,
    negative_prompt = '',
    temperature,
    flow_shift = 5,
    max_tokens,
    enable_prompt_optimization = false,
    enable_safety_checker = true,
    dream_uuid,
    auto_upload = true,
  } = job.data as Wan22I2V720Params & { dream_uuid?: string; auto_upload?: boolean };

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required and must be a string');
  }

  if (!image || typeof image !== 'string') {
    throw new Error(`image is required and must be ${MEDIA_INPUT_DESCRIPTION}`);
  }

  // Build input parameters
  const input: Record<string, unknown> = {
    prompt,
    image: await processImageForEndpoint(image),
    duration,
    num_inference_steps,
    seed,
    negative_prompt,
    flow_shift,
    enable_prompt_optimization,
    enable_safety_checker,
  };

  if (size) {
    if (typeof size !== 'string') {
      throw new Error('size must be a string in format "1280*720"');
    }
    input.size = size;
  } else if (width || height) {
    if (width && typeof width === 'number') {
      input.width = width;
    }
    if (height && typeof height === 'number') {
      input.height = height;
    }
  }

  // Add optional parameters only if they are provided
  if (temperature !== undefined && temperature !== null) {
    input.temperature = temperature;
  }
  if (max_tokens !== undefined && max_tokens !== null) {
    input.max_tokens = max_tokens;
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.wanI2V, { input });
  const result = await statusHandler.handleStatus(endpoints.wanI2V, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleWanI2VJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

/** Video Input settings over `source`, with the init image that starts the source blend. */
async function deforumVideoInput(
  source: unknown,
  userSettings: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const settings = deforumVideoInputSettings(await resolveDeforumVideoSource(source), userSettings);
  return { ...settings, use_init: true, init_image: await deforumBlankFrameUrl(deforumFrameSize(settings)) };
}

async function resolveDeforumVideoSource(input: unknown): Promise<DeforumVideoSource> {
  if (typeof input !== 'string') {
    throw new UnrecoverableError(`source_dream_uuid must be ${MEDIA_INPUT_DESCRIPTION}`);
  }
  if (!isUuid(input)) {
    const url = requireAllowedUrl(input, 'Video');
    if (!isDeforumReadableVideo(url)) {
      throw new UnrecoverableError(`Video input "${describeInput(input)}" is not a video type Deforum can read`);
    }
    return deforumVideoSource({ url });
  }

  const dream = await videoServiceClient.getDreamInfo(input).catch((error: unknown) => {
    if (httpStatusOf(error) === 404) {
      throw new UnrecoverableError(`Dream ${input} not found`);
    }
    throw new Error(`Failed to resolve video from dream UUID ${input}: ${messageOf(error)}`);
  });

  if (dream.mediaType && dream.mediaType !== 'video') {
    throw new UnrecoverableError(`Dream ${input} is not a video dream (mediaType: ${dream.mediaType})`);
  }

  // The original upload, not the processed 1080p copy (Scott). The
  // backend returns `original_video` only to the owner or an admin; the worker's
  // key is an admin's.
  const url = pickDeforumVideoUrl(absoluteMediaUrl(dream.original_video), absoluteMediaUrl(dream.video));
  if (!url) {
    throw new UnrecoverableError(`Dream ${input} has no video yet`);
  }

  return deforumVideoSource({
    url,
    width: dream.processedMediaWidth,
    height: dream.processedMediaHeight,
    frames: dream.processedVideoFrames,
    fps: dream.processedVideoFPS,
  });
}

async function resolveUrlFromDreamUuid(dreamUuid: string, expectedMediaType?: string): Promise<string> {
  try {
    const dream = await videoServiceClient.getDreamInfo(dreamUuid);

    if (expectedMediaType && dream.mediaType !== expectedMediaType) {
      throw new Error(`Dream ${dreamUuid} is not a ${expectedMediaType} dream (mediaType: ${dream.mediaType})`);
    }

    const url = absoluteMediaUrl(dream.video || dream.original_video);

    if (!url) {
      throw new Error(`Dream ${dreamUuid} does not have a URL (video or original_video)`);
    }

    return url;
  } catch (error: any) {
    if (error.response?.status === 404) {
      throw new Error(`Dream ${dreamUuid} not found`);
    }
    throw new Error(`Failed to resolve URL from dream UUID ${dreamUuid}: ${error.message || error}`);
  }
}

interface ResolvedImage {
  url: string;
  size?: ImageSize;
}

type ImageRendition = 'processed' | 'original';

async function resolveImageFromDreamUuid(
  dreamUuid: string,
  rendition: ImageRendition = 'processed'
): Promise<ResolvedImage> {
  try {
    const dream = await videoServiceClient.getDreamInfo(dreamUuid);

    if (dream.mediaType !== 'image') {
      throw new Error(`Dream ${dreamUuid} is not an image dream (mediaType: ${dream.mediaType})`);
    }

    /*
     * `video` is the lossy _processed.webp the video service writes at ingest;
     * `original_video` is the untouched upload. When we are going to re-encode
     * the image anyway, start from the master — delivering from the webp instead
     * costs 34.7dB for nothing. The backend only returns `original_video` to
     * the dream's owner or an admin, and the worker's key is an admin's.
     */
    const absoluteUrl = absoluteMediaUrl(
      rendition === 'original' ? dream.original_video || dream.video : dream.video || dream.original_video
    );

    if (!absoluteUrl) {
      throw new Error(`Dream ${dreamUuid} does not have an image URL (video or original_video)`);
    }

    const { processedMediaWidth: width, processedMediaHeight: height } = dream;

    return {
      url: absoluteUrl,
      size: width && height ? { width, height } : undefined,
    };
  } catch (error: any) {
    if (error.response?.status === 404) {
      throw new Error(`Dream ${dreamUuid} not found`);
    }
    if (error.message?.includes('not an image dream') || error.message?.includes('does not have an image URL')) {
      throw error;
    }
    throw new Error(`Failed to resolve image from dream UUID ${dreamUuid}: ${error.message || error}`);
  }
}

export async function processImageForEndpoint(imageInput: string): Promise<string> {
  if (isUuid(imageInput)) {
    return (await resolveImageFromDreamUuid(imageInput)).url;
  }

  return requireAllowedUrl(imageInput, 'Image');
}

function requireAllowedUrl(input: string, label: string): string {
  const url = parseAllowedUrl(input, env.INPUT_MEDIA_ALLOWED_HOSTS);

  if (!url) {
    throw new UnrecoverableError(`${label} input "${describeInput(input)}" must be ${MEDIA_INPUT_DESCRIPTION}`);
  }

  return url.href;
}

export interface NormalizedImage {
  url: string;
  target?: ImageSize;
}

function describeInput(imageInput: string): string {
  return imageInput.length > 80 ? `${imageInput.slice(0, 60)}… (${imageInput.length} chars)` : imageInput;
}

/**
 * Resolve an input image and snap it to one of the model's fixed input sizes.
 *
 * Returns the target it picked so the caller can require both ends of a
 * transition to land on the same one — a start and end image arriving at
 * different geometries is exactly the mismatch this exists to prevent
 * (frontend#640, frontend#733).
 *
 * Anything we cannot measure or cannot transform is passed through unchanged
 * rather than failing the job: normalization is an improvement on the old
 * behavior, not a new precondition for rendering.
 */
export async function processImageForModel(
  imageInput: string,
  candidates: NonEmptyArray<ImageSize>
): Promise<NormalizedImage> {
  const resolved: ResolvedImage = isUuid(imageInput)
    ? await resolveImageFromDreamUuid(imageInput, 'original')
    : { url: await processImageForEndpoint(imageInput) };

  if (!isTransformableUrl(resolved.url)) {
    console.warn(`[geometry] ${describeInput(imageInput)} is not a transformable URL, sending it unchanged`);
    return { url: resolved.url };
  }

  const size = resolved.size ?? (await probeImageSize(resolved.url));

  if (!size) {
    console.warn(`[geometry] could not determine the size of ${describeInput(imageInput)}, sending it unchanged`);
    return { url: resolved.url };
  }

  const target = pickTarget(size, candidates);
  if (!target) {
    return { url: resolved.url };
  }

  // Already the right size: don't spend a re-encode on it.
  if (sameSize(size, target)) {
    return { url: resolved.url, target };
  }

  return { url: withGeometry(resolved.url, target), target };
}

async function processImageAsBase64ForComfyUI(imageInput: string): Promise<string> {
  const image = await fetchBounded(await processImageForEndpoint(imageInput), IMAGE_FETCH_LIMITS);
  return image.toString('base64');
}

export async function handleWanI2VLoraJob(job: Job): Promise<any> {
  const {
    prompt,
    image,
    last_image,
    duration = 5,
    seed = -1,
    loras,
    high_noise_loras,
    low_noise_loras,
    enable_base64_output = false,
    enable_sync_mode = false,
    enable_safety_checker = true,
    dream_uuid,
    auto_upload = true,
  } = job.data as Wan22I2VLoraParams & { dream_uuid?: string; auto_upload?: boolean };

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required and must be a string');
  }

  const input: Record<string, unknown> = {
    prompt,
    duration,
    seed,
    enable_base64_output,
    enable_sync_mode,
    enable_safety_checker,
  };

  if (image) {
    if (typeof image !== 'string') {
      throw new Error(`image must be ${MEDIA_INPUT_DESCRIPTION}`);
    }
    input.image = await processImageForEndpoint(image);
  }

  if (last_image) {
    if (typeof last_image !== 'string') {
      throw new Error(`last_image must be ${MEDIA_INPUT_DESCRIPTION}`);
    }
    input.last_image = await processImageForEndpoint(last_image);
  }

  if (loras && Array.isArray(loras)) {
    const validLoras = loras.filter((lora) => lora && lora.path && lora.path.trim() !== '');
    if (validLoras.length > 0) {
      input.loras = validLoras;
    }
  }

  if (high_noise_loras && Array.isArray(high_noise_loras)) {
    const validLoras = high_noise_loras.filter((lora) => lora && lora.path && lora.path.trim() !== '');
    if (validLoras.length > 0) {
      input.high_noise_loras = validLoras;
    }
  }

  if (low_noise_loras && Array.isArray(low_noise_loras)) {
    const validLoras = low_noise_loras.filter((lora) => lora && lora.path && lora.path.trim() !== '');
    if (validLoras.length > 0) {
      input.low_noise_loras = validLoras;
    }
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.wanI2VLora, { input });
  const result = await statusHandler.handleStatus(endpoints.wanI2VLora, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleWanI2VLoraJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

export async function handleQwenImageJob(job: Job): Promise<any> {
  const {
    prompt,
    size,
    seed = -1,
    negative_prompt = '',
    enable_safety_checker = true,
    dream_uuid,
    auto_upload = true,
  } = job.data as QwenImageParams & { dream_uuid?: string; auto_upload?: boolean };

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required and must be a string');
  }

  const input: Record<string, unknown> = {
    prompt,
    seed,
    negative_prompt,
    enable_safety_checker,
  };

  if (size) {
    if (typeof size !== 'string') {
      throw new Error('size must be a string in format "W*H", e.g., "1024*1024" or "1328*1328"');
    }
    input.size = size;
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.qwenImage, { input });
  const result = await statusHandler.handleStatus(endpoints.qwenImage, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedImage(dream_uuid, result.r2_url, {
      renderDuration: result.render_duration,
      run: getJobRunContext(job),
    });
  } else if (dream_uuid) {
    console.error(`[handleQwenImageJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

export async function handleZImageTurboJob(job: Job): Promise<any> {
  const {
    prompt,
    image,
    size,
    strength = 0.8,
    seed = -1,
    output_format = 'png',
    enable_safety_checker = true,
    dream_uuid,
    auto_upload = true,
  } = job.data as ZImageTurboParams & { dream_uuid?: string; auto_upload?: boolean };

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required and must be a string');
  }

  const input: Record<string, unknown> = {
    prompt,
    seed,
    output_format,
    enable_safety_checker,
  };

  if (image) {
    if (typeof image !== 'string') {
      throw new Error(`image must be ${MEDIA_INPUT_DESCRIPTION}`);
    }
    input.image = await processImageForEndpoint(image);
    input.strength = strength;
  }

  const VALID_SIZES: ZImageTurboSize[] = [
    '512*512',
    '768*768',
    '1024*1024',
    '1280*1280',
    '1024*768',
    '768*1024',
    '1280*720',
    '720*1280',
  ];
  const VALID_OUTPUT_FORMATS: ZImageTurboOutputFormat[] = ['png', 'jpeg', 'webp'];

  if (size) {
    if (!VALID_SIZES.includes(size)) {
      throw new Error(`size must be one of: ${VALID_SIZES.join(', ')}`);
    }
    input.size = size;
  }

  if (!VALID_OUTPUT_FORMATS.includes(output_format)) {
    throw new Error(`output_format must be one of: ${VALID_OUTPUT_FORMATS.join(', ')}`);
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.zImageTurbo, { input });
  const result = await statusHandler.handleStatus(endpoints.zImageTurbo, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedImage(dream_uuid, result.r2_url, {
      renderDuration: result.render_duration,
      run: getJobRunContext(job),
    });
  } else if (dream_uuid) {
    console.error(`[handleZImageTurboJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

const LTX_DEFAULT_GUIDANCE = 1.0;
const LTX_MIN_GUIDANCE = 1.0;
const LTX_MAX_GUIDANCE = 5.0;

function clampLtxGuidance(guidance: unknown): number {
  if (typeof guidance !== 'number' || !Number.isFinite(guidance)) {
    return LTX_DEFAULT_GUIDANCE;
  }
  const clamped = Math.min(LTX_MAX_GUIDANCE, Math.max(LTX_MIN_GUIDANCE, guidance));
  if (clamped !== guidance) {
    console.warn(`[handleLtxI2VJob] Clamped guidance ${guidance} -> ${clamped}`);
  }
  return clamped;
}

export async function handleLtxI2VJob(job: Job): Promise<any> {
  const {
    prompt,
    source_dream_uuid: image,
    end_source_uuid: endImage,
    negative_prompt = 'worst quality, blurry, distorted, watermark, text, low quality',
    duration = 2,
    guidance,
    seed = -1,
    width = 1024,
    height = 576,
    lora,
    lora_strength = 0.4,
    high_noise_loras,
    low_noise_loras,
    dream_uuid,
    auto_upload = true,
  } = job.data as LtxI2VParams & { dream_uuid?: string; auto_upload?: boolean };

  if (!prompt || typeof prompt !== 'string') {
    throw new Error('prompt is required and must be a string');
  }

  if (!image || typeof image !== 'string') {
    throw new Error(`source_dream_uuid is required and must be ${MEDIA_INPUT_DESCRIPTION}`);
  }

  const [resolvedImage, resolvedEndImage] = await Promise.all([
    processImageAsBase64ForComfyUI(image),
    endImage ? processImageAsBase64ForComfyUI(endImage) : Promise.resolve(undefined),
  ]);

  // Build LoRA config for Power Lora Loader — supports single lora param or high_noise_loras array
  let loraConfig: { on: boolean; lora: string; strength: number } | undefined;
  if (high_noise_loras && Array.isArray(high_noise_loras)) {
    const valid = high_noise_loras.filter((l) => l && l.path && l.path.trim() !== '');
    if (valid.length > 0) {
      loraConfig = { on: true, lora: valid[0].path, strength: valid[0].scale };
    }
  }
  if (!loraConfig && lora) {
    loraConfig = { on: true, lora, strength: lora_strength };
  }

  let lowNoiseLoraConfig: { on: boolean; lora: string; strength: number } | undefined;
  if (low_noise_loras && Array.isArray(low_noise_loras)) {
    const valid = low_noise_loras.filter((l) => l && l.path && l.path.trim() !== '');
    if (valid.length > 0) {
      lowNoiseLoraConfig = { on: true, lora: valid[0].path, strength: valid[0].scale };
    }
  }

  // Compute frame count from duration: 1 + 8 * round(fps * duration / 8)
  const fps = 24;
  const frameCount = 1 + 8 * Math.round((fps * duration) / 8);
  const noiseSeed = seed === -1 ? Math.floor(Math.random() * 1_000_000) : seed;
  const filenamePrefix = String(job.id);

  // LTX generation dims must be divisible by 32; EmptyLTXVLatentVideo silently
  // floors them otherwise, so snap here to keep latent and image scaling in sync.
  const snap32 = (n: number) => Math.max(32, Math.round(n / 32) * 32);
  const genWidth = snap32(width);
  const genHeight = snap32(height);
  if (genWidth !== width || genHeight !== height) {
    console.warn(
      `[handleLtxI2VJob] Snapped resolution ${width}x${height} -> ${genWidth}x${genHeight} (must be divisible by 32)`
    );
  }

  const workflow = createLtxI2VWorkflow({
    prompt,
    negative_prompt,
    cfg: clampLtxGuidance(guidance),
    frameCount,
    fps,
    noiseSeed,
    width: genWidth,
    height: genHeight,
    loraConfig,
    lowNoiseLoraConfig,
    filenamePrefix,
    hasEndFrame: !!resolvedEndImage,
  });

  const images: { name: string; image: string }[] = [{ name: 'input.png', image: resolvedImage }];
  if (resolvedEndImage) {
    images.push({ name: 'end_frame.png', image: resolvedEndImage });
  }

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.ltxI2V, { input: { workflow, images } }, 30000);
  const result = await statusHandler.handleStatus(endpoints.ltxI2V, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleLtxI2VJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

export async function handleNvidiaVsrJob(job: Job): Promise<any> {
  const {
    video_url,
    video_uuid,
    upscale_factor = 2,
    quality = 'HIGH',
    dream_uuid,
    auto_upload = true,
  } = job.data as NvidiaVsrParams & { dream_uuid?: string; auto_upload?: boolean };

  const VALID_QUALITIES = ['LOW', 'MEDIUM', 'HIGH', 'ULTRA'] as const;
  if (!VALID_QUALITIES.includes(quality as (typeof VALID_QUALITIES)[number])) {
    throw new Error(`quality must be one of: ${VALID_QUALITIES.join(', ')}`);
  }

  const videoInput = video_url || video_uuid;

  if (!videoInput || typeof videoInput !== 'string') {
    throw new Error("Provide one of 'video_url' or 'video_uuid'");
  }

  const resolvedUrl = isUuid(videoInput)
    ? await resolveUrlFromDreamUuid(videoInput)
    : requireAllowedUrl(videoInput, 'Video');

  const runpodId = await submitOrResumeRunpodJob(
    job,
    endpoints.nvidiaVsr,
    { input: { video_url: resolvedUrl, scale: upscale_factor, quality } },
    30000
  );
  const result = await statusHandler.handleStatus(endpoints.nvidiaVsr, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  } else if (dream_uuid) {
    console.error(`[handleNvidiaVsrJob] Upload skipped for dream ${dream_uuid}:`, {
      has_dream_uuid: !!dream_uuid,
      auto_upload,
      has_r2_url: !!result?.r2_url,
      result_keys: result ? Object.keys(result) : 'no result',
      result: result,
    });
  }

  return result;
}

function createAnimatediffWorkflow(params: {
  seed: number;
  steps: number;
  width: number;
  height: number;
  prompt: string;
  pre_text: string;
  app_text: string;
  frame_count: number;
  frame_rate: number;
  motion_scale: number;
  filenamePrefix: string;
  source?: { url: string; denoise: number };
}) {
  const {
    seed,
    steps,
    width,
    height,
    prompt,
    pre_text,
    app_text,
    frame_count,
    frame_rate,
    motion_scale,
    filenamePrefix,
    source,
  } = params;

  // With a source video the sampler starts from its frames, scaled and
  // cropped to width x height, instead of from noise; `denoise` sets how much
  // of each frame is redrawn. The motion module draws the frames together, 16
  // at a time, so a detail the source does not fix holds from frame to frame.
  const videoInput = source && {
    '110': {
      inputs: {
        video: source.url,
        force_rate: 0,
        force_size: 'Custom',
        custom_width: width,
        custom_height: height,
        frame_load_cap: frame_count,
        skip_first_frames: 0,
        select_every_nth: 1,
      },
      class_type: 'VHS_LoadVideoPath',
    },
    '111': {
      inputs: { pixels: ['110', 0], vae: ['2', 0] },
      class_type: 'VAEEncode',
    },
  };

  return {
    ...videoInput,
    '1': {
      inputs: {
        ckpt_name: 'sd1/dreamshaper_8.safetensors',
        beta_schedule: 'sqrt_linear (AnimateDiff)',
        use_custom_scale_factor: false,
        scale_factor: 0.18215,
      },
      class_type: 'CheckpointLoaderSimpleWithNoiseSelect',
    },
    '2': {
      inputs: { vae_name: 'sd1/vae-ft-mse-840000-ema-pruned.safetensors' },
      class_type: 'VAELoader',
    },
    '6': {
      inputs: {
        text: '(bad quality, worst quality:1.2), NSFW, nude',
        clip: ['1', 1],
      },
      class_type: 'CLIPTextEncode',
    },
    '7': {
      inputs: {
        seed,
        steps,
        cfg: 5,
        sampler_name: 'dpmpp_2m_sde',
        scheduler: 'karras',
        denoise: source ? source.denoise : 1,
        model: ['93', 0],
        positive: ['100', 0],
        negative: ['6', 0],
        latent_image: source ? ['111', 0] : ['101', 0],
      },
      class_type: 'KSampler',
    },
    '10': {
      inputs: { samples: ['7', 0], vae: ['2', 0] },
      class_type: 'VAEDecode',
    },
    '12': {
      inputs: { filename_prefix: filenamePrefix, images: ['10', 0] },
      class_type: 'SaveImage',
    },
    '93': {
      inputs: {
        model_name: 'sd1/mm_sd_v15_v2.ckpt',
        beta_schedule: 'sqrt_linear (AnimateDiff)',
        motion_scale,
        apply_v2_models_properly: true,
        model: ['1', 0],
        context_options: ['94', 0],
      },
      class_type: 'ADE_AnimateDiffLoaderWithContext',
    },
    '94': {
      inputs: {
        context_length: 16,
        context_stride: 1,
        context_overlap: 4,
        context_schedule: 'uniform',
        closed_loop: false,
        fuse_method: 'flat',
        use_on_equal_length: false,
        start_percent: 0,
        guarantee_steps: 1,
      },
      class_type: 'ADE_AnimateDiffUniformContextOptions',
    },
    '100': {
      inputs: {
        text: prompt,
        max_frames: frame_count,
        print_output: '0',
        pre_text,
        app_text,
        end_frame: frame_count,
        start_frame: 0,
        pw_a: 0,
        pw_b: 0,
        pw_c: 0,
        pw_d: 0,
        clip: ['1', 1],
      },
      class_type: 'BatchPromptSchedule',
    },
    '101': {
      inputs: { width, height, batch_size: frame_count },
      class_type: 'ADE_EmptyLatentImageLarge',
    },
    '102': {
      inputs: {
        upscale_method: 'nearest-exact',
        scale_by: 2,
        samples: ['7', 0],
      },
      class_type: 'LatentUpscaleBy',
    },
    '103': {
      inputs: {
        seed: 832386334143550,
        steps,
        cfg: 5,
        sampler_name: 'dpmpp_2m_sde',
        scheduler: 'karras',
        denoise: 0.65,
        model: ['93', 0],
        positive: ['100', 0],
        negative: ['6', 0],
        latent_image: ['102', 0],
      },
      class_type: 'KSampler',
    },
    '104': {
      inputs: { samples: ['103', 0], vae: ['2', 0] },
      class_type: 'VAEDecode',
    },
    '106': {
      inputs: {
        frame_rate,
        loop_count: 0,
        filename_prefix: filenamePrefix,
        format: 'video/h264-mp4',
        pix_fmt: 'yuv420p',
        crf: 19,
        save_metadata: true,
        pingpong: false,
        save_output: true,
        images: ['10', 0],
      },
      class_type: 'VHS_VideoCombine',
    },
  };
}

function createLtxI2VWorkflow(params: {
  prompt: string;
  negative_prompt: string;
  cfg: number;
  frameCount: number;
  fps: number;
  noiseSeed: number;
  width: number;
  height: number;
  loraConfig?: { on: boolean; lora: string; strength: number };
  lowNoiseLoraConfig?: { on: boolean; lora: string; strength: number };
  filenamePrefix: string;
  hasEndFrame?: boolean;
}) {
  const {
    prompt,
    negative_prompt,
    cfg,
    frameCount,
    fps,
    noiseSeed,
    width,
    height,
    loraConfig,
    lowNoiseLoraConfig,
    filenamePrefix,
    hasEndFrame,
  } = params;

  // Node 1: Load dev (full) transformer
  // Node 7: Distill LoRA (so dev model samples few-step LCM)
  // Node 2: DualCLIPLoader (Gemma 3 + text projection)
  // Node 3: Video VAE
  // Node 4: Audio VAE (KJNodes)
  // Node 5: Spatial upscaler
  // Node 6: Power Lora Loader
  // Node 10-12: Text encoding + conditioning
  // Node 20-21: Image loading + preprocess
  // Node 30-33: Latent setup (video + audio)
  // Node 40-45: Pass 1 (8 steps, LCM, LTXVScheduler)
  // Node 50-52: Spatial upscale + re-inject image + recombine audio
  // Node 60-65: Pass 2 (3 steps, LCM, ManualSigmas)
  // Node 70-71: Decode (video tiled + audio)
  // Node 80: Output (VHS_VideoCombine)

  const loraNode: Record<string, unknown> = {
    inputs: {
      model: ['7', 0],
    },
    class_type: 'Power Lora Loader (rgthree)',
  };
  if (loraConfig) {
    (loraNode.inputs as Record<string, unknown>).lora_01 = loraConfig;
  }
  if (lowNoiseLoraConfig) {
    (loraNode.inputs as Record<string, unknown>).lora_02 = lowNoiseLoraConfig;
  }

  return {
    '1': {
      inputs: {
        unet_name: 'ltx-2.3-22b-dev_transformer_only_fp8_scaled.safetensors',
        weight_dtype: 'default',
      },
      class_type: 'UNETLoader',
    },
    // Distill LoRA — required when running the full (dev) transformer so it can
    // still sample few-step LCM (Jef's "Distill Lora (ONLY if you use DEV model)").
    // Must be the 2.3/22b build. The LTX-2 19b distill LoRA binds 1364 of its 1371
    // modules to this transformer but fails on the two adaLN modulation layers
    // (adaln_single.linear, audio_adaln_single.linear — 24576/12288 rows vs the
    // 22b model's 36864/18432), which ComfyUI reports as a shape error and skips.
    // That leaves a half-distilled model and degrades the 8+3-step LCM output.
    '7': {
      inputs: {
        model: ['1', 0],
        lora_name: 'ltx-2.3-22b-distilled-lora-384.safetensors',
        strength_model: 0.6,
      },
      class_type: 'LoraLoaderModelOnly',
    },
    '2': {
      inputs: {
        clip_name1: 'gemma_3_12B_it_fpmixed.safetensors',
        clip_name2: 'ltx-2.3_text_projection_bf16.safetensors',
        type: 'ltxv',
      },
      class_type: 'DualCLIPLoader',
    },
    '3': {
      inputs: { vae_name: 'LTX23_video_vae_bf16.safetensors' },
      class_type: 'VAELoader',
    },
    '4': {
      inputs: { vae_name: 'LTX23_audio_vae_bf16.safetensors', weight_dtype: 'bf16', device: 'main_device' },
      class_type: 'VAELoaderKJ',
    },
    '5': {
      inputs: { model_name: 'ltx-2.3-spatial-upscaler-x2-1.1.safetensors' },
      class_type: 'LatentUpscaleModelLoader',
    },
    '6': loraNode,
    '10': {
      inputs: { text: prompt, clip: ['2', 0] },
      class_type: 'CLIPTextEncode',
    },
    '11': {
      inputs: { text: negative_prompt, clip: ['2', 0] },
      class_type: 'CLIPTextEncode',
    },
    '12': {
      inputs: { positive: ['10', 0], negative: ['11', 0], frame_rate: fps },
      class_type: 'LTXVConditioning',
    },
    '20': {
      inputs: { image: 'input.png', upload: 'image' },
      class_type: 'LoadImage',
    },
    // Resize + center-crop both guide images to the exact generation resolution
    // so first and last frames get identical geometry regardless of input aspect
    // ratio (LTXVImgToVideoInplace and LTXVAddGuide resize differently otherwise).
    '23': {
      inputs: { image: ['20', 0], upscale_method: 'lanczos', width, height, crop: 'center' },
      class_type: 'ImageScale',
    },
    '21': {
      inputs: { image: ['23', 0], num_frames: frameCount, img_compression: 35 },
      class_type: 'LTXVPreprocess',
    },
    ...(hasEndFrame
      ? {
          '22': {
            inputs: { image: 'end_frame.png', upload: 'image' },
            class_type: 'LoadImage',
          },
          '24': {
            inputs: { image: ['22', 0], upscale_method: 'lanczos', width, height, crop: 'center' },
            class_type: 'ImageScale',
          },
        }
      : {}),
    '30': {
      inputs: { width, height, length: frameCount, batch_size: 1 },
      class_type: 'EmptyLTXVLatentVideo',
    },
    '31': {
      inputs: { frames_number: frameCount, frame_rate: fps, batch_size: 1, audio_vae: ['4', 0] },
      class_type: 'LTXVEmptyLatentAudio',
    },
    '32': {
      inputs: { latent: ['30', 0], vae: ['3', 0], image: ['21', 0], strength: 1.0, bypass: false },
      class_type: 'LTXVImgToVideoInplace',
    },
    ...(hasEndFrame
      ? {
          '34': {
            inputs: {
              positive: ['12', 0],
              negative: ['12', 1],
              vae: ['3', 0],
              latent: ['32', 0],
              image: ['24', 0],
              frame_idx: -8,
              strength: 1.0,
            },
            class_type: 'LTXVAddGuide',
          },
        }
      : {}),
    '33': {
      inputs: {
        video_latent: hasEndFrame ? ['34', 2] : ['32', 0],
        audio_latent: ['31', 0],
      },
      class_type: 'LTXVConcatAVLatent',
    },

    // ── Pass 1: Low-res (8 steps, LCM, LTXVScheduler) ──
    // Few-step LCM works because the distill LoRA (node 7) is applied to the dev model.
    '40': {
      inputs: { steps: 8, max_shift: 2.05, base_shift: 0.95, stretch: true, terminal: 0.1 },
      class_type: 'LTXVScheduler',
    },
    '41': {
      inputs: { sampler_name: 'lcm' },
      class_type: 'KSamplerSelect',
    },
    '42': {
      inputs: { noise_seed: noiseSeed },
      class_type: 'RandomNoise',
    },
    '43': {
      inputs: {
        model: ['6', 0],
        positive: hasEndFrame ? ['34', 0] : ['12', 0],
        negative: hasEndFrame ? ['34', 1] : ['12', 1],
        cfg,
      },
      class_type: 'CFGGuider',
    },
    '44': {
      inputs: {
        noise: ['42', 0],
        guider: ['43', 0],
        sampler: ['41', 0],
        sigmas: ['40', 0],
        latent_image: ['33', 0],
      },
      class_type: 'SamplerCustomAdvanced',
    },
    '45': {
      inputs: { av_latent: ['44', 0] },
      class_type: 'LTXVSeparateAVLatent',
    },
    ...(hasEndFrame
      ? {
          '46': {
            inputs: {
              positive: ['34', 0],
              negative: ['34', 1],
              latent: ['45', 0],
            },
            class_type: 'LTXVCropGuides',
          },
        }
      : {}),
    '50': {
      inputs: { samples: hasEndFrame ? ['46', 2] : ['45', 0], upscale_model: ['5', 0], vae: ['3', 0] },
      class_type: 'LTXVLatentUpsampler',
    },
    '51': {
      inputs: { latent: ['50', 0], vae: ['3', 0], image: ['21', 0], strength: 1.0, bypass: false },
      class_type: 'LTXVImgToVideoInplace',
    },
    ...(hasEndFrame
      ? {
          '53': {
            inputs: {
              positive: ['12', 0],
              negative: ['12', 1],
              vae: ['3', 0],
              latent: ['51', 0],
              image: ['24', 0],
              frame_idx: -8,
              strength: 1.0,
            },
            class_type: 'LTXVAddGuide',
          },
        }
      : {}),
    '52': {
      inputs: {
        video_latent: hasEndFrame ? ['53', 2] : ['51', 0],
        audio_latent: ['45', 1],
      },
      class_type: 'LTXVConcatAVLatent',
    },
    // Pass 2 refinement after spatial upscale — partial denoise from ~0.91 (3-step LCM).
    '60': {
      inputs: { sigmas: '0.909375, 0.725, 0.421875, 0.0' },
      class_type: 'ManualSigmas',
    },
    '61': {
      inputs: { sampler_name: 'lcm' },
      class_type: 'KSamplerSelect',
    },
    '62': {
      inputs: { noise_seed: noiseSeed + 377 },
      class_type: 'RandomNoise',
    },
    '63': {
      inputs: {
        model: ['6', 0],
        positive: hasEndFrame ? ['53', 0] : ['12', 0],
        negative: hasEndFrame ? ['53', 1] : ['12', 1],
        cfg,
      },
      class_type: 'CFGGuider',
    },
    '64': {
      inputs: {
        noise: ['62', 0],
        guider: ['63', 0],
        sampler: ['61', 0],
        sigmas: ['60', 0],
        latent_image: ['52', 0],
      },
      class_type: 'SamplerCustomAdvanced',
    },
    '65': {
      inputs: { av_latent: ['64', 0] },
      class_type: 'LTXVSeparateAVLatent',
    },
    ...(hasEndFrame
      ? {
          '66': {
            inputs: {
              positive: ['53', 0],
              negative: ['53', 1],
              latent: ['65', 0],
            },
            class_type: 'LTXVCropGuides',
          },
        }
      : {}),
    '70': {
      inputs: {
        tile_size: 512,
        overlap: 64,
        temporal_size: 128,
        temporal_overlap: 8,
        samples: hasEndFrame ? ['66', 2] : ['65', 0],
        vae: ['3', 0],
      },
      class_type: 'VAEDecodeTiled',
    },
    '71': {
      inputs: { samples: ['65', 1], audio_vae: ['4', 0] },
      class_type: 'LTXVAudioVAEDecode',
    },
    '80': {
      inputs: {
        frame_rate: fps,
        loop_count: 0,
        filename_prefix: filenamePrefix,
        format: 'video/h264-mp4',
        pix_fmt: 'yuv420p',
        crf: 19,
        save_metadata: true,
        pingpong: false,
        save_output: true,
        images: ['70', 0],
        audio: ['71', 0],
      },
      class_type: 'VHS_VideoCombine',
    },
  };
}

function createHunyuanWorkflow(params: {
  width: number;
  height: number;
  frame_count: number;
  steps: number;
  seed: number;
  prompt: string;
  frame_rate: number;
  filenamePrefix: string;
}) {
  const { width, height, frame_count, steps, seed, prompt, frame_rate, filenamePrefix } = params;

  return {
    '1': {
      inputs: {
        model: 'hunyuan_video_720_cfgdistill_bf16.safetensors',
        base_precision: 'bf16',
        quantization: 'fp8_e4m3fn',
        load_device: 'offload_device',
        attention_mode: 'sageattn_varlen',
      },
      class_type: 'HyVideoModelLoader',
    },
    '3': {
      inputs: {
        width,
        height,
        num_frames: frame_count,
        steps,
        embedded_guidance_scale: 6,
        flow_shift: 9,
        seed,
        force_offload: 1,
        denoise_strength: 1,
        scheduler: 'FlowMatchDiscreteScheduler',
        model: ['1', 0],
        hyvid_embeds: ['30', 0],
      },
      class_type: 'HyVideoSampler',
    },
    '5': {
      inputs: {
        enable_vae_tiling: true,
        temporal_tiling_sample_size: 8,
        spatial_tile_sample_min_size: 256,
        auto_tile_size: true,
        vae: ['7', 0],
        samples: ['3', 0],
      },
      class_type: 'HyVideoDecode',
    },
    '7': {
      inputs: {
        model_name: 'hunyuan_video_vae_bf16.safetensors',
        precision: 'fp16',
      },
      class_type: 'HyVideoVAELoader',
    },
    '16': {
      inputs: {
        llm_model: 'Kijai/llava-llama-3-8b-text-encoder-tokenizer',
        clip_model: 'openai/clip-vit-large-patch14',
        precision: 'fp16',
        apply_final_norm: false,
        hidden_state_skip_layer: 2,
      },
      class_type: 'DownloadAndLoadHyVideoTextEncoder',
    },
    '30': {
      inputs: {
        prompt,
        force_offload: true,
        text_encoders: ['16', 0],
      },
      class_type: 'HyVideoTextEncode',
    },
    '34': {
      inputs: {
        frame_rate,
        loop_count: 0,
        filename_prefix: filenamePrefix,
        format: 'video/h264-mp4',
        pix_fmt: 'yuv420p',
        crf: 19,
        save_metadata: true,
        pingpong: false,
        save_output: true,
        images: ['5', 0],
      },
      class_type: 'VHS_VideoCombine',
    },
  };
}

export async function handleDiscoDiffusionJob(job: Job): Promise<any> {
  const { dream_uuid, auto_upload = true, ...promptData } = job.data || {};

  const settings = await parseJobSettings(job, promptData, DISCO_SETTINGS, 'Disco Diffusion');

  const input: Record<string, unknown> = {
    settings: { ...settings, batch_name: String(job.id) },
  };

  const runpodId = await submitOrResumeRunpodJob(job, endpoints.discoDiffusion, { input });
  const result = await statusHandler.handleStatus(endpoints.discoDiffusion, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  }

  return result;
}

async function minimaxH3Keyframes({ images, width, height }: MinimaxH3Settings): Promise<string[]> {
  const keyframes = await Promise.all(images.map((image) => processImageForModel(image, [{ width, height }])));
  return keyframes.map(({ url }) => url);
}

export async function handleMinimaxH3Job(job: Job): Promise<any> {
  const { dream_uuid, auto_upload = true, ...promptData } = job.data || {};

  const settings = await parseJobSettings(job, promptData, MINIMAX_H3_SETTINGS, 'MiniMax H3');

  const runpodId = await submitOrResumeRunpodJob(
    job,
    endpoints.minimaxH3,
    async () => ({ input: { ...settings, images: await minimaxH3Keyframes(settings) } }),
    30000
  );
  const result = await statusHandler.handleStatus(endpoints.minimaxH3, runpodId, job);

  if (dream_uuid && auto_upload !== false && result?.r2_url) {
    await videoServiceClient.uploadGeneratedVideo(
      dream_uuid,
      result.r2_url,
      result.render_duration,
      getJobRunContext(job)
    );
  }

  return result;
}
