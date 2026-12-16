import { Logger } from '@nestjs/common';
import { eq, inArray } from 'drizzle-orm';
import type { DbService, DrizzleTransaction } from 'src/db/db.service';
import { isSubscriptionExpired } from 'src/entitlements/entitlements.config';
import type {
  SubscriptionStatus,
  SubscriptionTier,
} from 'src/entitlements/entitlements.types';
import { subscriptions, users } from 'src/schema';
import type { EmailService } from './email.service';

/** A user's stored subscription, with the email that identifies their Loops contact. */
export interface PlanState {
  userId: string;
  email: string | null;
  tier: string;
  status: string | null;
  currentPeriodEnd: Date | null;
  updatedAt: Date;
}

/** The plan properties the welcome series filters on in Loops. */
export interface PlanProperties {
  planTier: SubscriptionTier;
  /** True while the user has paid access, including a canceled plan still inside its paid period. */
  subscriptionActive: boolean;
  /** When the tier or active status last changed. Left out to keep the value Loops has. */
  planChangedAt?: Date;
}

/**
 * Read the stored plan state of users who have a subscription row.
 * @param tx - transaction that can read every user's row (bypassRls)
 * @param userIds - users to read; omit to read every user
 * @returns one state per user, ordered by user ID
 */
export function readPlanStates(
  tx: DrizzleTransaction,
  userIds?: string[],
): Promise<PlanState[]> {
  return tx
    .select({
      userId: subscriptions.userId,
      email: users.email,
      tier: subscriptions.tier,
      status: subscriptions.status,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      updatedAt: subscriptions.updatedAt,
    })
    .from(subscriptions)
    .innerJoin(users, eq(users.id, subscriptions.userId))
    .where(userIds ? inArray(subscriptions.userId, userIds) : undefined)
    .orderBy(subscriptions.userId);
}

/**
 * Derive the Loops plan properties from a stored subscription.
 * @param state - the subscription's tier, status and period end
 * @returns planTier as stored, and whether that tier gives paid access now
 */
export function planPropertiesFor(
  state: Pick<PlanState, 'tier' | 'status' | 'currentPeriodEnd'>,
): PlanProperties {
  const tier = state.tier as SubscriptionTier;
  return {
    planTier: tier,
    subscriptionActive:
      tier !== 'free' &&
      !isSubscriptionExpired(
        tier,
        state.currentPeriodEnd,
        state.status as SubscriptionStatus | null,
      ),
  };
}

const logger = new Logger('LoopsPlanSync');

/**
 * After a subscription write commits, bring each user's Loops contact in
 * line with their stored plan, with planChangedAt = now on an update.
 * Comparing against the contact makes a duplicate event a no-op and
 * repairs a contact a failed push left stale.
 * Never throws: a failure is logged so it can't fail the caller.
 * @param userIds - users whose plan the write may have changed
 */
export async function syncStoredPlans(
  db: DbService,
  email: Pick<EmailService, 'syncContactPlan'>,
  userIds: string[],
): Promise<void> {
  try {
    const states = await db.bypassRls((tx) => readPlanStates(tx, userIds));
    for (const state of states) {
      try {
        await email.syncContactPlan(state, new Date());
      } catch (error) {
        logger.error(
          `Failed to sync Loops plan for user ${state.userId}`,
          error,
        );
      }
    }
  } catch (error) {
    logger.error('Failed to read plans for the Loops sync', error);
  }
}
