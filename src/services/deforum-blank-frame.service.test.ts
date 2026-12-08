import { describe, expect, test, vi } from 'vitest';
import sharp from 'sharp';

const { putR2Object, presignR2Object } = vi.hoisted(() => ({
  putR2Object: vi.fn(),
  presignR2Object: vi.fn(async (key: string) => `https://r2.example/${key}?X-Amz-Signature=1`),
}));
vi.mock('../shared/r2.js', () => ({ putR2Object, presignR2Object }));

const { deforumBlankFrameUrl } = await import('./deforum-blank-frame.service.js');

describe('deforumBlankFrameUrl', () => {
  test('stores a PNG of exactly the render size and returns its signed URL', async () => {
    const url = await deforumBlankFrameUrl({ width: 1344, height: 768 });

    expect(url).toBe('https://r2.example/deforum/blank-frames/1344x768.png?X-Amz-Signature=1');
    const { key, body, contentType } = putR2Object.mock.calls[0][0];
    expect(key).toBe('deforum/blank-frames/1344x768.png');
    expect(contentType).toBe('image/png');
    expect(await sharp(body).metadata()).toMatchObject({ format: 'png', width: 1344, height: 768 });
  });
});
