/**
 * DEK copies — integration test against a real Postgres.
 *
 * Covers PUT /encryption/deks (EncryptionService.rotateDeks): saving a
 * recovery document replaces the plan's recovery copy and leaves its device,
 * trusted-contact and escrow copies in place.
 *
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `enc_test_`.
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
import { EmailService } from '../src/email/email.service';
import { EncryptionService } from '../src/encryption/encryption.service';
import { KmsService } from '../src/encryption/kms.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import { PushNotificationsService } from '../src/push-notifications/push-notifications.service';
import {
  encryptedDeks,
  keyRecoveryEvents,
  plans,
  trustedContacts,
  userKeys,
  users,
} from '../src/schema';

// EmailService imports React Email templates (.tsx), which this Jest config
// doesn't transform. rotateDeks sends no email.
jest.mock('../src/email/email.service', () => ({ EmailService: class {} }));

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'encryption_test_app';
const APP_ROLE_PASSWORD = 'encryption-test-only';

const OWNER = 'enc_test_owner';
const CONTACT = 'enc_test_contact';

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
  getIpAddress(): string | undefined {
    return undefined;
  }
  getUserAgent(): string | undefined {
    return undefined;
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

describeIfEnv('DEK copies integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let cls: MutableCls;
  let db: DbService;
  let encryption: EncryptionService;
  let planId: string;

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  const deleteTestUsers = () =>
    asOwner((tx) => tx.delete(users).where(like(users.id, 'enc_test_%')));

  /** The plan's copies as `type:recipient:keyVersion:blob`, sorted. */
  const copiesOnServer = async (): Promise<string[]> => {
    const rows = await asOwner((tx) =>
      tx.select().from(encryptedDeks).where(eq(encryptedDeks.planId, planId)),
    );
    return rows
      .map(
        (row) =>
          `${row.dekType}:${row.recipientId}:${row.keyVersion}:${row.encryptedDek}`,
      )
      .sort();
  };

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

    cls = new MutableCls();
    const apiCls = cls as unknown as ApiClsService;
    db = new DbService(fakeConfig(appRoleUrl(DB_URL!)), apiCls);
    // rotateDeks uses none of these three.
    encryption = new EncryptionService(
      db,
      apiCls,
      {} as unknown as KmsService,
      {} as unknown as EmailService,
      {} as unknown as PushNotificationsService,
    );
  });

  afterAll(async () => {
    await deleteTestUsers();
    await ownerPool.end();
    await (db.drizzle as unknown as { $client: Pool }).$client.end();
  });

  // A plan whose DEK is held by two of the owner's devices, a trusted
  // contact, escrow, and an earlier recovery document.
  beforeEach(async () => {
    await deleteTestUsers();
    planId = await asOwner(async (tx) => {
      await tx.insert(users).values([
        { id: OWNER, email: `${OWNER}@example.com` },
        { id: CONTACT, email: `${CONTACT}@example.com` },
      ]);
      const [plan] = await tx
        .insert(plans)
        .values({ userId: OWNER })
        .returning({ id: plans.id });
      await tx.insert(userKeys).values([
        { userId: OWNER, publicKey: 'phone', keyVersion: 1, keyType: 'device' },
        {
          userId: OWNER,
          publicKey: 'tablet',
          keyVersion: 2,
          keyType: 'device',
        },
        {
          userId: CONTACT,
          publicKey: 'contact-phone',
          keyVersion: 1,
          keyType: 'device',
        },
      ]);
      await tx.insert(trustedContacts).values({
        planId: plan.id,
        email: `${CONTACT}@example.com`,
        firstName: 'Trusted',
        lastName: 'Contact',
        accessLevel: 'full_view',
        accessTiming: 'immediate',
        accessStatus: 'accepted',
        clerkUserId: CONTACT,
      });
      const copy = (
        dekType: string,
        recipientId: string,
        keyVersion: number,
        encryptedDek: string,
      ) => ({
        planId: plan.id,
        ownerId: OWNER,
        recipientId,
        dekType,
        encryptedDek,
        keyVersion,
      });
      await tx
        .insert(encryptedDeks)
        .values([
          copy('device', OWNER, 1, 'for-phone'),
          copy('device', OWNER, 2, 'for-tablet'),
          copy('contact', CONTACT, 1, 'for-contact'),
          copy('escrow', OWNER, 1, 'for-escrow'),
          copy('recovery', OWNER, 2, 'old-document'),
        ]);
      return plan.id;
    });
    cls.clear();
    cls.set('userId', OWNER);
  });

  it('saving a recovery document replaces only the recovery copy', async () => {
    await encryption.rotateDeks({
      planId,
      newDeks: [
        {
          recipientId: OWNER,
          dekType: 'recovery',
          encryptedDek: 'new-document',
          keyVersion: 1,
        },
      ],
    });

    expect(await copiesOnServer()).toEqual([
      `contact:${CONTACT}:1:for-contact`,
      `device:${OWNER}:1:for-phone`,
      `device:${OWNER}:2:for-tablet`,
      `escrow:${OWNER}:1:for-escrow`,
      `recovery:${OWNER}:1:new-document`,
    ]);
  });

  it('records that the earlier recovery document was replaced', async () => {
    await encryption.rotateDeks({
      planId,
      newDeks: [
        {
          recipientId: OWNER,
          dekType: 'recovery',
          encryptedDek: 'new-document',
          keyVersion: 1,
        },
      ],
    });

    const events = await asOwner((tx) =>
      tx
        .select({ eventType: keyRecoveryEvents.eventType })
        .from(keyRecoveryEvents)
        .where(eq(keyRecoveryEvents.userId, OWNER)),
    );
    expect(events.map((event) => event.eventType).sort()).toEqual([
      'recovery_key_deregistered',
      'recovery_key_registered',
    ]);
  });

  it('replaces every copy of each type it is sent', async () => {
    await encryption.rotateDeks({
      planId,
      newDeks: [
        {
          recipientId: OWNER,
          dekType: 'device',
          encryptedDek: 'new-for-phone',
          keyVersion: 1,
        },
        {
          recipientId: OWNER,
          dekType: 'recovery',
          encryptedDek: 'new-document',
          keyVersion: 1,
        },
      ],
    });

    expect(await copiesOnServer()).toEqual([
      `contact:${CONTACT}:1:for-contact`,
      `device:${OWNER}:1:new-for-phone`,
      `escrow:${OWNER}:1:for-escrow`,
      `recovery:${OWNER}:1:new-document`,
    ]);
  });

  it("leaves another owner's plan alone", async () => {
    cls.set('userId', CONTACT);

    await expect(
      encryption.rotateDeks({
        planId,
        newDeks: [
          {
            recipientId: CONTACT,
            dekType: 'recovery',
            encryptedDek: 'not-mine',
            keyVersion: 1,
          },
        ],
      }),
    ).rejects.toThrow('Plan not found');

    expect(await copiesOnServer()).toHaveLength(5);
  });
});
