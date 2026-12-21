import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Job } from 'bullmq';

const mocks = vi.hoisted(() => ({
  submit: vi.fn(),
  poll: vi.fn(),
  submitImage: vi.fn(),
  pollImage: vi.fn(),
  cancel: vi.fn(),
  resolveProviderKey: vi.fn(),
  processImageForEndpoint: vi.fn(),
  processImageForModel: vi.fn(),
  uploadGeneratedVideo: vi.fn(),
  uploadGeneratedImage: vi.fn(),
  getJob: vi.fn(),
}));

vi.mock('../shared/redis.js', () => ({ default: {} }));
vi.mock('bullmq', () => ({
  Queue: class {
    getJob = mocks.getJob;
    close = async () => {};
  },
}));
vi.mock('../providers/index.js', () => ({
  getProvider: () => ({ submit: mocks.submit, poll: mocks.poll, cancel: mocks.cancel }),
  getImageProvider: () => ({ submitImage: mocks.submitImage, pollImage: mocks.pollImage, cancel: mocks.cancel }),
}));
vi.mock('../providers/key-resolver.js', () => ({ resolveProviderKey: mocks.resolveProviderKey }));
vi.mock('./job-handlers.js', () => ({
  processImageForEndpoint: mocks.processImageForEndpoint,
  processImageForModel: mocks.processImageForModel,
}));
vi.mock('../services/video-service.client.js', () => ({
  VideoServiceClient: class {
    uploadGeneratedVideo = mocks.uploadGeneratedVideo;
    uploadGeneratedImage = mocks.uploadGeneratedImage;
  },
}));

const { handleFalImageJob, handleFalVideoJob } = await import('./fal-handlers.js');

const KLING = 'fal-ai/kling-video/v3/pro/image-to-video';
const VIDEO = { infinidream_algorithm: 'kling-i2v', prompt: 'a', source_dream_uuid: 'start' };
const IMAGE = { infinidream_algorithm: 'krea-2-turbo', prompt: 'a' };
const RUN = { run_id: 'run-7', run_started_at: 5, user_id: 3 };

const makeJob = (data: Record<string, unknown>) =>
  ({
    id: 'job-1',
    queueName: 'kling',
    timestamp: 1000,
    data,
    log: vi.fn(),
    updateData: vi.fn(),
    updateProgress: vi.fn(),
    getState: vi.fn().mockResolvedValue('active'),
  }) as unknown as Job;

