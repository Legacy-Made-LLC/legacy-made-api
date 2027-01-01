import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DbService } from 'src/db/db.service';
import { files } from 'src/schema';
import { R2Service, toLoggableKey } from './r2.service';

/** Objects younger than this are not reported, in milliseconds (7 days). */
export const ORPHAN_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** How many storage keys a log line lists at most. */
const LOGGED_KEYS_LIMIT = 50;

/** Limit on listing the bucket, in milliseconds (10 minutes). */
const LIST_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Reports stored files that no `files` row points to. It never deletes them.
 *
 * Normal deletions keep their row until the stored file is gone, so an orphan
 * means something went wrong: a failed clean-up of a rejected upload, rows
 * removed by hand, or a database that is missing data. A person has to find out
 * which before deleting anything.
 */
@Injectable()
export class OrphanedFilesCheckService {
  private readonly logger = new Logger(OrphanedFilesCheckService.name);

  constructor(
    private readonly db: DbService,
    private readonly r2: R2Service,
  ) {}

  @Cron(CronExpression.EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT)
  async checkOrphanedFiles(): Promise<void> {
    try {
      await this.check(new Date());
    } catch (err) {
      this.logger.error({ msg: 'orphaned_files_check_failed' }, err);
    }
  }

  /**
   * Compare storage with the database, and log an error if there are orphans.
   *
   * @param now - the run's time; objects need to be ORPHAN_MIN_AGE_MS older
   * @throws when storage or the database can't be read
   */
  async check(now: Date): Promise<void> {
    // List storage before reading the database. A file's row is created before
    // its upload, so every listed object's row is already there.
    const objects = await this.r2.listUploadedFiles({
      timeoutMs: LIST_TIMEOUT_MS,
    });
    const knownKeys = await this.findKnownStorageKeys();
    const newestReported = now.getTime() - ORPHAN_MIN_AGE_MS;
    const orphanKeys = objects
      .filter(
        ({ key, lastModified }) =>
          !knownKeys.has(key) && lastModified.getTime() < newestReported,
      )
      .map(({ key }) => key);

    const result = { stored: objects.length, orphaned: orphanKeys.length };
    if (orphanKeys.length === 0) {
      this.logger.log({ msg: 'orphaned_files_none', ...result });
      return;
    }
    this.logger.error({
      msg: 'orphaned_files_found',
      ...result,
      keys: orphanKeys.slice(0, LOGGED_KEYS_LIMIT).map(toLoggableKey),
    });
  }

  /** Every storage key a `files` row points to, deleted files included. */
  private async findKnownStorageKeys(): Promise<Set<string>> {
    const rows = await this.db.bypassRls((tx) =>
      tx.select({ storageKey: files.storageKey }).from(files),
    );
    return new Set(rows.map((row) => row.storageKey));
  }
}
