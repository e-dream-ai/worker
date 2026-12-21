import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Job } from 'bullmq';

const mocks = vi.hoisted(() => ({
  getJob: vi.fn(),
  cancelJob: vi.fn(),
  redisSet: vi.fn(),
  uploadVideo: vi.fn(),
  uploadImage: vi.fn(),
}));

vi.mock('../shared/redis.js', () => ({ default: { set: mocks.redisSet } }));
vi.mock('bullmq', () => ({
  Queue: class {
    getJob = mocks.getJob;
    close = async () => {};
  },
}));
vi.mock('./runpod-cancel.service.js', () => ({
  RunpodCancelService: class {
    cancelJob = mocks.cancelJob;
  },
}));
vi.mock('./r2-upload.service.js', () => ({
  R2UploadService: class {
    downloadAndUploadVideo = mocks.uploadVideo;
    downloadAndUploadImage = mocks.uploadImage;
  },
}));

const { StatusHandlerService } = await import('./status-handler.service.js');

const DONE = { status: 'COMPLETED', output: { download_url: 'https://r2/out.mp4' }, executionTime: 12 };
const makeJob = (queueName = 'enhance', data: Record<string, unknown> = {}) =>
  ({
    id: 'job-1',
    queueName,
    timestamp: 1000,
    data: { dream_uuid: 'dream', run_id: 'run', run_started_at: 5, user_id: 3, ...data },
    log: vi.fn(),
    updateProgress: vi.fn(),
    getState: vi.fn().mockResolvedValue('active'),
  }) as unknown as Job;
const notFound = () => Object.assign(new Error('gone'), { response: { status: 404 } });

const endpoint = { status: vi.fn() };
const run = (job: Job) => new StatusHandlerService(0).handleStatus(endpoint, 'runpod-1', job);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  endpoint.status.mockResolvedValue(DONE);
  mocks.uploadVideo.mockResolvedValue('https://r2/copied.mp4');
  mocks.uploadImage.mockResolvedValue('https://r2/copied.png');
});