const cancelInQueue = (job: Job) => {
  vi.mocked(job.getState).mockResolvedValue('failed');
  mocks.getJob.mockResolvedValue({ data: { ...job.data, cancelled_by_user: true } });
};
const logged = (job: Job) => vi.mocked(job.log).mock.calls.map(([line]) => line);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.resolveProviderKey.mockResolvedValue('key-1');
  mocks.processImageForModel.mockImplementation(async (image: string) => ({
    url: `https://media/${image}.jpg`,
    target: { width: 1920, height: 1080 },
  }));
  mocks.processImageForEndpoint.mockImplementation(async (image: string) => `https://media/${image}.webp`);
  mocks.submit.mockResolvedValue({ requestId: 'req-1' });
  mocks.submitImage.mockResolvedValue({ requestId: 'req-1' });
  mocks.poll.mockResolvedValue({
    status: 'COMPLETED',
    completed: true,
    videoUrl: 'https://fal/out.mp4',
    renderDurationMs: 900,
  });
  mocks.pollImage.mockResolvedValue({
    status: 'COMPLETED',
    completed: true,
    imageUrls: ['https://fal/out.png'],
    renderDurationMs: 900,
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('handleFalVideoJob', () => {
  test('submits both images, waits, and saves the video to the dream', async () => {
    const job = makeJob({ ...VIDEO, ...RUN, end_source_uuid: 'end', negative_prompt: 'blur', dream_uuid: 'dream' });
    const result = await handleFalVideoJob(job);

    expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
      KLING,
      {
        prompt: 'a',
        startImageUrl: 'https://media/start.jpg',
        endImageUrl: 'https://media/end.jpg',
        durationSec: 5,
        negativePrompt: 'blur',
        cfgScale: undefined,
      },
      'key-1'
    );
    expect(mocks.poll).toHaveBeenCalledWith(KLING, 'req-1', 'key-1');
    expect(mocks.uploadGeneratedVideo).toHaveBeenCalledExactlyOnceWith('dream', 'https://fal/out.mp4', 900, RUN);
    expect(result).toEqual({ status: 'COMPLETED', video_url: 'https://fal/out.mp4', render_duration: 900 });
  });

  test.each([{}, { dream_uuid: 'dream', auto_upload: false }])('uploads nothing with %j', async (data) => {
    await handleFalVideoJob(makeJob({ ...VIDEO, ...data }));
    expect(mocks.uploadGeneratedVideo).not.toHaveBeenCalled();
  });

  test.each([
    ['no prompt', { prompt: '' }, 'prompt is required'],
    ['no start image', { source_dream_uuid: undefined }, 'source_dream_uuid is required'],
    ['an image model', { infinidream_algorithm: 'krea-2-turbo' }, 'is not a video model'],
    ['an unknown model', { infinidream_algorithm: 'nope' }, 'Unknown model "nope"'],
    ['too short a clip', { duration: 2 }, 'duration 2s is invalid for kling-i2v (allowed: 3-15s)'],
    ['too long a clip', { duration: 16 }, 'duration 16s is invalid'],
    [
      'a length the model does not offer',
      { infinidream_algorithm: 'kling-25-i2v', duration: 7 },
      'duration 7s is invalid for kling-25-i2v (allowed: 5, 10s)',
    ],
  ])('refuses %s before paying for a render', async (_name, data, message) => {
    await expect(handleFalVideoJob(makeJob({ ...VIDEO, ...data }))).rejects.toThrow(message);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  // d50fb55: mismatched ends made the cut between clips pop (frontend#733).
  test('refuses start and end images of different shapes', async () => {
    mocks.processImageForModel
      .mockResolvedValueOnce({ url: 's', target: { width: 1920, height: 1080 } })
      .mockResolvedValueOnce({ url: 'e', target: { width: 1080, height: 1080 } });
    await expect(handleFalVideoJob(makeJob({ ...VIDEO, end_source_uuid: 'end' }))).rejects.toThrow(
      '1920x1080 vs 1080x1080'
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  // 00d81d7
  test.each([
    [0.4, 0.4],
    [7, 1],
    [-1, 0],
    ['0.4', undefined],
    [Number.NaN, undefined],
  ])('cfg_scale %s is sent as %s', async (cfg_scale, cfgScale) => {
    await handleFalVideoJob(makeJob({ ...VIDEO, cfg_scale }));
    expect(mocks.submit.mock.calls[0][1].cfgScale).toBe(cfgScale);
  });

  test('polls every 5 seconds until done, reporting progress for the run', async () => {
    mocks.poll
      .mockResolvedValueOnce({ status: 'IN_QUEUE', completed: false })
      .mockResolvedValueOnce({ status: 'IN_PROGRESS', completed: false });
    const job = makeJob({ ...VIDEO, ...RUN, dream_uuid: 'dream' });

    const done = handleFalVideoJob(job);
    await vi.advanceTimersByTimeAsync(4999);
    expect(mocks.poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5001);
    await done;

    expect(vi.mocked(job.updateProgress).mock.calls.map(([progress]) => progress)).toEqual(
      ['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED'].map((status) => ({
        status,
        completed: status === 'COMPLETED',
        dream_uuid: 'dream',
        ...RUN,
      }))
    );
  });

  test('a finished request without a video fails the job', async () => {
    mocks.poll.mockResolvedValue({ status: 'COMPLETED', completed: true });
    await expect(handleFalVideoJob(makeJob({ ...VIDEO, dream_uuid: 'dream' }))).rejects.toThrow(
      'finished without a video url'
    );
    expect(mocks.uploadGeneratedVideo).not.toHaveBeenCalled();
  });
});

// 591e46e: cancelling a fal job could be lost, and the finished result was still saved.
describe('cancelling a fal job', () => {
  test('cancels the request at fal and stops', async () => {
    const job = makeJob({ ...VIDEO, dream_uuid: 'dream' });
    cancelInQueue(job);

    await expect(handleFalVideoJob(job)).rejects.toThrow('Job was cancelled by user');
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(KLING, 'req-1', 'key-1');
    expect(mocks.poll).not.toHaveBeenCalled();
    expect(mocks.uploadGeneratedVideo).not.toHaveBeenCalled();
  });

  test('still counts as cancelled when fal refuses to cancel', async () => {
    const job = makeJob(VIDEO);
    cancelInQueue(job);
    mocks.cancel.mockRejectedValue(new Error('too late'));
    await expect(handleFalVideoJob(job)).rejects.toThrow('Job was cancelled by user');
  });

  test('a result that finishes as the user cancels is thrown away', async () => {
    const job = makeJob({ ...VIDEO, dream_uuid: 'dream' });
    mocks.poll.mockImplementation(async () => {
      cancelInQueue(job);
      return { status: 'COMPLETED', completed: true, videoUrl: 'https://fal/out.mp4' };
    });
    await expect(handleFalVideoJob(job)).rejects.toThrow('Job was cancelled by user');
    expect(mocks.uploadGeneratedVideo).not.toHaveBeenCalled();
  });

  test('storing the request id keeps a cancel that came in while submitting', async () => {
    const job = makeJob(VIDEO);
    mocks.getJob.mockResolvedValue({ data: { ...VIDEO, cancelled_by_user: true } });
    await handleFalVideoJob(job);
    expect(job.updateData).toHaveBeenCalledExactlyOnceWith({
      ...VIDEO,
      cancelled_by_user: true,
      fal_request_id: 'req-1',
    });
  });

  test('stores the request id even when the job cannot be read again', async () => {
    const job = makeJob(VIDEO);
    mocks.getJob.mockRejectedValue(new Error('redis is down'));
    await handleFalVideoJob(job);
    expect(job.updateData).toHaveBeenCalledWith({ ...VIDEO, fal_request_id: 'req-1' });
  });

  test('a job that failed for another reason is not treated as cancelled', async () => {
    const job = makeJob(VIDEO);
    vi.mocked(job.getState).mockResolvedValue('failed');
    mocks.getJob.mockResolvedValue({ data: VIDEO });
    await expect(handleFalVideoJob(job)).resolves.toMatchObject({ status: 'COMPLETED' });
    expect(mocks.cancel).not.toHaveBeenCalled();
  });
});

describe('fal job logs', () => {
  // ca71e5c
  test('log the submitted input without its image URLs', async () => {
    mocks.submit.mockResolvedValue({
      requestId: 'req-1',
      submittedInput: { prompt: 'a', image_url: 'https://secret/1', image_urls: ['https://secret/2'] },
    });
    const job = makeJob(VIDEO);
    await handleFalVideoJob(job);

    expect(logged(job)[0]).toContain('"prompt":"a","image_url":"[redacted]","image_urls":"[redacted]"');
    expect(logged(job).join('\n')).not.toContain('secret');
  });

  test('copy each fal log line once', async () => {
    const first = { message: 'loading', level: 'INFO', timestamp: 't1' };
    mocks.poll.mockResolvedValueOnce({ status: 'IN_PROGRESS', completed: false, logs: [first] }).mockResolvedValueOnce({
      status: 'COMPLETED',
      completed: true,
      videoUrl: 'v',
      logs: [first, { message: 'done', timestamp: 't2' }],
    });
    const job = makeJob(VIDEO);
    const done = handleFalVideoJob(job);
    await vi.advanceTimersByTimeAsync(5000);
    await done;
    expect(logged(job).filter((line) => /^t\d/.test(line))).toEqual(['t1: fal [INFO]: loading', 't2: fal: done']);
  });
});

describe('handleFalImageJob', () => {
  const sent = () => mocks.submitImage.mock.calls[0][1];

  test('passes the image settings on and saves the image', async () => {
    const job = makeJob({
      ...IMAGE,
      ...RUN,
      dream_uuid: 'dream',
      size: '1280*720',
      seed: 0,
      num_inference_steps: 4,
      enable_prompt_expansion: false,
      style_scale: 2,
      creativity: 'low',
    });
    await handleFalImageJob(job);

    expect(sent()).toEqual({
      prompt: 'a',
      width: 1280,
      height: 720,
      seed: 0,
      numInferenceSteps: 4,
      promptExpansion: false,
      styleScale: 2,
      creativity: 'low',
      numImages: 1,
      imageUrl: undefined,
    });
    expect(mocks.uploadGeneratedImage).toHaveBeenCalledExactlyOnceWith('dream', 'https://fal/out.png', {
      renderDuration: 900,
      run: RUN,
      actualPrompt: undefined,
    });
  });

  test.each([
    ['1280x720', { width: 1280, height: 720 }],
    ['big', {}],
    [undefined, {}],
  ])('size %s is read as %j', async (size, expected) => {
    await handleFalImageJob(makeJob({ ...IMAGE, size }));
    const { width, height } = sent();
    expect({ width, height }).toEqual({ width: undefined, height: undefined, ...expected });
  });

  // 09ddb6d
  test('resolves the source image of an editing model, and requires one', async () => {
    const kontext = { ...IMAGE, infinidream_algorithm: 'flux-kontext-i2i' };
    await handleFalImageJob(makeJob({ ...kontext, source_dream_uuid: 'source' }));
    expect(sent().imageUrl).toBe('https://media/source.webp');

    mocks.submitImage.mockClear();
    await expect(handleFalImageJob(makeJob(kontext))).rejects.toThrow('requires source_dream_uuid');
    expect(mocks.submitImage).not.toHaveBeenCalled();
  });

  // d7689ce
  test.each([
    ['a rewritten', 'a rewritten'],
    ['a', undefined],
    [undefined, undefined],
  ])('when fal reports the prompt %s, saves %s', async (actualPrompt, saved) => {
    mocks.pollImage.mockResolvedValue({ status: 'COMPLETED', completed: true, imageUrls: ['i'], actualPrompt });
    await handleFalImageJob(makeJob({ ...IMAGE, prompt: ' a ', dream_uuid: 'dream' }));
    expect(mocks.uploadGeneratedImage.mock.calls[0][2].actualPrompt).toBe(saved);
  });

  test('refuses a video model, and a result without an image', async () => {
    await expect(handleFalImageJob(makeJob({ ...IMAGE, infinidream_algorithm: 'kling-i2v' }))).rejects.toThrow(
      'is not an image model'
    );
    mocks.pollImage.mockResolvedValue({ status: 'COMPLETED', completed: true, imageUrls: [] });
    await expect(handleFalImageJob(makeJob(IMAGE))).rejects.toThrow('finished without an image url');
  });

  test('can be cancelled too', async () => {
    const job = makeJob({ ...IMAGE, dream_uuid: 'dream' });
    cancelInQueue(job);
    await expect(handleFalImageJob(job)).rejects.toThrow('Job was cancelled by user');
    expect(mocks.cancel).toHaveBeenCalledTimes(1);
  });
});
