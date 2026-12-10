import { asc, isNull, sql } from 'drizzle-orm';
import { plans } from '../schema';

/** Who a dependent plan's subject is to its owner. Stored in plans.for_relationship. */
export const PLAN_RELATIONSHIPS = [
  'mother',
  'father',
  'spouse_partner',
  'grandparent',
  'other',
] as const;

export type PlanRelationship = (typeof PLAN_RELATIONSHIPS)[number];

/** Why a user signed up. Stored in users.signup_intent. */
export type SignupIntent = 'self' | 'other';

/**
 * Sort order that puts a user's oldest plan first. Ties on `created_at` break
 * on `id`, so "the oldest plan" is always the same row.
 *
 * GET /plans/me and the account-level trusted-contact usage both mean this
 * plan, so they must sort the same way.
 *
 * @returns the ORDER BY terms, to spread into `.orderBy()`
 */
export function oldestPlanFirst() {
  return [asc(plans.createdAt), asc(plans.id)] as const;
}

/**
 * How long a deleted plan can still be restored, in days. After that the
 * purge job removes it for good.
 */
export const PLAN_RECOVERY_WINDOW_DAYS = 30;

/**
 * Most deleted plans one account may have in their recovery window at a
 * time. One more delete is refused until a window ends or a plan is restored.
 *
 * A deleted plan keeps everything in it for a restore, and none of it counts
 * toward the account's plan, item or storage limits. Without this, creating
 * and deleting plans in a loop would store without bound.
 */
export const MAX_PLANS_IN_RECOVERY_WINDOW = 10;

/**
 * Pause between two emails of one round of deleted/restored notices, in
 * milliseconds, so a plan with many trusted contacts doesn't reach the email
 * provider as a burst.
 */
export const PLAN_NOTICE_EMAIL_GAP_MS = 500;

/**
 * The recovery window in seconds. A "day" here is exactly 24 hours, so the
 * SQL conditions below and `planPurgeAt` agree whatever the database
 * session's time zone is.
 */
const PLAN_RECOVERY_WINDOW_SECONDS = PLAN_RECOVERY_WINDOW_DAYS * 24 * 60 * 60;

/**
 * When a deleted plan stops being restorable and may be purged.
 *
 * @param deletedAt - `plans.deleted_at` of a plan in its recovery window
 * @returns `deletedAt` plus the recovery window
 */
export function planPurgeAt(deletedAt: Date): Date {
  return new Date(deletedAt.getTime() + PLAN_RECOVERY_WINDOW_SECONDS * 1000);
}

/**
 * Condition: the plan is live (its owner hasn't deleted it).
 *
 * RLS does not hide a deleted plan, so every query that reads `plans` to
 * decide what a request may see or count must include this.
 *
 * @returns a WHERE term on `plans.deleted_at`
 */
export function planIsLive() {
  return isNull(plans.deletedAt);
}

/**
 * Condition: the plan is deleted and can still be restored.
 *
 * - Uses the database clock, like `planRecoveryWindowEnded`, so a plan is
 *   never both restorable and due for purging.
 * - Uses `clock_timestamp()` (the time the row is checked), not `now()` (the
 *   time the transaction started). A restore locks the plan row and then
 *   checks this, so the answer is about a moment when it already holds the
 *   lock, however long it waited for it.
 *
 * @returns a WHERE term on `plans.deleted_at`
 */
export function planInRecoveryWindow() {
  return sql`(${plans.deletedAt} IS NOT NULL AND ${plans.deletedAt} > clock_timestamp() - make_interval(secs => ${PLAN_RECOVERY_WINDOW_SECONDS}))`;
}

/**
 * Condition: the plan is deleted and its recovery window has ended, so it
 * can't be restored and the purge job may remove it.
 *
 * @returns a WHERE term on `plans.deleted_at`
 */
export function planRecoveryWindowEnded() {
  return sql`(${plans.deletedAt} IS NOT NULL AND ${plans.deletedAt} <= clock_timestamp() - make_interval(secs => ${PLAN_RECOVERY_WINDOW_SECONDS}))`;
}
