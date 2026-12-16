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
export function readPlanStates(tx: DrizzleTransaction, userIds?: string[]) {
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

/**
 * Run a subscription write in one bypassRls transaction, then push any plan
 * change it made to Loops (after commit; Loops errors are logged, not thrown).
 * @param userIds - users whose plan the write can change
 * @param write - the write; its result is returned
 */
export async function withPlanSync<T>(
  db: DbService,
  email: Pick<EmailService, 'syncPlanChanges'>,
  userIds: string[],
  write: (tx: DrizzleTransaction) => Promise<T>,
): Promise<T> {
  const { result, before, after } = await db.bypassRls(async (tx) => {
    // Lock the rows so a concurrent write for the same user waits, then
    // sees this one's result as its "before" and pushes only a real change.
    const before = await readPlanStates(tx, userIds).for('update', {
      of: subscriptions,
    });
    const result = await write(tx);
    return { result, before, after: await readPlanStates(tx, userIds) };
  });
  await email.syncPlanChanges(before, after);
  return result;
}
