import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ApiConfigService } from '../config/api-config.service';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { EntitlementException } from '../entitlements/entitlements.exception';
import {
  EntitlementsService,
  PENDING_UPLOAD_RESERVATION_MS,
} from '../entitlements/entitlements.service';
import {
  FileParentRef,
  PlanAccessService,
} from '../plan-access/plan-access.service';
import { File, entries, files, messages, wishes } from '../schema';
import {
  CompleteUploadDto,
  CreateShareLinkDto,
  FileResponseDto,
  InitiateUploadDto,
  MAX_FILE_SIZE_BYTES,
} from './dto';
import { R2Service, STORAGE_KEY_PREFIXES, toLoggableKey } from './r2.service';

// Part size for multipart uploads (100MB)
const PART_SIZE = 100 * 1024 * 1024;

/**
 * Discriminated union for file parent reference.
 * Files can be attached to an entry, wish, or message.
 */
export type FileParent =
  | { type: 'entry'; id: string }
  | { type: 'wish'; id: string }
  | { type: 'message'; id: string };

type PillarType = 'important_info' | 'wishes' | 'messages';

export interface UploadInitResult {
  fileId: string;
  uploadUrl?: string;
  uploadMethod: 'PUT' | 'POST';
  expiresAt: string;
  // For multipart uploads
  uploadId?: string;
  parts?: Array<{ partNumber: number; uploadUrl: string }>;
}

export interface DownloadUrlResult {
  downloadUrl?: string;
  expiresIn: number;
}

export interface ShareLinkResult {
  shareUrl: string;
  shareToken: string;
  expiresAt: Date;
}

@Injectable()
export class FilesService {
  private readonly logger = new Logger(FilesService.name);

  constructor(
    private readonly db: DbService,
    private readonly config: ApiConfigService,
    private readonly r2: R2Service,
    private readonly entitlements: EntitlementsService,
    private readonly planAccess: PlanAccessService,
  ) {}

  /**
   * Whether a record named in a file route must read as not there because
   * its plan is deleted.
   *
   * RLS doesn't hide a deleted plan's entries, wishes, messages or files from
   * the plan's owner or trusted contacts, and file routes have no plan in
   * their path for PlanAccessGuard to refuse. Every route method below asks
   * this first and then answers exactly as it does for an unknown record.
   *
   * @param ref - the entry, wish, message or file named in the route
   * @returns true when the record's plan is deleted
   */
  private isHiddenByDeletedPlan(ref: FileParentRef): Promise<boolean> {
    return this.planAccess.isInDeletedPlan(ref);
  }

  /**
   * Refuse a file whose plan is deleted, with the unknown-file answer.
   *
   * @param id - the file named in the route
   * @throws NotFoundException when the file's plan is deleted
   */
  private async assertFileNotInDeletedPlan(id: string): Promise<void> {
    if (await this.isHiddenByDeletedPlan({ type: 'file', id })) {
      throw new NotFoundException(`File with id ${id} not found`);
    }
  }

