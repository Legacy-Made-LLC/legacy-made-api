/**
 * Tier limits — integration test against a real Postgres.
 *
 * Covers the Free tier's quotas (5 entries, 3 wishes, 2 legacy messages,
 * 1 trusted contact, 500 MB), which trusted-contact statuses use a slot,
 * checking a plan owner's quota when a trusted contact uploads a file, and
 * the expiration cron leaving alone a plan renewed since its find.
 *
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `ent_test_`.
 *
 * Gated by `DATABASE_URL_TEST` (an owner/superuser URL). Run via:
 *   DATABASE_URL_TEST=postgresql://... npm run test:integration
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, like, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import type { EmailService } from '../src/email/email.service';
import { EntitlementException } from '../src/entitlements/entitlements.exception';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { QuotaFeature } from '../src/entitlements/entitlements.types';
import { SubscriptionExpirationService } from '../src/entitlements/subscription-expiration.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import { PlanAccessService } from '../src/plan-access/plan-access.service';
import {
  entries,
  files,
  messages,
  plans,
  subscriptions,
  trustedContacts,
  users,
  wishes,
} from '../src/schema';

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'entitlements_test_app';
const APP_ROLE_PASSWORD = 'entitlements-test-only';
const MB = 1024 * 1024;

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
    NODE_ENV: 'test',
  };
  return { get: (key: string) => values[key] } as unknown as ApiConfigService;
}

type ContactStatus =
  | 'pending'
  | 'accepted'
  | 'declined'
  | 'revoked_by_owner'
  | 'revoked_by_contact';

describeIfEnv('Tier limits integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let cls: MutableCls;
  let db: DbService;
  let entitlements: EntitlementsService;
  let planAccess: PlanAccessService;

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  /** Act as `userId`, optionally on behalf of a plan owner. */
  const actAs = (userId: string, planOwnerId?: string) => {
    cls.clear();
    cls.set('userId', userId);
    if (planOwnerId) cls.set('planOwnerId', planOwnerId);
  };

  /**
   * Seed a user with a plan, a subscription row and the given content.
   * @returns the plan id
   */
  async function seedUser(
    id: string,
    opts: {
      tier?: 'free' | 'individual';
      entries?: number;
      wishes?: number;
      messages?: number;
      contacts?: ContactStatus[];
      /** Size of each file attached to the first entry, in MB. */
      fileSizesMb?: number[];
    } = {},
  ): Promise<string> {
    return asOwner(async (tx) => {
      await tx.insert(users).values({ id, email: `${id}@example.com` });
      await tx.insert(subscriptions).values({
        userId: id,
        tier: opts.tier ?? 'free',
        status: opts.tier === 'individual' ? 'active' : null,
        currentPeriodEnd:
          opts.tier === 'individual'
            ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
            : null,
      });
      const [plan] = await tx
        .insert(plans)
        .values({ userId: id })
        .returning({ id: plans.id });

      const entryCount = Math.max(
        opts.entries ?? 0,
        opts.fileSizesMb?.length ? 1 : 0,
      );
      const entryRows = entryCount
        ? await tx
            .insert(entries)
            .values(
              Array.from({ length: entryCount }, (_, i) => ({
                planId: plan.id,
                taskKey: `task_${i}`,
              })),
            )
            .returning({ id: entries.id })
        : [];
      if (opts.wishes) {
        await tx.insert(wishes).values(
          Array.from({ length: opts.wishes }, (_, i) => ({
            planId: plan.id,
            taskKey: `wish_${i}`,
          })),
        );
      }
      if (opts.messages) {
        await tx.insert(messages).values(
          Array.from({ length: opts.messages }, (_, i) => ({
            planId: plan.id,
            taskKey: `message_${i}`,
          })),
        );
      }
      if (opts.contacts?.length) {
        await tx.insert(trustedContacts).values(
          opts.contacts.map((accessStatus, i) => ({
            planId: plan.id,
            email: `${id}_contact_${i}@example.com`,
            firstName: 'Contact',
            lastName: String(i),
            accessLevel: 'full_view',
            accessTiming: 'immediate',
            accessStatus,
          })),
        );
      }
      if (opts.fileSizesMb?.length) {
        await tx.insert(files).values(
          opts.fileSizesMb.map((sizeMb, i) => ({
            entryId: entryRows[0].id,
            filename: `file_${i}.pdf`,
            mimeType: 'application/pdf',
            sizeBytes: sizeMb * MB,
            storageType: 'r2',
            storageKey: `${id}/file_${i}.pdf`,
            uploadStatus: 'complete',
          })),
        );
      }
      return plan.id;
    });
  }

  /** Remove the test users; their file rows have to go first. */
  const deleteTestUsers = () =>
    asOwner(async (tx) => {
      await tx.delete(files).where(like(files.storageKey, 'ent_test_%'));
      await tx.delete(users).where(like(users.id, 'ent_test_%'));
    });

  const quota = (feature: QuotaFeature) => entitlements.canUseQuota(feature);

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

    await deleteTestUsers();

    cls = new MutableCls();
    const apiCls = cls as unknown as ApiClsService;
    db = new DbService(fakeConfig(appRoleUrl(DB_URL!)), apiCls);
    entitlements = new EntitlementsService(db, apiCls);
    planAccess = new PlanAccessService(db, apiCls);
  });

  afterAll(async () => {
    await deleteTestUsers();
    await ownerPool.end();
    await (db.drizzle as unknown as { $client: Pool }).$client.end();
  });

  describe('Free tier', () => {
    it('opens every section', async () => {
      await seedUser('ent_test_free_empty');
      actAs('ent_test_free_empty');

      for (const pillar of [
        'important_info',
        'wishes',
        'messages',
        'family_access',
      ] as const) {
        expect((await entitlements.canAccessPillar(pillar)).allowed).toBe(true);
      }
    });

    it('stops at 5 entries, 3 wishes and 2 legacy messages', async () => {
      await seedUser('ent_test_free_full', {
        entries: 5,
        wishes: 3,
        messages: 2,
      });
      actAs('ent_test_free_full');

      for (const feature of ['entries', 'wishes', 'legacy_messages'] as const) {
        const result = await quota(feature);
        expect(result).toMatchObject({
          allowed: false,
          reason: 'quota_exceeded',
        });
      }
    });

    it('allows one below each limit', async () => {
      await seedUser('ent_test_free_under', {
        entries: 4,
        wishes: 2,
        messages: 1,
      });
      actAs('ent_test_free_under');

      for (const feature of ['entries', 'wishes', 'legacy_messages'] as const) {
        expect((await quota(feature)).allowed).toBe(true);
      }
    });

    it('reports the new limits and usage in entitlement info', async () => {
      await seedUser('ent_test_free_info', {
        wishes: 1,
        contacts: ['accepted', 'revoked_by_owner'],
        fileSizesMb: [3],
      });
      actAs('ent_test_free_info');

      const info = await entitlements.getEntitlementInfo();
      const byFeature = Object.fromEntries(
        info.quotas.map((q) => [q.feature, q]),
      );
      expect(info.viewOnlyPillars).toEqual([]);
      expect(byFeature.wishes).toMatchObject({ limit: 3, current: 1 });
      expect(byFeature.legacy_messages).toMatchObject({ limit: 2, current: 0 });
      expect(byFeature.trusted_contacts).toMatchObject({
        limit: 1,
        current: 1,
      });
      expect(byFeature.storage_mb).toMatchObject({ limit: 500, current: 3 });
    });
  });

  describe('trusted contact slots', () => {
    it('frees the slot when a contact declines or is revoked', async () => {
      await seedUser('ent_test_tc_freed', {
        contacts: ['declined', 'revoked_by_owner', 'revoked_by_contact'],
      });
      actAs('ent_test_tc_freed');

      expect((await quota('trusted_contacts')).allowed).toBe(true);
    });

    it.each<ContactStatus>(['pending', 'accepted'])(
      'uses the slot for a %s contact',
      async (status) => {
        const id = `ent_test_tc_${status}`;
        await seedUser(id, { contacts: [status] });
        actAs(id);

        await expect(
          entitlements.checkGuardEntitlements({
            pillar: 'family_access',
            quota: 'trusted_contacts',
          }),
        ).rejects.toThrow(EntitlementException);
      },
    );

    it('gives Individual three slots', async () => {
      await seedUser('ent_test_tc_individual', {
        tier: 'individual',
        contacts: ['accepted', 'pending', 'declined'],
      });
      actAs('ent_test_tc_individual');
      expect((await quota('trusted_contacts')).allowed).toBe(true);

      await asOwner(async (tx) => {
        const [plan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(sql`${plans.userId} = 'ent_test_tc_individual'`);
        await tx.insert(trustedContacts).values({
          planId: plan.id,
          email: 'ent_test_tc_individual_third@example.com',
          firstName: 'Third',
          lastName: 'Contact',
          accessLevel: 'full_view',
          accessTiming: 'immediate',
          accessStatus: 'pending',
        });
      });
      expect((await quota('trusted_contacts')).allowed).toBe(false);
    });
  });

  describe('storage', () => {
    it('lets a Free user upload up to 500 MB', async () => {
      await seedUser('ent_test_storage_free', { fileSizesMb: [400] });
      actAs('ent_test_storage_free');

      const fits = await db.rls((tx) =>
        entitlements.canUploadFileSizeInTx(tx, 100 * MB),
      );
      const tooBig = await db.rls((tx) =>
        entitlements.canUploadFileSizeInTx(tx, 101 * MB),
      );
      expect(fits.allowed).toBe(true);
      expect(tooBig.allowed).toBe(false);
    });

    it('gives Individual 10 GB', async () => {
      await seedUser('ent_test_storage_individual', {
        tier: 'individual',
        fileSizesMb: [600],
      });
      actAs('ent_test_storage_individual');

      const info = await entitlements.getEntitlementInfo();
      expect(info.quotas.find((q) => q.feature === 'storage_mb')).toMatchObject(
        { limit: 10240, current: 600 },
      );
    });

    it('stops counting uploads abandoned for over a day', async () => {
      await seedUser('ent_test_storage_pending', { fileSizesMb: [100] });
      await asOwner(async (tx) => {
        const [entry] = await tx
          .select({ id: files.entryId })
          .from(files)
          .where(like(files.storageKey, 'ent_test_storage_pending/%'));
        const pending = (sizeMb: number, ageHours: number, key: string) => ({
          entryId: entry.id,
          filename: `${key}.pdf`,
          mimeType: 'application/pdf',
          sizeBytes: sizeMb * MB,
          storageType: 'r2',
          storageKey: `ent_test_storage_pending/${key}.pdf`,
          uploadStatus: 'pending',
          createdAt: new Date(Date.now() - ageHours * 60 * 60 * 1000),
        });
        await tx
          .insert(files)
          .values([
            pending(200, 1, 'in_flight'),
            pending(300, 25, 'abandoned'),
          ]);
      });
      actAs('ent_test_storage_pending');

      const info = await entitlements.getEntitlementInfo();
      // 100 complete + 200 in flight; the 300 MB abandoned upload is ignored.
      expect(info.quotas.find((q) => q.feature === 'storage_mb')).toMatchObject(
        { limit: 500, current: 300 },
      );
    });
  });

  describe("a trusted contact's file upload", () => {
    it("resolves the file's plan and checks the owner's quota", async () => {
      const ownerPlanId = await seedUser('ent_test_upload_owner', {
        fileSizesMb: [450],
      });
      await seedUser('ent_test_upload_contact');

      const [file] = await asOwner((tx) =>
        tx
          .select({ id: files.id })
          .from(files)
          .where(like(files.storageKey, 'ent_test_upload_owner/%')),
      );
      actAs('ent_test_upload_contact');
      await expect(
        planAccess.resolvePlanId({ type: 'file', id: file.id }),
      ).resolves.toBe(ownerPlanId);

      // The contact has 500 MB free of their own; the owner has 50 MB left.
      actAs('ent_test_upload_contact', 'ent_test_upload_owner');
      const result = await db.rls((tx) =>
        entitlements.canUploadFileSizeInTx(tx, 60 * MB),
      );
      expect(result).toMatchObject({ allowed: false });
    });

    it('returns null for a record that does not exist', async () => {
      actAs('ent_test_upload_contact');
      await expect(
        planAccess.resolvePlanId({
          type: 'entry',
          id: '00000000-0000-4000-8000-000000000000',
        }),
      ).resolves.toBeNull();
    });
  });

  describe('expiration cron', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;

    it('downgrades only rows still expired when the update runs', async () => {
      const ids = [
        'ent_test_exp_expired',
        'ent_test_exp_renewed',
        'ent_test_exp_lifetime',
      ];
      for (const id of ids) {
        await seedUser(id, { tier: 'individual' });
      }
      await asOwner((tx) =>
        tx
          .update(subscriptions)
          .set({ currentPeriodEnd: new Date(Date.now() - 3 * DAY_MS) })
          .where(like(subscriptions.userId, 'ent_test_exp_%')),
      );
      const syncContactPlan = jest.fn().mockResolvedValue('noContact');
      const cron = new SubscriptionExpirationService(db, {
        syncContactPlan,
      } as unknown as EmailService);

      const found = (await cron.findExpiredSubscriptions()).filter((sub) =>
        ids.includes(sub.userId),
      );
      expect(found).toHaveLength(3);

      // Between the find and the update: one renews, one gets lifetime.
      await asOwner(async (tx) => {
        await tx
          .update(subscriptions)
          .set({ currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS) })
          .where(eq(subscriptions.userId, 'ent_test_exp_renewed'));
        await tx
          .update(subscriptions)
          .set({ tier: 'lifetime' })
          .where(eq(subscriptions.userId, 'ent_test_exp_lifetime'));
      });

      const downgraded = await cron.downgradeExpiredSubscriptions(found);

      expect(downgraded.map((sub) => sub.userId)).toEqual([
        'ent_test_exp_expired',
      ]);
      const tiers = await asOwner((tx) =>
        tx
          .select({ userId: subscriptions.userId, tier: subscriptions.tier })
          .from(subscriptions)
          .where(like(subscriptions.userId, 'ent_test_exp_%'))
          .orderBy(subscriptions.userId),
      );
      expect(tiers).toEqual([
        { userId: 'ent_test_exp_expired', tier: 'free' },
        { userId: 'ent_test_exp_lifetime', tier: 'lifetime' },
        { userId: 'ent_test_exp_renewed', tier: 'individual' },
      ]);
      // Only the downgraded user is synced to Loops, from the stored row.
      expect(syncContactPlan).toHaveBeenCalledTimes(1);
      expect(syncContactPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'ent_test_exp_expired',
          email: 'ent_test_exp_expired@example.com',
          tier: 'free',
        }),
        expect.any(Date),
      );
    });
  });
});
