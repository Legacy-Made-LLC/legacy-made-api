import { Test, TestingModule } from '@nestjs/testing';
import { R2Service } from './r2.service';
import { ApiConfigService } from '../config/api-config.service';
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

// Mock the AWS SDK
jest.mock('@aws-sdk/client-s3');
jest.mock('@aws-sdk/s3-request-presigner');

describe('R2Service', () => {
  let service: R2Service;
  let mockS3Client: jest.Mocked<S3Client>;

  const mockConfig = {
    R2_ENDPOINT: 'https://test.r2.cloudflarestorage.com',
    R2_ACCESS_KEY_ID: 'test-access-key',
    R2_SECRET_ACCESS_KEY: 'test-secret-key',
    R2_BUCKET_NAME: 'test-bucket',
    R2_FORCE_PATH_STYLE: true,
  };

  const mockApiConfigService = {
    get: jest.fn((key: string) => mockConfig[key as keyof typeof mockConfig]),
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    // Mock S3Client constructor
    (S3Client as jest.Mock).mockImplementation(() => ({
      send: jest.fn(),
    }));

    // Mock getSignedUrl
    (getSignedUrl as jest.Mock).mockResolvedValue(
      'https://r2.example.com/signed-url',
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        R2Service,
        {
          provide: ApiConfigService,
          useValue: mockApiConfigService,
        },
      ],
    }).compile();

    service = module.get<R2Service>(R2Service);
    mockS3Client = (service as any).client;
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should initialize S3Client with correct config', () => {
    expect(S3Client).toHaveBeenCalledWith({
      region: 'auto',
      endpoint: mockConfig.R2_ENDPOINT,
      forcePathStyle: mockConfig.R2_FORCE_PATH_STYLE,
      credentials: {
        accessKeyId: mockConfig.R2_ACCESS_KEY_ID,
        secretAccessKey: mockConfig.R2_SECRET_ACCESS_KEY,
      },
    });
  });

  describe('createPresignedUploadUrl', () => {
    it('signs the declared size into the upload URL', async () => {
      const result = await service.createPresignedUploadUrl(
        'test-key.pdf',
        'application/pdf',
        4096,
      );

      expect(result).toBe('https://r2.example.com/signed-url');
      expect(PutObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          Key: 'test-key.pdf',
          ContentType: 'application/pdf',
          ContentLength: 4096,
        }),
      );
      expect(getSignedUrl).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(PutObjectCommand),
        { expiresIn: 3600 },
      );
    });

    it('the real presigner signs content-length, so R2 can refuse other sizes', async () => {
      // Unmocked SDK: proves ContentLength ends up in X-Amz-SignedHeaders
      // (content-type, by contrast, is left unsigned by the presigner).
      const real =
        jest.requireActual<typeof import('@aws-sdk/client-s3')>(
          '@aws-sdk/client-s3',
        );
      const { getSignedUrl: realGetSignedUrl } = jest.requireActual<
        typeof import('@aws-sdk/s3-request-presigner')
      >('@aws-sdk/s3-request-presigner');
      const client = new real.S3Client({
        region: 'auto',
        endpoint: 'https://test.r2.cloudflarestorage.com',
        credentials: { accessKeyId: 'key', secretAccessKey: 'secret' },
      });

      const url = await realGetSignedUrl(
        client,
        new real.PutObjectCommand({
          Bucket: 'test-bucket',
          Key: 'test-key.pdf',
          ContentType: 'application/pdf',
          ContentLength: 4096,
        }),
        { expiresIn: 3600 },
      );

      const signedHeaders = new URL(url).searchParams.get(
        'X-Amz-SignedHeaders',
      );
      expect(signedHeaders?.split(';')).toContain('content-length');
    });

    it('should use custom expiration time', async () => {
      await service.createPresignedUploadUrl(
        'test-key.pdf',
        'application/pdf',
        4096,
        7200,
      );

      expect(getSignedUrl).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(PutObjectCommand),
        { expiresIn: 7200 },
      );
    });
  });

  describe('getObjectSize', () => {
    it('returns the stored size in bytes', async () => {
      mockS3Client.send = jest.fn().mockResolvedValue({ ContentLength: 4096 });

      await expect(service.getObjectSize('a.pdf')).resolves.toBe(4096);
      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(HeadObjectCommand),
      );
    });

    it('returns null when no object exists', async () => {
      mockS3Client.send = jest.fn().mockRejectedValue(
        Object.assign(new Error('NotFound'), {
          $metadata: { httpStatusCode: 404 },
        }),
      );

      await expect(service.getObjectSize('missing.pdf')).resolves.toBeNull();
    });

    it('rethrows other storage errors', async () => {
      mockS3Client.send = jest.fn().mockRejectedValue(
        Object.assign(new Error('AccessDenied'), {
          $metadata: { httpStatusCode: 403 },
        }),
      );

      await expect(service.getObjectSize('a.pdf')).rejects.toThrow(
        'AccessDenied',
      );
    });
  });

  describe('createPresignedDownloadUrl', () => {
    it('should generate a presigned download URL', async () => {
      const key = 'test-key.pdf';

      const result = await service.createPresignedDownloadUrl(key);

      expect(result).toBe('https://r2.example.com/signed-url');
      expect(getSignedUrl).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(GetObjectCommand),
        { expiresIn: 3600 },
      );
    });

    it('should use custom expiration time', async () => {
      const key = 'test-key.pdf';
      const customExpiry = 1800;

      await service.createPresignedDownloadUrl(key, customExpiry);

      expect(getSignedUrl).toHaveBeenCalledWith(
        expect.any(Object),
        expect.any(GetObjectCommand),
        { expiresIn: customExpiry },
      );
    });
  });

  describe('createMultipartUpload', () => {
    it('should initiate a multipart upload and return uploadId', async () => {
      const key = 'large-file.zip';
      const contentType = 'application/zip';
      const uploadId = 'test-upload-id';

      mockS3Client.send = jest.fn().mockResolvedValue({ UploadId: uploadId });

      const result = await service.createMultipartUpload(key, contentType);

      expect(result).toBe(uploadId);
      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(CreateMultipartUploadCommand),
      );
    });

    it('should throw error if UploadId is not returned', async () => {
      const key = 'large-file.zip';
      const contentType = 'application/zip';

      mockS3Client.send = jest.fn().mockResolvedValue({});

      await expect(
        service.createMultipartUpload(key, contentType),
      ).rejects.toThrow('Failed to initiate multipart upload');
    });
  });

  describe('getPartUploadUrls', () => {
    it('should generate presigned URLs for all parts', async () => {
      const key = 'large-file.zip';
      const uploadId = 'test-upload-id';
      const numParts = 3;

      (getSignedUrl as jest.Mock)
        .mockResolvedValueOnce('https://r2.example.com/part1')
        .mockResolvedValueOnce('https://r2.example.com/part2')
        .mockResolvedValueOnce('https://r2.example.com/part3');

      const result = await service.getPartUploadUrls(key, uploadId, numParts);

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({
        partNumber: 1,
        uploadUrl: 'https://r2.example.com/part1',
      });
      expect(result[1]).toEqual({
        partNumber: 2,
        uploadUrl: 'https://r2.example.com/part2',
      });
      expect(result[2]).toEqual({
        partNumber: 3,
        uploadUrl: 'https://r2.example.com/part3',
      });
      expect(getSignedUrl).toHaveBeenCalledTimes(3);
    });

    it('should use UploadPartCommand for each part', async () => {
      const key = 'large-file.zip';
      const uploadId = 'test-upload-id';
      const numParts = 2;

      await service.getPartUploadUrls(key, uploadId, numParts);

      // Verify UploadPartCommand was used
      const calls = (getSignedUrl as jest.Mock).mock.calls;
      expect(calls[0][1]).toBeInstanceOf(UploadPartCommand);
      expect(calls[1][1]).toBeInstanceOf(UploadPartCommand);
    });
  });

  describe('completeMultipartUpload', () => {
    it('should complete multipart upload with provided parts', async () => {
      const key = 'large-file.zip';
      const uploadId = 'test-upload-id';
      const parts = [
        { partNumber: 1, etag: 'etag1' },
        { partNumber: 2, etag: 'etag2' },
      ];

      mockS3Client.send = jest.fn().mockResolvedValue({});

      await service.completeMultipartUpload(key, uploadId, parts);

      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(CompleteMultipartUploadCommand),
      );
    });
  });

  describe('abortMultipartUpload', () => {
    it('should abort a multipart upload', async () => {
      const key = 'large-file.zip';
      const uploadId = 'test-upload-id';

      mockS3Client.send = jest.fn().mockResolvedValue({});

      await service.abortMultipartUpload(key, uploadId);

      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(AbortMultipartUploadCommand),
      );
    });
  });

  describe('deleteObject', () => {
    it('should delete an object from R2', async () => {
      const key = 'test-key.pdf';

      mockS3Client.send = jest.fn().mockResolvedValue({});

      await service.deleteObject(key);

      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(DeleteObjectCommand),
      );
    });

    it('passes a time limit to the request when one is given', async () => {
      mockS3Client.send = jest.fn().mockResolvedValue({});

      await service.deleteObject('test-key.pdf', { timeoutMs: 5000 });

      expect(mockS3Client.send).toHaveBeenCalledWith(
        expect.any(DeleteObjectCommand),
        { abortSignal: expect.any(AbortSignal) },
      );
    });

    it('should propagate errors from S3', async () => {
      const key = 'test-key.pdf';
      const error = new Error('S3 deletion failed');

      mockS3Client.send = jest.fn().mockRejectedValue(error);

      await expect(service.deleteObject(key)).rejects.toThrow(
        'S3 deletion failed',
      );
    });
  });

  describe('listUploadedFiles', () => {
    it('returns every page of every upload prefix', async () => {
      const lastModified = new Date('2026-12-01');
      (paginateListObjectsV2 as jest.Mock).mockImplementation(async function* (
        _config,
        { Prefix }: { Prefix: string },
      ) {
        await Promise.resolve();
        if (Prefix === 'wishes/') {
          yield { Contents: undefined };
          return;
        }
        yield {
          Contents: [{ Key: `${Prefix}1`, LastModified: lastModified }],
        };
        yield {
          Contents: [{ Key: `${Prefix}2`, LastModified: lastModified }],
        };
      });

      const storedFiles = await service.listUploadedFiles({ timeoutMs: 5000 });

      expect(storedFiles).toEqual(
        ['entries/1', 'entries/2', 'messages/1', 'messages/2'].map((key) => ({
          key,
          lastModified,
        })),
      );
    });
  });
});
