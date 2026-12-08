import type { JobRunContext } from '../utils/job-progress.js';
import axios from 'axios';
import { Queue } from 'bullmq';
import { Readable } from 'stream';
import { setTimeout as delay } from 'node:timers/promises';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import env from '../shared/env.js';
import { withActualPrompt } from '../utils/actual-prompt.js';
import redisClient from '../shared/redis.js';

interface DreamInfo {
  uuid: string;
  user: {
    uuid: string;
    cognitoId?: string;
  };
  mediaType?: string;
  prompt?: unknown;
  video?: string | null;
  original_video?: string | null;
  processedMediaWidth?: number | null;
  processedMediaHeight?: number | null;
  processedVideoFrames?: number | null;
  /** A decimal column: the API sends it as a string, "24". */
  processedVideoFPS?: number | string | null;
}

export interface GeneratedImageUploadOptions {
  renderDuration?: number;
  run?: JobRunContext;
  actualPrompt?: string;
}

export class VideoServiceClient {
  private readonly backendUrl: string;
  private readonly backendApiKey: string;
  private readonly s3Client: S3Client | null;
  private readonly bucketName: string;
  private readonly videoingestQueue: Queue;

  constructor() {
    this.backendUrl = env.BACKEND_URL;
    this.backendApiKey = env.BACKEND_API_KEY;
    this.bucketName = env.R2_BUCKET_NAME;
    this.videoingestQueue = new Queue('videoingest', { connection: redisClient });

    if (env.R2_ENDPOINT_URL && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) {
      this.s3Client = new S3Client({
        endpoint: env.R2_ENDPOINT_URL,
        region: 'auto',
        credentials: {
          accessKeyId: env.R2_ACCESS_KEY_ID,
          secretAccessKey: env.R2_SECRET_ACCESS_KEY,
        },
        forcePathStyle: true,
      });
    } else {
      this.s3Client = null;
    }
  }

  async uploadGeneratedVideo(
    dreamUuid: string,
    videoUrl: string,
    renderDuration?: number,
    run?: JobRunContext
  ): Promise<void> {
    try {
      const dream = await this.getDreamInfo(dreamUuid);
      const userIdentifier = dream.user.cognitoId || dream.user.uuid;

      const r2Path = await this.uploadVideoToR2(videoUrl, dreamUuid, userIdentifier);
      await this.updateDreamOriginalVideo(dreamUuid, r2Path, 'video', renderDuration);

      await this.queueIngestion(dreamUuid, 'video', 'mp4', run);
    } catch (error: any) {
      console.error(`Failed to upload generated video for dream ${dreamUuid}:`, {
        message: error.message,
        status: error.response?.status,
        statusText: error.response?.statusText,
        data: error.response?.data,
        stack: error.stack,
      });
      throw error;
    }
  }

  async uploadGeneratedImage(
    dreamUuid: string,
    imageUrl: string,
    { renderDuration, run, actualPrompt }: GeneratedImageUploadOptions = {}
  ): Promise<void> {
    try {
      const dream = await this.getDreamInfo(dreamUuid);
      const userIdentifier = dream.user.cognitoId || dream.user.uuid;

      const { r2Path, extension } = await this.uploadImageToR2(imageUrl, dreamUuid, userIdentifier);
      await this.updateDreamOriginalVideo(dreamUuid, r2Path, 'image', renderDuration);

      await this.queueIngestion(dreamUuid, 'image', extension, run);
      await this.syncActualPrompt(dreamUuid, dream.prompt, actualPrompt);
    } catch (error: any) {
      console.error(`Failed to upload generated image for dream ${dreamUuid}:`, {
        message: error.message,
        status: error.response?.status,
        statusText: error.response?.statusText,
        data: error.response?.data,
        stack: error.stack,
      });
      throw error;
    }
  }

  private async queueIngestion(
    dreamUuid: string,
    type: 'video' | 'image',
    extension: string,
    run?: JobRunContext
  ): Promise<void> {
    const job = await this.videoingestQueue.add('message', {
      ...run,
      type,
      dream_uuid: dreamUuid,
      extension,
    });

    try {
      await job.updateProgress({
        ...run,
        dream_uuid: dreamUuid,
        job_type: type,
        stage: 'ingesting',
        status: 'IN_QUEUE',
      });
    } catch (error) {
      console.error(`Failed to report queued ingestion for dream ${dreamUuid}:`, error);
    }
  }

  async getDreamInfo(dreamUuid: string): Promise<DreamInfo> {
    const response = await axios.get(`${this.backendUrl}/dream/${dreamUuid}`, {
      headers: {
        Authorization: `Api-Key ${this.backendApiKey}`,
        'User-Agent': 'EdreamSDK',
      },
    });
    return response.data.data.dream;
  }

