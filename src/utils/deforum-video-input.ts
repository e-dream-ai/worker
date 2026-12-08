/**
 * Deforum "Video Input": the frames of a source video become the init image of
 * each rendered frame, and the prompts restyle them.
 *
 * deforum-studio extracts those frames only inside its hybrid-video step, which
 * runs only when `hybrid_composite` or `hybrid_motion` is on. So plain
 * `animation_mode: "Video Input"` renders from an empty frame folder. We turn
 * on the "Normal" composite at alpha 0: the frames get extracted, and the
 * composite itself is `blend(prev, video, 0)`, which leaves every frame as it
 * was. Checked against deforum-studio's own extraction code, request_003.
 */

import { DEFORUM_MAX_FRAMES } from '../config/deforum.config.js';

/** File types deforum-studio's frame extraction accepts (`is_vid_path_valid`). */
const READABLE_EXTENSIONS: ReadonlySet<string> = new Set(['mp4', 'mov', 'm4v', 'avi', 'webm', 'mpeg', 'mpg']);

/** SDXL's native pixel count; larger frames run the GPU out of memory. */
export const DEFORUM_VIDEO_MAX_PIXELS = 1024 * 1024;

const SIZE_STEP = 64;
const MAX_FPS = 240;

export interface DeforumVideoSource {
  readonly url: string;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly frames?: number | null;
  readonly fps?: number | null;
}

const extensionOf = (url: string): string => {
  const path = URL.canParse(url) ? new URL(url).pathname : url;
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot + 1).toLowerCase();
};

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

/** The source's aspect at no more than `maxPixels`, both sides multiples of 64. */
export function fitDeforumSize(
  width: number,
  height: number,
  maxPixels = DEFORUM_VIDEO_MAX_PIXELS
): { width: number; height: number } {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)));
  const snap = (side: number) => Math.max(SIZE_STEP, Math.floor((side * scale) / SIZE_STEP) * SIZE_STEP);
  return { width: snap(width), height: snap(height) };
}

const positive = (value: number | null | undefined): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;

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

  const requested = positive(settings.max_frames as number | undefined);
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
    video_init_path: source.url,
    hybrid_generate_inputframes: true,
    overwrite_extracted_frames: true,
    extract_nth_frame: 1,
    extract_from_frame: 0,
    hybrid_composite: 'Normal',
    hybrid_comp_alpha_schedule: '0:(0)',
    hybrid_comp_mask_type: 'None',
    hybrid_motion: 'None',
    hybrid_use_init_image: false,
    hybrid_use_first_frame_as_init_image: true,
  };
}
