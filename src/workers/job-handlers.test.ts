import { beforeEach, describe, expect, test, vi } from 'vitest';
import { UnrecoverableError, type Job } from 'bullmq';

const mocks = vi.hoisted(() => ({
  getDreamInfo: vi.fn(),
  uploadGeneratedVideo: vi.fn(),
  uploadGeneratedImage: vi.fn(),
  submit: vi.fn(),
  run: vi.fn(),
  handleStatus: vi.fn(),
  fetchBounded: vi.fn(),
  ingestImageLocally: vi.fn(),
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
    getDreamInfo = mocks.getDreamInfo;
    uploadGeneratedVideo = mocks.uploadGeneratedVideo;
    uploadGeneratedImage = mocks.uploadGeneratedImage;
  },
}));
vi.mock('../services/status-handler.service.js', () => ({
  StatusHandlerService: class {
    handleStatus = mocks.handleStatus;
  },
}));
vi.mock('../services/runpod-job.service.js', () => ({ submitOrResumeRunpodJob: mocks.submit }));
vi.mock('../services/deforum-blank-frame.service.js', () => ({ deforumBlankFrameUrl: vi.fn() }));
vi.mock('../utils/bounded-fetch.js', () => ({ fetchBounded: mocks.fetchBounded }));
vi.mock('../services/image-ingest.service.js', async () => {
  const { LOCAL_IMAGE_EXTENSIONS } = await import('../config/image.config.js');
  return {
    canIngestImageLocally: (extension?: string) => !!extension && LOCAL_IMAGE_EXTENSIONS.has(extension),
    ingestImageLocally: mocks.ingestImageLocally,
  };
});

const handlers = await import('./job-handlers.js');
const { endpoints } = await import('../config/runpod.config.js');
const { UnsupportedLocalImageError } = await import('../services/image-normalize.service.js');

const DREAM = '11111111-1111-4111-8111-111111111111';
const SOURCE = '22222222-2222-4222-8222-222222222222';
const END = '33333333-3333-4333-8333-333333333333';
const SIG = 'a'.repeat(64);
const ALLOWED_URL = 'https://media.infinidream.ai/u/frame.png';

const makeJob = (data: Record<string, unknown>) =>
  ({
    id: 'job-1',
    queueName: 'queue',
    timestamp: 1000,
    data,
    log: vi.fn(),
    updateData: vi.fn(),
  }) as unknown as Job;

type Node = { inputs: Record<string, unknown>; class_type: string };
const sentInput = () => mocks.run.mock.calls[0][0].input;
const sentWorkflow = (): Record<string, Node> => sentInput().workflow;

const imageDream = (overrides: Record<string, unknown> = {}) => ({
  uuid: SOURCE,
  mediaType: 'image',
  video: 'media.infinidream.ai/u/source_processed.webp',
  original_video: 'media.infinidream.ai/u/source.png',
  ...overrides,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  mocks.submit.mockImplementation(async (_job: unknown, _endpoint: unknown, payload: unknown) => {
    mocks.run(typeof payload === 'function' ? await payload() : payload);
    return 'runpod-1';
  });
  mocks.handleStatus.mockResolvedValue({ r2_url: 'https://r2/out', render_duration: 12 });
  mocks.getDreamInfo.mockResolvedValue(imageDream());
  mocks.fetchBounded.mockImplementation(async (url: string) => Buffer.from(url));
});

const VIDEO_JOBS = [
  ['handleVideoJob', 'animatediff', { prompts: { 0: 'a' } }],
  ['handleEnhanceVideoJob', 'enhance', { video_uuid: SOURCE }],
  ['handleWanT2VJob', 'wanT2V', { prompt: 'a' }],
  ['handleWanI2VJob', 'wanI2V', { prompt: 'a', image: SOURCE }],
  ['handleWanI2VLoraJob', 'wanI2VLora', { prompt: 'a' }],
  ['handleLtxI2VJob', 'ltxI2V', { prompt: 'a', source_dream_uuid: SOURCE }],
  ['handleNvidiaVsrJob', 'nvidiaVsr', { video_uuid: SOURCE }],
  ['handleDeforumVideoJob', 'deforum', { 0: 'a' }],
  ['handleDiscoDiffusionJob', 'discoDiffusion', { steps: 10 }],
  ['handleMinimaxH3Job', 'minimaxH3', { images: [SOURCE, END] }],
] as const;