  async setDreamFailed(dreamUuid: string, error: string): Promise<void> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await axios.post(
          `${this.backendUrl}/dream/${dreamUuid}/status/failed`,
          { error },
          {
            headers: {
              Authorization: `Api-Key ${this.backendApiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 10000,
          }
        );
        return;
      } catch (requestError: unknown) {
        if (!axios.isAxiosError(requestError)) throw requestError;
        const status = requestError.response?.status;
        const retryable = status === undefined || status === 408 || status === 429 || status >= 500;
        if (!retryable || attempt === maxAttempts) throw requestError;

        console.warn(`Retrying failed status update for dream ${dreamUuid} after attempt ${attempt}:`, {
          message: requestError.message,
          status,
        });
        await delay(1000 * 2 ** (attempt - 1));
      }
    }
  }

  private async updateDreamOriginalVideo(
    dreamUuid: string,
    r2Path: string,
    mediaType?: string,
    renderDuration?: number
  ): Promise<void> {
    const updateData: any = {
      original_video: r2Path,
      status: 'queue',
    };

    if (renderDuration !== undefined) {
      updateData.render_duration = renderDuration;
    }

    if (mediaType) {
      updateData.mediaType = mediaType;
    }

    await this.putDream(dreamUuid, updateData);
  }

  private async syncActualPrompt(dreamUuid: string, prompt: unknown, actualPrompt: string | undefined): Promise<void> {
    const nextPrompt = withActualPrompt(prompt, actualPrompt);
    if (nextPrompt === undefined) return;

    try {
      await this.putDream(dreamUuid, { prompt: nextPrompt }, 10000);
    } catch (error: unknown) {
      console.warn(
        `Failed to save the actual prompt for dream ${dreamUuid}:`,
        axios.isAxiosError(error) ? { message: error.message, status: error.response?.status } : error
      );
    }
  }

  private async putDream(dreamUuid: string, body: Record<string, unknown>, timeout?: number): Promise<void> {
    await axios.put(`${this.backendUrl}/dream/${dreamUuid}`, body, {
      headers: {
        Authorization: `Api-Key ${this.backendApiKey}`,
        'Content-Type': 'application/json',
      },
      timeout,
    });
  }

  private async uploadVideoToR2(videoUrl: string, dreamUuid: string, userIdentifier: string): Promise<string> {
    if (!this.s3Client) {
      throw new Error('R2 client not initialized');
    }

    const r2Path = this.extractR2PathFromPresignedUrl(videoUrl);
    if (r2Path) {
      console.log(`Video already in R2, skipping upload. Path: ${r2Path}`);
      return r2Path;
    }

    const response = await fetch(videoUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch video: ${response.status} ${response.statusText}`);
    }

    if (!response.body) {
      throw new Error('Response body is null');
    }

    const stream = Readable.fromWeb(response.body as ReadableStream);
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }

    const videoBuffer = Buffer.concat(chunks);

    const objectKey = `${userIdentifier}/${dreamUuid}/${dreamUuid}.mp4`;

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: objectKey,
      Body: videoBuffer,
      ContentType: 'video/mp4',
    });

    await this.s3Client.send(command);

    return objectKey;
  }

  private async uploadImageToR2(
    imageUrl: string,
    dreamUuid: string,
    userIdentifier: string
  ): Promise<{ r2Path: string; extension: string }> {
    if (!this.s3Client) {
      throw new Error('R2 client not initialized');
    }

    const r2Path = this.extractR2PathFromPresignedUrl(imageUrl);
    if (r2Path) {
      console.log(`Image already in R2, skipping upload. Path: ${r2Path}`);
      const extension = this.getExtensionFromR2Path(r2Path);
      return { r2Path, extension };
    }

    const response = await fetch(imageUrl);
    if (!response.ok) {
      throw new Error(`Failed to fetch image: ${response.status} ${response.statusText}`);
    }

    if (!response.body) {
      throw new Error('Response body is null');
    }

    const stream = Readable.fromWeb(response.body as ReadableStream);
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }

    const imageBuffer = Buffer.concat(chunks);

    // Determine extension from content-type or URL
    const contentType = response.headers.get('content-type') || 'image/png';
    const extension = this.getExtensionFromContentType(contentType);
    const objectKey = `${userIdentifier}/${dreamUuid}/${dreamUuid}.${extension}`;

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: objectKey,
      Body: imageBuffer,
      ContentType: contentType,
    });

    await this.s3Client.send(command);

    return { r2Path: objectKey, extension };
  }

  private getExtensionFromContentType(contentType: string): string {
    const mimeToExt: Record<string, string> = {
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/gif': 'gif',
      'image/bmp': 'bmp',
      'image/svg+xml': 'svg',
      'image/tiff': 'tiff',
      'image/x-icon': 'ico',
      'image/heif': 'heif',
      'image/heic': 'heic',
    };
    return mimeToExt[contentType.toLowerCase()] || 'png';
  }

  private getExtensionFromR2Path(r2Path: string): string {
    const parts = r2Path.split('.');
    if (parts.length > 1) {
      return parts[parts.length - 1];
    }
    return 'png';
  }

  private extractR2PathFromPresignedUrl(url: string): string | null {
    try {
      const urlObj = new URL(url);
      if (urlObj.hostname.includes('r2.cloudflarestorage.com')) {
        const pathParts = urlObj.pathname.split('/');
        if (pathParts.length >= 3) {
          return pathParts.slice(2).join('/');
        }
      }
      return null;
    } catch {
      return null;
    }
  }
}