  /**
   * Initiate an R2 file upload for an entry, wish, or message.
   * Returns presigned URLs for direct upload to R2.
   */
  async initiateUpload(
    parent: FileParent,
    dto: InitiateUploadDto,
  ): Promise<UploadInitResult> {
    const multipartThreshold = this.config.get('MULTIPART_THRESHOLD_BYTES');
    const isMultipart = dto.sizeBytes > multipartThreshold;

    // A deleted plan takes no uploads; answer as for an unknown parent.
    if (await this.isHiddenByDeletedPlan(parent)) {
      throw this.parentNotFound(parent);
    }

    return this.db.rls(async (tx) => {
      // Verify parent exists and user has access (RLS will enforce ownership)
      await this.verifyParentExists(tx, parent);

      // Verify storage quota is sufficient for this specific file size.
      // This is the authoritative check - the controller's @RequiresQuota guard
      // only checks if any space remains (current < limit), while this checks
      // if the specific file fits (current + fileSize <= limit). Both checks
      // happen to provide early rejection at the guard level and precise
      // enforcement here within the same transaction as file creation.
      await this.entitlements.requireFileSizeQuotaInTx(tx, dto.sizeBytes);

      // Validate parent file if provided and inherit its pillar FK
      let parentFileId: string | null = null;
      if (dto.parentFileId) {
        const [parentFile] = await tx
          .select({
            id: files.id,
            entryId: files.entryId,
            wishId: files.wishId,
            messageId: files.messageId,
          })
          .from(files)
          .where(and(eq(files.id, dto.parentFileId), isNull(files.deletedAt)))
          // Waits for a delete of the parent file, which would miss this child.
          .for('share');

        if (!parentFile) {
          throw new NotFoundException('Parent file not found');
        }

        // Verify the parent file belongs to the same pillar parent
        const parentPillarId =
          parentFile.entryId ?? parentFile.wishId ?? parentFile.messageId;
        if (parentPillarId !== parent.id) {
          throw new BadRequestException(
            'Parent file must belong to the same entry/wish/message',
          );
        }

        parentFileId = parentFile.id;
      }

      // Create file record
      const storageKey = this.generateStorageKey(parent, dto.filename);
      const [file] = (await tx
        .insert(files)
        .values({
          entryId: parent.type === 'entry' ? parent.id : undefined,
          wishId: parent.type === 'wish' ? parent.id : undefined,
          messageId: parent.type === 'message' ? parent.id : undefined,
          role: dto.role,
          parentFileId,
          filename: dto.filename,
          mimeType: dto.mimeType,
          sizeBytes: dto.sizeBytes,
          isEncrypted: dto.isEncrypted,
          storageType: 'r2',
          storageKey,
          uploadStatus: 'pending',
        })
        .returning()) as File[];

      const expiresAt = new Date(Date.now() + 3600 * 1000); // 1 hour

      if (isMultipart) {
        // Multipart upload for large files
        const uploadId = await this.r2.createMultipartUpload(
          storageKey,
          dto.mimeType,
        );
        const numParts = Math.ceil(dto.sizeBytes / PART_SIZE);
        const parts = await this.r2.getPartUploadUrls(
          storageKey,
          uploadId,
          numParts,
        );

        // Store uploadId in file record for completion
        await tx
          .update(files)
          .set({ uploadStatus: 'uploading' })
          .where(eq(files.id, file.id));

        return {
          fileId: file.id,
          uploadMethod: 'PUT' as const,
          expiresAt: expiresAt.toISOString(),
          uploadId,
          parts,
        };
      } else {
        // Single upload for smaller files
        const uploadUrl = await this.r2.createPresignedUploadUrl(
          storageKey,
          dto.mimeType,
          dto.sizeBytes,
        );

        return {
          fileId: file.id,
          uploadUrl,
          uploadMethod: 'PUT' as const,
          expiresAt: expiresAt.toISOString(),
        };
      }
    });
  }

  /**
   * The error for a file route whose entry, wish or message must read as
   * not there. Same text as `verifyParentExists` answers for an unknown one.
   */
  private parentNotFound(parent: FileParent): NotFoundException {
    const label = { entry: 'Entry', wish: 'Wish', message: 'Message' }[
      parent.type
    ];
    return new NotFoundException(`${label} with id ${parent.id} not found`);
  }

  /**
   * Verify that a parent (entry, wish, or message) exists.
   * RLS will enforce ownership.
   */
  private async verifyParentExists(
    tx: DrizzleTransaction,
    parent: FileParent,
  ): Promise<void> {
    if (parent.type === 'entry') {
      const [entry] = await tx
        .select({ id: entries.id })
        .from(entries)
        .where(eq(entries.id, parent.id));

      if (!entry) {
        throw new NotFoundException(`Entry with id ${parent.id} not found`);
      }
    } else if (parent.type === 'wish') {
      const [wish] = await tx
        .select({ id: wishes.id })
        .from(wishes)
        .where(eq(wishes.id, parent.id));

      if (!wish) {
        throw new NotFoundException(`Wish with id ${parent.id} not found`);
      }
    } else {
      const [message] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(eq(messages.id, parent.id));

      if (!message) {
        throw new NotFoundException(`Message with id ${parent.id} not found`);
      }
    }
  }

