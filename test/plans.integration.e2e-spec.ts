/**
 * Multi-plan — integration test against a real Postgres.
 *
 * Covers owning several plans: creating plans for yourself and for someone
 * else, the one-self-plan rule, the plan limit per tier, trusted contacts
 * counted per plan, DEK copies stored with a new plan, and what GET /plans/me
 * returns for app versions that know only one plan.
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
  NotFoundException,
} from '@nestjs/common';
import { eq, like, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import { EntitlementException } from '../src/entitlements/entitlements.exception';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { EntitlementResult } from '../src/entitlements/entitlements.types';
import { ApiClsService } from '../src/lib/api-cls.service';
import { createPlanSchema } from '../src/plans/dto/create-plan.dto';
import { updatePlanSchema } from '../src/plans/dto/update-plan.dto';
import { PlansService } from '../src/plans/plans.service';
import {
  encryptedDeks,
  plans,
  subscriptions,
  trustedContacts,
  userKeys,
  users,
} from '../src/schema';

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
    NODE_ENV: 'test',
  };
  return { get: (key: string) => values[key] } as unknown as ApiConfigService;
}

describeIfEnv('Multi-plan integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let cls: MutableCls;
  let entitlements: EntitlementsService;
  let plansService: PlansService;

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

  /** Give a plan `count` trusted contacts that each hold a slot. */
  async function seedContacts(planId: string, count: number): Promise<void> {
    await asOwner((tx) =>
      tx.insert(trustedContacts).values(
        Array.from({ length: count }, (_, i) => ({
          planId,
          email: `${planId}_contact_${i}@example.com`,
          firstName: 'Contact',
          lastName: String(i),
          accessLevel: 'full_view',
          accessTiming: 'immediate',
          accessStatus: 'accepted',
        })),
      ),
    );
  }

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

  /** Expect the plan-limit refusal and return its details. */
  async function expectPlanLimit(attempt: Promise<unknown>) {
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
    expect(body.details?.feature).toBe('family_profiles');
    return body.details;
  }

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
    entitlements = new EntitlementsService(db, apiCls);
    plansService = new PlansService(db, apiCls, entitlements);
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

      const onLinda = await entitlements.canUseQuota(
        'trusted_contacts',
        linda.id,
      );
      const onFrank = await entitlements.canUseQuota(
        'trusted_contacts',
        frank.id,
      );

      expect(onLinda.allowed).toBe(false);
      expect(onLinda.details).toMatchObject({ limit: 3, current: 3 });
      expect(onFrank.allowed).toBe(true);
    });

    it("reports the named plan's usage, or the fullest plan without one", async () => {
      await seedUser('plan_test_contacts_info', 'individual');
      actAs('plan_test_contacts_info');
      const linda = await createFor('Linda');
      const frank = await createFor('Frank');
      await seedContacts(linda.id, 2);
      await seedContacts(frank.id, 1);

      const usage = async (planId?: string) =>
        (await entitlements.getEntitlementInfo(planId)).quotas.find(
          (quota) => quota.feature === 'trusted_contacts',
        )?.current;

      expect(await usage(linda.id)).toBe(2);
      expect(await usage(frank.id)).toBe(1);
      expect(await usage()).toBe(2);
    });

    it("doesn't count a plan the user doesn't own", async () => {
      await seedUser('plan_test_contacts_a', 'individual');
      await seedUser('plan_test_contacts_b', 'individual');
      actAs('plan_test_contacts_a');
      const linda = await createFor('Linda');
      await seedContacts(linda.id, 3);

      actAs('plan_test_contacts_b');
      const result = await entitlements.canUseQuota(
        'trusted_contacts',
        linda.id,
      );

      expect(result.allowed).toBe(true);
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

    it('requires a copy for every active device key', async () => {
      await seedUser('plan_test_dek_required', 'individual');
      await seedKey('plan_test_dek_required', 1, 'device');
      await seedKey('plan_test_dek_required', 2, 'device');
      actAs('plan_test_dek_required');

      await expect(createFor('Linda')).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(
        createFor('Linda', { deks: [deviceCopy(1)] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(await plansService.findAll()).toEqual([]);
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