describe('StatusHandlerService', () => {
  test('polls until the job is done and returns its file and render time', async () => {
    endpoint.status.mockResolvedValueOnce({ status: 'IN_QUEUE' }).mockResolvedValueOnce({ status: 'IN_PROGRESS' });
    expect(await run(makeJob())).toMatchObject({ r2_url: 'https://r2/out.mp4', render_duration: 12 });
    expect(endpoint.status).toHaveBeenCalledTimes(3);
  });

  test.each([
    [{ video_url: 'https://elsewhere/a.mp4' }, 'https://r2/copied.mp4'],
    [{ image_url: 'https://elsewhere/a.png' }, 'https://r2/copied.png'],
  ])('copies %j to R2', async (output, url) => {
    endpoint.status.mockResolvedValue({ status: 'COMPLETED', output });
    expect(await run(makeJob())).toMatchObject({ r2_url: url });
  });

  test('keeps the original URL when the copy to R2 fails', async () => {
    mocks.uploadVideo.mockRejectedValue(new Error('R2 is down'));
    endpoint.status.mockResolvedValue({ status: 'COMPLETED', output: { video_url: 'https://elsewhere/a.mp4' } });
    expect(await run(makeJob())).toMatchObject({ r2_url: 'https://elsewhere/a.mp4' });
  });

  test('fails when the finished job has no file', async () => {
    endpoint.status.mockResolvedValue({ status: 'COMPLETED', output: {} });
    await expect(run(makeJob())).rejects.toThrow('No video or image URL in result');
  });

  // fbd49c5: cancelled, timed-out and deleted RunPod jobs were polled forever.
  test.each(['FAILED', 'CANCELLED', 'TIMED_OUT'])('stops when RunPod reports %s', async (status) => {
    endpoint.status.mockResolvedValue({ status, error: 'out of memory' });
    await expect(run(makeJob())).rejects.toThrow('out of memory');
    expect(endpoint.status).toHaveBeenCalledTimes(1);
  });

  test('gives up after the job is missing 3 times in a row, not before', async () => {
    endpoint.status
      .mockRejectedValueOnce(notFound())
      .mockRejectedValueOnce(notFound())
      .mockResolvedValueOnce({ status: 'IN_PROGRESS' })
      .mockRejectedValue(notFound());
    await expect(run(makeJob())).rejects.toThrow('no longer exists on RunPod');
    expect(endpoint.status).toHaveBeenCalledTimes(6);
  });

  test('keeps polling through passing errors', async () => {
    endpoint.status.mockRejectedValueOnce(new Error('network')).mockRejectedValueOnce(new Error('network'));
    await expect(run(makeJob())).resolves.toMatchObject({ r2_url: 'https://r2/out.mp4' });
  });

  test('reads progress from any of the shapes containers send, and tags it with the run', async () => {
    endpoint.status
      .mockResolvedValueOnce({ status: 'IN_PROGRESS', progress: 10 })
      .mockResolvedValueOnce({ status: 'IN_PROGRESS', output: 20 })
      .mockResolvedValueOnce({ status: 'IN_PROGRESS', output: { progress: 30, countdown_ms: 500 } })
      .mockResolvedValueOnce({ status: 'IN_PROGRESS', progress: { progress: 40, countdown_ms: 400 } });
    const job = makeJob();
    await run(job);

    const sent = vi.mocked(job.updateProgress).mock.calls.map(([progress]) => progress as Record<string, unknown>);
    expect(sent.slice(0, 4).map(({ progress, countdown_ms }) => [progress, countdown_ms])).toEqual([
      [10, undefined],
      [20, undefined],
      [30, 500],
      [40, 400],
    ]);
    expect(sent[0]).toMatchObject({ dream_uuid: 'dream', run_id: 'run', run_started_at: 5, user_id: 3 });
    expect(sent[0]).not.toHaveProperty('stage');
  });

  test('marks ingest progress with its stage', async () => {
    const job = makeJob('videoingest', { type: 'image' });
    await run(job);
    expect(job.updateProgress).toHaveBeenCalledWith(expect.objectContaining({ job_type: 'image', stage: 'ingesting' }));
  });

  test('stores the preview frame for 3 hours and keeps it out of progress and logs', async () => {
    endpoint.status.mockResolvedValueOnce({
      status: 'IN_PROGRESS',
      output: { progress: 5, preview_frame: 'JPEGDATA' },
    });
    const job = makeJob();
    await run(job);

    expect(mocks.redisSet).toHaveBeenCalledExactlyOnceWith('job:preview:dream', 'JPEGDATA', 'EX', 3 * 60 * 60);
    const visible = JSON.stringify([vi.mocked(job.updateProgress).mock.calls, vi.mocked(job.log).mock.calls]);
    expect(visible).not.toContain('JPEGDATA');
  });
});

describe('cancelling a RunPod job', () => {
  const cancel = (job: Job, data: Record<string, unknown> = {}) => {
    vi.mocked(job.getState).mockResolvedValue('failed');
    mocks.getJob.mockResolvedValue({ data: { cancelled_by_user: true, ...data } });
  };

  test('cancels it on RunPod and stops', async () => {
    const job = makeJob();
    cancel(job);
    await expect(run(job)).rejects.toThrow('Job was cancelled by user');
    expect(mocks.cancelJob).toHaveBeenCalledExactlyOnceWith(endpoint, 'runpod-1');
    expect(endpoint.status).not.toHaveBeenCalled();
  });

  test('leaves RunPod alone when told to', async () => {
    const job = makeJob();
    cancel(job, { cancel_runpod: false });
    await expect(run(job)).rejects.toThrow('Job was cancelled by user');
    expect(mocks.cancelJob).not.toHaveBeenCalled();
  });

  // 591e46e: a cancel that arrived during the last poll was missed.
  test('notices a cancel that comes in during the last poll', async () => {
    const job = makeJob();
    endpoint.status.mockImplementation(async () => {
      cancel(job);
      return DONE;
    });
    await expect(run(job)).rejects.toThrow('Job was cancelled by user');
  });

  // 591e46e: the error for a job that failed in the queue was caught, and polling went on.
  test('stops when the job failed in the queue for another reason', async () => {
    const job = makeJob();
    vi.mocked(job.getState).mockResolvedValue('failed');
    mocks.getJob.mockResolvedValue({ data: {}, failedReason: 'job stalled' });
    await expect(run(job)).rejects.toThrow('Job failed in queue: job stalled');
    expect(mocks.cancelJob).not.toHaveBeenCalled();
  });
});
