import { Injectable, Logger } from '@nestjs/common';
import { and, count, eq, gt, inArray, ne, or, sum } from 'drizzle-orm';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { oldestPlanFirst, planIsLive } from '../plans/plans.constants';
import {
  entries,
  files,
  messages,
  plans,
  subscriptions,
  trustedContacts,
  wishes,
} from '../schema';
import {
  ACTIVE_TRUSTED_CONTACT_STATUSES,
  NON_EXPIRING_TIERS,
  PILLAR_DISPLAY_NAMES,
  QUOTA_DISPLAY_NAMES,
  SUBSCRIPTION_GRACE_PERIOD_MS,
  TIER_CONFIG,
  UPGRADE_PATH,
} from './entitlements.config';
import { EntitlementException } from './entitlements.exception';
import {
  EntitlementInfo,
  EntitlementResult,
  Pillar,
  QuotaFeature,
  SubscriptionStatus,
  SubscriptionTier,
} from './entitlements.types';

/**
 * How long an unfinished upload keeps counting toward storage, in ms. Long
 * enough to cover any real upload; after that the record is treated as
 * abandoned.
 */
export const PENDING_UPLOAD_RESERVATION_MS = 24 * 60 * 60 * 1000;

/** Quotas counted over every plan a user owns, not per plan. */
const ACCOUNT_WIDE_QUOTAS: ReadonlySet<QuotaFeature> = new Set([
  'entries',
  'wishes',
  'legacy_messages',
  'storage_mb',
]);

/** Shown when an account already owns every plan its tier includes. */
const PLAN_LIMIT_MESSAGE =
  "You've reached the number of plans your subscription includes.";

