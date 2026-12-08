/**
 * Deforum "Video Input": each rendered frame starts from the source video's
 * frame, and the prompts restyle it.
 *
 * In deforum-studio the source only reaches a render through the hybrid-video
 * step: it extracts the frames only when `hybrid_composite` or `hybrid_motion`
 * is on, and `generate()` renders every frame from `prev_img`, never from the
 * per-frame `init_image` that "Video Input" sets. The "Normal" composite sets
 * `prev_img = blend(prev_img, video_frame, alpha)` before each frame, so alpha
 * 1 starts each frame from the source frame and lower values keep more of the
 * previous input (steadier, looser). The composite runs only once `prev_img`
 * exists, and in Video Input mode nothing sets it but the starting
 * `init_image`: without one every frame is plain text-to-image and the source
 * is ignored. So the render also gets an init (any picture of exactly width x
 * height; deforumBlankFrameUrl), and `strength_schedule` then sets how much of
 * each source frame survives. See request_003.
 */

import { DEFORUM_MAX_FRAMES } from '../config/deforum.config.js';

/** File types deforum-studio's frame extraction accepts (`is_vid_path_valid`). */
const READABLE_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'mov', 'm4v', 'avi', 'webm', 'mpeg', 'mpg']);

/** SDXL's native pixel count; larger frames run the GPU out of memory. */
export const DEFORUM_VIDEO_MAX_PIXELS = 1024 * 1024;

/** Below this SDXL draws mush, so small sources are scaled up to it. */
export const DEFORUM_VIDEO_MIN_PIXELS = 512 * 512;

const SIZE_STEP = 64;

/** deforum-studio's width and height when none is set. */
const DEFORUM_DEFAULT_SIDE = 768;

/** Each frame starts from the source frame. */
const DEFAULT_VIDEO_ALPHA = '0:(1)';
const MAX_FPS = 240;

export interface DeforumVideoSource {
  readonly url: string;
  readonly width?: number | string | null;
  readonly height?: number | string | null;
  readonly frames?: number | string | null;
  readonly fps?: number | string | null;
}

const extensionOf = (url: string): string => {
  const path = URL.canParse(url) ? new URL(url).pathname : url;
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot + 1).toLowerCase();
};

/**
 * Deforum reads a video's type from the end of its path string, and the
 * container names its downloaded copy the same way, so a signed URL
 * (`.../dream.mp4?sig=...`) looks like type `mp4?sig=...` and is refused. A
 * `#.mp4` fragment puts the type back at the end; fragments are never sent to
 * the server, so the signature still holds.
 */
export function withTypeAtEnd(url: string): string {
  if (!URL.canParse(url)) {
    return url;
  }
  const parsed = new URL(url);
  const extension = extensionOf(url);
  if (!parsed.search || !READABLE_EXTENSIONS.has(extension)) {
    return url;
  }
  parsed.hash = `.${extension}`;
  return parsed.href;
}

/**
 * The original upload when Deforum can read its file type, else the processed
 * mp4. Processing keeps the frame rate and frame count, so both are the same
 * clip.
 */
export function pickDeforumVideoUrl(original?: string | null, processed?: string | null): string | undefined {
  if (original && READABLE_EXTENSIONS.has(extensionOf(original))) {
    return original;
  }
  return processed || undefined;
}

/**
 * The source's aspect, both sides multiples of 64: its own size when that is
 * between `minPixels` and `maxPixels`, else scaled to the nearer bound.
 */
export function fitDeforumSize(
  width: number,
  height: number,
  maxPixels = DEFORUM_VIDEO_MAX_PIXELS,
  minPixels = DEFORUM_VIDEO_MIN_PIXELS
): { width: number; height: number } {
  const area = width * height;
  const scale = Math.min(Math.sqrt(maxPixels / area), Math.max(1, Math.sqrt(minPixels / area)));
  const snap = (round: (n: number) => number) => (side: number) =>
    Math.max(SIZE_STEP, round((side * scale) / SIZE_STEP) * SIZE_STEP);
  const nearest = { width: snap(Math.round)(width), height: snap(Math.round)(height) };
  return nearest.width * nearest.height <= maxPixels
    ? nearest
    : { width: snap(Math.floor)(width), height: snap(Math.floor)(height) };
}

/** The API sends some numbers as strings (`processedVideoFPS` is a decimal column). */
const positive = (value: unknown): number | undefined => {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0 ? number : undefined;
};

/**
 * Settings for a Video Input render of `source`, on top of the user's
 * validated settings. The user's width, height, fps and max_frames win;
 * otherwise size and fps follow the source, and the length follows the source
 * up to DEFORUM_MAX_FRAMES.
 */
export function deforumVideoInputSettings(
  source: DeforumVideoSource,
  settings: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...settings };

  const sourceWidth = positive(source.width);
  const sourceHeight = positive(source.height);
  if (settings.width === undefined && settings.height === undefined && sourceWidth && sourceHeight) {
    Object.assign(result, fitDeforumSize(sourceWidth, sourceHeight));
  }

  const sourceFps = positive(source.fps);
  if (settings.fps === undefined && sourceFps) {
    result.fps = Math.min(MAX_FPS, Math.max(1, Math.round(sourceFps)));
  }

  const requested = positive(settings.max_frames);
  if (requested) {
    // A set length: extract only what is rendered; a shorter source ends it sooner.
    result.hybrid_use_full_video = false;
    result.extract_to_frame = requested - 1;
  } else {
    // Follow the source. Deforum counts the extracted frames itself; max_frames
    // here only sizes the progress bar.
    result.hybrid_use_full_video = true;
    result.extract_to_frame = DEFORUM_MAX_FRAMES - 1;
    result.max_frames = Math.min(positive(source.frames) ?? DEFORUM_MAX_FRAMES, DEFORUM_MAX_FRAMES);
  }

  return {
    ...result,
    animation_mode: 'Video Input',
    video_init_path: withTypeAtEnd(source.url),
    hybrid_generate_inputframes: true,
    overwrite_extracted_frames: true,
    extract_nth_frame: 1,
    extract_from_frame: 0,
    hybrid_composite: 'Normal',
    hybrid_comp_alpha_schedule: settings.hybrid_comp_alpha_schedule ?? DEFAULT_VIDEO_ALPHA,
    hybrid_comp_mask_type: 'None',
    hybrid_motion: 'None',
    hybrid_use_init_image: false,
    // The first frame's init is loaded at the source's size, not width x
    // height, and the composite's blend then fails ("images do not match").
    hybrid_use_first_frame_as_init_image: false,
    // Color coherence matches every frame to a sample taken from the starting
    // init image, which here is plain grey. Each frame already takes its
    // colors from its source frame.
    color_coherence: 'None',
  };
}

/** The size Deforum renders `settings` at, which the init image must match. */
export function deforumFrameSize(settings: Readonly<Record<string, unknown>>): { width: number; height: number } {
  return {
    width: positive(settings.width) ?? DEFORUM_DEFAULT_SIDE,
    height: positive(settings.height) ?? DEFORUM_DEFAULT_SIDE,
  };
}
