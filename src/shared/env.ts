import 'dotenv/config';
import { bool, cleanEnv, makeExactValidator, num, port, str } from 'envalid';
import { parseHostList } from '../utils/media-input.js';

const hostList = makeExactValidator<ReadonlySet<string>>(parseHostList);

export const env = cleanEnv(process.env, {
  NODE_ENV: str({ choices: ['development', 'test', 'production', 'stage'], default: 'development' }),
  PORT: port({ default: 3000 }),
  DEBUG: bool({ default: false }),

  /**
   * REDIS
   */
  REDISCLOUD_URL: str({ default: '' }),
  REDIS_HOST: str({ default: 'localhost' }),
  REDIS_PORT: port({ default: 6379 }),
  REDIS_PASSWORD: str({ default: '' }),

  FAL_KEY: str({ default: '' }),

  RUNPOD_API_KEY: str({ default: '' }),
  RUNPOD_HUNYUAN_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_ANIMATEDIFF_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_DEFORUM_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_UPREZ_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_LTX_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_NVIDIA_SR_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_VIDEOINGEST_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_DISCODIFFUSION_ENDPOINT_ID: str({ default: '' }),
  RUNPOD_MINIMAX_H3_ENDPOINT_ID: str({ default: '' }),

  /**
   * CLOUDFLARE R2
   */
  R2_BUCKET_NAME: str({ default: '' }),
  R2_ENDPOINT_URL: str({ default: '' }),
  R2_ACCESS_KEY_ID: str({ default: '' }),
  R2_SECRET_ACCESS_KEY: str({ default: '' }),
  R2_UPLOAD_DIRECTORY: str({ default: 'video-outputs' }),
  R2_IMAGE_DIRECTORY: str({ default: 'image-inputs' }),
  R2_PRESIGNED_EXPIRY: num({ default: 86400 }),

  IMAGE_INGEST_CONCURRENCY: num({ default: 2 }),

  INPUT_MEDIA_ALLOWED_HOSTS: hostList({ default: new Set<string>() }),

  WORKER_URL: str({ default: 'http://localhost:3000' }),
  VIDEO_SERVICE_URL: str({ default: 'http://localhost:5000' }),
  VIDEO_SERVICE_API_KEY: str({ default: '' }),
  BACKEND_URL: str({ default: 'http://localhost:8080/api/v1' }),
  BACKEND_API_KEY: str({ default: '' }),
  INTERNAL_API_KEY: str({ default: '' }),
  MARKETING_EMAIL_SECRET: str({ default: '' }),
  MARKETING_QUEUE_NAME: str({ default: 'marketing-email' }),
  MARKETING_CONCURRENCY: port({ default: 10 }),
  MARKETING_RATE_LIMIT_PER_SECOND: num({ default: 6 }),

  ADMIN_PASS: str({ default: '' }),
});

export default env;
