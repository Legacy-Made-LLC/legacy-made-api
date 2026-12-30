/**
 * A community from first payment to last day — integration test against a
 * real Postgres, with a non-superuser app role so RLS is really enforced.
 *
 * Only touches users whose id starts with `comm_test_` and communities whose
 * name starts with "Comm Test".
 *
 *   DATABASE_URL_TEST=postgresql://... npm run test:integration
 */
import { eq, like, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { CommunitiesService } from '../src/communities/communities.service';
import type { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import type { EmailService } from '../src/email/email.service';
import { planPropertiesFor, readPlanStates } from '../src/email/loops-plan';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import type { ApiClsService } from '../src/lib/api-cls.service';
import {
  communities,
  communityAccounts,
  communityApartments,
  entries,
  plans,
  subscriptions,
  users,
} from '../src/schema';

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;
const APP_ROLE = 'communities_test_app';
const PASSWORD = 'communities-test-only';
const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

const LINDA = 'comm_test_linda';
const BOB = 'comm_test_bob';
const DAN = 'comm_test_dan';
const KATIE = 'comm_test_katie';
const emailOf = (id: string) => `${id}@Example.com`;

function appRoleUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = PASSWORD;
  return url.toString();
}

describeIfEnv('Communities', () => {
  const context: Record<string, string | undefined> = {};
  const syncContactPlan = jest.fn().mockResolvedValue('updated');
  let pool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let db: DbService;
  let service: CommunitiesService;
  let entitlements: EntitlementsService;
  let community: string;
  let code: string;

  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });
  const clear = () =>
    asOwner(async (tx) => {
      await tx.delete(users).where(like(users.id, 'comm_test_%'));
      await tx
        .delete(communities)
        .where(like(communities.displayName, 'Comm Test%'));
    });
  const addUser = (id: string, tier = 'free') =>
    asOwner(async (tx) => {
      await tx.insert(users).values({ id, email: emailOf(id) });
      await tx.insert(subscriptions).values({ userId: id, tier });
    });
  /** Read as this person, the way a request does. */
  const as = (userId: string, planOwnerId?: string) => {
    context.userId = userId;
    context.planOwnerId = planOwnerId;
  };
  const infoFor = (userId: string, planOwnerId?: string) => {
    as(userId, planOwnerId);
    return entitlements.getEntitlementInfo();
  };
  const tierOf = async (userId: string) => (await infoFor(userId)).tier;
  const set = (values: Partial<typeof communities.$inferInsert>) =>
    asOwner((tx) =>
      tx.update(communities).set(values).where(eq(communities.id, community)),
    );
  const claim = (id: string, with_ = code) =>
    service.claim(with_, emailOf(id).toLowerCase());

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL });
    owner = drizzle(pool);
    await migrate(owner, { migrationsFolder: 'migrations' });
    await pool.query(
      `DO $$ BEGIN CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOBYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$`,
    );
    await pool.query(
      `GRANT USAGE ON SCHEMA public TO ${APP_ROLE}; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE};`,
    );
    const cls = {
      get: (key: string) => context[key],
    } as unknown as ApiClsService;
    db = new DbService(
      {
        get: () => appRoleUrl(DB_URL as string),
      } as unknown as ApiConfigService,
      cls,
    );
    service = new CommunitiesService(db, {
      syncContactPlan,
    } as unknown as EmailService);
    entitlements = new EntitlementsService(db, cls);
  });

  beforeEach(async () => {
    await clear();
    syncContactPlan.mockClear();
    for (const id of [LINDA, BOB, DAN, KATIE]) await addUser(id);
    const made = await service.create({
      displayName: 'Comm Test Maple Court',
      apartments: 6,
      paidThrough: inDays(365),
    });
    community = made.id;
    code = made.codes[0];
  });

  afterAll(async () => {
    await clear();
    await pool.query(`DROP OWNED BY ${APP_ROLE}`);
    await pool.query(`DROP ROLE ${APP_ROLE}`);
    await pool.end();
    await (db.drizzle.$client as unknown as Pool).end();
  });

  it('covers an account the moment its code is used, and says who by', async () => {
    expect(await tierOf(LINDA)).toBe('free');
    await expect(claim(LINDA)).resolves.toEqual({
      providedBy: 'Comm Test Maple Court',
    });
    const info = await infoFor(LINDA);
    expect(info.tier).toBe('family');
    expect(info.providedBy).toEqual({
      name: 'Comm Test Maple Court',
      endsAt: null,
    });
    expect((await infoFor(BOB)).providedBy).toBeUndefined();
  });

  it('lets a covered person add a sixth item, and still stops a free one', async () => {
    const fill = async (id: string) => {
      const [plan] = await asOwner((tx) =>
        tx.insert(plans).values({ userId: id }).returning({ id: plans.id }),
      );
      await asOwner((tx) =>
        tx.insert(entries).values(
          Array.from({ length: 5 }, () => ({
            planId: plan.id,
            taskKey: 'financial',
            metadata: {},
          })) as (typeof entries.$inferInsert)[],
        ),
      );
    };
    await fill(LINDA);
    await fill(BOB);
    await claim(LINDA);
    const sixth = { pillar: 'important_info', quota: 'entries' } as const;
    as(LINDA);
    await expect(
      entitlements.checkGuardEntitlements(sixth),
    ).resolves.toBeUndefined();
    as(BOB);
    await expect(entitlements.checkGuardEntitlements(sixth)).rejects.toThrow();
    // Katie helps on Linda's plan: Linda's coverage counts, not Katie's
    as(KATIE, LINDA);
    await expect(
      entitlements.checkGuardEntitlements(sixth),
    ).resolves.toBeUndefined();
  });

  it("never tells a helper which community covers someone's plan", async () => {
    await claim(LINDA);
    const info = await infoFor(KATIE, LINDA);
    expect(info.tier).toBe('family');
    expect(info.providedBy).toBeUndefined();
    expect(JSON.stringify(info)).not.toContain('Maple');
  });

  it('holds three accounts per apartment, however they arrive', async () => {
    const results = await Promise.allSettled(
      ['a', 'b', 'c', 'd', 'e'].map((x) =>
        service.claim(code, `comm_test_${x}@example.com`),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    // The same email again is fine, and takes no extra spot
    const kept = results.findIndex((r) => r.status === 'fulfilled');
    await expect(
      service.claim(code, `comm_test_${'abcde'[kept]}@example.com`),
    ).resolves.toBeDefined();
    await expect(claim(LINDA)).rejects.toThrow('All 3 accounts');
  });

  it('covers someone who claims before they have the app', async () => {
    await service.claim(code, 'comm_test_new@example.com');
    await addUser('comm_test_new');
    expect(await tierOf('comm_test_new')).toBe('family');
    // Linked overnight, so changing their email later loses nothing
    await service.refresh();
    await asOwner((tx) =>
      tx
        .update(users)
        .set({ email: 'moved@example.com' })
        .where(eq(users.id, 'comm_test_new')),
    );
    expect(await tierOf('comm_test_new')).toBe('family');
  });

  it('gives one answer for every code that cannot be used', async () => {
    const refused = "That code isn't working";
    await expect(claim(LINDA, 'NOSUCHCD')).rejects.toThrow(refused);
    await service.moveOut(code);
    await expect(claim(LINDA)).rejects.toThrow(refused);
    const { codes } = await service.create({
      displayName: 'Comm Test Lapsed',
      apartments: 1,
      paidThrough: inDays(-31),
    });
    await expect(claim(LINDA, codes[0])).rejects.toThrow(refused);
  });

  it('gives a pilot that ends 30 days', async () => {
    const { id, codes } = await service.create({
      displayName: 'Comm Test Pilot',
      apartments: 1,
      paidThrough: inDays(90),
      isPilot: true,
    });
    const setPilot = (paidThrough: number) =>
      asOwner((tx) =>
        tx
          .update(communities)
          .set({ paidThrough: inDays(paidThrough) })
          .where(eq(communities.id, id)),
      );
    await claim(LINDA, codes[0]);
    expect((await infoFor(LINDA)).providedBy?.endsAt).toBeNull();
    await setPilot(-1);
    expect((await infoFor(LINDA)).providedBy?.endsAt).not.toBeNull();
    await expect(claim(BOB, codes[0])).rejects.toThrow("isn't working");
    await setPilot(-31);
    expect(await tierOf(LINDA)).toBe('free');
    // Their first payment brings everyone back
    await service.renew(id, inDays(30));
    expect((await infoFor(LINDA)).providedBy?.endsAt).toBeNull();
  });

  it('never winds down for longer than was paid for', async () => {
    await claim(LINDA);
    const daysLeft = async (paidDays: number) => {
      // Paid for `paidDays`, ending an hour ago, then cancelled
      const end = inDays(-1 / 24);
      await set({
        paidThrough: end,
        firstPaidAt: new Date(end.getTime() - paidDays * DAY),
        cancelledAt: new Date(),
      });
      const { providedBy } = await infoFor(LINDA);
      return Math.round(
        (Date.parse(providedBy?.endsAt ?? '') - Date.now()) / DAY,
      );
    };
    expect(await daysLeft(28)).toBe(30);
    expect(await daysLeft(61)).toBe(61);
    expect(await daysLeft(365)).toBe(90);
  });

  it('winds down from the paid-through date, and comes back on renewal', async () => {
    await claim(LINDA);
    const at = async (paidThrough: number, cancelled = false) => {
      await set({
        paidThrough: inDays(paidThrough),
        firstPaidAt: inDays(paidThrough - 365),
        cancelledAt: cancelled ? new Date() : null,
      });
      const info = await infoFor(LINDA);
      return [info.tier, info.providedBy?.endsAt ? 'ending' : 'quiet'];
    };
    expect(await at(1)).toEqual(['family', 'quiet']);
    // Paying late: the 90 days start at once
    expect(await at(-1)).toEqual(['family', 'ending']);
    expect(await at(-89)).toEqual(['family', 'ending']);
    expect(await at(-91)).toEqual(['free', 'quiet']);
    // Cancelling is no different, and keeps what was paid for
    expect(await at(10, true)).toEqual(['family', 'quiet']);
    expect(await at(-1, true)).toEqual(['family', 'ending']);
    expect(await at(-91, true)).toEqual(['free', 'quiet']);
    await service.renew(community, inDays(365));
    expect(await infoFor(LINDA)).toMatchObject({
      tier: 'family',
      providedBy: { endsAt: null },
    });
  });

  it('pauses adding when coverage ends, keeps every item, and picks up again when they pay', async () => {
    await claim(LINDA);
    const [plan] = await asOwner((tx) =>
      tx.insert(plans).values({ userId: LINDA }).returning({ id: plans.id }),
    );
    await asOwner((tx) =>
      tx.insert(entries).values(
        Array.from({ length: 9 }, () => ({
          planId: plan.id,
          taskKey: 'financial',
          metadata: {},
        })) as (typeof entries.$inferInsert)[],
      ),
    );
    const add = { pillar: 'important_info', quota: 'entries' } as const;
    const open = { pillar: 'important_info' } as const;
    const items = () =>
      asOwner((tx) =>
        tx.select().from(entries).where(eq(entries.planId, plan.id)),
      );

    await set({ paidThrough: inDays(-91), firstPaidAt: inDays(-456) });
    await service.refresh();
    as(LINDA);
    await expect(entitlements.checkGuardEntitlements(add)).rejects.toThrow();
    await expect(
      entitlements.checkGuardEntitlements(open),
    ).resolves.toBeUndefined();
    expect(await items()).toHaveLength(9);

    await service.renew(community, inDays(30));
    as(LINDA);
    await expect(
      entitlements.checkGuardEntitlements(add),
    ).resolves.toBeUndefined();
    expect(await items()).toHaveLength(9);
  });

  it('gives a family that moves 90 days, and the next one a new code', async () => {
    await claim(LINDA);
    const next = await service.moveOut(code);
    expect(next).not.toBe(code);
    const { tier, providedBy } = await infoFor(LINDA);
    expect(tier).toBe('family');
    const left = (Date.parse(providedBy?.endsAt ?? '') - Date.now()) / DAY;
    expect(Math.round(left)).toBe(90);
    await claim(BOB, next);
    expect((await infoFor(BOB)).providedBy?.endsAt).toBeNull();
    await asOwner((tx) =>
      tx
        .update(communityApartments)
        .set({ movedOutAt: inDays(-91) })
        .where(eq(communityApartments.code, code)),
    );
    expect(await tierOf(LINDA)).toBe('free');
    expect(await tierOf(BOB)).toBe('family');
  });

  it('never lowers someone who pays for themselves', async () => {
    await asOwner((tx) =>
      tx
        .update(subscriptions)
        .set({ tier: 'lifetime' })
        .where(eq(subscriptions.userId, DAN)),
    );
    await claim(DAN);
    const info = await infoFor(DAN);
    expect(info.tier).toBe('lifetime');
    expect(info.providedBy).toBeUndefined();
  });

  it('frees a spot when an email was typed wrong', async () => {
    await claim(LINDA);
    await service.removeAccount(code, emailOf(LINDA));
    expect(await tierOf(LINDA)).toBe('free');
    await claim(LINDA);
    expect(await tierOf(LINDA)).toBe('family');
  });

  it('forgets an account when the person deletes theirs', async () => {
    await claim(LINDA);
    await asOwner((tx) => tx.delete(users).where(eq(users.id, LINDA)));
    const left = await asOwner((tx) => tx.select().from(communityAccounts));
    expect(left.filter((row) => row.email.includes('linda'))).toEqual([]);
  });

  it('shows staff totals only, and hides small ones', async () => {
    const { codes } = await service.create({
      displayName: 'Comm Test Oak House',
      apartments: 8,
      paidThrough: inDays(365),
    });
    const id = await asOwner(async (tx) => {
      const [row] = await tx
        .select({ id: communities.id })
        .from(communities)
        .where(eq(communities.displayName, 'Comm Test Oak House'));
      return row.id;
    });
    for (const [i, each] of codes.slice(0, 5).entries()) {
      expect(await service.totals(id)).toEqual({
        apartments: 8,
        apartmentsUsing: null,
      });
      await service.claim(each, `comm_test_oak${i}@example.com`);
      await service.claim(each, `comm_test_oak${i}b@example.com`);
    }
    expect(await service.totals(id)).toEqual({
      apartments: 8,
      apartmentsUsing: 5,
    });
  });

  it('keeps covered people out of the upgrade emails, and tells Loops when it ends', async () => {
    const loops = async (id: string) => {
      const [state] = await db.bypassRls((tx) => readPlanStates(tx, [id]));
      return planPropertiesFor(state);
    };
    expect(await loops(LINDA)).toEqual({
      planTier: 'free',
      subscriptionActive: false,
    });
    await claim(LINDA);
    expect(syncContactPlan).toHaveBeenCalledTimes(1);
    expect(await loops(LINDA)).toEqual({
      planTier: 'family',
      subscriptionActive: true,
    });
    expect(await loops(BOB)).toMatchObject({ planTier: 'free' });
    await set({ paidThrough: inDays(-91), firstPaidAt: inDays(-456) });
    expect(await loops(LINDA)).toMatchObject({ planTier: 'free' });
    syncContactPlan.mockClear();
    await service.refresh();
    expect(syncContactPlan).toHaveBeenCalledWith(
      expect.objectContaining({ userId: LINDA }),
      expect.any(Date),
    );
  });

  it("lets a signed-in person read their own coverage and nobody else's", async () => {
    await claim(LINDA);
    await service.claim(code, 'comm_test_stranger@example.com');
    const rowsFor = (id: string) => {
      as(id);
      return db.rls(async (tx) => ({
        accounts: await tx.select().from(communityAccounts),
        apartments: await tx.select().from(communityApartments),
        communities: await tx.select().from(communities),
      }));
    };
    const linda = await rowsFor(LINDA);
    expect(linda.accounts.map((a) => a.userId)).toEqual([LINDA]);
    expect(linda.apartments).toHaveLength(1);
    expect(linda.communities).toHaveLength(1);
    expect(await rowsFor(BOB)).toEqual({
      accounts: [],
      apartments: [],
      communities: [],
    });
    // Reading is all it allows
    as(LINDA);
    await db.rls((tx) =>
      tx.update(communities).set({ paidThrough: inDays(9999) }),
    );
    const [row] = await asOwner((tx) =>
      tx.select().from(communities).where(eq(communities.id, community)),
    );
    expect(row.paidThrough.getTime()).toBeLessThan(inDays(400).getTime());
  });
});
