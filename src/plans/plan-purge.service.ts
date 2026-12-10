import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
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

/** What one purge run did, in plans. */
export interface PlanPurgeCounts {
  /** Removed for good. */
  purged: number;
  /** Left alone: another instance had it, or it was no longer due. */
  skipped: number;
  /** Left for the next run because something failed. */
  failed: number;
}

/**
 * Removes deleted plans for good once their recovery window has ended.
 *
 * - Runs once a day in every API instance. Each plan is claimed with a row
 *   lock (`FOR UPDATE SKIP LOCKED`), so two instances never purge the same
 *   plan and neither waits for the other.
 * - Only a plan whose window has ended by the database clock is touched. The
 *   check is repeated when the plan is claimed.
 * - One plan failing doesn't stop the others.
 */
@Injectable()
export class PlanPurgeService {
  private readonly logger = new Logger(PlanPurgeService.name);

  constructor(
    private readonly db: DbService,
    private readonly r2: R2Service,
  ) {}

  /** Daily run. Never throws; the outcome is logged. */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async purgeExpiredPlans(): Promise<void> {
    try {
      const counts = await this.purgeDuePlans();
      this.logger.log({ msg: 'deleted_plans_purged', ...counts });
    } catch (err) {
      this.logger.error({ msg: 'deleted_plans_purge_failed' }, err);
    }
  }

  /**
   * Purge every plan whose recovery window has ended.
   *
   * @returns how many plans were purged, skipped and failed
   */
  async purgeDuePlans(): Promise<PlanPurgeCounts> {
    // Step 1: the plans that are due, longest-deleted first. No lock yet;
    // each one is checked again when it is claimed.
    const duePlans = await this.db.bypassRls((tx) =>
      tx
        .select({ id: plans.id })
        .from(plans)
        .where(planRecoveryWindowEnded())
        .orderBy(asc(plans.deletedAt), asc(plans.id)),
    );

    // Step 2: one plan at a time, each in its own transaction.
    const counts: PlanPurgeCounts = { purged: 0, skipped: 0, failed: 0 };
    for (const { id: planId } of duePlans) {
      try {
        const outcome = await this.purgePlan(planId);
        counts[outcome] += 1;
      } catch (err) {
        counts.failed += 1;
        this.logger.error(
          { msg: 'deleted_plan_purge_failed', planId },
          err instanceof Error ? err.stack : String(err),
        );
      }
    }

    return counts;
  }

  /**
   * Purge one plan, if it is due and no other instance is purging it.
   *
   * Everything happens in one transaction that holds the plan's row lock:
   * - A failure (storage included) rolls back the database changes, and the
   *   plan stays for the next run. Stored objects already deleted stay
   *   deleted; deleting them again next time is harmless.
   * - A restore can't interleave: it locks the same row, and it refuses a
   *   plan whose window has ended.
   *
   * @param planId - a plan thought to be due
   * @returns 'purged', or 'skipped' when the plan is locked by another
   *   instance, already gone, or not past its recovery window
   * @throws when a stored object can't be deleted or a query fails
   */
  async purgePlan(planId: string): Promise<'purged' | 'skipped'> {
    return this.db.bypassRls(async (tx) => {
      // Step 1: claim the plan. The window check here, not the caller's
      // list, decides whether it may be purged.
      const [plan] = await tx
        .select({ id: plans.id, userId: plans.userId })
        .from(plans)
        .where(and(eq(plans.id, planId), planRecoveryWindowEnded()))
        .for('update', { skipLocked: true });
      if (!plan) {
        return 'skipped';
      }

      // Step 2: stored objects first. The rows that name them go with the
      // plan, so after that nothing could find the objects again.
      const storageKeys = await this.findStorageKeysInTx(tx, planId);
      await this.deleteStoredObjects(planId, storageKeys);

      // Step 3: if this is the account's oldest plan (deleted ones
      // included), GET /plans/me must keep answering "update the app" after
      // the row is gone. See PlansService.getOrCreate.
      const { oldestPlan } = await readOriginalPlanStateInTx(tx, plan.userId);
      if (oldestPlan?.id === planId) {
        await tx
          .update(users)
          .set({ plansMeRetiredAt: sql`now()` })
          .where(
            and(eq(users.id, plan.userId), isNull(users.plansMeRetiredAt)),
          );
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

      // Step 5: the plan row. Foreign keys cascade to its entries, wishes,
      // messages, progress, trusted contacts, activity log and key copies,
      // and from entries, wishes and messages to their file rows.
      await tx.delete(plans).where(eq(plans.id, planId));

      return 'purged';
    });
  }

  /**
   * The storage keys of every file in a plan, whatever its upload status.
   *
   * @param tx - the purge transaction (RLS bypassed)
   * @param planId - the plan being purged
   * @returns one key per file row, children (such as thumbnails) included
   */
  private async findStorageKeysInTx(
    tx: DrizzleTransaction,
    planId: string,
  ): Promise<string[]> {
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
    // list, but the file rows cascade by parent too, so follow that link.
    const storageKeyByFileId = new Map(
      attachedFiles.map((file) => [file.id, file.storageKey]),
    );
    let parentIds = [...storageKeyByFileId.keys()];
    while (parentIds.length > 0) {
      const childFiles = await tx
        .select({ id: files.id, storageKey: files.storageKey })
        .from(files)
        .where(inArray(files.parentFileId, parentIds));
      parentIds = [];
      for (const child of childFiles) {
        if (!storageKeyByFileId.has(child.id)) {
          storageKeyByFileId.set(child.id, child.storageKey);
          parentIds.push(child.id);
        }
      }
    }

    return [...storageKeyByFileId.values()];
  }

  /**
   * Delete a plan's stored objects, a few at a time.
   *
   * Every key is tried even after a failure, so one bad object doesn't keep
   * the rest around until the next run.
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
        batch.map((storageKey) => this.r2.deleteObject(storageKey)),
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
      throw new Error(
        `${failedCount} of ${storageKeys.length} stored objects could not be deleted for plan ${planId}: ${reason}`,
      );
    }
  }
}
