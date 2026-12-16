import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { and, inArray, lt, not, sql } from 'drizzle-orm';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { withPlanSync } from '../email/loops-plan';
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
        .where(
          and(
            // Has an expiration date set
            sql`${subscriptions.currentPeriodEnd} IS NOT NULL`,
            // Past the grace period
            lt(subscriptions.currentPeriodEnd, gracePeriodAgo),
            // Is on a paid tier (not free or lifetime)
            not(inArray(subscriptions.tier, NON_EXPIRING_TIERS)),
          ),
        );

      return expired as ExpiredSubscription[];
    });
  }

  /**
   * Downgrade a list of expired subscriptions to the free tier, then push
   * the new plan to Loops (Loops errors are logged, never thrown).
   * Returns the subscriptions that were downgraded: a row renewed or moved
   * to a non-expiring tier since the find is left alone and left out.
   */
  async downgradeExpiredSubscriptions(
    expired: ExpiredSubscription[],
  ): Promise<ExpiredSubscription[]> {
    if (expired.length === 0) {
      return [];
    }

    const ids = expired.map((sub) => sub.id);
    const userIds = expired.map((sub) => sub.userId);
    const gracePeriodAgo = new Date(Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS);

    const updated = await withPlanSync(this.db, this.email, userIds, (tx) =>
      tx
        .update(subscriptions)
        .set({ tier: 'free' })
        .where(
          and(
            inArray(subscriptions.id, ids),
            // Re-check: a renewal or lifetime grant may have committed
            // since the find.
            lt(subscriptions.currentPeriodEnd, gracePeriodAgo),
            not(inArray(subscriptions.tier, NON_EXPIRING_TIERS)),
          ),
        )
        .returning({ id: subscriptions.id }),
    );

    const updatedIds = new Set(updated.map((row) => row.id));
    return expired.filter((sub) => updatedIds.has(sub.id));
  }
}
