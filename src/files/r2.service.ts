import { Injectable } from '@nestjs/common';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  paginateListObjectsV2,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { ApiConfigService } from 'src/config/api-config.service';

export interface MultipartUploadPart {
  partNumber: number;
  uploadUrl: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface StoredFile {
  key: string;
  lastModified: Date;
}

/** First path segment of every uploaded file's storage key, by parent type. */
export const STORAGE_KEY_PREFIXES = {
  entry: 'entries',
  wish: 'wishes',
  message: 'messages',
} as const;

/**
 * A storage key as it may be logged: without its extension, which is whatever
 * followed the last dot in the name the user gave the file.
 */
export const toLoggableKey = (key: string): string => key.split('.')[0];

@Injectable()
export class R2Service {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(private readonly config: ApiConfigService) {
    this.client = new S3Client({
      region: 'auto',
      endpoint: this.config.get('R2_ENDPOINT'),
      forcePathStyle: this.config.get('R2_FORCE_PATH_STYLE'),
      credentials: {
        accessKeyId: this.config.get('R2_ACCESS_KEY_ID'),
        secretAccessKey: this.config.get('R2_SECRET_ACCESS_KEY'),
      },
    });
    this.bucket = this.config.get('R2_BUCKET_NAME');
  }

  /**
   * Generate a presigned URL for a single-request upload straight to R2.
   *
   * The declared size is signed into the URL as `Content-Length`, so R2
   * refuses a PUT whose body is any other size. Without it, the URL could be
   * used again after `complete` to replace the recorded file with a much
   * larger object that no quota or size check would ever see.
   *
   * @param key - storage key of the object
   * @param contentType - MIME type stored with the object
   * @param contentLength - the size declared at init, in bytes
   * @param expiresIn - URL lifetime in seconds
   * @returns the presigned PUT URL
   */
  async createPresignedUploadUrl(
    key: string,
    contentType: string,
    contentLength: number,
    expiresIn = 3600,
  ): Promise<string> {
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: contentLength,
    });

    return getSignedUrl(this.client, command, { expiresIn });
  }

  /**
   * Read an object's stored size.
   *
   * @param key - storage key of the object
   * @returns size in bytes, or null when no object exists at that key
   */
  async getObjectSize(key: string): Promise<number | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return response.ContentLength ?? 0;
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })
        .$metadata?.httpStatusCode;
      if (status === 404) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Generate a presigned URL for file download.
   */
  async createPresignedDownloadUrl(
    key: string,
    expiresIn = 3600,
  ): Promise<string> {
    const command = new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });

    return getSignedUrl(this.client, command, { expiresIn });
  }

  /**
   * Initiate a multipart upload for large files.
   * Returns an upload ID that must be used for all subsequent part uploads.
   */
  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const command = new CreateMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      ContentType: contentType,
    });

    const response = await this.client.send(command);
    if (!response.UploadId) {
      throw new Error('Failed to initiate multipart upload');
    }

    return response.UploadId;
  }

  /**
   * Generate presigned URLs for uploading individual parts of a multipart upload.
   */
  async getPartUploadUrls(
    key: string,
    uploadId: string,
    numParts: number,
    expiresIn = 3600,
  ): Promise<MultipartUploadPart[]> {
    const parts: MultipartUploadPart[] = [];

    for (let partNumber = 1; partNumber <= numParts; partNumber++) {
      const command = new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      });

      const uploadUrl = await getSignedUrl(this.client, command, { expiresIn });
      parts.push({ partNumber, uploadUrl });
    }

    return parts;
  }

  /**
   * Complete a multipart upload after all parts have been uploaded.
   */
  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<void> {
    const command = new CompleteMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: {
        Parts: parts.map((part) => ({
          PartNumber: part.partNumber,
          ETag: part.etag,
        })),
      },
    });

    await this.client.send(command);
  }

  /**
   * Abort a multipart upload (cleanup on failure).
   */
  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const command = new AbortMultipartUploadCommand({
      Bucket: this.bucket,
      Key: key,
      UploadId: uploadId,
    });

    await this.client.send(command);
  }

  /**
   * Delete an object from R2. Deleting a key that has no object is not an
   * error.
   *
   * @param key - storage key of the object
   * @param options.timeoutMs - give up after this many milliseconds, retries
   *   included. Unset: no limit, as before. Background jobs set it so one
   *   hung request can't stall them.
   * @throws when the request fails, or once `timeoutMs` has passed
   */
  async deleteObject(
    key: string,
    options: { timeoutMs?: number } = {},
  ): Promise<void> {
    const command = new DeleteObjectCommand({
      Bucket: this.bucket,
      Key: key,
    });

    if (options.timeoutMs === undefined) {
      await this.client.send(command);
      return;
    }

    // An abort signal, not the handler's `requestTimeout`: that one only
    // logs a warning unless the whole client opts in to
    // `throwOnRequestTimeout`, and it starts again on every retry.
    await this.client.send(command, {
      abortSignal: AbortSignal.timeout(options.timeoutMs),
    });
  }

  /**
   * List every file uploaded to an entry, wish or message. Anything else in
   * the bucket is left out.
   *
   * @param options.timeoutMs - give up when the whole listing takes longer
   * @throws when a request fails, or once `timeoutMs` has passed
   */
  async listUploadedFiles(options: {
    timeoutMs: number;
  }): Promise<StoredFile[]> {
    const signal = AbortSignal.timeout(options.timeoutMs);
    // The SDK stops watching the signal once a response starts, so a response
    // that stalls halfway needs the race.
    const timedOut = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    });
    return Promise.race([this.listPages(signal), timedOut]);
  }

  private async listPages(abortSignal: AbortSignal): Promise<StoredFile[]> {
    const storedFiles: StoredFile[] = [];
    for (const prefix of Object.values(STORAGE_KEY_PREFIXES)) {
      const pages = paginateListObjectsV2(
        { client: this.client },
        { Bucket: this.bucket, Prefix: `${prefix}/` },
        { abortSignal },
      );
      for await (const page of pages) {
        for (const { Key, LastModified } of page.Contents ?? []) {
          if (Key && LastModified) {
            storedFiles.push({ key: Key, lastModified: LastModified });
          }
        }
      }
    }
    return storedFiles;
  }
}