@Injectable()
export class EntitlementsService {
  private readonly logger = new Logger(EntitlementsService.name);

  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
  ) {}

  // ---------------------------------------------------------------------------
  // Helpers: resolve whose entitlements to check
  // ---------------------------------------------------------------------------

  /**
   * Get the user ID whose entitlements should be checked.
   *
   * When a trusted contact operates on a shared plan, planOwnerId is set in CLS
   * by PlanAccessGuard. In that case we check the PLAN OWNER's entitlements,
   * not the trusted contact's.
   */
  private getEntitlementUserId(): string {
    const planOwnerId = this.cls.get('planOwnerId');
    if (planOwnerId) return planOwnerId;

    const userId = this.cls.get('userId');
    if (!userId) throw new Error('No user ID in context');
    return userId;
  }

  /**
   * Whether we're checking entitlements for a plan owner on behalf of a
   * trusted contact. When true, queries must use bypassRls because the
   * current RLS context is the trusted contact's, not the plan owner's.
   */
  private isCheckingPlanOwner(): boolean {
    return !!this.cls.get('planOwnerId');
  }

  /**
   * Run a query function using the appropriate transaction context.
   *
   * When checking plan owner entitlements (trusted contact context), we need
   * bypassRls because the subscriptions/plans tables have RLS policies that
   * filter by app.user_id (which is the trusted contact, not the plan owner).
   *
   * For owner's own requests, we use the passed transaction (already in correct
   * RLS context).
   */
  private async withEntitlementTx<T>(
    tx: DrizzleTransaction,
    fn: (effectiveTx: DrizzleTransaction, userId: string) => Promise<T>,
  ): Promise<T> {
    const userId = this.getEntitlementUserId();

    if (this.isCheckingPlanOwner()) {
      // Trusted contact: query plan owner's data in a separate bypassRls tx
      return this.db.bypassRls(async (bypassTx) => fn(bypassTx, userId));
    }

    return fn(tx, userId);
  }

  // ---------------------------------------------------------------------------
  // Pure evaluation: check access against tier config (no DB queries)
  // ---------------------------------------------------------------------------

  private evaluatePillarAccess(
    tier: SubscriptionTier,
    pillar: Pillar,
  ): EntitlementResult {
    const config = TIER_CONFIG[tier];
    if (config.pillars.includes(pillar)) {
      return { allowed: true };
    }
    const suggestedTier = UPGRADE_PATH[tier];
    return {
      allowed: false,
      reason: 'feature_locked',
      message: `${PILLAR_DISPLAY_NAMES[pillar]} is not available on the ${config.name} plan`,
      details: {
        feature: pillar,
        tier,
        upgradeRequired: true,
        suggestedTier,
      },
    };
  }

  private evaluateViewPillarAccess(
    tier: SubscriptionTier,
    pillar: Pillar,
  ): EntitlementResult {
    const config = TIER_CONFIG[tier];
    if (
      config.pillars.includes(pillar) ||
      config.viewOnlyPillars.includes(pillar)
    ) {
      return { allowed: true };
    }
    const suggestedTier = UPGRADE_PATH[tier];
    return {
      allowed: false,
      reason: 'feature_locked',
      message: `${PILLAR_DISPLAY_NAMES[pillar]} is not available on the ${config.name} plan`,
      details: {
        feature: pillar,
        tier,
        upgradeRequired: true,
        suggestedTier,
      },
    };
  }

  private evaluateQuota(
    tier: SubscriptionTier,
    feature: QuotaFeature,
    current: number,
  ): EntitlementResult {
    const config = TIER_CONFIG[tier];
    const limit = config.quotas[feature];
    if (limit === -1 || current < limit) {
      return { allowed: true };
    }
    const suggestedTier = UPGRADE_PATH[tier];
    return {
      allowed: false,
      reason: 'quota_exceeded',
      // "additional plans for your plan" would use one word for two things.
      message:
        feature === 'family_profiles'
          ? PLAN_LIMIT_MESSAGE
          : `You have reached the maximum number of ${QUOTA_DISPLAY_NAMES[feature]} for your plan`,
      details: {
        feature,
        tier,
        limit,
        current: this.usageToDisclose(feature, current, limit),
        upgradeRequired: true,
        suggestedTier,
      },
    };
  }

  /**
   * The usage figure a refusal may carry.
   * - The owner gets the real count.
   * - A trusted contact gets the limit for an account-wide quota: "full",
   *   not how much the owner's other plans hold.
   *
   * @param current - the account's real usage
   * @param limit - the tier's limit for the quota
   * @returns the figure to put in the refusal's details
   */
  private usageToDisclose(
    feature: QuotaFeature,
    current: number,
    limit: number,
  ): number {
    return this.isCheckingPlanOwner() && ACCOUNT_WIDE_QUOTAS.has(feature)
      ? limit
      : current;
  }

  /**
   * `family_profiles` usage for an account: plans owned beyond the first.
   *
   * @param ownedPlans - number of plans the account owns
   * @returns 0 for an account with no plans or one plan
   */
  private planSlotsUsed(ownedPlans: number): number {
    return Math.max(ownedPlans - 1, 0);
  }

  /**
   * The plan-limit rule, in its one place: the first plan is always allowed;
   * plans beyond the first count against `family_profiles`.
   *
   * Every plan-limit answer (canUseQuota, the guard check and
   * requirePlanSlotInTx) comes from here, so they can't disagree.
   *
   * @param tier - the account's tier
   * @param ownedPlans - number of plans the account owns now
   * @returns whether the account may own one more plan
   */
  private evaluatePlanSlot(
    tier: SubscriptionTier,
    ownedPlans: number,
  ): EntitlementResult {
    if (ownedPlans === 0) return { allowed: true };
    return this.evaluateQuota(
      tier,
      'family_profiles',
      this.planSlotsUsed(ownedPlans),
    );
  }

  /**
   * Usage to put in a response for a quota.
   *
   * The plan's owner sees the real usage. A trusted contact looking at the
   * owner's plan is shown the owner's entitlements, and must not learn about
   * the owner's other plans from them:
   * - `family_profiles` reads as 0.
   * - An account-wide quota (entries, wishes, legacy_messages, storage_mb)
   *   reads as what is in this plan. When the owner's account is full it is
   *   raised to the limit, so the contact still sees nothing can be added.
   * - `trusted_contacts` is already this plan's count.
   *
   * Known and accepted: a contact who may add to the plan can still work out
   * how much room the owner's account has left, by adding until a request is
   * refused. Hiding that would mean accepting items over the limit.
   *
   * @param tx - transaction that can read the entitlement user's rows
   * @param userId - the user whose entitlements apply (the plan's owner)
   * @param limit - the tier's limit for the quota; -1 means unlimited
   * @param planId - the plan the request is for, when there is one
   * @returns the usage to report
   */
  private async usageToReportInTx(
    tx: DrizzleTransaction,
    userId: string,
    feature: QuotaFeature,
    limit: number,
    planId?: string,
  ): Promise<number> {
    if (!this.isCheckingPlanOwner()) {
      return this.countUsageInTx(tx, userId, feature, planId);
    }
    if (feature === 'family_profiles') return 0;
    if (!ACCOUNT_WIDE_QUOTAS.has(feature)) {
      // No plan in the request: none of the owner's plans is this contact's
      // to count. No route asks this way today.
      return planId ? this.countUsageInTx(tx, userId, feature, planId) : 0;
    }

    const planUsage = planId
      ? await this.countUsageInTx(tx, userId, feature, planId, 'plan')
      : 0;
    if (limit === -1) return planUsage;

    const accountUsage = await this.countUsageInTx(tx, userId, feature, planId);
    return accountUsage >= limit ? Math.max(planUsage, limit) : planUsage;
  }

  // ---------------------------------------------------------------------------
  // Tier
  // ---------------------------------------------------------------------------

  /**
   * Get the current user's subscription tier.
   * Creates a 'free' subscription if none exists.
   */
  async getTier(): Promise<SubscriptionTier> {
    return this.db.rls(async (tx) => {
      return this.getTierInTx(tx);
    });
  }

  /**
   * Get tier within an existing transaction.
   * Checks for subscription expiration and returns 'free' if expired.
   *
   * When planOwnerId is set in CLS (trusted contact context), this checks the
   * plan OWNER's tier via a separate bypassRls transaction.
   */
  async getTierInTx(tx: DrizzleTransaction): Promise<SubscriptionTier> {
    return this.withEntitlementTx(tx, (effectiveTx, userId) =>
      this.tierOfUserInTx(effectiveTx, userId),
    );
  }

  /**
   * Read one user's tier. An expired or missing subscription is 'free'.
   *
   * @param tx - a transaction that can see `userId`'s subscription row
   * @param userId - the account to read
   */
  private async tierOfUserInTx(
    tx: DrizzleTransaction,
    userId: string,
  ): Promise<SubscriptionTier> {
    const [subscription] = await tx
      .select({
        tier: subscriptions.tier,
        currentPeriodEnd: subscriptions.currentPeriodEnd,
        status: subscriptions.status,
      })
      .from(subscriptions)
      .where(eq(subscriptions.userId, userId));

    if (!subscription) {
      return 'free';
    }

    const tier = subscription.tier as SubscriptionTier;
    const status = subscription.status as SubscriptionStatus | null;

    if (
      this.isSubscriptionExpired(tier, subscription.currentPeriodEnd, status)
    ) {
      return 'free';
    }

    return tier;
  }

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
  isSubscriptionExpired(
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

  // ---------------------------------------------------------------------------
  // Pillar access
  // ---------------------------------------------------------------------------

  /**
   * Check if the user can edit/create content in a specific pillar.
   *
   * When planOwnerId is set (trusted contact context), checks the plan
   * owner's tier via bypassRls.
   */
  async canAccessPillar(pillar: Pillar): Promise<EntitlementResult> {
    if (this.isCheckingPlanOwner()) {
      return this.db.bypassRls(async (tx) => {
        return this.canAccessPillarInTx(tx, pillar);
      });
    }
    return this.db.rls(async (tx) => {
      return this.canAccessPillarInTx(tx, pillar);
    });
  }

  /**
   * Check pillar edit access within an existing transaction.
   */
  async canAccessPillarInTx(
    tx: DrizzleTransaction,
    pillar: Pillar,
  ): Promise<EntitlementResult> {
    const tier = await this.getTierInTx(tx);
    return this.evaluatePillarAccess(tier, pillar);
  }

  /**
   * Check if the user can view a specific pillar (view-only or full access).
   *
   * When planOwnerId is set (trusted contact context), checks the plan
   * owner's tier via bypassRls.
   */
  async canViewPillar(pillar: Pillar): Promise<EntitlementResult> {
    if (this.isCheckingPlanOwner()) {
      return this.db.bypassRls(async (tx) => {
        return this.canViewPillarInTx(tx, pillar);
      });
    }
    return this.db.rls(async (tx) => {
      return this.canViewPillarInTx(tx, pillar);
    });
  }

  /**
   * Check pillar view access within an existing transaction.
   */
  async canViewPillarInTx(
    tx: DrizzleTransaction,
    pillar: Pillar,
  ): Promise<EntitlementResult> {
    const tier = await this.getTierInTx(tx);
    return this.evaluateViewPillarAccess(tier, pillar);
  }

  // ---------------------------------------------------------------------------
  // Quota
  // ---------------------------------------------------------------------------

  /**
   * Check if the user can use more of a quota feature.
   *
   * When planOwnerId is set (trusted contact context), checks the plan
   * owner's quota via bypassRls.
   */
  async canUseQuota(
    feature: QuotaFeature,
    planId?: string,
  ): Promise<EntitlementResult> {
    if (this.isCheckingPlanOwner()) {
      return this.db.bypassRls(async (tx) => {
        return this.canUseQuotaInTx(tx, feature, planId);
      });
    }
    return this.db.rls(async (tx) => {
      return this.canUseQuotaInTx(tx, feature, planId);
    });
  }

  /**
   * Check quota within an existing transaction.
   * @param planId - the plan the request is for; only per-plan quotas
   *   (trusted_contacts) use it
   */
  async canUseQuotaInTx(
    tx: DrizzleTransaction,
    feature: QuotaFeature,
    planId?: string,
  ): Promise<EntitlementResult> {
    const tier = await this.getTierInTx(tx);
    return this.withEntitlementTx(tx, (effectiveTx, userId) =>
      this.evaluateQuotaForUserInTx(effectiveTx, userId, tier, feature, planId),
    );
  }

  /**
   * Decide whether one user may use more of a quota, counting what they use
   * now. Shared by canUseQuotaInTx and checkGuardEntitlements.
   *
   * @param tx - a transaction that can see `userId`'s data
   * @param userId - the account whose usage counts
   * @param tier - that account's tier, already resolved
   * @param feature - the quota to check
   * @param planId - the plan the request is for; only per-plan quotas use it
   */
  private async evaluateQuotaForUserInTx(
    tx: DrizzleTransaction,
    userId: string,
    tier: SubscriptionTier,
    feature: QuotaFeature,
    planId?: string,
  ): Promise<EntitlementResult> {
    // The plan limit has its own rule: the first plan is always allowed.
    if (feature === 'family_profiles') {
      const ownedPlans = await this.countOwnedPlansInTx(tx, userId);
      return this.evaluatePlanSlot(tier, ownedPlans);
    }

    // -1 means unlimited
    if (TIER_CONFIG[tier].quotas[feature] === -1) {
      return { allowed: true };
    }

    const current = await this.countUsageInTx(tx, userId, feature, planId);
    return this.evaluateQuota(tier, feature, current);
  }

  /**
   * Count usage directly within a transaction. Takes explicit userId parameter
   * to avoid nesting withEntitlementTx when already in the right context.
   *
   * Scope of each quota:
   * - entries, wishes, legacy_messages, storage_mb: summed over every plan the
   *   user owns.
   * - trusted_contacts: per plan. With a planId, that plan's count; without
   *   one, the count on the user's oldest plan.
   * - family_profiles: plans the user owns beyond their first.
   *
   * A deleted plan (one in its recovery window) counts toward none of them:
   * its items, files and contacts are left out until it is restored.
   *
   * @param planId - the plan the request is for, when there is one
   * @param scope - 'plan' counts the account-wide quotas in `planId` alone
   *   (see usageToReportInTx); the default counts them over the account
   */
  private async countUsageInTx(
    tx: DrizzleTransaction,
    userId: string,
    feature: QuotaFeature,
    planId?: string,
    scope: 'account' | 'plan' = 'account',
  ): Promise<number> {
    // Plans whose items count: every live plan the user owns, or just this
    // one. A deleted plan's items don't count.
    const inScope =
      scope === 'plan' && planId
        ? and(eq(plans.userId, userId), eq(plans.id, planId), planIsLive())
        : and(eq(plans.userId, userId), planIsLive());

    switch (feature) {
      case 'entries': {
        const [result] = await tx
          .select({ count: count() })
          .from(entries)
          .innerJoin(plans, eq(entries.planId, plans.id))
          .where(inScope);
        return result?.count ?? 0;
      }

      case 'wishes': {
        const [result] = await tx
          .select({ count: count() })
          .from(wishes)
          .innerJoin(plans, eq(wishes.planId, plans.id))
          .where(inScope);
        return result?.count ?? 0;
      }

      case 'trusted_contacts': {
        // Only contacts holding a slot count: pending invitations and accepted
        // contacts. Declined and revoked rows stay for history but free the slot.
        const holdsSlot = inArray(trustedContacts.accessStatus, [
          ...ACTIVE_TRUSTED_CONTACT_STATUSES,
        ]);

        if (planId) {
          // The join on plans.userId keeps a planId the user doesn't own
          // from being counted, and planIsLive() a deleted one.
          const [tcResult] = await tx
            .select({ count: count() })
            .from(trustedContacts)
            .innerJoin(plans, eq(trustedContacts.planId, plans.id))
            .where(
              and(
                eq(plans.userId, userId),
                eq(trustedContacts.planId, planId),
                planIsLive(),
                holdsSlot,
              ),
            );
          return tcResult?.count ?? 0;
        }

        // No plan in the request (GET /entitlements). Only app versions from
        // before multi-plan ask this way, and they only ever show the user's
        // oldest plan (the one GET /plans/me returns), so report that plan.
        // Deleted plans are included in "oldest", as in GET /plans/me: when
        // the oldest plan is deleted those apps have no plan to show, and
        // the usage is 0 rather than a newer plan's count.
        const [oldestPlan] = await tx
          .select({ id: plans.id, deletedAt: plans.deletedAt })
          .from(plans)
          .where(eq(plans.userId, userId))
          .orderBy(...oldestPlanFirst())
          .limit(1);
        if (!oldestPlan || oldestPlan.deletedAt) return 0;

        const [oldestPlanResult] = await tx
          .select({ count: count() })
          .from(trustedContacts)
          .where(and(eq(trustedContacts.planId, oldestPlan.id), holdsSlot));
        return oldestPlanResult?.count ?? 0;
      }

      case 'family_profiles': {
        const ownedPlans = await this.countOwnedPlansInTx(tx, userId);
        return this.planSlotsUsed(ownedPlans);
      }

      case 'legacy_messages': {
        const [msgResult] = await tx
          .select({ count: count() })
          .from(messages)
          .innerJoin(plans, eq(messages.planId, plans.id))
          .where(inScope);
        return msgResult?.count ?? 0;
      }

      case 'storage_mb': {
        // Completed files, plus uploads started in the last day: in-flight
        // uploads reserve their space, abandoned ones stop counting.
        const countsTowardStorage = or(
          eq(files.uploadStatus, 'complete'),
          gt(
            files.createdAt,
            new Date(Date.now() - PENDING_UPLOAD_RESERVATION_MS),
          ),
        );
        const [[entryFilesResult], [wishFilesResult], [messageFilesResult]] =
          await Promise.all([
            tx
              .select({ totalBytes: sum(files.sizeBytes) })
              .from(files)
              .innerJoin(entries, eq(files.entryId, entries.id))
              .innerJoin(plans, eq(entries.planId, plans.id))
              .where(and(inScope, countsTowardStorage)),
            tx
              .select({ totalBytes: sum(files.sizeBytes) })
              .from(files)
              .innerJoin(wishes, eq(files.wishId, wishes.id))
              .innerJoin(plans, eq(wishes.planId, plans.id))
              .where(and(inScope, countsTowardStorage)),
            tx
              .select({ totalBytes: sum(files.sizeBytes) })
              .from(files)
              .innerJoin(messages, eq(files.messageId, messages.id))
              .innerJoin(plans, eq(messages.planId, plans.id))
              .where(and(inScope, countsTowardStorage)),
          ]);

        const entryBytes = Number(entryFilesResult?.totalBytes ?? 0);
        const wishBytes = Number(wishFilesResult?.totalBytes ?? 0);
        const messageBytes = Number(messageFilesResult?.totalBytes ?? 0);
        const totalBytes = entryBytes + wishBytes + messageBytes;
        return Math.ceil(totalBytes / (1024 * 1024));
      }

      default:
        return 0;
    }
  }

  /**
   * Get current usage for a quota feature.
   * Delegates to countUsageInTx via withEntitlementTx for correct RLS context.
   */
  private async getUsageInTx(
    tx: DrizzleTransaction,
    feature: QuotaFeature,
    planId?: string,
  ): Promise<number> {
    return this.withEntitlementTx(tx, (effectiveTx, userId) =>
      this.countUsageInTx(effectiveTx, userId, feature, planId),
    );
  }

  /**
   * Number of live plans a user owns. A deleted plan (one in its recovery
   * window) doesn't hold a plan slot.
   */
  private async countOwnedPlansInTx(
    tx: DrizzleTransaction,
    userId: string,
  ): Promise<number> {
    const [result] = await tx
      .select({ count: count() })
      .from(plans)
      .where(and(eq(plans.userId, userId), planIsLive()));
    return result?.count ?? 0;
  }

  /**
   * Check that the current user may own one more plan, or throw. The rule is
   * in evaluatePlanSlot.
   *
   * Both the plan count and the tier are the caller's own, never a plan
   * owner's: a new plan always belongs to the person creating it.
   *
   * @param tx - the caller's RLS transaction
   * @throws EntitlementException (quota_exceeded, feature 'family_profiles')
   */
  async requirePlanSlotInTx(tx: DrizzleTransaction): Promise<void> {
    const userId = this.cls.requireUserId();
    const ownedPlans = await this.countOwnedPlansInTx(tx, userId);
    // The first plan needs no tier lookup.
    if (ownedPlans === 0) return;

    const tier = await this.tierOfUserInTx(tx, userId);
    const result = this.evaluatePlanSlot(tier, ownedPlans);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  // ---------------------------------------------------------------------------
  // Combined guard check (single transaction)
  // ---------------------------------------------------------------------------

  /**
   * Run all entitlement checks for a guard in a single transaction.
   * This avoids opening separate transactions for pillar and quota checks,
   * reducing DB round trips from 3+ down to 1.
   *
   * Throws EntitlementException on the first failing check.
   */
  async checkGuardEntitlements(params: {
    pillar?: Pillar;
    viewPillar?: Pillar;
    quota?: QuotaFeature;
    /** The plan named in the route, for per-plan quotas. */
    planId?: string;
  }): Promise<void> {
    const { pillar, viewPillar, quota, planId } = params;

    // Nothing to check
    if (!pillar && !viewPillar && !quota) return;

    const userId = this.getEntitlementUserId();

    const runChecks = async (tx: DrizzleTransaction) => {
      // Fetch tier ONCE
      const [subscription] = await tx
        .select({
          tier: subscriptions.tier,
          currentPeriodEnd: subscriptions.currentPeriodEnd,
          status: subscriptions.status,
        })
        .from(subscriptions)
        .where(eq(subscriptions.userId, userId));

      let tier: SubscriptionTier = 'free';
      if (subscription) {
        const rawTier = subscription.tier as SubscriptionTier;
        tier = this.isSubscriptionExpired(
          rawTier,
          subscription.currentPeriodEnd,
          subscription.status as SubscriptionStatus | null,
        )
          ? 'free'
          : rawTier;
      }

      // Check pillar edit access
      if (pillar) {
        const result = this.evaluatePillarAccess(tier, pillar);
        if (!result.allowed) throw new EntitlementException(result);
      }

      // Check pillar view access
      if (viewPillar) {
        const result = this.evaluateViewPillarAccess(tier, viewPillar);
        if (!result.allowed) throw new EntitlementException(result);
      }

      // Check quota
      if (quota) {
        const result = await this.evaluateQuotaForUserInTx(
          tx,
          userId,
          tier,
          quota,
          planId,
        );
        if (!result.allowed) throw new EntitlementException(result);
      }
    };

    if (this.isCheckingPlanOwner()) {
      await this.db.bypassRls(runChecks);
    } else {
      await this.db.rls(runChecks);
    }
  }

  // ---------------------------------------------------------------------------
  // Require helpers (throw on failure)
  // ---------------------------------------------------------------------------

  /**
   * Require pillar access or throw an exception.
   */
  async requirePillarAccess(pillar: Pillar): Promise<void> {
    const result = await this.canAccessPillar(pillar);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  /**
   * Require pillar edit access within a transaction or throw an exception.
   */
  async requirePillarAccessInTx(
    tx: DrizzleTransaction,
    pillar: Pillar,
  ): Promise<void> {
    const result = await this.canAccessPillarInTx(tx, pillar);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  /**
   * Require pillar view access or throw an exception.
   */
  async requireViewPillarAccess(pillar: Pillar): Promise<void> {
    const result = await this.canViewPillar(pillar);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  /**
   * Require pillar view access within a transaction or throw an exception.
   */
  async requireViewPillarAccessInTx(
    tx: DrizzleTransaction,
    pillar: Pillar,
  ): Promise<void> {
    const result = await this.canViewPillarInTx(tx, pillar);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  /**
   * Require quota availability or throw an exception.
   */
  async requireQuota(feature: QuotaFeature, planId?: string): Promise<void> {
    const result = await this.canUseQuota(feature, planId);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  /**
   * Require quota availability within a transaction or throw an exception.
   */
  async requireQuotaInTx(
    tx: DrizzleTransaction,
    feature: QuotaFeature,
    planId?: string,
  ): Promise<void> {
    const result = await this.canUseQuotaInTx(tx, feature, planId);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }

  // ---------------------------------------------------------------------------
  // Info & status
  // ---------------------------------------------------------------------------

  /**
   * Get full entitlement info for the current context.
   *
   * When planOwnerId is set in CLS (trusted contact viewing a shared plan),
   * returns the plan OWNER's entitlements via bypassRls. Otherwise returns
   * the current user's entitlements.
   *
   * In trusted-contact context the usage says nothing about the owner's
   * other plans (see usageToReportInTx).
   *
   * @param planId - the plan the request is for. Per-plan quotas
   *   (trusted_contacts) report that plan's usage; without it they report the
   *   user's oldest plan, the one GET /plans/me returns.
   */
  async getEntitlementInfo(planId?: string): Promise<EntitlementInfo> {
    const userId = this.getEntitlementUserId();

    const buildInfo = async (
      tx: DrizzleTransaction,
    ): Promise<EntitlementInfo> => {
      const [subscription] = await tx
        .select({
          tier: subscriptions.tier,
          currentPeriodEnd: subscriptions.currentPeriodEnd,
          status: subscriptions.status,
          unsubscribeDetectedAt: subscriptions.unsubscribeDetectedAt,
        })
        .from(subscriptions)
        .where(eq(subscriptions.userId, userId));

      let tier: SubscriptionTier = 'free';
      const status = (subscription?.status ??
        null) as SubscriptionStatus | null;
      if (subscription) {
        const rawTier = subscription.tier as SubscriptionTier;
        tier = this.isSubscriptionExpired(
          rawTier,
          subscription.currentPeriodEnd,
          status,
        )
          ? 'free'
          : rawTier;
      }

      const config = TIER_CONFIG[tier];

      const quotas = await Promise.all(
        (Object.keys(config.quotas) as QuotaFeature[]).map(async (feature) => {
          const limit = config.quotas[feature];
          const current = await this.usageToReportInTx(
            tx,
            userId,
            feature,
            limit,
            planId,
          );
          return {
            feature,
            displayName: QUOTA_DISPLAY_NAMES[feature],
            limit,
            current,
            unlimited: limit === -1,
          };
        }),
      );

      return {
        tier,
        tierName: config.name,
        tierDescription: config.description,
        pillars: config.pillars,
        viewOnlyPillars: config.viewOnlyPillars,
        quotas,
        subscription: {
          status,
          currentPeriodEnd:
            subscription?.currentPeriodEnd?.toISOString() ?? null,
          cancellationPending: subscription?.unsubscribeDetectedAt != null,
        },
      };
    };

    if (this.isCheckingPlanOwner()) {
      return this.db.bypassRls(buildInfo);
    }
    return this.db.rls(buildInfo);
  }

  /**
   * Update a user's subscription tier.
   * Used by webhook handlers when processing RevenueCat events.
   *
   * Lifetime is manually granted and never touched by the webhook pipeline —
   * the WHERE clause excludes it atomically so a stray RC event can't
   * downgrade a lifetime user to free.
   */
  async updateTier(userId: string, tier: SubscriptionTier): Promise<void> {
    const result = await this.db.bypassRls(async (tx) =>
      tx
        .update(subscriptions)
        .set({ tier })
        .where(
          and(
            eq(subscriptions.userId, userId),
            ne(subscriptions.tier, 'lifetime'),
          ),
        )
        .returning({ userId: subscriptions.userId }),
    );
    if (result.length === 0) {
      // Either no subscription row for this user (unusual — rows are
      // created on sign-up) or the row is lifetime (intentionally
      // protected). Surface so anonymous RC IDs don't silently orphan.
      this.logger.warn({
        msg: 'entitlements_update_tier_no_match',
        userId,
        attemptedTier: tier,
      });
    }
  }

  /**
   * Get quota status for a specific feature.
   * Returns limit, current usage, and remaining count.
   *
   * @param planId - the plan the request is for, when there is one
   */
  async getQuotaStatus(
    feature: QuotaFeature,
    planId?: string,
  ): Promise<{
    limit: number;
    current: number;
    remaining: number | null;
    unlimited: boolean;
  }> {
    return this.db.rls(async (tx) => {
      return this.getQuotaStatusInTx(tx, feature, planId);
    });
  }

  /**
   * Get quota status within an existing transaction.
   *
   * @param planId - the plan the request is for. A trusted contact is shown
   *   usage for that plan only (see usageToReportInTx).
   */
  async getQuotaStatusInTx(
    tx: DrizzleTransaction,
    feature: QuotaFeature,
    planId?: string,
  ): Promise<{
    limit: number;
    current: number;
    remaining: number | null;
    unlimited: boolean;
  }> {
    const tier = await this.getTierInTx(tx);
    const config = TIER_CONFIG[tier];
    const limit = config.quotas[feature];
    const current = await this.withEntitlementTx(tx, (effectiveTx, userId) =>
      this.usageToReportInTx(effectiveTx, userId, feature, limit, planId),
    );
    const unlimited = limit === -1;

    return {
      limit,
      current,
      remaining: unlimited ? null : Math.max(0, limit - current),
      unlimited,
    };
  }

  /**
   * Check if a file of a given size can be uploaded without exceeding storage quota.
   * Returns an EntitlementResult indicating whether the upload is allowed.
   *
   * This differs from canUseQuotaInTx('storage_mb') which only checks if any
   * space remains (current < limit). This method checks if the specific file
   * fits: (current + fileSizeMb) <= limit.
   *
   * Note: File sizes are converted to MB using Math.ceil, so a 1-byte file
   * counts as 1 MB. This is intentionally conservative.
   */
  async canUploadFileSizeInTx(
    tx: DrizzleTransaction,
    sizeBytes: number,
  ): Promise<EntitlementResult> {
    const tier = await this.getTierInTx(tx);
    const config = TIER_CONFIG[tier];
    const limitMb = config.quotas.storage_mb;

    // -1 means unlimited
    if (limitMb === -1) {
      return { allowed: true };
    }

    const currentMb = await this.getUsageInTx(tx, 'storage_mb');
    const fileSizeMb = Math.ceil(sizeBytes / (1024 * 1024));

    if (currentMb + fileSizeMb <= limitMb) {
      return { allowed: true };
    }

    const suggestedTier = UPGRADE_PATH[tier];
    return {
      allowed: false,
      reason: 'quota_exceeded',
      // A trusted contact isn't told how much the owner's account holds.
      message: this.isCheckingPlanOwner()
        ? "This file is larger than the storage this plan's owner has left."
        : `This file would exceed your storage limit. You have ${Math.max(0, limitMb - currentMb)} MB remaining of ${limitMb} MB.`,
      details: {
        feature: 'storage_mb',
        tier,
        limit: limitMb,
        current: this.usageToDisclose('storage_mb', currentMb, limitMb),
        requested: fileSizeMb,
        upgradeRequired: true,
        suggestedTier,
      },
    };
  }

  /**
   * Require that a file of a given size can be uploaded or throw an exception.
   */
  async requireFileSizeQuotaInTx(
    tx: DrizzleTransaction,
    sizeBytes: number,
  ): Promise<void> {
    const result = await this.canUploadFileSizeInTx(tx, sizeBytes);
    if (!result.allowed) {
      throw new EntitlementException(result);
    }
  }
}