  /**
   * Complete an upload after the client has finished uploading.
   * For R2 multipart uploads, this finalizes the upload.
   * For R2 single uploads, this marks the file as complete.
   *
   * The size the client declared at init is only a claim, so this reads the
   * stored object's real size and records that instead:
   * - No object at the key: 400, the file stays pending.
   * - Larger than the 1 GiB file limit, or it doesn't fit the storage quota
   *   (the extra bytes, or the whole file once the upload's 24-hour
   *   reservation has lapsed): the file and its object are deleted, then
   *   400 / 403.
   * - Otherwise: the record is marked complete with the real size.
   *
   * Returns the file with signed URLs for immediate access.
   */
  async completeUpload(
    fileId: string,
    dto: CompleteUploadDto,
  ): Promise<FileResponseDto> {
    let rejection: { error: HttpException; storageKey: string } | null = null;

    await this.assertFileNotInDeletedPlan(fileId);

    const file = await this.db.rls(async (tx) => {
      const existingFile = await this.findOneWithPillarCheck(
        tx,
        fileId,
        'modify',
      );

      if (existingFile.uploadStatus === 'complete') {
        return existingFile;
      }

      if (
        existingFile.storageType === 'r2' &&
        dto.parts &&
        dto.parts.length > 0
      ) {
        // Complete multipart upload
        if (!dto.uploadId) {
          throw new BadRequestException(
            'uploadId is required to complete multipart upload',
          );
        }
        await this.r2.completeMultipartUpload(
          existingFile.storageKey,
          dto.uploadId,
          dto.parts,
        );
      }

      // Step 1: read what actually landed in storage.
      const actualSize = await this.r2.getObjectSize(existingFile.storageKey);
      if (actualSize === null) {
        throw new BadRequestException(
          'No uploaded data was found for this file. Upload it before completing.',
        );
      }

      // Step 2: reject sizes the init check would have refused.
      const sizeError = await this.checkStoredSize(
        tx,
        existingFile.sizeBytes,
        actualSize,
        existingFile.createdAt,
      );
      if (sizeError) {
        await this.markDeletedInTx(tx, fileId);
        rejection = { error: sizeError, storageKey: existingFile.storageKey };
        return null;
      }

      // Step 3: mark complete with the real size.
      const [updated] = (await tx
        .update(files)
        .set({
          uploadStatus: 'complete',
          sizeBytes: actualSize,
          updatedAt: new Date(),
        })
        .where(and(eq(files.id, fileId), isNull(files.deletedAt)))
        .returning()) as File[];

      // Deleted while the storage requests above were running.
      if (!updated) {
        throw new NotFoundException(`File with id ${fileId} not found`);
      }

      return updated;
    });

    if (rejection) {
      // The record is marked as deleted, so the purge job will remove it. Drop
      // the bytes now, as they may be over the quota; if that fails, the job
      // deletes them too.
      const { error, storageKey } = rejection;
      try {
        await this.r2.deleteObject(storageKey);
      } catch (deleteError) {
        this.logger.error('Failed to delete rejected upload from storage', {
          fileId,
          storageKey: toLoggableKey(storageKey),
          error:
            deleteError instanceof Error
              ? deleteError.message
              : String(deleteError),
        });
      }
      throw error;
    }

    return this.toFileResponse(file as File);
  }

  /**
   * Check a completed upload's stored size against the file and quota limits.
   *
   * - Over the 1 GiB file limit: always refused.
   * - Reservation still live (pending under 24 hours): usage already counts
   *   the declared size, so only bytes beyond it need room.
   * - Reservation lapsed: usage no longer counts this file at all, so the
   *   whole stored size must fit. Otherwise uploads parked for a day could
   *   be completed one after another without ever being counted.
   *
   * @param declaredBytes - size the client declared at init
   * @param actualBytes - size of the object in storage
   * @param createdAt - when the upload was initiated
   * @returns the error to reject with, or null when the size is allowed
   */
  private async checkStoredSize(
    tx: DrizzleTransaction,
    declaredBytes: number,
    actualBytes: number,
    createdAt: Date,
  ): Promise<HttpException | null> {
    if (actualBytes > MAX_FILE_SIZE_BYTES) {
      return new BadRequestException(
        'The uploaded file is larger than the 1 GB limit.',
      );
    }

    const reservationLapsed =
      createdAt.getTime() <= Date.now() - PENDING_UPLOAD_RESERVATION_MS;
    const bytesNeedingRoom = reservationLapsed
      ? actualBytes
      : actualBytes - declaredBytes;
    if (bytesNeedingRoom <= 0) {
      return null;
    }

    const result = await this.entitlements.canUploadFileSizeInTx(
      tx,
      bytesNeedingRoom,
    );
    return result.allowed ? null : new EntitlementException(result);
  }

