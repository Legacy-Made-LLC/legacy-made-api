/**
 * Deleting files — integration test against a real Postgres.
 *
 * Covers the path from a deletion to the stored object: deleting an account, an
 * item or a file marks its file rows, marked files disappear from every read,
 * and the daily purge deletes exactly the ones whose hold is over.
 *
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `del_test_` and their files.
 * - Storage is faked; no bucket is touched.
 *
 * Gated by `DATABASE_URL_TEST` (an owner/superuser URL). Run via:
 *   DATABASE_URL_TEST=postgresql://... npm run test:integration
 */
import { Logger } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { eq, like, or, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import type { EmailService } from '../src/email/email.service';
import { ActivityLogService } from '../src/activity-log/activity-log.service';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { EntriesService } from '../src/entries/entries.service';
import {
  DELETED_FILE_HOLD_MS,
  DeletedFilesPurgeService,
} from '../src/files/deleted-files-purge.service';
import { MAX_FILE_SIZE_BYTES } from '../src/files/dto';
import { FilesService } from '../src/files/files.service';
import { MessagesService } from '../src/messages/messages.service';
import { PlanAccessService } from '../src/plan-access/plan-access.service';
import { UsersService } from '../src/users/users.service';
import { WishesService } from '../src/wishes/wishes.service';
import { R2Service } from '../src/files/r2.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import {
  accountDeletions,
  entries,
  files,
  messages,
  NewFile,
  plans,
  users,
  wishes,
} from '../src/schema';

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'file_deletion_test_app';
const APP_ROLE_PASSWORD = 'file-deletion-test-only';

/** Build the app-role URL from the owner URL by swapping the credentials. */
function appRoleUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = APP_ROLE_PASSWORD;
  return url.toString();
}

