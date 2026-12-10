import { eq } from 'drizzle-orm';
import type { DrizzleTransaction } from '../db/db.service';
import { Plan, plans, users } from '../schema';
import { oldestPlanFirst } from './plans.constants';

/**
 * Which of a user's plans is their "original plan", read in one statement.
 *
 * The original plan is the one GET /plans/me is pinned to: the account's
 * oldest plan, deleted ones included. App versions from before multi-plan
 * hold one key, and it belongs to that plan.
 */
export interface OriginalPlanState {
  /**
   * The user's oldest plan, deleted ones included (`created_at`, then `id`).
   * Null when they own no plan.
   */
  oldestPlan: Plan | null;
  /**
   * `users.plans_me_retired_at`: set once a purge has removed the account's
   * oldest plan. From then on the account has no original plan.
   */
  plansMeRetiredAt: Date | null;
  /**
   * Id of the original plan: `oldestPlan.id` while `plansMeRetiredAt` is
   * null, otherwise null. The plan may be deleted (in its recovery window).
   */
  originalPlanId: string | null;
}

/** A plan as returned to its owner. */
export type WithOriginalPlanFlag<PlanShape> = PlanShape & {
  /**
   * True for the account's original plan only (see OriginalPlanState). At
   * most one plan has it, and none once that plan was removed for good.
   */
  isOriginalPlan: boolean;
};

/**
 * Read a user's oldest plan and whether the account still has an original
 * plan.
 *
 * GET /plans/me, the purge job and the `isOriginalPlan` flag all use this,
 * so they can't disagree about which plan is the oldest.
 *
 * One statement, so both answers come from the same snapshot: read
 * separately, a purge committing in between could remove the oldest plan
 * after the retired flag was read, and a newer plan would pass for it.
 *
 * @param tx - a transaction that can read the user's row and plans (the
 *   user's own RLS transaction, or one that bypasses RLS)
 * @param userId - the plans' owner
 * @returns the state; all null for a user with no row or no plans
 */
export async function readOriginalPlanStateInTx(
  tx: DrizzleTransaction,
  userId: string,
): Promise<OriginalPlanState> {
  // A user with no plans still gets one row, with `oldestPlan` null.
  const [row] = await tx
    .select({ plansMeRetiredAt: users.plansMeRetiredAt, oldestPlan: plans })
    .from(users)
    .leftJoin(plans, eq(plans.userId, users.id))
    .where(eq(users.id, userId))
    .orderBy(...oldestPlanFirst())
    .limit(1);

  const oldestPlan = row?.oldestPlan ?? null;
  const plansMeRetiredAt = row?.plansMeRetiredAt ?? null;

  return {
    oldestPlan,
    plansMeRetiredAt,
    originalPlanId: plansMeRetiredAt ? null : (oldestPlan?.id ?? null),
  };
}

/**
 * Add `isOriginalPlan` to a plan being returned to its owner.
 *
 * @param plan - one of the owner's plans, live or deleted
 * @param state - the owner's state from `readOriginalPlanStateInTx`
 * @returns the plan with the flag
 */
export function withOriginalPlanFlag<PlanShape extends { id: string }>(
  plan: PlanShape,
  state: Pick<OriginalPlanState, 'originalPlanId'>,
): WithOriginalPlanFlag<PlanShape> {
  return { ...plan, isOriginalPlan: plan.id === state.originalPlanId };
}
