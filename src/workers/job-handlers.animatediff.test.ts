import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Job } from 'bullmq';

const { getDreamInfo, submit, run, handleStatus } = vi.hoisted(() => ({
  getDreamInfo: vi.fn(),
  submit: vi.fn(),
  run: vi.fn(),
  handleStatus: vi.fn(),
}));

vi.mock('../services/video-service.client.js', () => ({
  VideoServiceClient: class {
    getDreamInfo = getDreamInfo;
    uploadGeneratedVideo = vi.fn();
  },
}));
vi.mock('../services/status-handler.service.js', () => ({
  StatusHandlerService: class {
    handleStatus = handleStatus;
  },
}));
vi.mock('../services/runpod-job.service.js', () => ({ submitOrResumeRunpodJob: submit }));
vi.mock('../services/deforum-blank-frame.service.js', () => ({ deforumBlankFrameUrl: vi.fn() }));

const { handleVideoJob } = await import('./job-handlers.js');

const SOURCE_UUID = '0b6f3c2e-8d1a-4c5b-9e7f-1a2b3c4d5e6f';

const makeJob = (data: Record<string, unknown>) =>
  ({ id: 'job-1', data, log: vi.fn(), updateData: vi.fn() }) as unknown as Job;

type Node = { inputs: Record<string, unknown>; class_type: string };
const sentWorkflow = (): Record<string, Node> => run.mock.calls[0][0].input.workflow;

beforeEach(() => {
  vi.clearAllMocks();
  submit.mockImplementation(async (_job: unknown, _endpoint: unknown, payload: unknown) => {
    run(typeof payload === 'function' ? await payload() : payload);
    return 'runpod-1';
  });
  handleStatus.mockResolvedValue({ r2_url: 'https://r2/out.mp4', render_duration: 12 });
  getDreamInfo.mockResolvedValue({
    uuid: SOURCE_UUID,
    mediaType: 'video',
    video: 'media.infinidream.ai/user-1/source_processed.mp4',
    original_video: 'media.infinidream.ai/user-1/source.mov?sig=abc',
    processedMediaWidth: 1920,
    processedMediaHeight: 1080,
    processedVideoFrames: 240,
    processedVideoFPS: '24',
  });
});

describe('handleVideoJob (AnimateDiff)', () => {
  test('without a source it samples from noise', async () => {
    await handleVideoJob(makeJob({ prompts: { 0: 'a forest' } }));
    const workflow = sentWorkflow();
    expect(getDreamInfo).not.toHaveBeenCalled();
    expect(workflow['7'].inputs).toMatchObject({ denoise: 1, latent_image: ['101', 0] });
    expect(workflow).not.toHaveProperty('110');
  });

  test('a source video starts the sampler from its frames at the render size', async () => {
    await handleVideoJob(
      makeJob({
        source_dream_uuid: SOURCE_UUID,
        prompts: { 0: 'oil paint' },
        width: 768,
        height: 432,
        frame_count: 96,
        denoise: 0.5,
      })
    );
    const workflow = sentWorkflow();
    expect(getDreamInfo).toHaveBeenCalledWith(SOURCE_UUID);
    expect(workflow['110']).toEqual({
      inputs: {
        video: 'https://media.infinidream.ai/user-1/source.mov?sig=abc',
        force_rate: 0,
        force_size: 'Custom',
        custom_width: 768,
        custom_height: 432,
        frame_load_cap: 96,
        skip_first_frames: 0,
        select_every_nth: 1,
      },
      class_type: 'VHS_LoadVideoPath',
    });
    expect(workflow['111']).toEqual({ inputs: { pixels: ['110', 0], vae: ['2', 0] }, class_type: 'VAEEncode' });
    expect(workflow['7'].inputs).toMatchObject({ denoise: 0.5, latent_image: ['111', 0] });
  });

  test('a source render redraws 0.6 of each frame by default', async () => {
    await handleVideoJob(makeJob({ source_dream_uuid: SOURCE_UUID, prompts: { 0: 'oil paint' } }));
    expect(sentWorkflow()['7'].inputs.denoise).toBe(0.6);
  });

  test('refuses an image dream as the source', async () => {
    getDreamInfo.mockResolvedValue({ uuid: SOURCE_UUID, mediaType: 'image' });
    await expect(handleVideoJob(makeJob({ source_dream_uuid: SOURCE_UUID }))).rejects.toThrow(/not a video dream/);
  });
});
