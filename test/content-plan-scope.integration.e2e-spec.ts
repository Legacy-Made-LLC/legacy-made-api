/**
 * Content is reached only through its own plan — integration test against a
 * real Postgres.
 *
 * `/plans/:planId/{wishes,entries,messages}/:id` checks access (level,
 * pillar, quota) on the plan in the URL. The record must then be one of that
 * plan's, or a person who can edit two plans could read, change or delete a
 * record of one through the URL of the other.
 *
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `scope_test_`.
 *
 * Gated by `DATABASE_URL_TEST` (an owner/superuser URL). Run via:
 *   DATABASE_URL_TEST=postgresql://... npm run test:integration
 */
import { NotFoundException } from '@nestjs/common';
import { eq, like, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { ActivityLogService } from '../src/activity-log/activity-log.service';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { EntriesService } from '../src/entries/entries.service';
import { FilesService } from '../src/files/files.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import { MessagesService } from '../src/messages/messages.service';
import {
  entries,
  messages,
  plans,
  trustedContacts,
  users,
  wishes,
} from '../src/schema';
import { WishesService } from '../src/wishes/wishes.service';

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'plan_scope_test_app';
const APP_ROLE_PASSWORD = 'plan-scope-test-only';

/** Owns their own plan and can edit the other person's. */
const EDITOR = 'scope_test_editor';
/** Owns the plan the editor was given full edit access to. */
const OTHER_OWNER = 'scope_test_other_owner';

class MutableCls {
  private store: Record<string, unknown> = {};
  set(key: string, value: unknown) {
    this.store[key] = value;
  }
  get(key: string) {
    return this.store[key];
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

/** Files aren't part of this test: every record has none. */
const noFiles = {
  findAllForWish: () => Promise.resolve([]),
  findAllForEntry: () => Promise.resolve([]),
  findAllForMessage: () => Promise.resolve([]),
  findByWishIds: () => Promise.resolve([]),
  findByEntryIds: () => Promise.resolve([]),
  findByMessageIds: () => Promise.resolve([]),
  toFileResponses: () => Promise.resolve([]),
  markParentFilesDeletedInTx: () => Promise.resolve(),
} as unknown as FilesService;

describeIfEnv('Content is reached only through its own plan', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let db: DbService;
  let ownPlanId: string;
  let sharedPlanId: string;

  /** The three kinds of content, which share the same service methods. */
  const kinds = {
    wish: { table: wishes, service: undefined as unknown as WishesService },
    entry: { table: entries, service: undefined as unknown as EntriesService },
    message: {
      table: messages,
      service: undefined as unknown as MessagesService,
    },
  };
  const kindNames = Object.keys(kinds) as (keyof typeof kinds)[];

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  const deleteTestUsers = () =>
    asOwner((tx) => tx.delete(users).where(like(users.id, 'scope_test_%')));

  /**
   * Add a record of one kind to a plan.
   * @returns the record's id
   */
  const seedRecord = (kind: keyof typeof kinds, planId: string) =>
    asOwner(async (tx) => {
      const [row] = await tx
        .insert(kinds[kind].table)
        .values({ planId, taskKey: 'task', title: 'original' })
        .returning({ id: kinds[kind].table.id });
      return row.id;
    });

  /** Read a record's title past RLS; undefined when it was deleted. */
  const titleOf = (kind: keyof typeof kinds, id: string) =>
    asOwner(async (tx) => {
      const table = kinds[kind].table;
      const [row] = await tx
        .select({ title: table.title })
        .from(table)
        .where(eq(table.id, id));
      return row?.title;
    });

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

    // Two plans the editor can change: their own, and one shared with them
    // with full edit access.
    [ownPlanId, sharedPlanId] = await asOwner(async (tx) => {
      const planIds: string[] = [];
      for (const id of [EDITOR, OTHER_OWNER]) {
        await tx.insert(users).values({ id, email: `${id}@example.com` });
        const [plan] = await tx
          .insert(plans)
          .values({ userId: id })
          .returning({ id: plans.id });
        planIds.push(plan.id);
      }
      await tx.insert(trustedContacts).values({
        planId: planIds[1],
        clerkUserId: EDITOR,
        email: `${EDITOR}@example.com`,
        firstName: 'Edit',
        lastName: 'Or',
        accessLevel: 'full_edit',
        accessTiming: 'immediate',
        accessStatus: 'accepted',
      });
      return planIds;
    });

    const cls = new MutableCls();
    cls.set('userId', EDITOR);
    const apiCls = cls as unknown as ApiClsService;
    db = new DbService(fakeConfig(appRoleUrl(DB_URL!)), apiCls);
    const entitlements = new EntitlementsService(db, apiCls);
    const activityLog = new ActivityLogService(apiCls);
    kinds.wish.service = new WishesService(
      db,
      entitlements,
      noFiles,
      apiCls,
      activityLog,
    );
    kinds.entry.service = new EntriesService(
      db,
      entitlements,
      noFiles,
      apiCls,
      activityLog,
    );
    kinds.message.service = new MessagesService(
      db,
      entitlements,
      noFiles,
      apiCls,
      activityLog,
    );
  });

  afterAll(async () => {
    await deleteTestUsers();
    await ownerPool.end();
    await (db.drizzle as unknown as { $client: Pool }).$client.end();
  });

  describe.each(kindNames)('%s', (kind) => {
    /** Both directions: own record via the shared plan, and the reverse. */
    const directions = [
      ['their own plan', 'the shared plan'],
      ['the shared plan', 'their own plan'],
    ] as const;
    const planIdOf = (plan: (typeof directions)[number][number]) =>
      plan === 'their own plan' ? ownPlanId : sharedPlanId;

    it.each(directions)(
      'a record of %s is not found, changed or deleted through %s',
      async (recordPlan, urlPlan) => {
        const { service } = kinds[kind];
        const id = await seedRecord(kind, planIdOf(recordPlan));
        const urlPlanId = planIdOf(urlPlan);

        await expect(service.findOne(id, urlPlanId)).rejects.toThrow(
          NotFoundException,
        );
        await expect(
          service.update(id, urlPlanId, { title: 'changed' }),
        ).rejects.toThrow(NotFoundException);
        await expect(service.remove(id, urlPlanId)).rejects.toThrow(
          NotFoundException,
        );

        expect(await titleOf(kind, id)).toBe('original');
      },
    );

    it.each(directions)(
      'a record of %s is found, changed and deleted through that plan',
      async (recordPlan) => {
        const { service } = kinds[kind];
        const planId = planIdOf(recordPlan);
        const id = await seedRecord(kind, planId);

        expect(await service.findOne(id, planId)).toMatchObject({ id });
        await service.update(id, planId, { title: 'changed' });
        expect(await titleOf(kind, id)).toBe('changed');
        await service.remove(id, planId);
        expect(await titleOf(kind, id)).toBeUndefined();
      },
    );
  });
});
