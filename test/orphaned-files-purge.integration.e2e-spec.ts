/**
 * Orphaned file purge — integration test against a real Postgres.
 *
 * Covers which rows keep a stored file alive: every upload status and child
 * files count, and deleting an account leaves its files orphaned.
 *
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `purge_test_`.
 * - Storage is faked; no bucket is touched.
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
import { OrphanedFilesPurgeService } from '../src/files/orphaned-files-purge.service';
import { R2Service } from '../src/files/r2.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import { entries, files, plans, users } from '../src/schema';

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'purge_test_app';
const APP_ROLE_PASSWORD = 'purge-test-only';

/** Build the app-role URL from the owner URL by swapping the credentials. */
function appRoleUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = APP_ROLE_PASSWORD;
  return url.toString();
}

describeIfEnv('Orphaned file purge integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let db: DbService;

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  /** Seed a user with one entry holding a complete, a pending and a child file. */
  async function seedUserWithFiles(id: string): Promise<string[]> {
    return asOwner(async (tx) => {
      await tx.insert(users).values({ id, email: `${id}@example.com` });
      const [plan] = await tx
        .insert(plans)
        .values({ userId: id })
        .returning({ id: plans.id });
      const [entry] = await tx
        .insert(entries)
        .values({ planId: plan.id, taskKey: 'task' })
        .returning({ id: entries.id });

      const file = (name: string, uploadStatus: string) => ({
        entryId: entry.id,
        filename: `${name}.jpg`,
        mimeType: 'image/jpeg',
        sizeBytes: 1,
        storageType: 'r2',
        storageKey: `entries/${entry.id}/${name}.jpg`,
        uploadStatus,
      });
      const [parent] = await tx
        .insert(files)
        .values(file('complete', 'complete'))
        .returning({ id: files.id });
      const others = [
        file('pending', 'pending'),
        { ...file('child', 'complete'), parentFileId: parent.id },
      ];
      await tx.insert(files).values(others);
      return [
        `entries/${entry.id}/complete.jpg`,
        ...others.map(({ storageKey }) => storageKey),
      ];
    });
  }

  const deleteTestUsers = () =>
    asOwner((tx) => tx.delete(users).where(like(users.id, 'purge_test_%')));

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

    const config = {
      get: (key: string) =>
        key === 'DATABASE_URL_APP' ? appRoleUrl(DB_URL!) : 'test',
    } as unknown as ApiConfigService;
    db = new DbService(config, {
      get: () => undefined,
    } as unknown as ApiClsService);
  }, 60_000); // Migrating an empty database can take longer than 5 s.

  afterAll(async () => {
    await deleteTestUsers();
    await ownerPool.end();
    await (db.drizzle as unknown as { $client: Pool }).$client.end();
  });

  it("deletes a deleted account's files and keeps everyone else's", async () => {
    const keptKeys = [
      ...(await seedUserWithFiles('purge_test_kept_1')),
      ...(await seedUserWithFiles('purge_test_kept_2')),
    ];
    const orphanKeys = await seedUserWithFiles('purge_test_deleted');
    await asOwner((tx) =>
      tx.delete(users).where(eq(users.id, 'purge_test_deleted')),
    );

    const deletedKeys: string[] = [];
    const r2 = {
      listUploadedFiles: () =>
        Promise.resolve(
          [...keptKeys, ...orphanKeys].map((key) => ({
            key,
            lastModified: new Date('2026-01-01'),
          })),
        ),
      deleteObject: (key: string) => {
        deletedKeys.push(key);
        return Promise.resolve();
      },
    } as unknown as R2Service;
    const purge = new OrphanedFilesPurgeService(db, r2, {
      get: () => true,
    } as unknown as ApiConfigService);

    await purge.purge(new Date('2026-06-01'));

    expect(deletedKeys).toEqual(orphanKeys);
  });
});