  /**
   * List files for an entry. The route method: empty for an entry in a
   * deleted plan, as for an unknown one.
   */
  async findAllForEntry(entryId: string): Promise<File[]> {
    if (await this.isHiddenByDeletedPlan({ type: 'entry', id: entryId })) {
      return [];
    }

    return this.db.rls(async (tx) => {
      return (await tx
        .select()
        .from(files)
        .where(
          and(eq(files.entryId, entryId), isNull(files.deletedAt)),
        )) as File[];
    });
  }

  /**
   * Find files for multiple entries (batch fetch).
   * Used when including files in entry responses.
   *
   * Internal: makes no deleted-plan check of its own. Callers pass ids they
   * read from a plan PlanAccessGuard already allowed.
   */
  async findByEntryIds(entryIds: string[]): Promise<File[]> {
    if (entryIds.length === 0) return [];

    return this.db.rls(async (tx) => {
      return (await tx
        .select()
        .from(files)
        .where(and(inArray(files.entryId, entryIds), isNull(files.deletedAt)))
        .orderBy(files.createdAt)) as File[];
    });
  }

  /**
   * List files for a wish. The route method: empty for a wish in a
   * deleted plan, as for an unknown one.
   */
  async findAllForWish(wishId: string): Promise<File[]> {
    if (await this.isHiddenByDeletedPlan({ type: 'wish', id: wishId })) {
      return [];
    }

    return this.db.rls(async (tx) => {
      return (await tx
        .select()
        .from(files)
        .where(
          and(eq(files.wishId, wishId), isNull(files.deletedAt)),
        )) as File[];
    });
  }

  /**
   * Find files for multiple wishes (batch fetch).
   * Used when including files in wish responses.
   *
   * Internal: makes no deleted-plan check of its own. Callers pass ids they
   * read from a plan PlanAccessGuard already allowed.
   */
  async findByWishIds(wishIds: string[]): Promise<File[]> {
    if (wishIds.length === 0) return [];

    return this.db.rls(async (tx) => {
      return (await tx
        .select()
        .from(files)
        .where(and(inArray(files.wishId, wishIds), isNull(files.deletedAt)))
        .orderBy(files.createdAt)) as File[];
    });
  }

  /**
   * List files for a message. The route method: empty for a message in a
   * deleted plan, as for an unknown one.
   */
  async findAllForMessage(messageId: string): Promise<File[]> {
    if (await this.isHiddenByDeletedPlan({ type: 'message', id: messageId })) {
      return [];
    }

    return this.db.rls(async (tx) => {
      return (await tx
        .select()
        .from(files)
        .where(
          and(eq(files.messageId, messageId), isNull(files.deletedAt)),
        )) as File[];
    });
  }

  /**
   * Find files for multiple messages (batch fetch).
   * Used when including files in message responses.
   *
   * Internal: makes no deleted-plan check of its own. Callers pass ids they
   * read from a plan PlanAccessGuard already allowed.
   */
  async findByMessageIds(messageIds: string[]): Promise<File[]> {
    if (messageIds.length === 0) return [];

    return this.db.rls(async (tx) => {
      return (await tx
        .select()
        .from(files)
        .where(
          and(inArray(files.messageId, messageIds), isNull(files.deletedAt)),
        )
        .orderBy(files.createdAt)) as File[];
    });
  }

  /**
   * Convert files to response DTOs with presigned URLs.
   * Used when including files in entry, wish, or message responses.
   */
  async toFileResponses(fileList: File[]): Promise<FileResponseDto[]> {
    return Promise.all(fileList.map(async (file) => this.toFileResponse(file)));
  }

