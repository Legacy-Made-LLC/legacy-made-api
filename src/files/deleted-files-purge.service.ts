import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { and, eq, isNull, lte } from 'drizzle-orm';
import { DbService } from 'src/db/db.service';
import { files } from 'src/schema';
import { R2Service, toLoggableKey } from './r2.service';

/**
 * How long a deleted file stays in storage, in milliseconds (25 days).
 *
 * - R2 can't undo a delete, so this is the only time to recover a file. Keep it
 *   longer than the database's restore window.
 * - The privacy policy promises removal within 30 days of an account deletion.
 *   The days left over are for retrying failed deletes.
 */
export const DELETED_FILE_HOLD_MS = 25 * 24 * 60 * 60 * 1000;

/**
 * Limit on one delete, in milliseconds. Without it, one hung request would keep
 * every later run from starting (`waitForCompletion`).
 */
const DELETE_TIMEOUT_MS = 30 * 1000;

/**
 * Deletes stored files that were marked as deleted (`files.deletedAt`) and whose
 * hold is over.
 *
 * - Works only from that mark. A missing row is never a reason to delete, so a
 *   lost, empty or restored database can't cause a delete.
 * - Safe to run in several instances: deleting an object twice is harmless.
 */
@Injectable()
export class DeletedFilesPurgeService {
  private readonly logger = new Logger(DeletedFilesPurgeService.name);

  constructor(
    private readonly db: DbService,
    private readonly r2: R2Service,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_5AM, { waitForCompletion: true })
  async purgeDeletedFiles(): Promise<void> {
    try {
      await this.purge(new Date());
    } catch (err) {
      this.logger.error({ msg: 'deleted_files_purge_failed' }, err);
    }
  }

  /**
   * Delete every file whose hold is over, one at a time. A file that fails keeps
   * its row, so the next run tries it again.
   *
   * @param now - the run's time; the hold is counted back from it
   */
  async purge(now: Date): Promise<void> {
    const holdEnd = new Date(now.getTime() - DELETED_FILE_HOLD_MS);
    const dueFiles = await this.db.bypassRls((tx) =>
      tx
        .select({ id: files.id, storageKey: files.storageKey })
        .from(files)
        .where(lte(files.deletedAt, holdEnd)),
    );

    let purged = 0;
    for (const { id, storageKey } of dueFiles) {
      try {
        if (await this.isInUse(storageKey)) {
          throw new Error('A file in use has the same storage key');
        }
        // The object goes first: once the row is gone, nothing names it.
        await this.r2.deleteObject(storageKey, {
          timeoutMs: DELETE_TIMEOUT_MS,
        });
        await this.db.bypassRls((tx) =>
          tx.delete(files).where(eq(files.id, id)),
        );
        purged++;
      } catch (err) {
        this.logger.error(
          { msg: 'deleted_file_purge_failed', key: toLoggableKey(storageKey) },
          err,
        );
      }
    }
    this.logger.log({
      msg: 'deleted_files_purged',
      due: dueFiles.length,
      purged,
    });
  }

  /** Whether a file that isn't deleted points to this stored object. */
  private async isInUse(storageKey: string): Promise<boolean> {
    const rows = await this.db.bypassRls((tx) =>
      tx
        .select({ id: files.id })
        .from(files)
        .where(and(eq(files.storageKey, storageKey), isNull(files.deletedAt)))
        .limit(1),
    );
    return rows.length > 0;
  }
}
