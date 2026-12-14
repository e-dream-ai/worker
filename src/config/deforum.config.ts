import { z } from 'zod';
import { forKeys, integerBetween, numberBetween, text } from '../utils/settings-parser.js';

export const DEFORUM_MAX_FRAMES = 3000;

const MAX_SEED = 4294967295;
export const DEFORUM_MAX_DIMENSION = 2048;
const MAX_PROMPT_LENGTH = 10000;
const MAX_PROMPTS = 500;
const MAX_SCHEDULE_LENGTH = 4000;

const EXPRESSION_NAMES: ReadonlySet<string> = new Set([
  't',
  'f',
  'sec',
  'max_f',
  's',
  'bpm',
  'fps',
  'pi',
  'unique',
  'beat',
  'whole_beat',
  'beat_offset_s',
  'beat_offset_f',
  'progress_until_beat',
  'frames_until_beat',
  'frames_since_beat',
  'second_until_beat',
  'seconds_since_beat',
  'frames_to_go',
  'beats_to_go',
  'seconds_to_go',
  'events_passed',
  'events_to_go',
  'events_total',
  'progress_until_next_event',
  'frames_until_next_event',
  'beats_until_next_event',
  'seconds_until_next_event',
  'frames_since_prev_event',
  'beats_since_prev_event',
  'seconds_since_prev_event',
  'sin',
  'cos',
  'tan',
  'arcsin',
  'arccos',
  'arctan',
  'arctan2',
  'sinh',
  'cosh',
  'tanh',
  'exp',
  'expm1',
  'log',
  'log10',
  'log1p',
  'sqrt',
  'abs',
  'floor',
  'ceil',
  'where',
]);

const EXPRESSION_CHARACTERS = /^[\w\s.,:()+\-*/%<>=!&|~^"']*$/;
const NUMBER_LITERAL = /(?<![\w.])(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/g;
const NAME = /[A-Za-z_]\w*/g;

function isSafeExpression(expression: string): boolean {
  if (!EXPRESSION_CHARACTERS.test(expression)) {
    return false;
  }
  const names = expression.replace(NUMBER_LITERAL, ' ').match(NAME) ?? [];
  return names.every((name) => EXPRESSION_NAMES.has(name));
}

const schedule = z.string().max(MAX_SCHEDULE_LENGTH).refine(isSafeExpression);

const hasSafeBacktickSpans = (prompt: string): boolean => {
  const parts = prompt.split('`');
  return parts.length % 2 === 1 && parts.filter((_, index) => index % 2 === 1).every(isSafeExpression);
};

const promptText = text(MAX_PROMPT_LENGTH).refine(hasSafeBacktickSpans);
const prompts = z
  .record(z.string().regex(/^\d{1,6}$/), promptText)
  .refine((entries) => Object.keys(entries).length <= MAX_PROMPTS);

const modelOptionName = z
  .string()
  .max(64)
  .regex(/^[\w+ .-]+$/);
const opticalFlow = z.enum(['None', 'RAFT', 'DIS Medium', 'DIS Fine', 'Farneback']);

const SCHEDULE_KEYS = [
  'angle',
  'zoom',
  'translation_x',
  'translation_y',
  'translation_z',
  'transform_center_x',
  'transform_center_y',
  'rotation_3d_x',
  'rotation_3d_y',
  'rotation_3d_z',
  'perspective_flip_theta',
  'perspective_flip_phi',
  'perspective_flip_gamma',
  'perspective_flip_fv',
  'noise_schedule',
  'strength_schedule',
  'contrast_schedule',
  'cfg_scale_schedule',
  'steps_schedule',
  'fov_schedule',
  'aspect_ratio_schedule',
  'near_schedule',
  'far_schedule',
  'seed_schedule',
  'subseed_schedule',
  'subseed_strength_schedule',
  'clipskip_schedule',
  'noise_multiplier_schedule',
  'ddim_eta_schedule',
  'ancestral_eta_schedule',
  'amount_schedule',
  'kernel_schedule',
  'sigma_schedule',
  'threshold_schedule',
  'cadence_flow_factor_schedule',
  'redo_flow_factor_schedule',
  'hybrid_comp_alpha_schedule',
] as const;

const BOOLEAN_KEYS = [
  'enable_perspective_flip',
  'enable_steps_scheduling',
  'aspect_ratio_use_old_formula',
  'enable_subseed_scheduling',
  'enable_clipskip_scheduling',
  'enable_noise_multiplier_scheduling',
  'enable_ddim_eta_scheduling',
  'enable_ancestral_eta_scheduling',
  'color_force_grayscale',
  'use_depth_warping',
  'frame_interpolation_slow_mo_enabled',
] as const;

export const DEFORUM_SETTINGS = z
  .object({
    ...forKeys(SCHEDULE_KEYS, schedule),
    ...forKeys(BOOLEAN_KEYS, z.boolean()),
    prompts,
    width: integerBetween(64, DEFORUM_MAX_DIMENSION),
    height: integerBetween(64, DEFORUM_MAX_DIMENSION),
    seed: integerBetween(-1, MAX_SEED),
    steps: integerBetween(1, 200),
    max_frames: integerBetween(1, DEFORUM_MAX_FRAMES),
    fps: integerBetween(1, 240),
    strength: numberBetween(0, 1),
    sampler_name: modelOptionName,
    scheduler: modelOptionName,
    animation_prompts_positive: promptText,
    animation_prompts_negative: promptText,
    animation_mode: z.enum(['2D', '3D', 'Interpolation']),
    border: z.enum(['replicate', 'wrap']),
    seed_behavior: z.enum(['iter', 'fixed', 'random', 'ladder', 'alternate', 'schedule']),
    seed_iter_N: integerBetween(1, 1000),
    seed_resize_from_w: integerBetween(0, DEFORUM_MAX_DIMENSION),
    seed_resize_from_h: integerBetween(0, DEFORUM_MAX_DIMENSION),
    color_coherence: z.enum(['None', 'HSV', 'LAB', 'RGB']),
    diffusion_cadence: integerBetween(1, 50),
    diffusion_redo: integerBetween(0, 50),
    optical_flow_cadence: opticalFlow,
    optical_flow_redo_generation: opticalFlow,
    noise_type: z.enum(['uniform', 'perlin']),
    perlin_w: numberBetween(0.1, 16),
    perlin_h: numberBetween(0.1, 16),
    perlin_octaves: integerBetween(1, 7),
    perlin_persistence: numberBetween(0, 1),
    depth_algorithm: z.enum(['Midas+AdaBins (old)', 'Zoe+AdaBins (old)', 'Midas-3-Hybrid', 'AdaBins', 'Zoe', 'Leres']),
    midas_weight: numberBetween(-1, 1),
    padding_mode: z.enum(['border', 'reflection', 'zeros']),
    sampling_mode: z.enum(['bicubic', 'bilinear', 'nearest']),
    frame_interpolation_engine: z.enum(['None', 'FILM', 'RIFE v4.6']),
    frame_interpolation_x_amount: integerBetween(2, 10),
    frame_interpolation_slow_mo_amount: integerBetween(2, 10),
  })
  .partial();

/**
 * A render over a source video also takes Deforum's hybrid motion, which warps
 * the previous frame along the source's optical flow. Without a source there
 * is no flow to follow.
 */
export const DEFORUM_VIDEO_SETTINGS = DEFORUM_SETTINGS.extend({
  hybrid_motion: z.enum(['None', 'Optical Flow']),
  hybrid_flow_method: z.enum(['RAFT', 'DIS Medium', 'DIS Fine', 'Farneback']),
  hybrid_flow_factor_schedule: schedule,
}).partial();
