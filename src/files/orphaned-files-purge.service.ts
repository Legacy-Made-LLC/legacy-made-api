import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiConfigService } from 'src/config/api-config.service';
import { DbService } from 'src/db/db.service';
import { files } from 'src/schema';
import { R2Service } from './r2.service';

/** Objects younger than this are left alone, in milliseconds (7 days). */
export const ORPHAN_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Largest share of stored objects one run may delete. More than this looks
 * like the wrong database or bucket, not like people deleting things.
 */
export const MAX_ORPHAN_SHARE = 0.5;

/** How many storage keys a log line lists at most. */
const LOGGED_KEYS_LIMIT = 50;

/**
 * Limits on the storage requests, in milliseconds. Without them, one hung
 * request would keep every later run from starting (`waitForCompletion`).
 */
const LIST_TIMEOUT_MS = 10 * 60 * 1000;
const DELETE_TIMEOUT_MS = 30 * 1000;

/**
 * A storage key as it may be logged: without its extension, which is whatever
 * followed the last dot in the name the user gave the file.
 */
const toLoggableKey = (key: string): string => key.split('.')[0];

/**
 * Deletes stored files that no `files` row points to any more.
 *
 * Deleting an account, entry, wish or message removes its `files` rows by
 * cascade, which leaves the objects in R2. This job finds them once a day.
 *
 * - Only logs what it would delete until ORPHANED_FILE_PURGE_ENABLED is on.
 * - Safe to run in several instances: deleting an object twice is harmless.
 */
@Injectable()
export class OrphanedFilesPurgeService {
  private readonly logger = new Logger(OrphanedFilesPurgeService.name);
  private readonly purgeEnabled: boolean;

  constructor(
    private readonly db: DbService,
    private readonly r2: R2Service,
    private readonly config: ApiConfigService,
  ) {
    this.purgeEnabled = this.config.get('ORPHANED_FILE_PURGE_ENABLED');
  }

  @Cron(CronExpression.EVERY_DAY_AT_5AM, { waitForCompletion: true })
  async purgeOrphanedFiles(): Promise<void> {
    try {
      await this.purge(new Date());
    } catch (err) {
      this.logger.error({ msg: 'orphaned_files_purge_failed' }, err);
    }
  }

  /**
   * Find the orphaned objects and, when the purge is on, delete them.
   *
   * @param now - the run's time; objects need to be ORPHAN_MIN_AGE_MS older
   * @throws when storage or the database can't be read, or when more than
   *   MAX_ORPHAN_SHARE of the objects look orphaned. Nothing is deleted then.
   */
  async purge(now: Date): Promise<void> {
    // Step 1: list storage before reading the database. A file's row is
    // created before its upload, so every listed object's row is already there.
    const objects = await this.r2.listUploadedFiles({
      timeoutMs: LIST_TIMEOUT_MS,
    });

    // Step 2: keep the old objects that no row points to.
    const knownKeys = await this.findKnownStorageKeys();
    const newestAllowed = now.getTime() - ORPHAN_MIN_AGE_MS;
    const orphanKeys = objects
      .filter(
        ({ key, lastModified }) =>
          !knownKeys.has(key) && lastModified.getTime() < newestAllowed,
      )
      .map(({ key }) => key);

    // Logged before the check below, so its error can be looked into.
    this.logger.log({
      msg: 'orphaned_files_found',
      purgeEnabled: this.purgeEnabled,
      stored: objects.length,
      orphaned: orphanKeys.length,
      keys: orphanKeys.slice(0, LOGGED_KEYS_LIMIT).map(toLoggableKey),
    });

    // Step 3: stop when the result is too large to be believable.
    if (orphanKeys.length > objects.length * MAX_ORPHAN_SHARE) {
      throw new Error(
        `${orphanKeys.length} of ${objects.length} stored files look orphaned; nothing was deleted. Check that the database and the bucket belong together.`,
      );
    }

    // Step 4: delete, one at a time. A failed object is found again tomorrow.
    if (!this.purgeEnabled) return;
    let deleted = 0;
    for (const key of orphanKeys) {
      try {
        await this.r2.deleteObject(key, { timeoutMs: DELETE_TIMEOUT_MS });
        deleted++;
      } catch (err) {
        this.logger.error(
          { msg: 'orphaned_file_delete_failed', key: toLoggableKey(key) },
          err,
        );
      }
    }
    this.logger.log({ msg: 'orphaned_files_purged', deleted });
  }

  /** Every storage key a `files` row points to, whatever its upload status. */
  private async findKnownStorageKeys(): Promise<Set<string>> {
    const rows = await this.db.bypassRls((tx) =>
      tx.select({ storageKey: files.storageKey }).from(files),
    );
    return new Set(rows.map((row) => row.storageKey));
  }
}
