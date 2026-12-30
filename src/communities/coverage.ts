/**
 * What a community covers, and until when.
 *
 * A community pays per apartment. Each apartment has a code, and a few
 * accounts can claim it. Nothing about an end date is stored per family: it
 * is always worked out from the date the community has paid through, so
 * renewing brings everyone back and nobody is missed.
 *
 *   paid through ─ 30 days late ─▶ full access ends ─ wind-down ─▶ Free limits
 *
 * - The wind-down is as long as the community has paid for, from 30 to 90
 *   days. One monthly payment gives 30, a year gives 90.
 * - A free pilot that ends has no late payment to wait for, and gives 30.
 * - A cancelled community skips the 30 days for a late payment.
 * - An apartment that moved out has its own wind-down, from the move.
 * - Coverage only raises limits. It never opens anyone's plan.
 */
import { type SQL, sql } from 'drizzle-orm';
import type { SubscriptionTier } from 'src/entitlements/entitlements.types';

/** A late payment changes nothing for families for this long. */
export const LATE_PAYMENT_DAYS = 30;
/**
 * Families keep full access for a while after a community or a move ends it:
 * as long as the community has paid for, within these limits.
 */
export const SHORTEST_WIND_DOWN_DAYS = 30;
export const LONGEST_WIND_DOWN_DAYS = 90;

/** One account's coverage, as read from the database. */
export interface Coverage {
  communityName: string;
  tier: SubscriptionTier;
  /** ISO date. After this the wind-down is running. */
  fullUntil: string;
  /** ISO date. After this only the person's own subscription counts. */
  endsAt: string;
}

const days = (n: number) => sql.raw(`interval '${n} days'`);

/** When a community on its own (`c`) stops being current. */
export const communityCurrentUntil = sql`(
  c.paid_through + CASE
    WHEN c.cancelled_at IS NULL AND c.first_paid_at IS NOT NULL
    THEN ${days(LATE_PAYMENT_DAYS)} ELSE interval '0' END
)`;

/** How long the wind-down of a community (`c`) is. Never paid means a pilot. */
export const windDown = sql`(
  CASE WHEN c.first_paid_at IS NULL THEN ${days(SHORTEST_WIND_DOWN_DAYS)}
  ELSE GREATEST(
    ${days(SHORTEST_WIND_DOWN_DAYS)},
    LEAST(${days(LONGEST_WIND_DOWN_DAYS)}, c.paid_through - c.first_paid_at)
  ) END
)`;

/** When an apartment stops being current (`p`): its community's date, or its own move. */
const fullUntil = sql`LEAST(p.moved_out_at, ${communityCurrentUntil})`;

/** Coverage `a` belongs to this user: linked, or claimed with their email. */
const belongsTo = (userId: SQL) => sql`(
  a.user_id = ${userId}
  OR (a.user_id IS NULL AND a.email = (
    SELECT lower(u.email) FROM users u WHERE u.id = ${userId}
  ))
)`;

/**
 * A user's best current coverage as one JSON column, or null. Add it to a
 * query that already reads the user, so there is no extra round trip.
 *
 * @param userId - the user ID, or its full column name in the query around it
 */
export const coverageOf = (userId: SQL): SQL<Coverage | null> => sql`(
  SELECT json_build_object(
    'communityName', c.display_name,
    'tier', c.tier,
    'fullUntil', ${fullUntil},
    'endsAt', ${fullUntil} + ${windDown}
  )
  FROM community_accounts a
  JOIN community_apartments p ON p.id = a.apartment_id
  JOIN communities c ON c.id = p.community_id
  WHERE a.removed_at IS NULL
    AND ${belongsTo(userId)}
    AND ${fullUntil} + ${windDown} > now()
  ORDER BY ${fullUntil} > now() DESC, ${fullUntil} + ${windDown} DESC
  LIMIT 1
)`;

const RANK: Record<SubscriptionTier, number> = {
  free: 0,
  individual: 1,
  family: 2,
  lifetime: 3,
};

/** True once the community or apartment has ended and the wind-down is running. */
export const isEnding = (coverage: Coverage, now = Date.now()) =>
  Date.parse(coverage.fullUntil) <= now;

export interface EffectiveTier {
  tier: SubscriptionTier;
  /** Set when the coverage, not their own subscription, gives them the tier */
  coverage: Coverage | null;
}

/**
 * The better of someone's own subscription and their coverage.
 * On a tie the community counts, so they can stop paying themselves, unless
 * it's ending: then their own subscription is the one that lasts.
 */
export function bestTier(
  own: SubscriptionTier,
  coverage: Coverage | null | undefined,
): EffectiveTier {
  if (!coverage) return { tier: own, coverage: null };
  const difference = RANK[coverage.tier] - RANK[own];
  return difference > 0 || (difference === 0 && !isEnding(coverage))
    ? { tier: coverage.tier, coverage }
    : { tier: own, coverage: null };
}
