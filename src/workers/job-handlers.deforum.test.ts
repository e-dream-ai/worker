import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Job } from 'bullmq';

const { getDreamInfo, submit, run, handleStatus, uploadGeneratedVideo, blankFrameUrl } = vi.hoisted(() => ({
  getDreamInfo: vi.fn(),
  submit: vi.fn(),
  run: vi.fn(),
  handleStatus: vi.fn(),
  uploadGeneratedVideo: vi.fn(),
  blankFrameUrl: vi.fn(),
}));

vi.mock('../shared/env.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../shared/env.js')>();
  return {
    ...original,
    default: { ...original.default, INPUT_MEDIA_ALLOWED_HOSTS: new Set(['media.infinidream.ai']) },
  };
});
vi.mock('../services/video-service.client.js', () => ({
  VideoServiceClient: class {
    getDreamInfo = getDreamInfo;
    uploadGeneratedVideo = uploadGeneratedVideo;
  },
}));
vi.mock('../services/status-handler.service.js', () => ({
  StatusHandlerService: class {
    handleStatus = handleStatus;
  },
}));
vi.mock('../services/runpod-job.service.js', () => ({ submitOrResumeRunpodJob: submit }));
vi.mock('../services/deforum-blank-frame.service.js', () => ({ deforumBlankFrameUrl: blankFrameUrl }));

const { handleDeforumVideoJob } = await import('./job-handlers.js');

const SOURCE_UUID = '0b6f3c2e-8d1a-4c5b-9e7f-1a2b3c4d5e6f';

const makeJob = (data: Record<string, unknown>) =>
  ({ id: 'job-1', data, log: vi.fn(), updateData: vi.fn() }) as unknown as Job;

const sentSettings = () => run.mock.calls[0][0].input.settings;

beforeEach(() => {
  vi.clearAllMocks();
  submit.mockImplementation(async (_job: unknown, _endpoint: unknown, payload: () => Promise<unknown>) => {
    run(await payload());
    return 'runpod-1';
  });
  blankFrameUrl.mockImplementation(
    async ({ width, height }: { width: number; height: number }) => `https://r2/blank-${width}x${height}.png?sig=1`
  );
  handleStatus.mockResolvedValue({ r2_url: 'https://r2/out.mp4', render_duration: 12 });
  getDreamInfo.mockResolvedValue({
    uuid: SOURCE_UUID,
    user: { uuid: 'user-1' },
    mediaType: 'video',
    video: 'media.infinidream.ai/user-1/source_processed.mp4',
    original_video: 'media.infinidream.ai/user-1/source.mov?sig=abc',
    processedMediaWidth: 1920,
    processedMediaHeight: 1080,
    processedVideoFrames: 240,
    processedVideoFPS: '24',
  });
});

describe('handleDeforumVideoJob video input', () => {
  test('renders over the original upload of the source dream', async () => {
    await handleDeforumVideoJob(
      makeJob({ dream_uuid: 'out-dream', source_dream_uuid: SOURCE_UUID, prompts: { 0: 'oil paint' } })
    );

    expect(getDreamInfo).toHaveBeenCalledWith(SOURCE_UUID);
    expect(sentSettings()).toMatchObject({
      animation_mode: 'Video Input',
      video_init_path: 'https://media.infinidream.ai/user-1/source.mov?sig=abc#.mov',
      hybrid_generate_inputframes: true,
      hybrid_composite: 'Normal',
      hybrid_comp_alpha_schedule: '0:(1)',
      hybrid_use_first_frame_as_init_image: false,
      use_init: true,
      init_image: 'https://r2/blank-1344x768.png?sig=1',
      width: 1344,
      height: 768,
      fps: 24,
      max_frames: 240,
      prompts: { 0: 'oil paint' },
      batch_name: 'job-1',
    });
    expect(sentSettings()).not.toHaveProperty('source_dream_uuid');
    expect(uploadGeneratedVideo).toHaveBeenCalledWith('out-dream', 'https://r2/out.mp4', 12, expect.anything());
  });

  test('takes an https URL on an allowed host as the source', async () => {
    const url = 'https://media.infinidream.ai/clips/a.mp4';
    await handleDeforumVideoJob(makeJob({ source_dream_uuid: url }));
    expect(getDreamInfo).not.toHaveBeenCalled();
    expect(sentSettings()).toMatchObject({ animation_mode: 'Video Input', video_init_path: url });
    expect(sentSettings().init_image).toBe('https://r2/blank-768x768.png?sig=1');
  });

  test("the init image matches the user's size", async () => {
    await handleDeforumVideoJob(makeJob({ source_dream_uuid: SOURCE_UUID, width: 512, height: 896 }));
    expect(blankFrameUrl).toHaveBeenCalledWith({ width: 512, height: 896 });
    expect(sentSettings()).toMatchObject({ width: 512, height: 896, use_init: true });
  });

  test.each([
    ['a URL on another host', 'https://example.com/a.mp4'],
    ['a number', 42],
  ])('refuses %s before any GPU time', async (_, source) => {
    await expect(handleDeforumVideoJob(makeJob({ source_dream_uuid: source }))).rejects.toThrow(/dream UUID/);
    expect(run).not.toHaveBeenCalled();
  });

  test('refuses an image dream as the source', async () => {
    getDreamInfo.mockResolvedValue({ uuid: SOURCE_UUID, user: { uuid: 'u' }, mediaType: 'image', video: 'x.webp' });
    await expect(handleDeforumVideoJob(makeJob({ source_dream_uuid: SOURCE_UUID }))).rejects.toThrow(
      /not a video dream/
    );
    expect(run).not.toHaveBeenCalled();
  });

  test('refuses a dream that has no video yet', async () => {
    getDreamInfo.mockResolvedValue({ uuid: SOURCE_UUID, user: { uuid: 'u' }, mediaType: 'video' });
    await expect(handleDeforumVideoJob(makeJob({ source_dream_uuid: SOURCE_UUID }))).rejects.toThrow(/no video yet/);
  });

  test('without a source the render is unchanged', async () => {
    await handleDeforumVideoJob(makeJob({ animation_mode: '3D', max_frames: 60, prompts: { 0: 'a forest' } }));
    expect(getDreamInfo).not.toHaveBeenCalled();
    expect(blankFrameUrl).not.toHaveBeenCalled();
    expect(sentSettings()).toEqual({
      animation_mode: '3D',
      max_frames: 60,
      prompts: { 0: 'a forest' },
      batch_name: 'job-1',
    });
  });

  test('a source render takes optical-flow hybrid motion', async () => {
    await handleDeforumVideoJob(
      makeJob({
        source_dream_uuid: SOURCE_UUID,
        animation_mode: '2D',
        hybrid_motion: 'Optical Flow',
        hybrid_flow_method: 'RAFT',
        prompts: { 0: 'oil paint' },
      })
    );
    expect(sentSettings()).toMatchObject({
      animation_mode: '2D',
      hybrid_motion: 'Optical Flow',
      hybrid_flow_method: 'RAFT',
    });
  });

  test('without a source, hybrid motion is dropped', async () => {
    await handleDeforumVideoJob(makeJob({ hybrid_motion: 'Optical Flow', prompts: { 0: 'a forest' } }));
    expect(sentSettings()).not.toHaveProperty('hybrid_motion');
  });
});
