import {
  QuotaFeature,
  SubscriptionStatus,
  SubscriptionTier,
  TierConfig,
} from './entitlements.types';

/**
 * Grace period before a subscription is considered expired.
 * Users have 24 hours after currentPeriodEnd before being downgraded.
 */
export const SUBSCRIPTION_GRACE_PERIOD_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Tiers that never expire (no currentPeriodEnd check needed).
 * These are either free or lifetime access tiers.
 */
export const NON_EXPIRING_TIERS: SubscriptionTier[] = ['free', 'lifetime'];

/**
 * Check if a subscription has expired.
 *
 * - Non-expiring tiers (free, lifetime) never expire.
 * - Explicit `status === 'expired'` from the webhook wins immediately,
 *   even if currentPeriodEnd is somehow in the future.
 * - `status === 'in_grace_period'` honors currentPeriodEnd as-is — RC
 *   already negotiated the provider-side grace (typically 16 days on
 *   App Store); we don't stack our own on top.
 * - Otherwise (status null or 'active') we add a small buffer to absorb
 *   webhook lag and client/server clock skew.
 */
export function isSubscriptionExpired(
  tier: SubscriptionTier,
  currentPeriodEnd: Date | null,
  status: SubscriptionStatus | null = null,
): boolean {
  if (NON_EXPIRING_TIERS.includes(tier)) return false;
  if (status === 'expired') return true;
  if (!currentPeriodEnd) return false;

  if (status === 'in_grace_period') {
    return Date.now() > currentPeriodEnd.getTime();
  }

  const expirationWithGrace =
    currentPeriodEnd.getTime() + SUBSCRIPTION_GRACE_PERIOD_MS;
  return Date.now() > expirationWithGrace;
}

/**
 * Trusted-contact statuses that use one of the plan's trusted_contacts slots.
 * Declined and revoked contacts don't count, so removing someone frees a slot.
 */
export const ACTIVE_TRUSTED_CONTACT_STATUSES = ['pending', 'accepted'] as const;

export const TIER_CONFIG: Record<SubscriptionTier, TierConfig> = {
  free: {
    name: 'Free',
    description: 'Get Oriented',
    // Every section is open on Free; the quotas below are the only limits.
    pillars: ['important_info', 'wishes', 'messages', 'family_access'],
    viewOnlyPillars: [],
    quotas: {
      entries: 5, // Up to 5 Important Information items
      wishes: 3, // Up to 3 wishes and guidance pages
      trusted_contacts: 1, // One person, counting pending invitations
      family_profiles: 0, // One plan in total (own, or for someone else)
      legacy_messages: 2, // Up to 2 legacy messages
      storage_mb: 500, // Document & media uploads
    },
  },
  individual: {
    name: 'Individual',
    description: 'Full individual coverage',
    pillars: ['important_info', 'wishes', 'messages', 'family_access'],
    viewOnlyPillars: [],
    quotas: {
      entries: -1, // Unlimited Important Information
      wishes: -1, // Unlimited wishes
      trusted_contacts: 3, // e.g. a spouse plus two adult children
      family_profiles: 2, // 3 plans in total, e.g. own plus both parents
      legacy_messages: -1, // Unlimited legacy messages
      storage_mb: 10 * 1024, // 10 GB of document & media uploads
    },
  },
  family: {
    name: 'Family',
    description: 'Household-level peace of mind',
    pillars: ['important_info', 'wishes', 'messages', 'family_access'],
    viewOnlyPillars: [],
    quotas: {
      entries: -1, // Unlimited Important Information
      wishes: -1, // Unlimited wishes
      trusted_contacts: -1, // Multiple trusted contacts
      family_profiles: 4, // 5 plans in total
      legacy_messages: -1, // Unlimited legacy messages
      storage_mb: 10 * 1024, // At least as much as Individual
    },
  },
  lifetime: {
    name: 'Lifetime',
    description: 'Early Access lifetime membership',
    pillars: ['important_info', 'wishes', 'messages', 'family_access'],
    viewOnlyPillars: [],
    quotas: {
      entries: -1, // Unlimited Important Information
      wishes: -1, // Unlimited wishes
      trusted_contacts: -1, // Multiple trusted contacts
      family_profiles: 4, // 5 plans in total
      legacy_messages: -1, // Unlimited legacy messages
      storage_mb: 10 * 1024, // At least as much as Individual
    },
  },
};

/**
 * The most plans one account can own on any tier: the first plan plus the
 * largest `family_profiles` quota. Per-plan rate limits are sized from it.
 */
export const MAX_PLANS_PER_ACCOUNT =
  1 +
  Math.max(
    ...Object.values(TIER_CONFIG).map((tier) => tier.quotas.family_profiles),
  );

/** Tiers the paywall compares, in display order. Family isn't on sale. */
export const PAYWALL_TIERS: SubscriptionTier[] = ['free', 'individual'];

export const UPGRADE_PATH: Partial<Record<SubscriptionTier, SubscriptionTier>> =
  {
    free: 'individual',
    individual: 'family',
  };

export const QUOTA_DISPLAY_NAMES: Record<QuotaFeature, string> = {
  entries: 'important information items',
  wishes: 'wishes and guidance items',
  trusted_contacts: 'trusted contacts',
  family_profiles: 'additional plans',
  legacy_messages: 'legacy messages',
  storage_mb: 'storage (MB)',
};

export const PILLAR_DISPLAY_NAMES: Record<string, string> = {
  important_info: 'Important Information',
  wishes: 'Wishes & Guidance',
  messages: 'Legacy Messages',
  family_access: 'Trusted Contacts',
};
