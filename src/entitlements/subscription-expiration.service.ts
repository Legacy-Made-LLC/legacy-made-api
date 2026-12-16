import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { and, inArray, lt, not } from 'drizzle-orm';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { syncStoredPlans } from '../email/loops-plan';
import { subscriptions } from '../schema';
import {
  NON_EXPIRING_TIERS,
  SUBSCRIPTION_GRACE_PERIOD_MS,
} from './entitlements.config';

export interface ExpiredSubscription {
  id: string;
  userId: string;
  tier: string;
  currentPeriodEnd: Date;
}

/**
 * Subscriptions on an expiring tier whose period ended before the cutoff.
 * A null period end never matches.
 * @param cutoff - now minus the grace period
 */
function expiredWhere(cutoff: Date) {
  return and(
    lt(subscriptions.currentPeriodEnd, cutoff),
    not(inArray(subscriptions.tier, NON_EXPIRING_TIERS)),
  );
}

@Injectable()
export class SubscriptionExpirationService {
  private readonly logger = new Logger(SubscriptionExpirationService.name);

  constructor(
    private readonly db: DbService,
    private readonly email: EmailService,
  ) {}

  /**
   * Scheduled job that runs every hour to find and downgrade expired subscriptions.
   * Subscriptions are considered expired when:
   * - currentPeriodEnd + 24 hour grace period < now
   * - tier is not in NON_EXPIRING_TIERS (free, lifetime)
   */
  @Cron(CronExpression.EVERY_HOUR)
  async handleExpiredSubscriptions(): Promise<void> {
    this.logger.log('Checking for expired subscriptions...');

    try {
      const expired = await this.findExpiredSubscriptions();

      if (expired.length === 0) {
        this.logger.log('No expired subscriptions found');
        return;
      }

      this.logger.log(`Found ${expired.length} expired subscription(s)`);

      const downgraded = await this.downgradeExpiredSubscriptions(expired);

      this.logger.log(
        `Downgraded ${downgraded.length} subscription(s) to free tier`,
      );

      // Log each downgraded subscription for audit trail
      for (const sub of downgraded) {
        this.logger.log(
          `Downgraded user ${sub.userId} from ${sub.tier} to free (expired: ${sub.currentPeriodEnd.toISOString()})`,
        );
      }

      // TODO: Emit events for email notifications
      // e.g., this.eventEmitter.emit('subscription.expired', downgraded);
    } catch (error) {
      this.logger.error('Failed to process expired subscriptions', error);
    }
  }

  /**
   * Find all subscriptions that have expired (past grace period) and are on paid tiers.
   */
  async findExpiredSubscriptions(): Promise<ExpiredSubscription[]> {
    const gracePeriodAgo = new Date(Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS);

    return this.db.bypassRls(async (tx) => {
      const expired = await tx
        .select({
          id: subscriptions.id,
          userId: subscriptions.userId,
          tier: subscriptions.tier,
          currentPeriodEnd: subscriptions.currentPeriodEnd,
        })
        .from(subscriptions)
        .where(expiredWhere(gracePeriodAgo));

      return expired as ExpiredSubscription[];
    });
  }

  /**
   * Downgrade a list of expired subscriptions to the free tier, then sync
   * each downgraded user's Loops contact (Loops errors are logged, never
   * thrown). Expiry is re-checked in the update, so a renewal or lifetime
   * grant since the find is left alone.
   * @returns the subscriptions that were downgraded
   */
  async downgradeExpiredSubscriptions(
    expired: ExpiredSubscription[],
  ): Promise<ExpiredSubscription[]> {
    if (expired.length === 0) {
      return [];
    }

    const ids = expired.map((sub) => sub.id);
    const gracePeriodAgo = new Date(Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS);

    const updated = await this.db.bypassRls((tx) =>
      tx
        .update(subscriptions)
        .set({ tier: 'free' })
        .where(
          and(inArray(subscriptions.id, ids), expiredWhere(gracePeriodAgo)),
        )
        .returning({ id: subscriptions.id, userId: subscriptions.userId }),
    );
    await syncStoredPlans(
      this.db,
      this.email,
      updated.map((row) => row.userId),
    );

    const updatedIds = new Set(updated.map((row) => row.id));
    return expired.filter((sub) => updatedIds.has(sub.id));
  }
}