const IMAGE_JOBS = [
  ['handleQwenImageJob', 'qwenImage', { prompt: 'a' }],
  ['handleZImageTurboJob', 'zImageTurbo', { prompt: 'a' }],
] as const;

describe('every generation job', () => {
  test.each([...VIDEO_JOBS, ...IMAGE_JOBS])(
    '%s runs on the %s endpoint and waits for that job',
    async (name, endpoint, data) => {
      const job = makeJob(data);
      await handlers[name](job);

      expect(mocks.submit).toHaveBeenCalledTimes(1);
      expect(mocks.submit.mock.calls[0][1]).toBe(endpoints[endpoint]);
      expect(mocks.handleStatus).toHaveBeenCalledWith(endpoints[endpoint], 'runpod-1', job);
    }
  );

  test.each(VIDEO_JOBS)('%s saves the video to the dream, tagged with its run', async (name, _endpoint, data) => {
    await handlers[name](makeJob({ ...data, dream_uuid: DREAM, run_id: 'run-7', run_started_at: 5, user_id: 3 }));

    expect(mocks.uploadGeneratedVideo).toHaveBeenCalledExactlyOnceWith(DREAM, 'https://r2/out', 12, {
      run_id: 'run-7',
      run_started_at: 5,
      user_id: 3,
    });
  });

  test.each(IMAGE_JOBS)('%s saves the image to the dream, tagged with its run', async (name, _endpoint, data) => {
    await handlers[name](makeJob({ ...data, dream_uuid: DREAM, run_id: 'run-7', run_started_at: 5, user_id: 3 }));

    expect(mocks.uploadGeneratedImage).toHaveBeenCalledExactlyOnceWith(DREAM, 'https://r2/out', {
      renderDuration: 12,
      run: { run_id: 'run-7', run_started_at: 5, user_id: 3 },
    });
  });

  test.each([...VIDEO_JOBS, ...IMAGE_JOBS])(
    '%s saves nothing without a dream, with auto_upload off, or without a result',
    async (name, _endpoint, data) => {
      await handlers[name](makeJob(data));
      await handlers[name](makeJob({ ...data, dream_uuid: DREAM, auto_upload: false }));
      mocks.handleStatus.mockResolvedValue({});
      await handlers[name](makeJob({ ...data, dream_uuid: DREAM }));

      expect(mocks.submit).toHaveBeenCalledTimes(3);
      expect(mocks.uploadGeneratedVideo).not.toHaveBeenCalled();
      expect(mocks.uploadGeneratedImage).not.toHaveBeenCalled();
    }
  );

  test.each([
    'handleWanT2VJob',
    'handleWanI2VJob',
    'handleWanI2VLoraJob',
    'handleLtxI2VJob',
    'handleQwenImageJob',
    'handleZImageTurboJob',
  ] as const)('%s refuses a missing prompt before a paid job starts', async (name) => {
    await expect(handlers[name](makeJob({ image: SOURCE, source_dream_uuid: SOURCE }))).rejects.toThrow(
      'prompt is required'
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe('input images', () => {
  const wan = (image: unknown) => handlers.handleWanI2VJob(makeJob({ prompt: 'a', image }));

  test('a dream UUID becomes the URL of its processed image', async () => {
    await wan(SOURCE);
    expect(sentInput().image).toBe('https://media.infinidream.ai/u/source_processed.webp');
  });

  test('falls back to the original when the dream is not processed yet', async () => {
    mocks.getDreamInfo.mockResolvedValue(imageDream({ video: null }));
    await wan(SOURCE);
    expect(sentInput().image).toBe('https://media.infinidream.ai/u/source.png');
  });

  test.each([
    ['a video dream', { mediaType: 'video' }, 'is not an image dream (mediaType: video)'],
    ['a dream with no file', { video: null, original_video: null }, 'does not have an image URL'],
  ])('refuses %s', async (_name, dream, message) => {
    mocks.getDreamInfo.mockResolvedValue(imageDream(dream));
    await expect(wan(SOURCE)).rejects.toThrow(message);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  test('says when the dream does not exist, and when the backend fails', async () => {
    mocks.getDreamInfo.mockRejectedValueOnce(Object.assign(new Error('nope'), { response: { status: 404 } }));
    await expect(wan(SOURCE)).rejects.toThrow(`Dream ${SOURCE} not found`);
    mocks.getDreamInfo.mockRejectedValueOnce(new Error('timeout'));
    await expect(wan(SOURCE)).rejects.toThrow(`Failed to resolve image from dream UUID ${SOURCE}: timeout`);
  });

  // cd9aa07: image inputs used to take any URL, local path or base64 blob.
  test.each([
    'https://evil.example/frame.png',
    'http://media.infinidream.ai/u/frame.png',
    'https://media.infinidream.ai:8443/u/frame.png',
    'https://user:pass@media.infinidream.ai/u/frame.png',
    '/etc/passwd',
    'file:///etc/passwd',
    'data:image/png;base64,AAAA',
  ])('refuses %s, and does not retry the job', async (image) => {
    await expect(wan(image)).rejects.toThrow(UnrecoverableError);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  test('passes a URL on an allowed host through', async () => {
    await wan(ALLOWED_URL);
    expect(sentInput().image).toBe(ALLOWED_URL);
  });

  test('shortens a long refused input in the error', async () => {
    const error = await wan('x'.repeat(5000)).catch((e: Error) => e);
    expect((error as Error).message).toContain('(5000 chars)');
    expect((error as Error).message.length).toBeLessThan(250);
  });
});

// d50fb55: Kling cropped start and end images differently, so cuts popped (frontend#733).
describe('processImageForModel', () => {
  const SIZES = [
    { width: 1920, height: 1080 },
    { width: 1080, height: 1080 },
  ] as const;
  const signed = (file: string) => `https://media.infinidream.ai/u/${file}?sig=${SIG}`;

  test('snaps the lossless original, not the processed webp, to the nearest size', async () => {
    mocks.getDreamInfo.mockResolvedValue(
      imageDream({
        original_video: signed('source.png'),
        video: signed('source_processed.webp'),
        processedMediaWidth: 2944,
        processedMediaHeight: 1648,
      })
    );

    const { url, target } = await handlers.processImageForModel(SOURCE, SIZES);

    expect(target).toEqual({ width: 1920, height: 1080 });
    const { pathname, searchParams } = new URL(url);
    expect(pathname).toBe('/u/source.png');
    expect(Object.fromEntries(searchParams)).toMatchObject({ sig: SIG, w: '1920', h: '1080', fit: 'cover' });
    expect(mocks.fetchBounded).not.toHaveBeenCalled();
  });

  test('leaves an image that already has the right size alone, and still reports its size', async () => {
    mocks.getDreamInfo.mockResolvedValue(
      imageDream({ original_video: signed('source.png'), processedMediaWidth: 1080, processedMediaHeight: 1080 })
    );
    expect(await handlers.processImageForModel(SOURCE, SIZES)).toEqual({ url: signed('source.png'), target: SIZES[1] });
  });

  test('measures a signed URL that comes without a size', async () => {
    mocks.fetchBounded.mockResolvedValue(Buffer.from('{"original":{"width":500,"height":500}}'));
    const { url, target } = await handlers.processImageForModel(signed('frame.png'), SIZES);
    expect(target).toEqual(SIZES[1]);
    expect(new URL(url).searchParams.get('w')).toBe('1080');
  });

  test('sends an image it cannot transform or measure unchanged instead of failing the job', async () => {
    expect(await handlers.processImageForModel(ALLOWED_URL, SIZES)).toEqual({ url: ALLOWED_URL });
    mocks.fetchBounded.mockRejectedValue(new Error('probe failed'));
    expect(await handlers.processImageForModel(signed('frame.png'), SIZES)).toEqual({ url: signed('frame.png') });
  });
});

describe('handleLtxI2VJob', () => {
  const ltx = (data: Record<string, unknown> = {}) =>
    handlers.handleLtxI2VJob(makeJob({ prompt: 'a', source_dream_uuid: SOURCE, ...data }));

  const links = (workflow: Record<string, Node>) =>
    Object.values(workflow).flatMap(({ inputs }) =>
      Object.values(inputs).flatMap((value) =>
        Array.isArray(value) && typeof value[0] === 'string' ? [String(value[0])] : []
      )
    );

  // 5cc51ba: without an end image the start image was also used to guide the last frames.
  test('without an end image nothing guides the last frames', async () => {
    await ltx();
    const workflow = sentWorkflow();
    expect(Object.values(workflow).map((node) => node.class_type)).not.toContain('LTXVAddGuide');
    expect(sentInput().images.map(({ name }: { name: string }) => name)).toEqual(['input.png']);
    expect(links(workflow).filter((id) => !(id in workflow))).toEqual([]);
  });

  test('with an end image both passes are guided to it at full strength', async () => {
    mocks.getDreamInfo.mockImplementation(async (uuid: string) =>
      imageDream({ video: `media.infinidream.ai/${uuid}.webp` })
    );
    await ltx({ end_source_uuid: END });

    const workflow = sentWorkflow();
    const guides = Object.values(workflow).filter((node) => node.class_type === 'LTXVAddGuide');
    expect(guides).toHaveLength(2);
    for (const { inputs } of guides) {
      expect(inputs).toMatchObject({ image: ['24', 0], frame_idx: -8, strength: 1 });
    }
    expect(workflow['24'].inputs.image).toEqual(['22', 0]);
    expect(workflow['22'].inputs.image).toBe('end_frame.png');
    expect(links(workflow).filter((id) => !(id in workflow))).toEqual([]);

    const base64 = (uuid: string) => Buffer.from(`https://media.infinidream.ai/${uuid}.webp`).toString('base64');
    expect(sentInput().images).toEqual([
      { name: 'input.png', image: base64(SOURCE) },
      { name: 'end_frame.png', image: base64(END) },
    ]);
  });

  // cb503ff, f6471d7: LoRAs did nothing on the distilled model, then a distill LoRA of the wrong version broke it.
  test('camera LoRAs run on the dev model with the matching distill LoRA', async () => {
    await ltx({ lora: 'camera.safetensors', lora_strength: 0.7 });
    const workflow = sentWorkflow();

    expect(workflow['1'].inputs.unet_name).toMatch(/22b-dev/);
    expect(workflow['7'].inputs).toMatchObject({
      model: ['1', 0],
      lora_name: 'ltx-2.3-22b-distilled-lora-384.safetensors',
    });
    expect(workflow['6'].inputs).toEqual({
      model: ['7', 0],
      lora_01: { on: true, lora: 'camera.safetensors', strength: 0.7 },
    });
    expect(workflow['43'].inputs.model).toEqual(['6', 0]);
    expect(workflow['63'].inputs.model).toEqual(['6', 0]);
  });

  test('takes the first usable LoRA of each list, ahead of the single one', async () => {
    await ltx({
      lora: 'single',
      high_noise_loras: [
        { path: ' ', scale: 1 },
        { path: 'high', scale: 0.5 },
      ],
      low_noise_loras: [{ path: 'low', scale: 0.2 }],
    });
    expect(sentWorkflow()['6'].inputs).toMatchObject({
      lora_01: { lora: 'high', strength: 0.5 },
      lora_02: { lora: 'low', strength: 0.2 },
    });
  });

  // 00d81d7
  test.each([
    [undefined, 1],
    ['3', 1],
    [Number.NaN, 1],
    [0, 1],
    [2.5, 2.5],
    [9, 5],
  ])('guidance %s becomes %s in both passes', async (guidance, cfg) => {
    await ltx({ guidance });
    expect(sentWorkflow()['43'].inputs.cfg).toBe(cfg);
    expect(sentWorkflow()['63'].inputs.cfg).toBe(cfg);
  });

  test('snaps the size to 32 px everywhere, so images and video line up', async () => {
    await ltx({ width: 1000, height: 570, end_source_uuid: END });
    for (const id of ['23', '24', '30']) {
      expect(sentWorkflow()[id].inputs).toMatchObject({ width: 992, height: 576 });
    }
  });

  test.each([
    [2, 49],
    [5, 121],
    [5.1, 121],
  ])('%s seconds is %s frames, always 8n + 1', async (duration, frames) => {
    await ltx({ duration });
    expect(sentWorkflow()['30'].inputs.length).toBe(frames);
    expect(sentWorkflow()['31'].inputs.frames_number).toBe(frames);
  });

  test('keeps the seed it is given, 0 included, and picks one for -1', async () => {
    await ltx({ seed: 0 });
    expect(sentWorkflow()['42'].inputs.noise_seed).toBe(0);
    mocks.run.mockClear();
    await ltx({ seed: -1 });
    expect(sentWorkflow()['42'].inputs.noise_seed).toBeGreaterThanOrEqual(0);
  });
});

describe('Wan jobs', () => {
  // ac1ef11: these endpoints have no guidance setting.
  test.each([
    ['handleWanT2VJob', {}],
    ['handleWanI2VJob', { image: SOURCE }],
    ['handleWanI2VLoraJob', { image: SOURCE }],
  ] as const)('%s does not send guidance', async (name, data) => {
    await handlers[name](makeJob({ prompt: 'a', guidance: 7, ...data }));
    expect(sentInput()).not.toHaveProperty('guidance');
  });

  test.each([
    ['handleWanT2VJob', {}],
    ['handleWanI2VJob', { image: SOURCE }],
  ] as const)('%s prefers size over width and height', async (name, data) => {
    await handlers[name](makeJob({ prompt: 'a', size: '1280*720', width: 1, height: 2, ...data }));
    expect(sentInput()).toMatchObject({ size: '1280*720' });
    expect(sentInput()).not.toHaveProperty('width');
    mocks.run.mockClear();
    await handlers[name](makeJob({ prompt: 'a', width: 640, height: 360, ...data }));
    expect(sentInput()).toMatchObject({ width: 640, height: 360 });
  });

  test('the LoRA job resolves both images and drops LoRAs without a path', async () => {
    await handlers.handleWanI2VLoraJob(
      makeJob({
        prompt: 'a',
        image: SOURCE,
        last_image: ALLOWED_URL,
        high_noise_loras: [
          { path: 'high', scale: 1 },
          { path: '', scale: 1 },
        ],
        low_noise_loras: [{ path: ' ', scale: 1 }],
      })
    );
    expect(sentInput()).toMatchObject({
      image: 'https://media.infinidream.ai/u/source_processed.webp',
      last_image: ALLOWED_URL,
      high_noise_loras: [{ path: 'high', scale: 1 }],
    });
    expect(sentInput()).not.toHaveProperty('low_noise_loras');
  });
});

describe('handleEnhanceVideoJob', () => {
  const enhance = (data: Record<string, unknown>) => handlers.handleEnhanceVideoJob(makeJob(data));

  // 93afe33
  test('refuses a job that would change nothing', async () => {
    await expect(enhance({ video_uuid: SOURCE, upscale_factor: 1, interpolation_factor: 1 })).rejects.toThrow('no-op');
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  test.each([{ upscale_factor: 1 }, { interpolation_factor: 1 }])('allows only one of them at 1: %j', async (data) => {
    await enhance({ video_uuid: SOURCE, ...data });
    expect(sentInput()).toMatchObject({ video_uuid: SOURCE, upscale_factor: 2, interpolation_factor: 2, ...data });
  });

  test('passes the RIFE scale on, and leaves it to the container when unset', async () => {
    await enhance({ video_uuid: SOURCE, rife_scale: 0.5 });
    expect(sentInput()).toMatchObject({ rife_scale: 0.5 });
    mocks.run.mockClear();
    await enhance({ video_uuid: SOURCE });
    expect(sentInput()).not.toHaveProperty('rife_scale');
  });

  test.each([
    ['no video', {}],
    ['two videos', { video_uuid: SOURCE, video_url: ALLOWED_URL }],
    ['a video_uuid that is no UUID', { video_uuid: '../admin' }],
    ['a video on another host', { video_url: 'https://evil.example/a.mp4' }],
  ])('refuses %s without retrying', async (_name, data) => {
    await expect(enhance(data)).rejects.toThrow(UnrecoverableError);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe('handleNvidiaVsrJob', () => {
  test('resolves the dream and sends the scale and quality', async () => {
    await handlers.handleNvidiaVsrJob(makeJob({ video_uuid: SOURCE, upscale_factor: 4, quality: 'ULTRA' }));
    expect(sentInput()).toEqual({
      video_url: 'https://media.infinidream.ai/u/source_processed.webp',
      scale: 4,
      quality: 'ULTRA',
    });
  });

  test.each([
    [{}, "Provide one of 'video_url' or 'video_uuid'"],
    [{ video_uuid: SOURCE, quality: 'best' }, 'quality must be one of'],
    [{ video_url: 'https://evil.example/a.mp4' }, 'on an allowed host'],
  ])('refuses %j', async (data, message) => {
    await expect(handlers.handleNvidiaVsrJob(makeJob(data))).rejects.toThrow(message);
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe('handleZImageTurboJob', () => {
  test('sends strength only with a source image', async () => {
    await handlers.handleZImageTurboJob(makeJob({ prompt: 'a', strength: 0.3 }));
    expect(sentInput()).not.toHaveProperty('strength');
    mocks.run.mockClear();
    await handlers.handleZImageTurboJob(makeJob({ prompt: 'a', strength: 0.3, image: SOURCE }));
    expect(sentInput()).toMatchObject({ strength: 0.3 });
  });

  test.each([{ size: '1*1' }, { output_format: 'gif' }])('refuses %j before submitting', async (data) => {
    await expect(handlers.handleZImageTurboJob(makeJob({ prompt: 'a', ...data }))).rejects.toThrow('must be one of');
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe('Deforum and Disco settings', () => {
  // 52366d2: longer renders ran out of memory on the GPU.
  test('refuses a Deforum render over 3000 frames without retrying, and allows 3000', async () => {
    const error = await handlers
      .handleDeforumVideoJob(makeJob({ 0: 'a', max_frames: '3001' }))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnrecoverableError);
    expect(error).toHaveProperty('message', expect.stringContaining('limited to 3000 frames for now (requested 3001)'));
    expect(mocks.submit).not.toHaveBeenCalled();
    await handlers.handleDeforumVideoJob(makeJob({ 0: 'a', max_frames: 3000 }));
    expect(sentInput().settings.max_frames).toBe(3000);
  });

  test('collects numbered prompts and names the batch after the job', async () => {
    await handlers.handleDeforumVideoJob(makeJob({ 0: 'first', 60: 'second', batch_name: '../elsewhere' }));
    expect(sentInput().settings).toMatchObject({ prompts: { 0: 'first', 60: 'second' }, batch_name: 'job-1' });
  });

  // cd9aa07: settings used to reach the container unchecked.
  test.each([
    ['handleDeforumVideoJob', { 0: 'a', zoom: "0: (__import__('os'))" }, 'zoom'],
    ['handleDeforumVideoJob', { 0: 'a `open(1)`' }, 'prompts'],
    ['handleDiscoDiffusionJob', { steps: 100000 }, 'steps'],
  ] as const)('%s refuses unsafe settings %j', async (name, data, key) => {
    await expect(handlers[name](makeJob(data))).rejects.toThrow(
      new RegExp(`Invalid (Deforum|Disco Diffusion) settings: ${key}`)
    );
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  test('drops unknown settings and says so, but not for the job control fields', async () => {
    const job = makeJob({ steps: 10, init_image: '/etc/passwd', user_id: 3, dream_uuid: DREAM, run_id: 'r' });
    await handlers.handleDiscoDiffusionJob(job);

    expect(sentInput().settings).toEqual({ steps: 10, batch_name: 'job-1' });
    expect(job.log).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/settings: init_image$/));
  });
});

describe('handleMinimaxH3Job', () => {
  test('snaps every keyframe to the render size and keeps their order', async () => {
    mocks.getDreamInfo.mockImplementation(async (uuid: string) =>
      imageDream({
        original_video: `media.infinidream.ai/${uuid}.png?sig=${SIG}`,
        processedMediaWidth: 1920,
        processedMediaHeight: 1080,
      })
    );
    await handlers.handleMinimaxH3Job(makeJob({ images: [SOURCE, END], width: 768, height: 576 }));

    const urls: URL[] = sentInput().images.map((url: string) => new URL(url));
    expect(urls.map((url) => url.pathname)).toEqual([`/${SOURCE}.png`, `/${END}.png`]);
    expect(urls.map(({ searchParams }) => `${searchParams.get('w')}x${searchParams.get('h')}`)).toEqual([
      '768x576',
      '768x576',
    ]);
  });

  test('refuses a single keyframe', async () => {
    await expect(handlers.handleMinimaxH3Job(makeJob({ images: [SOURCE] }))).rejects.toThrow('settings: images');
    expect(mocks.submit).not.toHaveBeenCalled();
  });
});

describe('handleVideoIngestJob', () => {
  const ingest = (data: Record<string, unknown>) => handlers.handleVideoIngestJob(makeJob(data));

  test('sends a video to RunPod', async () => {
    await ingest({ dream_uuid: DREAM, extension: 'mp4' });
    expect(sentInput()).toEqual({ type: 'video', dream_uuid: DREAM, extension: 'mp4' });
    expect(mocks.ingestImageLocally).not.toHaveBeenCalled();
  });

  // aa781f3
  test('processes an image in the worker', async () => {
    mocks.ingestImageLocally.mockResolvedValue({ status: 'success' });
    expect(await ingest({ dream_uuid: DREAM, type: 'image', extension: 'png' })).toEqual({ status: 'success' });
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  test('falls back to RunPod only for an image it cannot read', async () => {
    mocks.ingestImageLocally.mockRejectedValueOnce(new UnsupportedLocalImageError('odd file'));
    await ingest({ dream_uuid: DREAM, type: 'image', extension: 'png' });
    expect(mocks.submit).toHaveBeenCalledTimes(1);

    mocks.ingestImageLocally.mockRejectedValueOnce(new Error('backend is down'));
    await expect(ingest({ dream_uuid: DREAM, type: 'image', extension: 'png' })).rejects.toThrow('backend is down');
    expect(mocks.submit).toHaveBeenCalledTimes(1);
  });

  test('needs a dream', async () => {
    await expect(ingest({})).rejects.toThrow('dream_uuid is required');
  });
});

describe('older ComfyUI jobs', () => {
  test('handleImageJob sends the prompt, size and job name', async () => {
    await handlers.handleImageJob(makeJob({ prompt: 'a lake', width: 640, height: 480 }));
    const workflow = sentWorkflow();
    expect(workflow['6'].inputs.text).toBe('a lake');
    expect(workflow['5'].inputs).toMatchObject({ width: 640, height: 480 });
    expect(workflow['9'].inputs.filename_prefix).toBe('job-1');
  });

  test('handleHunyuanVideoJob sends the prompt, size and frame count', async () => {
    await handlers.handleHunyuanVideoJob(makeJob({ prompt: 'a lake', width: 640, height: 480, frame_count: 33 }));
    const workflow = sentWorkflow();
    expect(workflow['30'].inputs.prompt).toBe('a lake');
    expect(workflow['3'].inputs).toMatchObject({ width: 640, height: 480, num_frames: 33 });
  });
});
