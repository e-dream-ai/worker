import sharp from 'sharp';
import { presignR2Object, putR2Object } from '../shared/r2.js';
import { RUNPOD_JOB_TTL_MS } from './runpod-job.service.js';

const GREY = { r: 128, g: 128, b: 128 };
const URL_LIFETIME_SECONDS = RUNPOD_JOB_TTL_MS / 1000;

/**
 * A plain grey PNG of `width` x `height` in R2, as a signed URL Deforum can
 * load as its `init_image`. Video Input needs an init only for its size (see
 * deforum-video-input.ts): the first composite replaces its pixels with the
 * source frame. One object per size, rewritten each time (a few hundred bytes).
 */
export async function deforumBlankFrameUrl({ width, height }: { width: number; height: number }): Promise<string> {
  const key = `deforum/blank-frames/${width}x${height}.png`;
  const body = await sharp({ create: { width, height, channels: 3, background: GREY } })
    .png()
    .toBuffer();
  await putR2Object({ key, body, contentType: 'image/png' });
  return presignR2Object(key, URL_LIFETIME_SECONDS);
}
