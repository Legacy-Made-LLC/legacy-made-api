/**
 * Multi-plan — integration test against a real Postgres.
 *
 * Covers owning several plans: creating plans for yourself and for someone
 * else, the one-self-plan rule, the plan limit per tier, trusted contacts
 * counted per plan (through EntitlementsGuard and TrustedContactsService, as
 * POST /plans/:planId/trusted-contacts runs them), DEK copies stored with a new
 * plan, and what GET /plans/me returns for app versions that know only one plan.
 *
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `plan_test_`.
 *
 * Gated by `DATABASE_URL_TEST` (an owner/superuser URL). Run via:
 *   DATABASE_URL_TEST=postgresql://... npm run test:integration
 */
import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { and, eq, inArray, like, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { ActivityLogService } from '../src/activity-log/activity-log.service';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import { EmailService } from '../src/email/email.service';
import { EncryptionService } from '../src/encryption/encryption.service';
import { ACTIVE_TRUSTED_CONTACT_STATUSES } from '../src/entitlements/entitlements.config';
import { EntitlementException } from '../src/entitlements/entitlements.exception';
import {
  EntitlementsGuard,
  RequiresPillar,
  RequiresQuota,
} from '../src/entitlements/entitlements.guard';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import {
  EntitlementResult,
  QuotaFeature,
} from '../src/entitlements/entitlements.types';
import { ApiClsService } from '../src/lib/api-cls.service';
import { PlanAccessService } from '../src/plan-access/plan-access.service';
import { createPlanSchema } from '../src/plans/dto/create-plan.dto';
import { updatePlanSchema } from '../src/plans/dto/update-plan.dto';
import { PlansService } from '../src/plans/plans.service';
import { PushNotificationsService } from '../src/push-notifications/push-notifications.service';
import {
  encryptedDeks,
  entries,
  messages,
  plans,
  subscriptions,
  trustedContacts,
  userKeys,
  users,
  wishes,
} from '../src/schema';
import { createTrustedContactSchema } from '../src/trusted-contacts/dto/create-trusted-contact.dto';
import { InvitationTokenService } from '../src/trusted-contacts/invitation-token.service';
import { TrustedContactsService } from '../src/trusted-contacts/trusted-contacts.service';

// EmailService imports React Email templates (.tsx), which this Jest config
// doesn't transform. No email is sent from here, so the module is replaced.
jest.mock('../src/email/email.service', () => ({ EmailService: class {} }));

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'plans_test_app';
const APP_ROLE_PASSWORD = 'plans-test-only';

class MutableCls {
  private store: Record<string, unknown> = {};
  set(key: string, value: unknown) {
    this.store[key] = value;
  }
  get(key: string) {
    return this.store[key];
  }
  clear() {
    this.store = {};
  }
  requireUserId(): string {
    const userId = this.store['userId'];
    if (typeof userId !== 'string') throw new Error('No userId in test CLS');
    return userId;
  }
}

/** Build the app-role URL from the owner URL by swapping the credentials. */
function appRoleUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = APP_ROLE_PASSWORD;
  return url.toString();
}

function fakeConfig(appUrl: string): ApiConfigService {
  const values: Record<string, unknown> = {
    DATABASE_URL_APP: appUrl,
    DATABASE_URL_MIGRATIONS: DB_URL,
    INVITATION_BASE_URL: 'https://app.example.com',
    NODE_ENV: 'test',
  };
  return { get: (key: string) => values[key] } as unknown as ApiConfigService;
}

/** Carries the same entitlement metadata as POST /plans/:planId/trusted-contacts. */
class InviteRoute {
  @RequiresPillar('family_access')
  @RequiresQuota('trusted_contacts')
  invite(): void {}
}

/**
 * Build what EntitlementsGuard reads from a request to the invite route.
 *
 * @param planId - the raw `:planId` route segment, valid or not
 */
function inviteRequest(planId: string): ExecutionContext {
  return {
    getHandler: () => InviteRoute.prototype.invite,
    getClass: () => InviteRoute,
    switchToHttp: () => ({ getRequest: () => ({ params: { planId } }) }),
  } as unknown as ExecutionContext;
}