describeIfEnv('File deletion integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let db: DbService;
  let entitlements: EntitlementsService;
  let planAccess: PlanAccessService;
  let filesService: FilesService;
  let entriesService: EntriesService;
  let wishesService: WishesService;
  let messagesService: MessagesService;
  let usersService: UsersService;
  let purgeService: DeletedFilesPurgeService;
  let currentUserId: string;

  const deleteObject = jest.fn();
  const getObjectSize = jest.fn();
  const createPresignedUploadUrl = jest.fn();
  const r2 = {
    deleteObject,
    getObjectSize,
    createPresignedUploadUrl,
    createPresignedDownloadUrl: () => Promise.resolve('https://example.com'),
  } as unknown as R2Service;

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  /**
   * Seed a user whose plan has an entry, a wish and a message, each with a file
   * named after its type. The entry's file has a child, and that one another.
   * Storage keys look like `del_test_a/entry`.
   */
  async function seed(userId: string) {
    return asOwner(async (tx) => {
      await tx.insert(users).values({ id: userId });
      const [plan] = await tx
        .insert(plans)
        .values({ userId })
        .returning({ id: plans.id });
      const item = { planId: plan.id, taskKey: 'task' };
      const [entry] = await tx.insert(entries).values(item).returning();
      const [wish] = await tx.insert(wishes).values(item).returning();
      const [message] = await tx.insert(messages).values(item).returning();

      const addFile = async (name: string, links: Partial<NewFile>) => {
        const [file] = await tx
          .insert(files)
          .values({
            ...links,
            filename: `${name}.jpg`,
            mimeType: 'image/jpeg',
            sizeBytes: 1024 * 1024,
            storageType: 'r2',
            storageKey: `${userId}/${name}`,
            uploadStatus: 'complete',
            accessLevel: 'shareable',
            shareToken: `${userId}-${name}`,
            shareExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
          })
          .returning({ id: files.id });
        return file.id;
      };
      const entryFile = await addFile('entry', { entryId: entry.id });
      const child = await addFile('child', {
        entryId: entry.id,
        parentFileId: entryFile,
      });
      await addFile('grandchild', { entryId: entry.id, parentFileId: child });
      await addFile('wish', { wishId: wish.id });
      await addFile('message', { messageId: message.id });
      return {
        planId: plan.id,
        entryId: entry.id,
        wishId: wish.id,
        messageId: message.id,
        entryFileId: entryFile,
      };
    });
  }

  /** The user's file rows by name, in name order. */
  const rowsOf = (userId: string) =>
    asOwner((tx) =>
      tx
        .select()
        .from(files)
        .where(like(files.storageKey, `${userId}/%`))
        .orderBy(files.storageKey),
    );

  /** Names of the user's files that are marked as deleted. */
  const markedFilesOf = async (userId: string) =>
    (await rowsOf(userId))
      .filter((row) => row.deletedAt)
      .map((row) => row.storageKey.split('/')[1]);

  const deleteTestData = () =>
    asOwner(async (tx) => {
      await tx.delete(files).where(
        or(
          like(files.storageKey, 'del_test_%'),
          eq(files.filename, 'late.jpg'), // uploaded, so it has a real key
        ),
      );
      await tx.delete(users).where(like(users.id, 'del_test_%'));
      await tx
        .delete(accountDeletions)
        .where(like(accountDeletions.userId, 'del_test_%'));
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
    await deleteTestData();

    const config = {
      get: (key: string) =>
        key === 'DATABASE_URL_APP' ? appRoleUrl(DB_URL!) : 'test',
    } as unknown as ApiConfigService;
    const cls = {
      get: (key: string) => (key === 'userId' ? currentUserId : undefined),
      requireUserId: () => currentUserId,
    } as unknown as ApiClsService;
    db = new DbService(config, cls);

    entitlements = new EntitlementsService(db, cls);
    planAccess = new PlanAccessService(db, cls);
    filesService = new FilesService(db, config, r2, entitlements);
    const itemDependencies = [
      db,
      entitlements,
      filesService,
      cls,
      new ActivityLogService(cls),
    ] as const;
    entriesService = new EntriesService(...itemDependencies);
    wishesService = new WishesService(...itemDependencies);
    messagesService = new MessagesService(...itemDependencies);
    usersService = new UsersService(db, config, {} as EmailService);
    purgeService = new DeletedFilesPurgeService(db, r2);
  }, 60_000); // Migrating an empty database can take longer than 5 s.

  afterAll(async () => {
    await deleteTestData();
    await ownerPool.end();
    await (db.drizzle as unknown as { $client: Pool }).$client.end();
  });

  beforeEach(() => {
    deleteObject.mockReset().mockResolvedValue(undefined);
  });

  describe('marking', () => {
    it("marks a deleted account's files, blanks their names and records the account", async () => {
      await seed('del_test_account');
      await seed('del_test_bystander');

      await usersService.deleteUser('del_test_account');
      await usersService.deleteUser('del_test_account'); // a repeated webhook

      const rows = await rowsOf('del_test_account');
      expect(rows).toHaveLength(5);
      for (const row of rows) {
        expect(row).toMatchObject({
          deletedAt: expect.any(Date) as Date,
          filename: '',
          shareToken: null,
          entryId: null,
          wishId: null,
          messageId: null,
        });
      }
      const recorded = await asOwner((tx) =>
        tx
          .select({ userId: accountDeletions.userId })
          .from(accountDeletions)
          .where(like(accountDeletions.userId, 'del_test_%')),
      );
      expect(recorded).toEqual([{ userId: 'del_test_account' }]);
      expect(await markedFilesOf('del_test_bystander')).toEqual([]);
    });

    it('marks only the files of a deleted entry, wish or message', async () => {
      const userId = (currentUserId = 'del_test_items');
      const { planId, entryId, wishId, messageId } = await seed(userId);

      await entriesService.remove(entryId, planId);
      expect(await markedFilesOf(userId)).toEqual([
        'child',
        'entry',
        'grandchild',
      ]);

      await wishesService.remove(wishId, planId);
      expect(await markedFilesOf(userId)).toContain('wish');
      expect(await markedFilesOf(userId)).not.toContain('message');

      await messagesService.remove(messageId, planId);
      expect(await markedFilesOf(userId)).toHaveLength(5);
    });

    it('marks a deleted file with its children and hides them everywhere', async () => {
      const userId = (currentUserId = 'del_test_file');
      const { entryId, wishId, entryFileId } = await seed(userId);
      const usedMb = async () =>
        (await entitlements.getEntitlementInfo()).quotas.find(
          (quota) => quota.feature === 'storage_mb',
        )?.current;
      expect(await usedMb()).toBe(5);

      await filesService.remove(entryFileId);

      expect(await markedFilesOf(userId)).toEqual([
        'child',
        'entry',
        'grandchild',
      ]);
      expect(deleteObject).not.toHaveBeenCalled();
      expect(await filesService.findAllForEntry(entryId)).toEqual([]);
      expect(await filesService.findByEntryIds([entryId])).toEqual([]);
      expect(await filesService.findAllForWish(wishId)).toHaveLength(1);
      const notFound = { status: 404 };
      await expect(filesService.findOne(entryFileId)).rejects.toMatchObject(
        notFound,
      );
      await expect(
        filesService.accessSharedFile(`${userId}-entry`),
      ).rejects.toMatchObject(notFound);
      await expect(
        planAccess.resolvePlanId({ type: 'file', id: entryFileId }),
      ).resolves.toBeNull();
      expect(await usedMb()).toBe(2);
    });

    it('marks a rejected upload with its children', async () => {
      const userId = (currentUserId = 'del_test_rejected');
      const { entryFileId } = await seed(userId);
      await asOwner((tx) =>
        tx
          .update(files)
          .set({ uploadStatus: 'pending' })
          .where(eq(files.id, entryFileId)),
      );
      getObjectSize.mockResolvedValue(MAX_FILE_SIZE_BYTES + 1);

      await expect(
        filesService.completeUpload(entryFileId, {}),
      ).rejects.toMatchObject({ status: 400 });

      expect(await markedFilesOf(userId)).toEqual([
        'child',
        'entry',
        'grandchild',
      ]);
      expect(deleteObject).toHaveBeenCalledWith(`${userId}/entry`);
    });

    it('does not complete an upload deleted in the meantime', async () => {
      const userId = (currentUserId = 'del_test_overlap');
      const { entryFileId } = await seed(userId);
      await asOwner((tx) =>
        tx
          .update(files)
          .set({ uploadStatus: 'pending' })
          .where(eq(files.id, entryFileId)),
      );
      getObjectSize.mockImplementation(async () => {
        await filesService.remove(entryFileId);
        return 1;
      });

      await expect(
        filesService.completeUpload(entryFileId, {}),
      ).rejects.toMatchObject({ status: 404 });
    });

    it.each(['upload first', 'delete first'])(
      'leaves no child in use when its upload overlaps the delete (%s)',
      async (order) => {
        const userId = (currentUserId = `del_test_${order.replace(' ', '_')}`);
        const { entryId, entryFileId } = await seed(userId);
        const upload = () =>
          filesService.initiateUpload(
            { type: 'entry', id: entryId },
            {
              filename: 'late.jpg',
              mimeType: 'image/jpeg',
              sizeBytes: 1,
              role: 'thumbnail',
              isEncrypted: false,
              parentFileId: entryFileId,
            },
          );
        const pause = () => new Promise((done) => setTimeout(done, 300));

        if (order === 'upload first') {
          // The child's row is inserted, not committed, while its URL is signed.
          let removal: Promise<unknown> | undefined;
          createPresignedUploadUrl.mockImplementation(async () => {
            removal = filesService.remove(entryFileId);
            await pause();
            return 'https://example.com';
          });
          await upload();
          await removal;
        } else {
          let started: Promise<unknown> | undefined;
          await db.rls(async (tx) => {
            await tx
              .update(files)
              .set({ deletedAt: new Date() })
              .where(eq(files.id, entryFileId));
            started = expect(upload()).rejects.toMatchObject({ status: 404 });
            await pause();
          });
          await started;
        }

        const inUse = await filesService.findAllForEntry(entryId);
        expect(inUse.map((file) => file.filename)).not.toContain('late.jpg');
      },
    );

    it('refuses to delete a parent whose files were not marked', async () => {
      await seed('del_test_unmarked');

      await expect(
        asOwner((tx) =>
          tx.delete(users).where(eq(users.id, 'del_test_unmarked')),
        ),
      ).rejects.toMatchObject({
        cause: { constraint: 'files_parent_or_deleted_check' },
      });
      expect(await rowsOf('del_test_unmarked')).toHaveLength(5);
    });
  });

  describe('purge', () => {
    const NOW = new Date('2027-06-30T05:00:00Z');
    const HOLD_END = new Date(NOW.getTime() - DELETED_FILE_HOLD_MS);

    /** Set when a file was deleted; null puts it back in use. */
    const setDeletedAt = (storageKey: string, deletedAt: Date | null) =>
      asOwner((tx) =>
        tx
          .update(files)
          .set({ deletedAt })
          .where(eq(files.storageKey, storageKey)),
      );
    const purgedKeys = () =>
      deleteObject.mock.calls.map(([key]) => key as string).sort();

    beforeEach(deleteTestData);

    it('deletes the files whose hold is over and keeps the rest', async () => {
      await seed('del_test_purge');
      await setDeletedAt('del_test_purge/wish', HOLD_END);
      await setDeletedAt(
        'del_test_purge/message',
        new Date(HOLD_END.getTime() + 1),
      );

      await purgeService.purge(NOW);

      expect(purgedKeys()).toEqual(['del_test_purge/wish']);
      expect(
        (await rowsOf('del_test_purge')).map((row) => row.storageKey),
      ).not.toContain('del_test_purge/wish');
      expect(await rowsOf('del_test_purge')).toHaveLength(4);
    });

    it('keeps the row of a file that failed, even when its parent file is purged', async () => {
      jest.spyOn(Logger.prototype, 'error').mockReturnValue(undefined);
      await seed('del_test_retry');
      await setDeletedAt('del_test_retry/entry', HOLD_END);
      await setDeletedAt('del_test_retry/child', HOLD_END);
      deleteObject.mockImplementation((key: string) =>
        key.endsWith('/child')
          ? Promise.reject(new Error('R2 down'))
          : Promise.resolve(),
      );

      await purgeService.purge(NOW);
      expect(await markedFilesOf('del_test_retry')).toEqual(['child']);

      deleteObject.mockReset().mockResolvedValue(undefined);
      await purgeService.purge(NOW);
      expect(purgedKeys()).toEqual(['del_test_retry/child']);
      expect(await markedFilesOf('del_test_retry')).toEqual([]);
    });

    it('keeps an object that a file in use also points to', async () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockReturnValue(undefined);
      await seed('del_test_shared');
      await setDeletedAt('del_test_shared/wish', HOLD_END);
      await asOwner((tx) =>
        tx
          .update(files)
          .set({ storageKey: 'del_test_shared/wish' })
          .where(eq(files.storageKey, 'del_test_shared/message')),
      );

      await purgeService.purge(NOW);

      expect(deleteObject).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
      expect(await rowsOf('del_test_shared')).toHaveLength(5);
    });
  });
});
