import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { SentryCron } from '@sentry/nestjs';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { ApiConfigService } from '../config/api-config.service';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { R2Service } from '../files/r2.service';
import {
  encryptedDeks,
  entries,
  files,
  keyRecoveryEvents,
  KeyRecoveryEventType,
  messages,
  plans,
  users,
  wishes,
} from '../schema';
import { readOriginalPlanStateInTx } from './original-plan';
import { planRecoveryWindowEnded } from './plans.constants';

/** How many stored objects are deleted at once. */
const STORAGE_DELETE_BATCH_SIZE = 10;

/**
 * How long one stored object's delete may take, retries included, in
 * milliseconds. A storage request that hangs fails after this, so it can't
 * stall the whole run; the plan is then left for the next run.
 */
export const STORAGE_DELETE_TIMEOUT_MS = 30_000;

/** What one purge run did, in plans. */
export interface PlanPurgeCounts {
  /** Removed for good. */
  purged: number;
  /**
   * Left alone: another instance had it, it was being restored, its owner's
   * row was locked, or it was no longer due.
   */
  skipped: number;
  /** Left for the next run because something failed. */
  failed: number;
}

/**
 * Removes deleted plans for good once their recovery window has ended.
 *
 * - Runs once a day in every API instance, unless `PLAN_PURGE_ENABLED` is
 *   off.
 * - Only a plan whose window has ended by the database clock is touched. The
 *   check is made with the plan row locked, before its stored objects are
 *   deleted, and again when the row is claimed for removal.
 * - No transaction is open while storage is called. A slow or hung storage
 *   request must never hold a database transaction or a row lock.
 * - The owner's user row and the plan row are locked with `SKIP LOCKED`,
 *   so two instances never remove the same plan and the job never waits for
 *   either row: a plan whose rows are held is left for the next run. Two
 *   instances may delete the same stored objects, which is harmless.
 * - Deleting the plan row can still wait briefly on one of the plan's child
 *   rows, when a key change or a contact's account deletion holds it.
 * - One plan failing doesn't stop the others.
 */
@Injectable()
export class PlanPurgeService {
  private readonly logger = new Logger(PlanPurgeService.name);
  private readonly purgeEnabled: boolean;

  constructor(
    private readonly db: DbService,
    private readonly r2: R2Service,
    private readonly config: ApiConfigService,
  ) {
    this.purgeEnabled = this.config.get('PLAN_PURGE_ENABLED');
  }

  /**
   * Daily run. Does nothing, and says so in the log, when the purge is
   * turned off (`PLAN_PURGE_ENABLED`; see "Rolling back" in
   * docs/plan-deletion.md).
   *
   * @throws when the run fails as a whole (the due plans can't be listed),
   *   after logging it, so the Sentry cron monitor records a failed run.
   *   Nest's scheduler catches it. A single plan failing doesn't throw.
   */
  // waitForCompletion: a slow run is never overlapped by the next one.
  @Cron(CronExpression.EVERY_DAY_AT_4AM, { waitForCompletion: true })
  // Sentry alerts when a run is missed or overruns; schedule comes from @Cron.
  @SentryCron('plan-purge', { checkinMargin: 30, maxRuntime: 120 })
  async purgeExpiredPlans(): Promise<void> {
    if (!this.purgeEnabled) {
      this.logger.warn({ msg: 'deleted_plans_purge_disabled' });
      return;
    }

    try {
      const counts = await this.purgeDuePlans();
      this.logger.log({ msg: 'deleted_plans_purged', ...counts });
    } catch (err) {
      this.logger.error({ msg: 'deleted_plans_purge_failed' }, err);
      throw err;
    }
  }

  /**
   * Purge every plan whose recovery window has ended.
   *
   * @returns how many plans were purged, skipped and failed
   */
  async purgeDuePlans(): Promise<PlanPurgeCounts> {
    // Step 1: the plans that are due, longest-deleted first. No lock yet;
    // each one is checked again before anything of it is removed.
    const duePlans = await this.db.bypassRls((tx) =>
      tx
        .select({ id: plans.id })
        .from(plans)
        .where(planRecoveryWindowEnded())
        .orderBy(asc(plans.deletedAt), asc(plans.id)),
    );

    // Step 2: one plan at a time.
    const counts: PlanPurgeCounts = { purged: 0, skipped: 0, failed: 0 };
    for (const { id: planId } of duePlans) {
      try {
        const outcome = await this.purgePlan(planId);
        counts[outcome] += 1;
      } catch (err) {
        counts.failed += 1;
        // The error itself, so its cause and stack reach Sentry. Ids only:
        // nothing here names a person.
        this.logger.error({ msg: 'deleted_plan_purge_failed', planId }, err);
      }
    }

    return counts;
  }

