import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Job } from 'bullmq';
import { RUNPOD_JOB_TTL_MS, submitOrResumeRunpodJob } from './runpod-job.service.js';

vi.mock('p-retry', async (importOriginal) => {
  const original = await importOriginal<typeof import('p-retry')>();
  const withoutWaiting: typeof original.default = (input, options) =>
    original.default(input, { ...options, minTimeout: 0, maxTimeout: 0 });
  return { ...original, default: withoutWaiting };
});

const makeJob = (data: Record<string, unknown> = {}) =>
  ({ id: 'job-1', data, log: vi.fn(), updateData: vi.fn() }) as unknown as Job;
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

const endpoint = { run: vi.fn(), status: vi.fn() };

beforeEach(() => {
  vi.resetAllMocks();
  endpoint.run.mockResolvedValue({ id: 'new' });
});

describe('submitOrResumeRunpodJob', () => {
  // fbd49c5: RunPod dropped jobs that waited longer than its default time to live.
  test('submits with a 3-day time to live and stores the id on the job', async () => {
    const job = makeJob({ dream_uuid: 'd' });
    expect(await submitOrResumeRunpodJob(job, endpoint, { input: { a: 1 } }, 30000)).toBe('new');

    expect(RUNPOD_JOB_TTL_MS).toBe(3 * 24 * 60 * 60 * 1000);
    expect(endpoint.run).toHaveBeenCalledExactlyOnceWith(
      { input: { a: 1 }, policy: { ttl: RUNPOD_JOB_TTL_MS } },
      30000
    );
    expect(job.updateData).toHaveBeenCalledExactlyOnceWith({ dream_uuid: 'd', runpod_id: 'new' });
  });

  // 5bf1548: a worker restart used to submit, and pay for, the same render again.
  test.each(['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED', undefined])('resumes a job that is %s', async (status) => {
    endpoint.status.mockResolvedValue({ status });
    const payload = vi.fn();
    expect(await submitOrResumeRunpodJob(makeJob({ runpod_id: 'old' }), endpoint, payload)).toBe('old');
    expect(endpoint.run).not.toHaveBeenCalled();
    expect(payload).not.toHaveBeenCalled();
  });

  test.each(['FAILED', 'CANCELLED', 'TIMED_OUT'])('submits again after %s', async (status) => {
    endpoint.status.mockResolvedValue({ status });
    const payload = async () => ({ input: 1 });
    expect(await submitOrResumeRunpodJob(makeJob({ runpod_id: 'old' }), endpoint, payload)).toBe('new');
  });

  test.each([400, 404])('submits again when RunPod answers %s for the old job', async (status) => {
    endpoint.status.mockRejectedValue(httpError(status));
    expect(await submitOrResumeRunpodJob(makeJob({ runpod_id: 'old' }), endpoint, { input: 1 })).toBe('new');
    expect(endpoint.status).toHaveBeenCalledTimes(1);
  });

  test('retries a passing error before deciding', async () => {
    endpoint.status.mockRejectedValueOnce(httpError(503)).mockResolvedValue({ status: 'IN_PROGRESS' });
    expect(await submitOrResumeRunpodJob(makeJob({ runpod_id: 'old' }), endpoint, { input: 1 })).toBe('old');
  });

  test.each([
    [503, 5],
    [429, 5],
    [401, 1],
  ])('does not risk a second render while RunPod answers %s', async (status, lookups) => {
    endpoint.status.mockRejectedValue(httpError(status));
    await expect(submitOrResumeRunpodJob(makeJob({ runpod_id: 'old' }), endpoint, { input: 1 })).rejects.toThrow(
      'Could not check RunPod job old'
    );
    expect(endpoint.status).toHaveBeenCalledTimes(lookups);
    expect(endpoint.run).not.toHaveBeenCalled();
  });
});