  /**
   * Convert a single file to response DTO with presigned URLs.
   */
  async toFileResponse(file: File): Promise<FileResponseDto> {
    const base = {
      id: file.id,
      role: file.role,
      parentFileId: file.parentFileId,
      isEncrypted: file.isEncrypted,
    };

    // Only generate URLs for completed uploads
    if (file.uploadStatus !== 'complete') {
      return {
        ...base,
        filename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        storageType: 'r2',
        uploadStatus: file.uploadStatus,
        downloadUrl: null,
        thumbnailUrl: null,
      };
    }

    try {
      const downloadUrl = await this.r2.createPresignedDownloadUrl(
        file.storageKey,
        3600,
      );
      return {
        ...base,
        filename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        storageType: 'r2',
        uploadStatus: file.uploadStatus,
        downloadUrl,
        // Use same URL for image thumbnails
        thumbnailUrl: file.mimeType.startsWith('image/') ? downloadUrl : null,
      };
    } catch {
      return {
        ...base,
        filename: file.filename,
        mimeType: file.mimeType,
        sizeBytes: file.sizeBytes,
        storageType: 'r2',
        uploadStatus: file.uploadStatus,
        downloadUrl: null,
        thumbnailUrl: null,
      };
    }
  }

  /**
   * Find a single file by ID.
   * Checks pillar view access based on file's parent.
   */
  async findOne(id: string): Promise<File> {
    await this.assertFileNotInDeletedPlan(id);

    return this.db.rls(async (tx) => {
      return this.findOneWithPillarCheck(tx, id, 'view');
    });
  }

  private async findOneInTx(tx: DrizzleTransaction, id: string): Promise<File> {
    const [file] = (await tx
      .select()
      .from(files)
      .where(and(eq(files.id, id), isNull(files.deletedAt)))) as File[];

    if (!file) {
      throw new NotFoundException(`File with id ${id} not found`);
    }

    return file;
  }

  /**
   * Determine which pillar a file belongs to based on its parent.
   */
  private getFilePillar(file: File): PillarType {
    if (file.entryId) return 'important_info';
    if (file.wishId) return 'wishes';
    if (file.messageId) return 'messages';
    return 'wishes';
  }

  /**
   * Find a file and verify pillar access.
   * Used by file-scoped endpoints that need to check entitlements.
   */
  private async findOneWithPillarCheck(
    tx: DrizzleTransaction,
    id: string,
    access: 'view' | 'modify',
  ): Promise<File> {
    const file = await this.findOneInTx(tx, id);
    const pillar = this.getFilePillar(file);

    if (access === 'view') {
      await this.entitlements.requireViewPillarAccessInTx(tx, pillar);
    } else {
      await this.entitlements.requirePillarAccessInTx(tx, pillar);
    }

    return file;
  }

  /**
   * Get a download URL for a file.
   * Checks pillar view access based on file's parent.
   */
  async getDownloadUrl(id: string): Promise<DownloadUrlResult> {
    await this.assertFileNotInDeletedPlan(id);

    return this.db.rls(async (tx) => {
      const file = await this.findOneWithPillarCheck(tx, id, 'view');

      if (file.uploadStatus !== 'complete') {
        throw new BadRequestException('File upload is not complete');
      }

      const downloadUrl = await this.r2.createPresignedDownloadUrl(
        file.storageKey,
      );
      return { downloadUrl, expiresIn: 3600 };
    });
  }

  /**
   * Create a shareable link for a file.
   * Checks pillar modify access based on file's parent.
   */
  async createShareLink(
    id: string,
    dto: CreateShareLinkDto,
  ): Promise<ShareLinkResult> {
    await this.assertFileNotInDeletedPlan(id);

    return this.db.rls(async (tx) => {
      const file = await this.findOneWithPillarCheck(tx, id, 'modify');

      if (file.uploadStatus !== 'complete') {
        throw new BadRequestException('File upload is not complete');
      }

      const shareToken = randomBytes(32).toString('base64url');
      const shareExpiresAt = new Date(
        Date.now() + dto.expiresInHours * 60 * 60 * 1000,
      );

      await tx
        .update(files)
        .set({
          accessLevel: 'shareable',
          shareToken,
          shareExpiresAt,
          updatedAt: new Date(),
        })
        .where(eq(files.id, id));

      return {
        shareUrl: `/files/share/${shareToken}`,
        shareToken,
        expiresAt: shareExpiresAt,
      };
    });
  }