  /**
   * Purge one plan, if it is due and no other instance is removing it.
   *
   * Three steps, with no transaction open during the second:
   * 1. Short transaction: lock the plan row for a moment, check the plan is
   *    past its window and read its files. A plan whose row is held (by a
   *    restore, or another instance) is skipped.
   * 2. No transaction: delete the stored objects.
   * 3. Short transaction: claim the plan row, then remove its file rows and
   *    the plan.
   *
   * Why the objects may go before the rows: a plan that step 1 found past
   * its window can never be live again.
   * - `deleted_at` is written only by delete and restore.
   * - Restore locks the plan row, then checks the window. Step 1 takes the
   *   same lock, so a restore either holds the row (step 1 skips the plan)
   *   or gets it after step 1 and is refused.
   * - Nothing can add a file to a deleted plan, so the files read in step 1
   *   are all of them. If one were missed, `files_parent_or_deleted_check`
   *   would refuse step 3, and the next run would include it.
   *
   * The files don't wait for DeletedFilesPurgeService: the plan's recovery
   * window is longer than that job's hold (`DELETED_FILE_HOLD_MS`). Deleting a
   * plan must not set `files.deletedAt`, or the job would delete the files of a
   * plan that can still be restored.
   *
   * What a failure leaves:
   * - Storage fails: every row stays, and the next run tries again. Objects
   *   already deleted stay deleted; deleting them again is harmless.
   * - Two instances at once: both may delete the objects, one removes the
   *   row, the other answers 'skipped'.
   *
   * @param planId - a plan thought to be due
   * @returns 'purged', or 'skipped' when the plan is not past its recovery
   *   window, already gone, being restored, being removed by another
   *   instance, or its owner's row is locked by something else
   * @throws when a stored object can't be deleted or a query fails
   */
  async purgePlan(planId: string): Promise<'purged' | 'skipped'> {
    // Step 1: is the plan due, and which objects does it have? The window
    // check here, not the caller's list, decides whether anything is deleted.
    const planFiles = await this.db.bypassRls(async (tx) => {
      // The row lock is what makes this safe against a restore that began
      // inside the window and hasn't committed: that restore holds the row,
      // so the plan is skipped here. A restore that comes later gets the row
      // only after this check and is refused, the window having ended.
      const [duePlan] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(and(eq(plans.id, planId), planRecoveryWindowEnded()))
        .for('update', { skipLocked: true });
      return duePlan ? this.findFilesInTx(tx, planId) : null;
    });
    if (planFiles === null) {
      return 'skipped';
    }

    // Step 2: stored objects, with no transaction open. They go first: the
    // rows that name them go with the plan, and after that nothing could
    // find the objects again.
    await this.deleteStoredObjects(
      planId,
      planFiles.map((file) => file.storageKey),
    );

    // Step 3: the rows.
    return this.db.bypassRls((tx) =>
      this.removeClaimedPlanInTx(
        tx,
        planId,
        planFiles.map((file) => file.id),
      ),
    );
  }

  /**
   * Claim a plan whose stored objects are gone, and remove it.
   *
   * @param tx - a short transaction with RLS bypassed
   * @param planId - the plan to remove
   * @param fileIds - its file rows, whose stored objects are already deleted
   * @returns 'purged', or 'skipped' when the plan's or its owner's row is
   *   held, or the plan is already gone
   */
  private async removeClaimedPlanInTx(
    tx: DrizzleTransaction,
    planId: string,
    fileIds: string[],
  ): Promise<'purged' | 'skipped'> {
    // Step 1: lock the owner's row before the plan's.
    // - Deleting an account locks the user row first, then the file rows, then
    //   the plan row through the cascade.
    // - Step 3 may update the user row. With the plan row taken first, the
    //   two could wait on each other, and Postgres would end one of them.
    // - Never waited for (`SKIP LOCKED`): a held user row must not stall the
    //   run. No row comes back when the row is held (a key change, an
    //   account being deleted, another instance on this owner's plans) or
    //   when the plan or its owner is already gone. The plan is left for the
    //   next run either way.
    const [owner] = await tx
      .select({ id: users.id })
      .from(users)
      .where(
        eq(
          users.id,
          sql`(select ${plans.userId} from ${plans} where ${plans.id} = ${planId})`,
        ),
      )
      .for('no key update', { skipLocked: true });
    if (!owner) {
      return 'skipped';
    }

    // Step 2: claim the row, checking the window once more. A restore locks
    // the same row, and refuses a plan whose window has ended.
    const [plan] = await tx
      .select({ id: plans.id, userId: plans.userId })
      .from(plans)
      .where(and(eq(plans.id, planId), planRecoveryWindowEnded()))
      .for('update', { skipLocked: true });
    if (!plan) {
      return 'skipped';
    }

    // Step 3: if this is the account's oldest plan (deleted ones included),
    // GET /plans/me must keep answering "update the app" after the row is
    // gone. See PlansService.getOrCreate.
    const { oldestPlan } = await readOriginalPlanStateInTx(tx, plan.userId);
    if (oldestPlan?.id === planId) {
      await tx
        .update(users)
        .set({ plansMeRetiredAt: sql`now()` })
        .where(and(eq(users.id, plan.userId), isNull(users.plansMeRetiredAt)));
    }

    // Step 4: the plan's escrow key copy goes with the plan. Record it the
    // way turning recovery off does (EncryptionService.revokeEscrow), which
    // makes no KMS call either. No email: the owner was told at deletion.
    const [escrowCopy] = await tx
      .select({ id: encryptedDeks.id })
      .from(encryptedDeks)
      .where(
        and(
          eq(encryptedDeks.planId, planId),
          eq(encryptedDeks.dekType, 'escrow'),
        ),
      )
      .limit(1);
    if (escrowCopy) {
      await tx.insert(keyRecoveryEvents).values({
        userId: plan.userId,
        eventType: 'escrow_revoked' satisfies KeyRecoveryEventType,
        details: { planId, reason: 'plan_purged' },
      });
    }

    // Step 5: the file rows. They don't go with their entry, wish or message,
    // and `files_parent_or_deleted_check` refuses the plan's delete while one
    // is left unmarked.
    if (fileIds.length > 0) {
      await tx.delete(files).where(inArray(files.id, fileIds));
    }

    // Step 6: the plan row. Foreign keys cascade to its entries, wishes,
    // messages, progress, trusted contacts, activity log and key copies.
    await tx.delete(plans).where(eq(plans.id, planId));

    return 'purged';
  }

