import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Public } from '../auth/auth.guard';
import {
  EntitlementsGuard,
  RequiresPillar,
  RequiresQuota,
  RequiresViewPillar,
} from '../entitlements/entitlements.guard';
import {
  CompleteUploadDto,
  CreateShareLinkDto,
  InitiateUploadDto,
} from './dto';
import {
  FilePlanAccessGuard,
  RequiresAccessLevel,
} from '../plan-access/plan-access.guard';
import { FilesService } from './files.service';
import { ShareTokenPipe } from './share-token.pipe';

/**
 * File routes name an entry, wish, message or file rather than a plan, so
 * FilePlanAccessGuard resolves the plan first. For a trusted contact, quotas
 * and pillars are then checked against the plan owner's tier.
 */
@Controller()
export class FilesController {
  constructor(private readonly filesService: FilesService) {}

  // =========================================================================
  // Entry-scoped endpoints
  // =========================================================================

  /**
   * Initiate a file upload to R2.
   * POST /entries/:entryId/files/upload/init
   *
   * Rate limited: 3 requests/second, 20 requests/minute
   *
   * Quota enforcement happens at two levels:
   * 1. Guard level (@RequiresQuota): Early rejection if user has zero quota
   *    remaining (e.g., free tier or already at capacity). This check only
   *    verifies current < limit, not whether the specific file fits.
   * 2. Service level (requireFileSizeQuotaInTx): Precise check that the
   *    specific file size fits within remaining quota, done within the
   *    same transaction as file record creation.
   */
  @Post('entries/:entryId/files/upload/init')
  @UseGuards(ThrottlerGuard, FilePlanAccessGuard, EntitlementsGuard)
  @RequiresPillar('important_info')
  @RequiresQuota('storage_mb')
  @RequiresAccessLevel('full_edit')
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 20, ttl: 60000 },
  })
  initiateEntryUpload(
    @Param('entryId', ParseUUIDPipe) entryId: string,
    @Body() dto: InitiateUploadDto,
  ) {
    return this.filesService.initiateUpload(
      { type: 'entry', id: entryId },
      dto,
    );
  }

  /**
   * List all files for an entry.
   * GET /entries/:entryId/files
   */
  @Get('entries/:entryId/files')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresViewPillar('important_info')
  findAllForEntry(@Param('entryId', ParseUUIDPipe) entryId: string) {
    return this.filesService.findAllForEntry(entryId);
  }

  // =========================================================================
  // Wish-scoped endpoints
  // =========================================================================

  /**
   * Initiate a file upload to R2 for a wish.
   * POST /wishes/:wishId/files/upload/init
   *
   * Rate limited: 3 requests/second, 20 requests/minute
   *
   * Quota enforcement happens at two levels:
   * 1. Guard level (@RequiresQuota): Early rejection if user has zero quota
   *    remaining (e.g., free tier or already at capacity).
   * 2. Service level (requireFileSizeQuotaInTx): Precise check that the
   *    specific file size fits within remaining quota.
   */
  @Post('wishes/:wishId/files/upload/init')
  @UseGuards(ThrottlerGuard, FilePlanAccessGuard, EntitlementsGuard)
  @RequiresPillar('wishes')
  @RequiresQuota('storage_mb')
  @RequiresAccessLevel('full_edit')
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 20, ttl: 60000 },
  })
  initiateWishUpload(
    @Param('wishId', ParseUUIDPipe) wishId: string,
    @Body() dto: InitiateUploadDto,
  ) {
    return this.filesService.initiateUpload({ type: 'wish', id: wishId }, dto);
  }

  /**
   * List all files for a wish.
   * GET /wishes/:wishId/files
   */
  @Get('wishes/:wishId/files')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresViewPillar('wishes')
  findAllForWish(@Param('wishId', ParseUUIDPipe) wishId: string) {
    return this.filesService.findAllForWish(wishId);
  }

  // =========================================================================
  // Message-scoped endpoints
  // =========================================================================

  /**
   * Initiate a file upload to R2 for a message.
   * POST /messages/:messageId/files/upload/init
   *
   * Rate limited: 3 requests/second, 20 requests/minute
   *
   * Quota enforcement happens at two levels:
   * 1. Guard level (@RequiresQuota): Early rejection if user has zero quota
   *    remaining (e.g., free tier or already at capacity).
   * 2. Service level (requireFileSizeQuotaInTx): Precise check that the
   *    specific file size fits within remaining quota.
   */
  @Post('messages/:messageId/files/upload/init')
  @UseGuards(ThrottlerGuard, FilePlanAccessGuard, EntitlementsGuard)
  @RequiresPillar('messages')
  @RequiresQuota('storage_mb')
  @RequiresAccessLevel('full_edit')
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 20, ttl: 60000 },
  })
  initiateMessageUpload(
    @Param('messageId', ParseUUIDPipe) messageId: string,
    @Body() dto: InitiateUploadDto,
  ) {
    return this.filesService.initiateUpload(
      { type: 'message', id: messageId },
      dto,
    );
  }

  /**
   * List all files for a message.
   * GET /messages/:messageId/files
   */
  @Get('messages/:messageId/files')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresViewPillar('messages')
  findAllForMessage(@Param('messageId', ParseUUIDPipe) messageId: string) {
    return this.filesService.findAllForMessage(messageId);
  }

  // =========================================================================
  // File-scoped endpoints
  // =========================================================================

  /**
   * Complete a file upload.
   * POST /files/:id/complete
   *
   * Pillar access is checked at the service level based on file's parent.
   */
  @Post('files/:id/complete')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresAccessLevel('full_edit')
  completeUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CompleteUploadDto,
  ) {
    return this.filesService.completeUpload(id, dto);
  }

  /**
   * Get file metadata.
   * GET /files/:id
   *
   * Pillar access is checked at the service level based on file's parent.
   */
  @Get('files/:id')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.filesService.findOne(id);
  }

  /**
   * Get a download URL for a file.
   * GET /files/:id/download
   *
   * Pillar access is checked at the service level based on file's parent.
   */
  @Get('files/:id/download')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  getDownloadUrl(@Param('id', ParseUUIDPipe) id: string) {
    return this.filesService.getDownloadUrl(id);
  }

  /**
   * Create a shareable link for a file.
   * POST /files/:id/share
   *
   * Pillar access is checked at the service level based on file's parent.
   */
  @Post('files/:id/share')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresAccessLevel('full_edit')
  createShareLink(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateShareLinkDto,
  ) {
    return this.filesService.createShareLink(id, dto);
  }

  /**
   * Revoke a shareable link for a file.
   * DELETE /files/:id/share
   *
   * Pillar access is checked at the service level based on file's parent.
   */
  @Delete('files/:id/share')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresAccessLevel('full_edit')
  revokeShareLink(@Param('id', ParseUUIDPipe) id: string) {
    return this.filesService.revokeShareLink(id);
  }

  /**
   * Delete a file.
   * DELETE /files/:id
   *
   * Pillar access is checked at the service level based on file's parent.
   */
  @Delete('files/:id')
  @UseGuards(FilePlanAccessGuard, EntitlementsGuard)
  @RequiresAccessLevel('full_edit')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.filesService.remove(id);
  }

  // =========================================================================
  // Public endpoints (no auth required)
  // =========================================================================

  /**
   * Access a shared file via token.
   * GET /files/share/:token
   */
  @Get('files/share/:token')
  @Public()
  accessSharedFile(@Param('token', ShareTokenPipe) token: string) {
    return this.filesService.accessSharedFile(token);
  }
}
