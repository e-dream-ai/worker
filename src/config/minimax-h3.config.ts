import { z } from 'zod';
import { integerBetween, numberBetween, text } from '../utils/settings-parser.js';

const MIN_KEYFRAMES = 2;
const MAX_KEYFRAMES = 8;
const SIDE_STEP = 32;
const MIN_SIDE = 256;
const MAX_SIDE = 1344;
const MAX_PIXELS = 1344 * 768;
const WINDOW_LENGTHS = [56, 73, 90, 107, 124] as const;
const MAX_PROMPT_LENGTH = 4000;
const MAX_MEDIA_INPUT_LENGTH = 2048;

const side = integerBetween(MIN_SIDE, MAX_SIDE).refine((value) => value % SIDE_STEP === 0);
const prompt = text(MAX_PROMPT_LENGTH).trim();

export const MINIMAX_H3_SETTINGS = z
  .object({
    images: z.array(z.string().min(1).max(MAX_MEDIA_INPUT_LENGTH)).min(MIN_KEYFRAMES).max(MAX_KEYFRAMES),
    prompt: prompt.default(''),
    prompts: z.array(prompt).max(MAX_KEYFRAMES).default([]),
    audio_prompt: prompt.default(''),
    width: side.default(576),
    height: side.default(768),
    length: z.literal(WINDOW_LENGTHS).default(56),
    loop: z.boolean().default(true),
    seed: integerBetween(-1, Number.MAX_SAFE_INTEGER).default(-1),
    turbo: z.boolean().default(true),
    realism: z.boolean().default(true),
    motion_strength: numberBetween(0, 2).default(0.78),
  })
  .refine(({ width, height }) => width * height <= MAX_PIXELS, { path: ['width'] })
  .refine(({ prompt, prompts }) => prompt === '' || prompts.length === 0, { path: ['prompts'] })
  .refine(({ images, loop, prompts }) => prompts.length === 0 || prompts.length === transitionCount(images, loop), {
    path: ['prompts'],
  });

export type MinimaxH3Settings = z.output<typeof MINIMAX_H3_SETTINGS>;

function transitionCount(images: readonly string[], loop: boolean): number {
  return loop ? images.length : images.length - 1;
}