  /**
   * Revoke a shareable link for a file.
   * Checks pillar modify access based on file's parent.
   */
  async revokeShareLink(id: string): Promise<File> {
    await this.assertFileNotInDeletedPlan(id);

    return this.db.rls(async (tx) => {
      await this.findOneWithPillarCheck(tx, id, 'modify');

      const [updated] = (await tx
        .update(files)
        .set({
          accessLevel: 'private',
          shareToken: null,
          shareExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(eq(files.id, id))
        .returning()) as File[];

      return updated;
    });
  }

  /**
   * Access a file via share token (public endpoint).
   * Uses bypassRls since this is an unauthenticated request.
   *
   * A share link to a file in a deleted plan answers as an unknown link, and
   * works again if the plan is restored before the link expires.
   */
  async accessSharedFile(token: string): Promise<DownloadUrlResult> {
    // Step 1: find the file the link is for.
    const file = await this.db.bypassRls(async (tx) => {
      const [sharedFile] = await tx
        .select()
        .from(files)
        .where(
          and(
            eq(files.shareToken, token),
            eq(files.accessLevel, 'shareable'),
            isNull(files.deletedAt),
          ),
        );
      return sharedFile;
    });

    if (!file) {
      throw new NotFoundException('Share link not found or expired');
    }

    if (!file.shareExpiresAt || file.shareExpiresAt < new Date()) {
      throw new NotFoundException('Share link not found or expired');
    }

    // Step 2: nothing in a deleted plan is reachable, by link either.
    if (await this.isHiddenByDeletedPlan({ type: 'file', id: file.id })) {
      throw new NotFoundException('Share link not found or expired');
    }

    // Step 3: hand out a download URL.
    const downloadUrl = await this.r2.createPresignedDownloadUrl(
      file.storageKey,
    );
    return { downloadUrl, expiresIn: 3600 };
  }

  /**
   * Delete a file and its child files (such as thumbnails).
   * They disappear at once; DeletedFilesPurgeService deletes the stored
   * objects after a hold.
   * Checks pillar modify access based on file's parent.
   */
  async remove(id: string): Promise<{ deleted: boolean }> {
    await this.assertFileNotInDeletedPlan(id);

    return this.db.rls(async (tx) => {
      await this.findOneWithPillarCheck(tx, id, 'modify');
      await this.markDeletedInTx(tx, id);
      return { deleted: true };
    });
  }

  /**
   * Mark every file of an entry, wish or message as deleted. Call it before
   * deleting the parent, in the same transaction.
   */
  async markParentFilesDeletedInTx(
    tx: DrizzleTransaction,
    parent: FileParent,
  ): Promise<void> {
    const parentColumn = {
      entry: files.entryId,
      wish: files.wishId,
      message: files.messageId,
    }[parent.type];
    await tx
      .update(files)
      .set({ deletedAt: sql`now()` })
      .where(and(eq(parentColumn, parent.id), isNull(files.deletedAt)));
  }

  /** Mark a file as deleted, with its child files at every level. */
  private async markDeletedInTx(
    tx: DrizzleTransaction,
    id: string,
  ): Promise<void> {
    // Wait for child uploads being started, so the update below sees them.
    await tx
      .select({ id: files.id })
      .from(files)
      .where(eq(files.id, id))
      .for('update');

    await tx
      .update(files)
      .set({ deletedAt: sql`now()` })
      .where(
        and(
          isNull(files.deletedAt),
          sql`${files.id} IN (
            WITH RECURSIVE family AS (
              SELECT ${id}::uuid AS id
              UNION
              SELECT child.id FROM files child
              JOIN family ON child.parent_file_id = family.id
            )
            SELECT id FROM family
          )`,
        ),
      );
  }

  /**
   * Generate a unique storage key for a file.
   * Path format: {entries|wishes|messages}/{parentId}/{timestamp}-{random}.{ext}
   */
  private generateStorageKey(parent: FileParent, filename: string): string {
    const timestamp = Date.now();
    const random = randomBytes(8).toString('hex');
    const ext = filename.includes('.') ? filename.split('.').pop() : '';
    const prefix = STORAGE_KEY_PREFIXES[parent.type];
    return `${prefix}/${parent.id}/${timestamp}-${random}${ext ? `.${ext}` : ''}`;
  }
}
