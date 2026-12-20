import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { Queue } from 'bullmq';
import 'dotenv/config';
import express from 'express';
import basicAuth from 'express-basic-auth';
import env from './shared/env.js';
import redisClient from './shared/redis.js';
import { WorkerFactory } from './workers/worker.factory.js';
import {
  handleImageJob,
  handleVideoJob,
  handleHunyuanVideoJob,
  handleDeforumVideoJob,
  handleEnhanceVideoJob,
  handleWanT2VJob,
  handleWanI2VJob,
  handleWanI2VLoraJob,
  handleQwenImageJob,
  handleZImageTurboJob,
  handleLtxI2VJob,
  handleNvidiaVsrJob,
  handleVideoIngestJob,
  handleDiscoDiffusionJob,
  handleMinimaxH3Job,
} from './workers/job-handlers.js';
import { handleFalVideoJob, handleFalImageJob } from './workers/fal-handlers.js';
import { handleImageNormalizeJob } from './workers/image-normalize.handler.js';
import { IMAGE_NORMALIZE_QUEUE } from './config/image.config.js';

const ADMIN_PASS_MIN_LENGTH = 16;

if (env.ADMIN_PASS.length < ADMIN_PASS_MIN_LENGTH) {
  console.error(
    `ADMIN_PASS must be at least ${ADMIN_PASS_MIN_LENGTH} characters, the worker will not start without it.`
  );
  process.exit(1);
}

WorkerFactory.createWorker('image', handleImageJob);
WorkerFactory.createWorker('video', handleVideoJob);
WorkerFactory.createWorker('hunyuanvideo', handleHunyuanVideoJob);
WorkerFactory.createWorker('deforumvideo', handleDeforumVideoJob);
WorkerFactory.createWorker('enhancevideo', handleEnhanceVideoJob);
WorkerFactory.createWorker('want2v', handleWanT2VJob);
WorkerFactory.createWorker('wani2v', handleWanI2VJob);
WorkerFactory.createWorker('wani2vlora', handleWanI2VLoraJob);
WorkerFactory.createWorker('qwenimage', handleQwenImageJob);
WorkerFactory.createWorker('zimageturbo', handleZImageTurboJob);
WorkerFactory.createWorker('ltxi2v', handleLtxI2VJob);
WorkerFactory.createWorker('nvidiavsr', handleNvidiaVsrJob);
WorkerFactory.createWorker('videoingest', handleVideoIngestJob);
WorkerFactory.createWorker('discodiffusion', handleDiscoDiffusionJob);
WorkerFactory.createWorker('minimaxh3', handleMinimaxH3Job);
WorkerFactory.createWorker('falvideo', handleFalVideoJob);
WorkerFactory.createWorker('falimage', handleFalImageJob);
WorkerFactory.createWorker(IMAGE_NORMALIZE_QUEUE, handleImageNormalizeJob, env.IMAGE_INGEST_CONCURRENCY);

const deforumQueue = new Queue('deforumvideo', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100, // Limit event stream to last 100 events to reduce Redis memory usage
    },
  },
});
const hunyuanVideoQueue = new Queue('hunyuanvideo', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const animatediffVideoQueue = new Queue('video', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const imageQueue = new Queue('image', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const enhanceVideoQueue = new Queue('enhancevideo', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const wanT2VQueue = new Queue('want2v', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const wanI2VQueue = new Queue('wani2v', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const wanI2VLoraQueue = new Queue('wani2vlora', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const qwenImageQueue = new Queue('qwenimage', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const zImageTurboQueue = new Queue('zimageturbo', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const ltxI2VQueue = new Queue('ltxi2v', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const nvidiaVsrQueue = new Queue('nvidiavsr', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const videoingestQueue = new Queue('videoingest', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const discoDiffusionQueue = new Queue('discodiffusion', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const minimaxH3Queue = new Queue('minimaxh3', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const falVideoQueue = new Queue('falvideo', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const falImageQueue = new Queue('falimage', {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const imageNormalizeQueue = new Queue(IMAGE_NORMALIZE_QUEUE, {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 100,
    },
  },
});
const marketingQueue = new Queue(env.MARKETING_QUEUE_NAME, {
  connection: redisClient,
  streams: {
    events: {
      maxLen: 1000,
    },
  },
});

const activeJobs = await hunyuanVideoQueue.getJobs(['active']);
console.log(`Active jobs: ${JSON.stringify(activeJobs)}`);

const serverAdapter = new ExpressAdapter();
serverAdapter.setBasePath('/admin/queues');

createBullBoard({
  queues: [
    hunyuanVideoQueue,
    animatediffVideoQueue,
    imageQueue,
    deforumQueue,
    enhanceVideoQueue,
    wanT2VQueue,
    wanI2VQueue,
    wanI2VLoraQueue,
    qwenImageQueue,
    zImageTurboQueue,
    ltxI2VQueue,
    nvidiaVsrQueue,
    videoingestQueue,
    discoDiffusionQueue,
    minimaxH3Queue,
    falVideoQueue,
    falImageQueue,
    imageNormalizeQueue,
    marketingQueue,
  ].map((queue) => new BullMQAdapter(queue, { readOnlyMode: true })),
  serverAdapter: serverAdapter,
});

const app = express();

app.use(express.json());

app.use(
  '/admin',
  basicAuth({
    users: { admin: env.ADMIN_PASS },
    challenge: true,
  })
);

app.use('/admin/queues', serverAdapter.getRouter());

app.listen(env.PORT, (error) => {
  // Express 5 passes a failed start here instead of crashing
  if (error) throw error;
  console.log(`Running on port ${env.PORT} in ${env.NODE_ENV} mode...`);
  console.log(`Admin UI: http://localhost:${env.PORT}/admin/queues`);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, async () => {
    console.log(`${signal} received, closing workers. Jobs still running are resumed after the restart.`);
    await WorkerFactory.closeAll();
    process.exit(0);
  });
}
