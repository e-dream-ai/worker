import { z } from 'zod';
import { isUuid } from '../utils/media-input.js';
import { forKeys, integerBetween, numberBetween, text } from '../utils/settings-parser.js';

const MAX_SEED = 4294967295;
const MAX_DIMENSION = 2048;
const MAX_FRAMES = 10000;
const MAX_PROMPT_LENGTH = 2000;
const MAX_PROMPTS_PER_FRAME = 50;
const MAX_PROMPT_FRAMES = 500;
const MAX_SCALE = 1_000_000;

const keyframes = z
  .string()
  .max(2000)
  .regex(/^[\d\s.,:()+\-eE]*$/);
const cutSchedule = z
  .string()
  .max(200)
  .regex(/^[\d\s.+*[\]]*$/);
const scale = numberBetween(0, MAX_SCALE);
const unitInterval = numberBetween(0, 1);
const textPrompts = z
  .record(z.string().regex(/^\d{1,6}$/), z.array(text(MAX_PROMPT_LENGTH)).max(MAX_PROMPTS_PER_FRAME))
  .refine((entries) => Object.keys(entries).length <= MAX_PROMPT_FRAMES);

const KEYFRAME_KEYS = [
  'angle',
  'zoom',
  'translation_x',
  'translation_y',
  'translation_z',
  'rotation_3d_x',
  'rotation_3d_y',
  'rotation_3d_z',
] as const;

const BOOLEAN_KEYS = [
  'use_secondary_model',
  'use_checkpoint',
  'use_fp16',
  'skip_augs',
  'clamp_grad',
  'randomize_class',
  'clip_denoised',
  'fuzzy_prompt',
  'clip_vit_b32',
  'clip_vit_b16',
  'clip_vit_l14',
  'clip_vit_l14_336',
  'clip_rn50',
  'clip_rn101',
  'clip_rn50x4',
  'clip_rn50x16',
  'clip_rn50x64',
  'perlin_init',
  'key_frames',
  'turbo_mode',
  'vr_mode',
  'video_init_seed_continuity',
  'flow_warp',
  'check_consistency',
  'intermediates_in_subfolder',
] as const;

export const DISCO_SETTINGS = z
  .object({
    ...forKeys(KEYFRAME_KEYS, keyframes),
    ...forKeys(BOOLEAN_KEYS, z.boolean()),
    source_dream_uuid: z.string().refine(isUuid),
    text_prompts: textPrompts,
    seed: integerBetween(-1, MAX_SEED),
    n_batches: integerBetween(1, 50),
    display_rate: integerBetween(1, 1000),
    diffusion_model: z.string().max(80).regex(/^\w+$/),
    diffusion_sampling_mode: z.enum(['ddim', 'plms']),
    width: integerBetween(64, MAX_DIMENSION),
    height: integerBetween(64, MAX_DIMENSION),
    steps: integerBetween(1, 1000),
    skip_steps: integerBetween(0, 1000),
    eta: numberBetween(0, 10),
    clip_guidance_scale: scale,
    tv_scale: scale,
    range_scale: scale,
    sat_scale: scale,
    init_scale: scale,
    frames_scale: scale,
    cutn_batches: integerBetween(1, 16),
    clamp_max: numberBetween(0, 10),
    rand_mag: unitInterval,
    cut_overview: cutSchedule,
    cut_innercut: cutSchedule,
    cut_icgray_p: cutSchedule,
    cut_ic_pow: numberBetween(0, 100),
    perlin_mode: z.enum(['mixed', 'color', 'gray']),
    animation_mode: z.enum(['None', '2D', '3D', 'Video Input']),
    max_frames: integerBetween(1, MAX_FRAMES),
    interp_spline: z.enum(['Linear', 'Quadratic', 'Cubic']),
    midas_weight: unitInterval,
    near_plane: numberBetween(0, MAX_SCALE),
    far_plane: numberBetween(0, MAX_SCALE),
    fov: numberBetween(1, 179),
    padding_mode: z.enum(['border', 'reflection', 'zeros']),
    sampling_mode: z.enum(['bicubic', 'bilinear', 'nearest']),
    turbo_steps: integerBetween(1, 100),
    turbo_preroll: integerBetween(0, 1000),
    vr_eye_angle: numberBetween(-180, 180),
    vr_ipd: numberBetween(0, 1000),
    extract_nth_frame: integerBetween(1, 1000),
    flow_blend: unitInterval,
    output_blend: unitInterval,
    frames_skip_steps: z.string().regex(/^\d{1,3}%$/),
    intermediate_saves: integerBetween(0, 1000),
    blend_mode: z.enum(['optical flow', 'linear']),
    fps: integerBetween(1, 120),
  })
  .partial();
