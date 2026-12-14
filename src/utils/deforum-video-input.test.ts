import { describe, expect, test } from 'vitest';
import { DEFORUM_MAX_FRAMES } from '../config/deforum.config.js';
import {
  DEFORUM_VIDEO_MAX_PIXELS,
  DEFORUM_VIDEO_MIN_PIXELS,
  deforumFrameSize,
  deforumVideoInputSettings,
  deforumVideoSource,
  fitDeforumSize,
  pickDeforumVideoUrl,
  withTypeAtEnd,
} from './deforum-video-input.js';

const ORIGINAL = 'https://media.infinidream.ai/user/dream/dream.mov';
const PROCESSED = 'https://media.infinidream.ai/user/dream/dream_processed.mp4';

describe('pickDeforumVideoUrl', () => {
  test.each(['mov', 'MP4', 'webm', 'avi', 'm4v'])('takes the original upload when it is .%s', (extension) => {
    const original = `https://media.infinidream.ai/user/dream/dream.${extension}`;
    expect(pickDeforumVideoUrl(original, PROCESSED)).toBe(original);
  });

  test.each(['mkv', 'wmv', 'flv', 'hevc'])(
    'falls back to the processed mp4 for .%s, which Deforum cannot read',
    (ext) => {
      expect(pickDeforumVideoUrl(`https://media.infinidream.ai/user/dream/dream.${ext}`, PROCESSED)).toBe(PROCESSED);
    }
  );

  test('falls back when there is no original, and gives up when there is nothing', () => {
    expect(pickDeforumVideoUrl(null, PROCESSED)).toBe(PROCESSED);
    expect(pickDeforumVideoUrl(undefined, undefined)).toBeUndefined();
  });
});

describe('withTypeAtEnd', () => {
  test('ends a signed URL with its type, keeping the signature', () => {
    expect(withTypeAtEnd('https://media.infinidream.ai/u/d/d_processed.mp4?sig=abc123')).toBe(
      'https://media.infinidream.ai/u/d/d_processed.mp4?sig=abc123#.mp4'
    );
  });

  test('replaces an earlier fragment', () => {
    expect(withTypeAtEnd('https://media.infinidream.ai/u/d/d.mov?sig=1#t=3')).toBe(
      'https://media.infinidream.ai/u/d/d.mov?sig=1#.mov'
    );
  });

  test.each(['https://media.infinidream.ai/u/d/d.mp4', 'https://media.infinidream.ai/u/d/d.mkv?sig=1', 'not a url'])(
    'leaves %s alone',
    (url) => {
      expect(withTypeAtEnd(url)).toBe(url);
    }
  );
});

describe('fitDeforumSize', () => {
  test.each([
    [1920, 1080, 1344, 768],
    [3840, 2160, 1344, 768],
    [1080, 1920, 768, 1344],
    [1024, 1024, 1024, 1024],
    [800, 600, 832, 576],
    [640, 360, 704, 384],
    [320, 180, 704, 384],
    [100, 40, 832, 320],
  ])('%ix%i renders at %ix%i', (width, height, outWidth, outHeight) => {
    const size = fitDeforumSize(width, height);
    expect(size).toEqual({ width: outWidth, height: outHeight });
    expect(size.width * size.height).toBeLessThanOrEqual(DEFORUM_VIDEO_MAX_PIXELS);
    expect(size.width * size.height).toBeGreaterThanOrEqual(DEFORUM_VIDEO_MIN_PIXELS);
  });

  test('keeps the aspect within one 64 px step', () => {
    for (const [width, height] of [
      [1920, 1080],
      [1280, 720],
      [720, 1280],
      [1440, 1080],
      [2048, 1152],
    ]) {
      const size = fitDeforumSize(width, height);
      expect(Math.abs(size.width / size.height - width / height)).toBeLessThan(0.1);
    }
  });
});

