export type SubscriptionTier = 'free' | 'individual' | 'family' | 'lifetime';

/**
 * Webhook-derived lifecycle state for a paid subscription. NULL for users
 * who have never had a paid subscription (free tier by default). Mirrors
 * the CHECK constraint on subscriptions.status.
 */
export type SubscriptionStatus = 'active' | 'in_grace_period' | 'expired';

export type Pillar =
  | 'important_info' // Entries
  | 'wishes' // Wishes & Guidance
  | 'messages' // Legacy Messages
  | 'family_access'; // Trusted Contacts

export type QuotaFeature =
  | 'entries' // Important Information items
  | 'wishes' // Wishes & Guidance items
  | 'trusted_contacts' // People who can view a plan (counted per plan)
  | 'family_profiles' // Plans owned beyond the first
  | 'legacy_messages' // Written/audio/video messages
  | 'storage_mb'; // Document & media storage

export interface TierConfig {
  name: string;
  description: string;
  pillars: Pillar[]; // Pillars user can edit/create content in
  viewOnlyPillars: Pillar[]; // Pillars user can view but not edit
  quotas: Record<QuotaFeature, number>; // -1 = unlimited
}

export interface EntitlementResult {
  allowed: boolean;
  reason?: 'feature_locked' | 'quota_exceeded';
  message?: string;
  details?: {
    feature: Pillar | QuotaFeature;
    tier: SubscriptionTier;
    limit?: number;
    current?: number;
    requested?: number; // Amount being requested (e.g., file size in MB)
    upgradeRequired: boolean;
    suggestedTier?: SubscriptionTier;
  };
}

export interface EntitlementInfo {
  tier: SubscriptionTier;
  tierName: string;
  tierDescription: string;
  pillars: Pillar[]; // Pillars user can edit/create in
  viewOnlyPillars: Pillar[]; // Pillars user can only view
  quotas: {
    feature: QuotaFeature;
    displayName: string;
    limit: number;
    current: number;
    unlimited: boolean;
  }[];
  /**
   * Lifecycle metadata derived from the RC webhook pipeline. Optional so
   * older clients that ignore it continue to work. `null` status + `null`
   * currentPeriodEnd is the default for free/never-paid users.
   */
  subscription: {
    status: SubscriptionStatus | null;
    /** ISO date string; null when no paid period is in force. */
    currentPeriodEnd: string | null;
    /**
     * True when the user has cancelled but retains access through
     * currentPeriodEnd. UI can surface "cancels on X" without changing
     * tier/access.
     */
    cancellationPending: boolean;
  };
  /**
   * Set while a community, not the person's own subscription, gives them this
   * tier. Optional, so older apps that ignore it keep working. Never sent to
   * someone looking at another person's plan.
   */
  providedBy?: {
    name: string;
    /** ISO date full access ends; null while nothing is ending */
    endsAt: string | null;
  };
}

/**
 * Limits of one sellable tier, for the paywall's plan comparison.
 * Quotas use -1 for unlimited and MB for storage, as in TierConfig.
 */
export interface TierSummary {
  tier: SubscriptionTier;
  name: string;
  pillars: Pillar[];
  quotas: Record<QuotaFeature, number>;
}
