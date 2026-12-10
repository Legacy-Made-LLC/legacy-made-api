import { asc } from 'drizzle-orm';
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