describeIfEnv('Multi-plan integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let cls: MutableCls;
  let appDb: DbService;
  let entitlements: EntitlementsService;
  let entitlementsGuard: EntitlementsGuard;
  let plansService: PlansService;
  let trustedContactsService: TrustedContactsService;
  let encryptionService: EncryptionService;

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  const actAs = (userId: string) => {
    cls.clear();
    cls.set('userId', userId);
  };

  /** Seed a user and subscription, with no plan. */
  async function seedUser(
    id: string,
    tier: 'free' | 'individual' | 'lifetime' = 'free',
  ): Promise<void> {
    await asOwner(async (tx) => {
      await tx.insert(users).values({ id, email: `${id}@example.com` });
      await tx.insert(subscriptions).values({
        userId: id,
        tier,
        status: tier === 'individual' ? 'active' : null,
        currentPeriodEnd:
          tier === 'individual'
            ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
            : null,
      });
    });
  }

  /**
   * Give a plan `count` trusted contacts in one status.
   *
   * @param accessStatus - 'accepted' and 'pending' hold a slot; 'declined' and
   *   the two revoked statuses don't
   */
  async function seedContacts(
    planId: string,
    count: number,
    accessStatus:
      | 'accepted'
      | 'pending'
      | 'declined'
      | 'revoked_by_owner'
      | 'revoked_by_contact' = 'accepted',
  ): Promise<void> {
    await asOwner((tx) =>
      tx.insert(trustedContacts).values(
        Array.from({ length: count }, (_, i) => ({
          planId,
          email: `${planId}_${accessStatus}_${i}@example.com`,
          firstName: 'Contact',
          lastName: String(i),
          accessLevel: 'full_view',
          accessTiming: 'immediate',
          accessStatus,
        })),
      ),
    );
  }

  /** Give a plan `count` wishes and `count` legacy messages. */
  async function seedWishesAndMessages(
    planId: string,
    count: number,
  ): Promise<void> {
    const rows = Array.from({ length: count }, (_, i) => ({
      planId,
      taskKey: 'test.task',
      title: `Item ${i}`,
    }));
    await asOwner(async (tx) => {
      await tx.insert(wishes).values(rows);
      await tx.insert(messages).values(rows);
    });
  }

  /** Give a plan `count` entries. */
  async function seedEntries(planId: string, count: number): Promise<void> {
    await asOwner((tx) =>
      tx.insert(entries).values(
        Array.from({ length: count }, (_, i) => ({
          planId,
          taskKey: 'contacts.primary',
          title: `Entry ${i}`,
        })),
      ),
    );
  }

  /** Run EntitlementsGuard as it runs for POST /plans/:planId/trusted-contacts. */
  const passInviteGuard = (planId: string) =>
    entitlementsGuard.canActivate(inviteRequest(planId));

  /** Invite a contact through the same validation the controller applies. */
  const invite = (planId: string, email: string) =>
    trustedContactsService.create(
      planId,
      createTrustedContactSchema.parse({
        email,
        firstName: 'Dana',
        lastName: 'Rivera',
        accessLevel: 'full_view',
        accessTiming: 'immediate',
      }),
    );

  /** How many of a plan's trusted contacts hold a slot. */
  const slotsUsedOn = async (planId: string) => {
    const rows = await asOwner((tx) =>
      tx
        .select({ id: trustedContacts.id })
        .from(trustedContacts)
        .where(
          and(
            eq(trustedContacts.planId, planId),
            inArray(trustedContacts.accessStatus, [
              ...ACTIVE_TRUSTED_CONTACT_STATUSES,
            ]),
          ),
        ),
    );
    return rows.length;
  };

  /** Register a key for a user, as POST /encryption/setup or /keys would. */
  async function seedKey(
    userId: string,
    keyVersion: number,
    keyType: 'device' | 'recovery',
    isActive = true,
  ): Promise<void> {
    await asOwner((tx) =>
      tx.insert(userKeys).values({
        userId,
        publicKey: `public-key-${keyVersion}`,
        keyVersion,
        keyType,
        isActive,
      }),
    );
  }

  /** Create a plan through the same validation the controller applies. */
  const createPlan = (body: unknown) =>
    plansService.create(createPlanSchema.parse(body));

  const createFor = (forName: string, extra: Record<string, unknown> = {}) =>
    createPlan({ planType: 'dependent', forName, ...extra });

  const signupIntentOf = async (userId: string) => {
    const [user] = await asOwner((tx) =>
      tx
        .select({ signupIntent: users.signupIntent })
        .from(users)
        .where(eq(users.id, userId)),
    );
    return user.signupIntent;
  };

  /**
   * Expect a quota refusal for one feature and return its details.
   *
   * @param attempt - the call that should be refused
   * @param feature - the quota the refusal must name
   */
  async function expectQuotaRefusal(
    attempt: Promise<unknown>,
    feature: QuotaFeature,
  ) {
    const error: unknown = await attempt.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(EntitlementException);
    const body = (error as EntitlementException).getResponse() as {
      code: string;
      details?: EntitlementResult['details'];
    };
    expect(body.code).toBe('QUOTA_EXCEEDED');
    expect(body.details?.feature).toBe(feature);
    return body.details;
  }

  /** Expect the plan-limit refusal and return its details. */
  const expectPlanLimit = (attempt: Promise<unknown>) =>
    expectQuotaRefusal(attempt, 'family_profiles');

  /** Expect the per-plan trusted-contact refusal and return its details. */
  const expectContactLimit = (attempt: Promise<unknown>) =>
    expectQuotaRefusal(attempt, 'trusted_contacts');

  beforeAll(async () => {
    ownerPool = new Pool({ connectionString: DB_URL });
    owner = drizzle(ownerPool);

    await migrate(owner, { migrationsFolder: 'migrations' });

    // Non-superuser role for the app connection so RLS applies.
    await owner.execute(
      sql.raw(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE_PASSWORD}' NOSUPERUSER NOBYPASSRLS;
        END IF;
      END $$`),
    );
    await owner.execute(
      sql.raw(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE};
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};`),
    );

    await asOwner((tx) =>
      tx.delete(users).where(like(users.id, 'plan_test_%')),
    );

    cls = new MutableCls();
    const apiCls = cls as unknown as ApiClsService;
    const db = new DbService(fakeConfig(appRoleUrl(DB_URL!)), apiCls);
    appDb = db;
    entitlements = new EntitlementsService(db, apiCls);
    entitlementsGuard = new EntitlementsGuard(new Reflector(), entitlements);
    // Deleting and restoring a plan (the only calls that send email) have
    // their own suite: test/plan-delete.integration.e2e-spec.ts.
    plansService = new PlansService(
      db,
      apiCls,
      entitlements,
      {} as unknown as EmailService,
    );
    const planAccess = new PlanAccessService(db, apiCls);
    // Only key registration is used here, which needs no KMS, email or push.
    encryptionService = new EncryptionService(
      db,
      apiCls,
      {} as unknown as ConstructorParameters<typeof EncryptionService>[2],
      {} as unknown as EmailService,
      {} as unknown as PushNotificationsService,
      planAccess,
    );

    // The real service against the real database. Only the outside world is
    // replaced: no email, no push, and a fixed invitation token.
    trustedContactsService = new TrustedContactsService(
      db,
      { sendInvitation: () => Promise.resolve() } as unknown as EmailService,
      {} as unknown as EncryptionService,
      {
        generateToken: () => 'test-token',
      } as unknown as InvitationTokenService,
      new ActivityLogService(apiCls),
      fakeConfig(appRoleUrl(DB_URL!)),
      {
        sendToUser: () => Promise.resolve(),
      } as unknown as PushNotificationsService,
      entitlements,
      planAccess,
    );
  });

  afterAll(async () => {
    await asOwner((tx) =>
      tx.delete(users).where(like(users.id, 'plan_test_%')),
    );
    await ownerPool.end();
  });

  describe('GET /plans/me for single-plan app versions', () => {
    it('creates a self plan for a user with no plans, once', async () => {
      await seedUser('plan_test_me_new');
      actAs('plan_test_me_new');

      const first = await plansService.getOrCreate();
      const second = await plansService.getOrCreate();

      expect(first.planType).toBe('self');
      expect(second.id).toBe(first.id);
      expect(await plansService.findAll()).toHaveLength(1);
      expect(await signupIntentOf('plan_test_me_new')).toBe('self');
    });

    it('creates one plan when two first requests race', async () => {
      await seedUser('plan_test_me_race');
      actAs('plan_test_me_race');

      const [a, b] = await Promise.all([
        plansService.getOrCreate(),
        plansService.getOrCreate(),
      ]);

      expect(a.id).toBe(b.id);
      expect(await plansService.findAll()).toHaveLength(1);
    });

    it("returns a caregiver's plan instead of creating a self plan", async () => {
      await seedUser('plan_test_me_caregiver');
      actAs('plan_test_me_caregiver');
      const momsPlan = await createFor('Linda');

      const plan = await plansService.getOrCreate();

      expect(plan.id).toBe(momsPlan.id);
      expect(await plansService.findAll()).toHaveLength(1);
    });

    it("never hands a trusted contact someone else's plan", async () => {
      await seedUser('plan_test_me_owner');
      await seedUser('plan_test_me_contact');
      actAs('plan_test_me_owner');
      const sharedPlan = await createFor('Linda');
      // An accepted contact with full access to the shared plan.
      await asOwner((tx) =>
        tx.insert(trustedContacts).values({
          planId: sharedPlan.id,
          email: 'plan_test_me_contact@example.com',
          firstName: 'Dana',
          lastName: 'Rivera',
          accessLevel: 'full_edit',
          accessTiming: 'immediate',
          accessStatus: 'accepted',
          clerkUserId: 'plan_test_me_contact',
        }),
      );

      actAs('plan_test_me_contact');
      const before = await plansService.findAll();
      const own = await plansService.getOrCreate();

      expect(before).toEqual([]);
      expect(own.id).not.toBe(sharedPlan.id);
      expect(own).toMatchObject({
        userId: 'plan_test_me_contact',
        planType: 'self',
      });
      expect((await plansService.findAll()).map((plan) => plan.id)).toEqual([
        own.id,
      ]);
    });

    it('keeps returning the oldest plan after the user adds their own', async () => {
      await seedUser('plan_test_me_self_later', 'individual');
      actAs('plan_test_me_self_later');
      const momsPlan = await createFor('Linda');
      await createPlan({ planType: 'self' });

      expect((await plansService.getOrCreate()).id).toBe(momsPlan.id);
    });
  });

  describe('creating plans', () => {
    it('lets a new free user start with a plan for someone else', async () => {
      await seedUser('plan_test_first_dependent');
      actAs('plan_test_first_dependent');

      const plan = await createFor('  Linda ', {
        forLastName: 'Rivera',
        forCalledName: 'Mom',
        forRelationship: 'mother',
        forEmail: 'Linda.Rivera@Example.com',
      });

      expect(plan).toMatchObject({
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
        forCalledName: 'Mom',
        forRelationship: 'mother',
        forEmail: 'linda.rivera@example.com',
        nickname: null,
        e2eeEnabled: false,
      });
      expect(await signupIntentOf('plan_test_first_dependent')).toBe('other');
    });

    it('keeps the first signup intent when a caregiver adds their own plan', async () => {
      await seedUser('plan_test_intent_kept', 'individual');
      actAs('plan_test_intent_kept');
      await createFor('Linda');
      await createPlan({ planType: 'self' });

      expect(await signupIntentOf('plan_test_intent_kept')).toBe('other');
    });

    it('refuses a second self plan', async () => {
      await seedUser('plan_test_two_self', 'individual');
      actAs('plan_test_two_self');
      await createPlan({ planType: 'self' });

      await expect(createPlan({ planType: 'self' })).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('has a database index behind the one-self-plan rule', async () => {
      await seedUser('plan_test_self_index', 'individual');
      await asOwner((tx) =>
        tx.insert(plans).values({ userId: 'plan_test_self_index' }),
      );

      await expect(
        asOwner((tx) =>
          tx.insert(plans).values({ userId: 'plan_test_self_index' }),
        ),
      ).rejects.toThrow();
    });

    it("refuses the user's own email as the other person's email", async () => {
      await seedUser('plan_test_own_email');
      actAs('plan_test_own_email');

      await expect(
        createFor('Linda', { forEmail: 'PLAN_TEST_OWN_EMAIL@example.com' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects details about another person on a self plan', () => {
      expect(() =>
        createPlanSchema.parse({ planType: 'self', forName: 'Linda' }),
      ).toThrow();
      expect(() => createPlanSchema.parse({ planType: 'dependent' })).toThrow();
    });

    it('lists the self plan first, then the others oldest first', async () => {
      await seedUser('plan_test_order', 'individual');
      actAs('plan_test_order');
      const linda = await createFor('Linda');
      const frank = await createFor('Frank');
      const own = await createPlan({ planType: 'self' });

      const ids = (await plansService.findAll()).map((plan) => plan.id);

      expect(ids).toEqual([own.id, linda.id, frank.id]);
    });

    it("never lists another user's plans", async () => {
      await seedUser('plan_test_iso_a');
      await seedUser('plan_test_iso_b');
      actAs('plan_test_iso_a');
      await createFor('Linda');

      actAs('plan_test_iso_b');

      expect(await plansService.findAll()).toEqual([]);
    });
  });

  describe('plan limit per tier', () => {
    it('gives Free one plan', async () => {
      await seedUser('plan_test_limit_free');
      actAs('plan_test_limit_free');
      await createFor('Linda');

      const details = await expectPlanLimit(createPlan({ planType: 'self' }));

      expect(details).toMatchObject({ tier: 'free', limit: 0, current: 0 });
    });

    it('gives Individual three plans', async () => {
      await seedUser('plan_test_limit_individual', 'individual');
      actAs('plan_test_limit_individual');
      await createPlan({ planType: 'self' });
      await createFor('Linda');
      await createFor('Frank');

      const details = await expectPlanLimit(createFor('Rose'));

      expect(details).toMatchObject({
        tier: 'individual',
        limit: 2,
        current: 2,
      });
      expect(await plansService.findAll()).toHaveLength(3);
    });

    it('gives Lifetime five plans', async () => {
      await seedUser('plan_test_limit_lifetime', 'lifetime');
      actAs('plan_test_limit_lifetime');
      for (const name of ['Linda', 'Frank', 'Rose', 'Walt', 'June']) {
        await createFor(name);
      }

      await expectPlanLimit(createFor('Pearl'));
    });

    it('admits one of several plans created at once at the limit', async () => {
      await seedUser('plan_test_limit_race', 'individual');
      actAs('plan_test_limit_race');
      await createPlan({ planType: 'self' });
      await createFor('Linda');

      const attempts = await Promise.allSettled(
        ['Frank', 'Rose', 'Walt', 'June', 'Pearl'].map((name) =>
          createFor(name),
        ),
      );

      const refused = attempts.filter(
        (attempt) => attempt.status === 'rejected',
      );
      expect(attempts.length - refused.length).toBe(1);
      for (const attempt of refused) {
        await expectPlanLimit(Promise.reject(attempt.reason as Error));
      }
      expect(await plansService.findAll()).toHaveLength(3);
    });

    it('always allows a first plan, by every way of asking', async () => {
      await seedUser('plan_test_limit_first');
      actAs('plan_test_limit_first');

      // No plans yet: Free has no extra plan slots, but the first plan is free.
      expect((await entitlements.canUseQuota('family_profiles')).allowed).toBe(
        true,
      );
      await expect(
        entitlements.checkGuardEntitlements({ quota: 'family_profiles' }),
      ).resolves.toBeUndefined();

      await createFor('Linda');

      expect((await entitlements.canUseQuota('family_profiles')).allowed).toBe(
        false,
      );
      await expectPlanLimit(
        entitlements.checkGuardEntitlements({ quota: 'family_profiles' }),
      );
    });

    it("shows a trusted contact no plan count for the owner's account", async () => {
      await seedUser('plan_test_limit_owner', 'individual');
      await seedUser('plan_test_limit_contact');
      actAs('plan_test_limit_owner');
      await createPlan({ planType: 'self' });
      await createFor('Linda');

      const planUsage = async () =>
        (await entitlements.getEntitlementInfo()).quotas.find(
          (quota) => quota.feature === 'family_profiles',
        )?.current;

      expect(await planUsage()).toBe(1);

      // A trusted contact's request is checked against the owner's account.
      actAs('plan_test_limit_contact');
      cls.set('planOwnerId', 'plan_test_limit_owner');

      expect(await planUsage()).toBe(0);
    });

    it("shows a trusted contact the shared plan's usage, not the owner's other plans", async () => {
      await seedUser('plan_test_usage_owner', 'individual');
      await seedUser('plan_test_usage_contact');
      actAs('plan_test_usage_owner');
      const ownPlan = await createPlan({ planType: 'self' });
      const sharedPlan = await createFor('Linda');
      await seedEntries(ownPlan.id, 7);
      await seedEntries(sharedPlan.id, 1);
      await seedWishesAndMessages(ownPlan.id, 4);
      await seedWishesAndMessages(sharedPlan.id, 2);
      await seedContacts(ownPlan.id, 2);
      await seedContacts(sharedPlan.id, 1);

      const usageOf = async (feature: string, planId?: string) =>
        (await entitlements.getEntitlementInfo(planId)).quotas.find(
          (quota) => quota.feature === feature,
        )?.current;
      const entriesUsage = () => usageOf('entries', sharedPlan.id);

      // The owner sees the account's total.
      expect(await entriesUsage()).toBe(8);
      expect(await usageOf('wishes', sharedPlan.id)).toBe(6);
      expect(await usageOf('legacy_messages', sharedPlan.id)).toBe(6);
      expect(
        (await entitlements.getQuotaStatus('entries', sharedPlan.id)).current,
      ).toBe(8);

      // A trusted contact sees only what is in the plan shared with them.
      actAs('plan_test_usage_contact');
      cls.set('planOwnerId', 'plan_test_usage_owner');

      expect(await entriesUsage()).toBe(1);
      expect(await usageOf('wishes', sharedPlan.id)).toBe(2);
      expect(await usageOf('legacy_messages', sharedPlan.id)).toBe(2);
      expect(
        (await entitlements.getQuotaStatus('entries', sharedPlan.id)).current,
      ).toBe(1);

      expect(await usageOf('trusted_contacts', sharedPlan.id)).toBe(1);

      // With no plan in the request, none of the owner's plans is counted
      // (not even the oldest one's two contacts).
      expect(await usageOf('entries')).toBe(0);
      expect(await usageOf('trusted_contacts')).toBe(0);
    });

    it("shows a trusted contact a full account as full, without the owner's total", async () => {
      // Two plans from a paid subscription that has since ended: Free allows
      // 5 entries across the account.
      await seedUser('plan_test_full_owner', 'individual');
      await seedUser('plan_test_full_contact');
      actAs('plan_test_full_owner');
      const ownPlan = await createPlan({ planType: 'self' });
      const sharedPlan = await createFor('Linda');
      await seedEntries(ownPlan.id, 7);
      await seedEntries(sharedPlan.id, 1);
      await asOwner((tx) =>
        tx
          .update(subscriptions)
          .set({ tier: 'free', status: null, currentPeriodEnd: null })
          .where(eq(subscriptions.userId, 'plan_test_full_owner')),
      );

      actAs('plan_test_full_contact');
      cls.set('planOwnerId', 'plan_test_full_owner');

      // 8 entries in the account, 1 in this plan: reported as the limit.
      const status = await entitlements.getQuotaStatus(
        'entries',
        sharedPlan.id,
      );
      expect(status).toMatchObject({ limit: 5, current: 5, remaining: 0 });

      // A refused request says "full" too, not the account's 8.
      const refusal = await expectQuotaRefusal(
        entitlements.checkGuardEntitlements({
          quota: 'entries',
          planId: sharedPlan.id,
        }),
        'entries',
      );
      expect(refusal).toMatchObject({ limit: 5, current: 5 });

      // Nor does a refused upload say how much storage the account has left.
      const tooLarge = await appDb.rls((tx) =>
        entitlements.canUploadFileSizeInTx(tx, 600 * 1024 * 1024),
      );
      expect(tooLarge).toMatchObject({
        allowed: false,
        message:
          "This file is larger than the storage this plan's owner has left.",
        details: { limit: 500, current: 500 },
      });

      // The owner still gets the real number.
      actAs('plan_test_full_owner');
      const ownRefusal = await expectQuotaRefusal(
        entitlements.checkGuardEntitlements({
          quota: 'entries',
          planId: sharedPlan.id,
        }),
        'entries',
      );
      expect(ownRefusal).toMatchObject({ limit: 5, current: 8 });
    });

    it('reports plans beyond the first as family_profiles usage', async () => {
      await seedUser('plan_test_limit_info', 'individual');
      actAs('plan_test_limit_info');
      await createPlan({ planType: 'self' });
      await createFor('Linda');

      const info = await entitlements.getEntitlementInfo();
      const planQuota = info.quotas.find(
        (quota) => quota.feature === 'family_profiles',
      );

      expect(planQuota).toMatchObject({ limit: 2, current: 1 });
    });
  });

  describe('trusted contacts counted per plan', () => {
    it('fills one plan without using slots on another', async () => {
      await seedUser('plan_test_contacts', 'individual');
      actAs('plan_test_contacts');
      const linda = await createFor('Linda');
      const frank = await createFor('Frank');
      await seedContacts(linda.id, 3);

      // The guard, then the service, as the invite route runs them.
      const guardDetails = await expectContactLimit(passInviteGuard(linda.id));
      await expectContactLimit(invite(linda.id, 'dana@example.com'));
      await expect(passInviteGuard(frank.id)).resolves.toBe(true);
      const invited = await invite(frank.id, 'dana@example.com');

      expect(guardDetails).toMatchObject({ limit: 3, current: 3 });
      expect(invited).toMatchObject({
        planId: frank.id,
        accessStatus: 'pending',
      });
      expect(await slotsUsedOn(linda.id)).toBe(3);
      expect(await slotsUsedOn(frank.id)).toBe(1);
    });

    it("reports the named plan's usage, or the oldest plan's without one", async () => {
      await seedUser('plan_test_contacts_info', 'individual');
      actAs('plan_test_contacts_info');
      // The oldest plan has fewer contacts than the newer one.
      const linda = await createFor('Linda');
      const frank = await createFor('Frank');
      await seedContacts(linda.id, 1);
      await seedContacts(frank.id, 2);

      const usage = async (planId?: string) =>
        (await entitlements.getEntitlementInfo(planId)).quotas.find(
          (quota) => quota.feature === 'trusted_contacts',
        )?.current;

      expect(await usage(linda.id)).toBe(1);
      expect(await usage(frank.id)).toBe(2);
      expect(await usage()).toBe(1);
    });

    it('counts pending invitations, but not declined or revoked ones', async () => {
      await seedUser('plan_test_contacts_status', 'individual');
      actAs('plan_test_contacts_status');
      const linda = await createFor('Linda');
      await seedContacts(linda.id, 2, 'pending');
      await seedContacts(linda.id, 2, 'declined');
      await seedContacts(linda.id, 1, 'revoked_by_owner');
      await seedContacts(linda.id, 1, 'revoked_by_contact');

      // Two of three slots are used: the third invitation goes through.
      await expect(passInviteGuard(linda.id)).resolves.toBe(true);
      await invite(linda.id, 'dana@example.com');

      // Three pending invitations fill the plan.
      const details = await expectContactLimit(passInviteGuard(linda.id));
      expect(details).toMatchObject({ limit: 3, current: 3 });
      await expectContactLimit(invite(linda.id, 'sam@example.com'));

      // Inviting a declined contact again would take a slot too.
      await expectContactLimit(
        invite(linda.id, `${linda.id}_declined_0@example.com`),
      );
      // A duplicate of a pending invitation is still reported as a duplicate.
      await expect(invite(linda.id, 'dana@example.com')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await slotsUsedOn(linda.id)).toBe(3);
    });

    it('admits one of several invitations sent at once for the last slot', async () => {
      await seedUser('plan_test_contacts_race', 'individual');
      actAs('plan_test_contacts_race');
      const linda = await createFor('Linda');
      await seedContacts(linda.id, 2);

      // Every request passes the guard, which checks in its own transaction.
      const guardResults = await Promise.all(
        Array.from({ length: 5 }, () => passInviteGuard(linda.id)),
      );
      expect(guardResults).toEqual([true, true, true, true, true]);

      const attempts = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          invite(linda.id, `race_${i}@example.com`),
        ),
      );

      const refused = attempts.filter(
        (attempt) => attempt.status === 'rejected',
      );
      expect(attempts.length - refused.length).toBe(1);
      for (const attempt of refused) {
        await expectContactLimit(Promise.reject(attempt.reason as Error));
      }
      expect(await slotsUsedOn(linda.id)).toBe(3);
    });

    it('checks the oldest plan when the plan id in the route is malformed', async () => {
      await seedUser('plan_test_contacts_bad_id', 'individual');
      actAs('plan_test_contacts_bad_id');
      const linda = await createFor('Linda');

      // No database error: the id never reaches Postgres as a uuid, and the
      // route's ParseUUIDPipe answers 400 after the guard.
      for (const planId of ['not-a-uuid', "'; DROP TABLE plans; --", '123']) {
        await expect(passInviteGuard(planId)).resolves.toBe(true);
      }

      await seedContacts(linda.id, 3);

      await expectContactLimit(passInviteGuard('not-a-uuid'));
    });

    it("doesn't count a plan the user doesn't own", async () => {
      await seedUser('plan_test_contacts_a', 'individual');
      await seedUser('plan_test_contacts_b', 'individual');
      actAs('plan_test_contacts_a');
      const linda = await createFor('Linda');
      await seedContacts(linda.id, 3);

      actAs('plan_test_contacts_b');

      // The guard learns nothing about the other user's plan...
      await expect(passInviteGuard(linda.id)).resolves.toBe(true);
      // ...and the invitation is refused like one for a plan that doesn't
      // exist, with nothing stored.
      await expect(invite(linda.id, 'dana@example.com')).rejects.toThrow(
        new NotFoundException('Plan not found'),
      );
      expect(await slotsUsedOn(linda.id)).toBe(3);
    });
  });

  describe('DEK copies stored with a new plan', () => {
    const deviceCopy = (keyVersion: number) => ({
      encryptedDek: `wrapped-for-key-${keyVersion}`,
      keyVersion,
    });

    it('refuses copies before the user has any keys', async () => {
      await seedUser('plan_test_dek_no_keys');
      actAs('plan_test_dek_no_keys');

      await expect(
        createFor('Linda', { deks: [deviceCopy(1)] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('requires at least one copy once the account has a device key', async () => {
      await seedUser('plan_test_dek_required', 'individual');
      await seedKey('plan_test_dek_required', 1, 'device');
      await seedKey('plan_test_dek_required', 2, 'device');
      actAs('plan_test_dek_required');

      await expect(createFor('Linda')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(createFor('Linda', { deks: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(await plansService.findAll()).toEqual([]);
    });

    it("accepts the creating device's copy alone, with none for the account's other device keys", async () => {
      await seedUser('plan_test_dek_own_only', 'individual');
      await seedKey('plan_test_dek_own_only', 1, 'device');
      // A second key on the account. A session alone can register one, so
      // the app sends no copy for it.
      await seedKey('plan_test_dek_own_only', 2, 'device');
      actAs('plan_test_dek_own_only');

      const plan = await createFor('Linda', { deks: [deviceCopy(1)] });

      const copies = await asOwner((tx) =>
        tx
          .select({ keyVersion: encryptedDeks.keyVersion })
          .from(encryptedDeks)
          .where(eq(encryptedDeks.planId, plan.id)),
      );
      expect(copies).toEqual([{ keyVersion: 1 }]);
      expect(plan.e2eeEnabled).toBe(true);
    });

    it('refuses a copy for a key that is unknown, inactive or not a device key', async () => {
      await seedUser('plan_test_dek_mismatch', 'individual');
      await seedKey('plan_test_dek_mismatch', 1, 'device');
      await seedKey('plan_test_dek_mismatch', 2, 'recovery');
      await seedKey('plan_test_dek_mismatch', 3, 'device', false);
      actAs('plan_test_dek_mismatch');

      for (const keyVersion of [2, 3, 9]) {
        await expect(
          createFor('Linda', { deks: [deviceCopy(1), deviceCopy(keyVersion)] }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      await expect(
        createFor('Linda', { deks: [deviceCopy(1), deviceCopy(1)] }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("doesn't accept a copy type from the client", () => {
      expect(() =>
        createPlanSchema.parse({
          planType: 'dependent',
          forName: 'Linda',
          deks: [{ ...deviceCopy(1), dekType: 'recovery' }],
        }),
      ).toThrow();
    });

    it('stores the copies with the plan and marks it encrypted', async () => {
      await seedUser('plan_test_dek_stored', 'individual');
      await seedKey('plan_test_dek_stored', 1, 'device');
      await seedKey('plan_test_dek_stored', 2, 'device');
      // Inactive and recovery keys need no copy.
      await seedKey('plan_test_dek_stored', 3, 'recovery');
      await seedKey('plan_test_dek_stored', 4, 'device', false);
      actAs('plan_test_dek_stored');

      const plan = await createFor('Linda', {
        deks: [deviceCopy(2), deviceCopy(1)],
      });

      const copies = await asOwner((tx) =>
        tx
          .select({
            dekType: encryptedDeks.dekType,
            ownerId: encryptedDeks.ownerId,
            recipientId: encryptedDeks.recipientId,
            keyVersion: encryptedDeks.keyVersion,
            encryptedDek: encryptedDeks.encryptedDek,
          })
          .from(encryptedDeks)
          .where(eq(encryptedDeks.planId, plan.id))
          .orderBy(encryptedDeks.keyVersion),
      );

      expect(plan.e2eeEnabled).toBe(true);
      expect(copies).toEqual(
        [1, 2].map((keyVersion) => ({
          dekType: 'device',
          ownerId: 'plan_test_dek_stored',
          recipientId: 'plan_test_dek_stored',
          keyVersion,
          encryptedDek: `wrapped-for-key-${keyVersion}`,
        })),
      );
    });
  });

  describe('a first device key for a user with no plan', () => {
    const deviceKey = (label: string) => ({
      publicKey: `public-key-${label}`,
      keyType: 'device' as const,
      deviceLabel: label,
    });

    it('registers the key, and a plan started later gets a copy for it', async () => {
      // Someone invited as a trusted contact: an account, no plan, no keys.
      await seedUser('plan_test_first_key');
      actAs('plan_test_first_key');

      const key = await encryptionService.registerPublicKey(deviceKey('phone'));
      expect(key.keyVersion).toBe(1);
      expect(await plansService.findAll()).toEqual([]);

      // Their first plan must now carry a copy for that key.
      await expect(createFor('Linda')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      const plan = await createFor('Linda', {
        deks: [{ encryptedDek: 'wrapped-for-key-1', keyVersion: 1 }],
      });
      expect(plan.e2eeEnabled).toBe(true);
    });

    it('gives first keys registered at once different versions', async () => {
      await seedUser('plan_test_first_key_race');
      actAs('plan_test_first_key_race');

      const keys = await Promise.all(
        ['phone', 'tablet', 'laptop'].map((label) =>
          encryptionService.registerPublicKey(deviceKey(label)),
        ),
      );

      expect(keys.map((key) => key.keyVersion).sort()).toEqual([1, 2, 3]);
    });

    it('refuses a recovery key as the first key', async () => {
      await seedUser('plan_test_first_key_recovery');
      actAs('plan_test_first_key_recovery');

      await expect(
        encryptionService.registerPublicKey({
          publicKey: 'public-key-recovery',
          keyType: 'recovery',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses first-launch setup for a plan that already has a key', async () => {
      await seedUser('plan_test_first_key_setup', 'individual');
      actAs('plan_test_first_key_setup');
      await encryptionService.registerPublicKey(deviceKey('phone'));
      const plan = await createFor('Linda', {
        deks: [{ encryptedDek: 'wrapped-for-key-1', keyVersion: 1 }],
      });

      await expect(
        encryptionService.setupEncryption({
          planId: plan.id,
          publicKey: 'public-key-other',
          encryptedDek: 'wrapped',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('lets a single-plan app version set up its plan after a key without a plan', async () => {
      // A key registered without a plan on one device...
      await seedUser('plan_test_first_key_old_app');
      actAs('plan_test_first_key_old_app');
      await encryptionService.registerPublicKey(deviceKey('phone'));

      // ...then an app from before multi-plan signs in on another device: it
      // gets its plan from GET /plans/me and runs first-launch setup.
      const plan = await plansService.getOrCreate();
      const setup = await encryptionService.setupEncryption({
        planId: plan.id,
        publicKey: 'public-key-old-app',
        encryptedDek: 'wrapped-for-key-2',
      });

      expect(setup.keyVersion).toBe(2);
      const copies = await asOwner((tx) =>
        tx
          .select({ keyVersion: encryptedDeks.keyVersion })
          .from(encryptedDeks)
          .where(eq(encryptedDeks.planId, plan.id)),
      );
      expect(copies).toEqual([{ keyVersion: 2 }]);

      // A second setup of the same plan is refused.
      await expect(
        encryptionService.setupEncryption({
          planId: plan.id,
          publicKey: 'public-key-third',
          encryptedDek: 'wrapped-again',
        }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it("keeps a device's key when it sets up the plan it got after its key", async () => {
      await seedUser('plan_test_first_key_same_device');
      actAs('plan_test_first_key_same_device');
      const phone = deviceKey('phone');
      await encryptionService.registerPublicKey(phone);

      const plan = await plansService.getOrCreate();
      const setup = await encryptionService.setupEncryption({
        planId: plan.id,
        publicKey: phone.publicKey,
        encryptedDek: 'wrapped-for-key-1',
      });

      // No second key row for the same device.
      expect(setup.keyVersion).toBe(1);
      const keys = await asOwner((tx) =>
        tx
          .select({ keyVersion: userKeys.keyVersion })
          .from(userKeys)
          .where(eq(userKeys.userId, 'plan_test_first_key_same_device')),
      );
      expect(keys).toEqual([{ keyVersion: 1 }]);
    });

    it('registers a new key when the matching key is deactivated or a recovery key', async () => {
      await seedUser('plan_test_setup_key_filter');
      actAs('plan_test_setup_key_filter');
      const phone = deviceKey('phone');
      await encryptionService.registerPublicKey(phone);
      // The same public key again as a recovery key, then the device key
      // is deactivated.
      await asOwner(async (tx) => {
        await tx.insert(userKeys).values({
          userId: 'plan_test_setup_key_filter',
          publicKey: phone.publicKey,
          keyVersion: 2,
          keyType: 'recovery',
        });
        await tx
          .update(userKeys)
          .set({ isActive: false })
          .where(
            and(
              eq(userKeys.userId, 'plan_test_setup_key_filter'),
              eq(userKeys.keyVersion, 1),
            ),
          );
      });

      const plan = await plansService.getOrCreate();
      const setup = await encryptionService.setupEncryption({
        planId: plan.id,
        publicKey: phone.publicKey,
        encryptedDek: 'wrapped-for-key-3',
      });

      // Neither existing row is reused: the plan's copy goes to a new key.
      expect(setup.keyVersion).toBe(3);
      const keys = await asOwner((tx) =>
        tx
          .select({
            keyVersion: userKeys.keyVersion,
            keyType: userKeys.keyType,
            isActive: userKeys.isActive,
          })
          .from(userKeys)
          .where(eq(userKeys.userId, 'plan_test_setup_key_filter'))
          .orderBy(userKeys.keyVersion),
      );
      expect(keys).toEqual([
        { keyVersion: 1, keyType: 'device', isActive: false },
        { keyVersion: 2, keyType: 'recovery', isActive: true },
        { keyVersion: 3, keyType: 'device', isActive: true },
      ]);
    });

    it('gives a key registered without a label the one sent at setup', async () => {
      await seedUser('plan_test_setup_key_label');
      actAs('plan_test_setup_key_label');
      await encryptionService.registerPublicKey({
        publicKey: 'public-key-unlabeled',
        keyType: 'device',
      });

      const plan = await plansService.getOrCreate();
      await encryptionService.setupEncryption({
        planId: plan.id,
        publicKey: 'public-key-unlabeled',
        encryptedDek: 'wrapped-for-key-1',
        deviceLabel: 'Pixel 9',
      });

      const keys = await asOwner((tx) =>
        tx
          .select({
            keyVersion: userKeys.keyVersion,
            deviceLabel: userKeys.deviceLabel,
          })
          .from(userKeys)
          .where(eq(userKeys.userId, 'plan_test_setup_key_label')),
      );
      expect(keys).toEqual([{ keyVersion: 1, deviceLabel: 'Pixel 9' }]);
    });

    it('uses the newest row when a device key was registered twice', async () => {
      await seedUser('plan_test_setup_key_twice');
      actAs('plan_test_setup_key_twice');
      for (const deviceLabel of ['first', 'second']) {
        await encryptionService.registerPublicKey({
          publicKey: 'public-key-twice',
          keyType: 'device',
          deviceLabel,
        });
      }

      const plan = await plansService.getOrCreate();
      await encryptionService.setupEncryption({
        planId: plan.id,
        publicKey: 'public-key-twice',
        encryptedDek: 'wrapped-for-the-key',
      });

      const copies = await asOwner((tx) =>
        tx
          .select({ keyVersion: encryptedDeks.keyVersion })
          .from(encryptedDeks)
          .where(eq(encryptedDeks.planId, plan.id)),
      );
      expect(copies).toEqual([{ keyVersion: 2 }]);
    });

    it('gives keys added at once to an account with keys different versions', async () => {
      await seedUser('plan_test_more_keys_race');
      actAs('plan_test_more_keys_race');
      await encryptionService.registerPublicKey(deviceKey('phone'));

      const keys = await Promise.all(
        ['tablet', 'laptop', 'watch'].map((label) =>
          encryptionService.registerPublicKey(deviceKey(label)),
        ),
      );

      expect(keys.map((key) => key.keyVersion).sort()).toEqual([2, 3, 4]);
    });
  });

  describe('editing a plan', () => {
    const update = (planId: string, body: unknown) =>
      plansService.update(planId, updatePlanSchema.parse(body));

    it('sets and clears a nickname', async () => {
      await seedUser('plan_test_nickname');
      actAs('plan_test_nickname');
      const plan = await createFor('Linda');

      const named = await update(plan.id, { nickname: "Mom's Wishes" });
      const cleared = await update(plan.id, { nickname: null });

      expect(named.nickname).toBe("Mom's Wishes");
      expect(cleared.nickname).toBeNull();
    });

    it('changes who the plan is for, leaving unsent fields alone', async () => {
      await seedUser('plan_test_edit_subject');
      actAs('plan_test_edit_subject');
      const plan = await createFor('Linda', { forCalledName: 'Mom' });

      const updated = await update(plan.id, { forLastName: 'Rivera' });

      expect(updated).toMatchObject({
        forName: 'Linda',
        forLastName: 'Rivera',
        forCalledName: 'Mom',
      });
      expect((await update(plan.id, {})).id).toBe(plan.id);
    });

    it("refuses details about another person on the user's own plan", async () => {
      await seedUser('plan_test_edit_self');
      actAs('plan_test_edit_self');
      const plan = await createPlan({ planType: 'self' });

      await expect(
        update(plan.id, { forName: 'Linda' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it("refuses the user's own email as the other person's email", async () => {
      await seedUser('plan_test_edit_own_email');
      actAs('plan_test_edit_own_email');
      const plan = await createFor('Linda', {
        forEmail: 'linda.rivera@example.com',
      });

      await expect(
        update(plan.id, { forEmail: 'Plan_Test_Edit_Own_Email@Example.com' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect((await update(plan.id, {})).forEmail).toBe(
        'linda.rivera@example.com',
      );
    });

    it("clears the other person's last name and email with null", async () => {
      await seedUser('plan_test_edit_clear');
      actAs('plan_test_edit_clear');
      const plan = await createFor('Linda', {
        forLastName: 'Rivera',
        forEmail: 'linda.rivera@example.com',
      });

      const cleared = await update(plan.id, {
        forLastName: null,
        forEmail: null,
      });

      expect(cleared).toMatchObject({
        forName: 'Linda',
        forLastName: null,
        forEmail: null,
      });
    });

    it("can't change the plan type or clear the first name", () => {
      expect(() => updatePlanSchema.parse({ planType: 'self' })).toThrow();
      expect(() => updatePlanSchema.parse({ forName: null })).toThrow();
    });

    it("answers not found for another user's plan", async () => {
      await seedUser('plan_test_edit_a');
      await seedUser('plan_test_edit_b');
      actAs('plan_test_edit_a');
      const plan = await createFor('Linda');

      actAs('plan_test_edit_b');

      await expect(
        update(plan.id, { nickname: 'Mine now' }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