describe('deforumVideoInputSettings', () => {
  const source = { url: ORIGINAL, width: 1920, height: 1080, frames: 240, fps: 29.97 };

  test('turns on Video Input with frame extraction and the source blend', () => {
    expect(deforumVideoInputSettings(source, { prompts: { 0: 'oil paint' } })).toEqual({
      prompts: { 0: 'oil paint' },
      width: 1344,
      height: 768,
      fps: 30,
      max_frames: 240,
      hybrid_use_full_video: true,
      extract_to_frame: DEFORUM_MAX_FRAMES - 1,
      animation_mode: 'Video Input',
      video_init_path: ORIGINAL,
      hybrid_generate_inputframes: true,
      overwrite_extracted_frames: true,
      extract_nth_frame: 1,
      extract_from_frame: 0,
      hybrid_composite: 'Normal',
      hybrid_comp_alpha_schedule: '0:(1)',
      hybrid_comp_mask_type: 'None',
      hybrid_motion: 'None',
      hybrid_use_init_image: false,
      hybrid_use_first_frame_as_init_image: false,
      color_coherence: 'None',
    });
  });

  test('reads numbers the API sends as strings', () => {
    const settings = deforumVideoInputSettings(deforumVideoSource({ ...source, fps: '23.976', frames: '96' }), {});
    expect(settings).toMatchObject({ fps: 24, max_frames: 96 });
  });

  test("keeps the user's blend schedule", () => {
    const settings = deforumVideoInputSettings(source, { hybrid_comp_alpha_schedule: '0:(0.6)' });
    expect(settings.hybrid_comp_alpha_schedule).toBe('0:(0.6)');
  });

  test("keeps the user's size and fps", () => {
    const settings = deforumVideoInputSettings(source, { width: 512, height: 512, fps: 12 });
    expect(settings).toMatchObject({ width: 512, height: 512, fps: 12 });
  });

  test('a set max_frames renders that many frames at most and extracts no more', () => {
    expect(deforumVideoInputSettings(source, { max_frames: 48 })).toMatchObject({
      max_frames: 48,
      hybrid_use_full_video: false,
      extract_to_frame: 47,
    });
  });

  test('a long source stops at the frame cap', () => {
    const settings = deforumVideoInputSettings({ ...source, frames: 90000 }, {});
    expect(settings).toMatchObject({ max_frames: DEFORUM_MAX_FRAMES, extract_to_frame: DEFORUM_MAX_FRAMES - 1 });
  });

  test('a URL source with nothing known about it leaves size and fps to Deforum', () => {
    const settings = deforumVideoInputSettings({ url: ORIGINAL }, {});
    expect(settings).not.toHaveProperty('width');
    expect(settings).not.toHaveProperty('fps');
    expect(settings.max_frames).toBe(DEFORUM_MAX_FRAMES);
  });

  test('a signed source URL ends with its type', () => {
    const settings = deforumVideoInputSettings({ ...source, url: `${ORIGINAL}?sig=abc` }, {});
    expect(settings.video_init_path).toBe(`${ORIGINAL}?sig=abc#.mov`);
  });

  test("the worker's Video Input keys win over anything the user sent", () => {
    const settings = deforumVideoInputSettings(source, {
      animation_mode: '3D',
      video_init_path: 'https://x/y.mp4',
      color_coherence: 'LAB',
    });
    expect(settings).toMatchObject({
      animation_mode: 'Video Input',
      video_init_path: ORIGINAL,
      color_coherence: 'None',
    });
  });

  test('2D carries the render forward over the source, with a still camera', () => {
    const settings = deforumVideoInputSettings(source, {
      animation_mode: '2D',
      hybrid_motion: 'Optical Flow',
      hybrid_comp_alpha_schedule: '0:(1), 1:(0.5)',
    });
    expect(settings).toMatchObject({
      animation_mode: '2D',
      zoom: '0:(1)',
      hybrid_motion: 'Optical Flow',
      hybrid_composite: 'Normal',
      hybrid_comp_alpha_schedule: '0:(1), 1:(0.5)',
      video_init_path: ORIGINAL,
    });
  });

  test("2D keeps the user's camera", () => {
    expect(deforumVideoInputSettings(source, { animation_mode: '2D', zoom: '0:(1.01)' }).zoom).toBe('0:(1.01)');
  });

  test('Video Input leaves the camera alone', () => {
    expect(deforumVideoInputSettings(source, {})).not.toHaveProperty('zoom');
  });
});

describe('deforumFrameSize', () => {
  test('reads the render size, 768 for a missing side', () => {
    expect(deforumFrameSize({ width: 1344, height: 768 })).toEqual({ width: 1344, height: 768 });
    expect(deforumFrameSize({ width: 512 })).toEqual({ width: 512, height: 768 });
    expect(deforumFrameSize({})).toEqual({ width: 768, height: 768 });
  });
});