  /**
   * Every file in a plan, whatever its upload status. Files deleted on their
   * own are included while their entry, wish or message exists; the others are
   * left to DeletedFilesPurgeService.
   *
   * @param tx - a short transaction with RLS bypassed
   * @param planId - the plan being purged
   * @returns one item per file row, children (such as thumbnails) included
   */
  private async findFilesInTx(
    tx: DrizzleTransaction,
    planId: string,
  ): Promise<{ id: string; storageKey: string }[]> {
    // Step 1: files attached to the plan's entries, wishes and messages.
    const attachedFiles = await tx
      .select({ id: files.id, storageKey: files.storageKey })
      .from(files)
      .leftJoin(entries, eq(files.entryId, entries.id))
      .leftJoin(wishes, eq(files.wishId, wishes.id))
      .leftJoin(messages, eq(files.messageId, messages.id))
      .where(
        or(
          eq(entries.planId, planId),
          eq(wishes.planId, planId),
          eq(messages.planId, planId),
        ),
      );

    // Step 2: their child files, level by level. A child normally hangs off
    // the same entry, wish or message as its parent and is already in the
    // list, but follow the parent link too, so none is left behind.
    const filesById = new Map(attachedFiles.map((file) => [file.id, file]));
    let parentIds = [...filesById.keys()];
    while (parentIds.length > 0) {
      const childFiles = await tx
        .select({ id: files.id, storageKey: files.storageKey })
        .from(files)
        .where(inArray(files.parentFileId, parentIds));
      parentIds = [];
      for (const child of childFiles) {
        if (!filesById.has(child.id)) {
          filesById.set(child.id, child);
          parentIds.push(child.id);
        }
      }
    }

    return [...filesById.values()];
  }

  /**
   * Delete a plan's stored objects, a few at a time. Call it with no
   * transaction open.
   *
   * - Every key is tried even after a failure, so one bad object doesn't
   *   keep the rest around until the next run.
   * - Each delete gives up after STORAGE_DELETE_TIMEOUT_MS.
   *
   * @param planId - the plan being purged, for the log
   * @param storageKeys - the object keys to delete
   * @throws when any object couldn't be deleted, so the plan isn't purged
   */
  private async deleteStoredObjects(
    planId: string,
    storageKeys: string[],
  ): Promise<void> {
    let failedCount = 0;
    let firstFailure: unknown;

    for (
      let start = 0;
      start < storageKeys.length;
      start += STORAGE_DELETE_BATCH_SIZE
    ) {
      const batch = storageKeys.slice(start, start + STORAGE_DELETE_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((storageKey) =>
          this.r2.deleteObject(storageKey, {
            timeoutMs: STORAGE_DELETE_TIMEOUT_MS,
          }),
        ),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          failedCount += 1;
          firstFailure ??= result.reason;
        }
      }
    }

    if (failedCount > 0) {
      const reason =
        firstFailure instanceof Error
          ? firstFailure.message
          : String(firstFailure);
      // The first failure rides along as the cause, so it reaches Sentry.
      throw new Error(
        `${failedCount} of ${storageKeys.length} stored objects could not be deleted for plan ${planId}: ${reason}`,
        { cause: firstFailure },
      );
    }
  }
}
