/**
 * DEK copies — integration test against a real Postgres.
 *
 * Covers which copies of a plan's DEK each of these removes:
 * - PUT /encryption/deks (EncryptionService.rotateDeks): saving a recovery
 *   document replaces the plan's recovery copy and leaves its device,
 *   trusted-contact and escrow copies in place.
 * - Revoking or deleting a trusted contact, including an invitation that is
 *   still pending.
 * - Removing or deactivating a device key, by an owner and by a contact.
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
import { and, eq, like, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import { EmailService } from '../src/email/email.service';
import { EncryptionService } from '../src/encryption/encryption.service';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { KmsService } from '../src/encryption/kms.service';
import type { ClerkClient } from '@clerk/express';
import {
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { LostDeviceService } from '../src/encryption/lost-device.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import { PlanAccessService } from '../src/plan-access/plan-access.service';
import { PushNotificationsService } from '../src/push-notifications/push-notifications.service';
import { ActivityLogService } from '../src/activity-log/activity-log.service';
import { InvitationActionsService } from '../src/access-invitations/invitation-actions.service';
import { InvitationTokenService } from '../src/trusted-contacts/invitation-token.service';
import { TrustedContactsService } from '../src/trusted-contacts/trusted-contacts.service';
import {
  encryptedDeks,
  keyRecoveryEvents,
  plans,
  trustedContacts,
  userKeys,
  users,
} from '../src/schema';

// EmailService imports React Email templates (.tsx), which this Jest config
// doesn't transform. Nothing under test here sends an email.
jest.mock('../src/email/email.service', () => ({ EmailService: class {} }));

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'encryption_test_app';
const APP_ROLE_PASSWORD = 'encryption-test-only';

const OWNER = 'enc_test_owner';
const CONTACT = 'enc_test_contact';
/** Has an account and a key, and an invitation they haven't answered. */
const INVITEE = 'enc_test_invitee';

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
  let contacts: TrustedContactsService;
  let invitationActions: InvitationActionsService;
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

  /**
   * A plan's copies as `type:recipient:keyVersion:blob`, sorted.
   * @param ofPlanId - defaults to the plan every test starts with
   */
  const copiesOnServer = async (ofPlanId = planId): Promise<string[]> => {
    const rows = await asOwner((tx) =>
      tx.select().from(encryptedDeks).where(eq(encryptedDeks.planId, ofPlanId)),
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
    const planAccess = new PlanAccessService(db, apiCls);
    // Nothing under test uses these three.
    encryption = new EncryptionService(
      db,
      apiCls,
      {} as unknown as KmsService,
      {} as unknown as EmailService,
      {} as unknown as PushNotificationsService,
      planAccess,
    );
    // The real contacts service; revoke and delete send nothing.
    contacts = new TrustedContactsService(
      db,
      {} as unknown as EmailService,
      encryption,
      {} as unknown as InvitationTokenService,
      new ActivityLogService(apiCls),
      fakeConfig(appRoleUrl(DB_URL!)),
      {} as unknown as PushNotificationsService,
      // Revoke and delete never read the plan's contact limit.
      {} as unknown as EntitlementsService,
      planAccess,
    );
    // Declining tells the owner by email and push; neither is under test.
    invitationActions = new InvitationActionsService(
      new ActivityLogService(apiCls),
      { sendAccessDeclined: jest.fn() } as unknown as EmailService,
      encryption,
      { sendToUser: jest.fn() } as unknown as PushNotificationsService,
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

  it("leaves the owner's other plan alone", async () => {
    const otherPlanId = await asOwner(async (tx) => {
      // A second plan has to be for someone else: one self plan per account.
      const [plan] = await tx
        .insert(plans)
        .values({ userId: OWNER, planType: 'dependent', forName: 'Linda' })
        .returning({ id: plans.id });
      await tx.insert(encryptedDeks).values(
        (['device', 'recovery'] as const).map((dekType) => ({
          planId: plan.id,
          ownerId: OWNER,
          recipientId: OWNER,
          dekType,
          encryptedDek: `other-plan-${dekType}`,
          keyVersion: 1,
        })),
      );
      return plan.id;
    });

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

    expect(await copiesOnServer(otherPlanId)).toEqual([
      `device:${OWNER}:1:other-plan-device`,
      `recovery:${OWNER}:1:other-plan-recovery`,
    ]);
  });

  describe('an invitation nobody has answered yet', () => {
    let invitationId: string;

    // The owner invited someone who already has an account, and shared the
    // plan's DEK with their key when sending the invitation. Until they
    // accept, the invitation isn't linked to their account.
    beforeEach(async () => {
      invitationId = await asOwner(async (tx) => {
        await tx
          .insert(users)
          .values({ id: INVITEE, email: `${INVITEE}@example.com` });
        await tx.insert(userKeys).values({
          userId: INVITEE,
          publicKey: 'invitee-phone',
          keyVersion: 1,
          keyType: 'device',
        });
        const [invitation] = await tx
          .insert(trustedContacts)
          .values({
            planId,
            email: `${INVITEE}@example.com`,
            firstName: 'Not',
            lastName: 'Yet',
            accessLevel: 'full_view',
            accessTiming: 'immediate',
            accessStatus: 'pending',
          })
          .returning({ id: trustedContacts.id });
        await tx.insert(encryptedDeks).values({
          planId,
          ownerId: OWNER,
          recipientId: INVITEE,
          dekType: 'contact',
          encryptedDek: 'for-invitee',
          keyVersion: 1,
        });
        return invitation.id;
      });
    });

    const withoutInviteeCopy = [
      `contact:${CONTACT}:1:for-contact`,
      `device:${OWNER}:1:for-phone`,
      `device:${OWNER}:2:for-tablet`,
      `escrow:${OWNER}:1:for-escrow`,
      `recovery:${OWNER}:2:old-document`,
    ];

    it('loses its copy when the owner revokes it', async () => {
      await contacts.revoke(invitationId, planId);

      expect(await copiesOnServer()).toEqual(withoutInviteeCopy);
    });

    it('loses its copy when the owner deletes it', async () => {
      await contacts.delete(invitationId, planId);

      expect(await copiesOnServer()).toEqual(withoutInviteeCopy);
    });

    it('loses its copy when the invitation was typed in another letter case', async () => {
      await asOwner((tx) =>
        tx
          .update(trustedContacts)
          .set({ email: `${INVITEE}@Example.COM`.replace('enc_', 'Enc_') })
          .where(eq(trustedContacts.id, invitationId)),
      );

      await contacts.revoke(invitationId, planId);

      expect(await copiesOnServer()).toEqual(withoutInviteeCopy);
    });

    /** Decline the invitation the way both decline routes do. */
    const decline = () =>
      db.bypassRls(async (tx) => {
        const [invitation] = await tx
          .select()
          .from(trustedContacts)
          .where(eq(trustedContacts.id, invitationId));
        await invitationActions.performDecline(tx, invitation);
      });

    it('loses its copy when the invitee declines it', async () => {
      await decline();

      expect(await copiesOnServer()).toEqual(withoutInviteeCopy);
    });

    describe('when the same account has another contact row on the plan', () => {
      /**
       * A second row for the invitee's account, from an invitation sent to
       * a different address. The one sent to their account's own email was
       * never answered.
       */
      const addOtherRow = (accessStatus: 'accepted' | 'revoked_by_owner') =>
        asOwner((tx) =>
          tx.insert(trustedContacts).values({
            planId,
            email: 'enc_test_other_address@example.com',
            firstName: 'Same',
            lastName: 'Person',
            accessLevel: 'full_view',
            accessTiming: 'immediate',
            accessStatus,
            clerkUserId: INVITEE,
          }),
        );
      const inviteeCopy = `contact:${INVITEE}:1:for-invitee`;

      it('keeps the copy when that row is accepted and the owner deletes the invitation', async () => {
        await addOtherRow('accepted');

        await contacts.delete(invitationId, planId);

        expect(await copiesOnServer()).toContain(inviteeCopy);
      });

      it('keeps the copy when that row is accepted and the invitee declines the invitation', async () => {
        await addOtherRow('accepted');

        await decline();

        expect(await copiesOnServer()).toContain(inviteeCopy);
      });

      it('removes the copy when that row no longer has access', async () => {
        await addOtherRow('revoked_by_owner');

        await contacts.revoke(invitationId, planId);

        expect(await copiesOnServer()).toEqual(withoutInviteeCopy);
      });
    });
  });

  it("finds an account's keys whatever the capitals in the email", async () => {
    const typed = `${CONTACT}@Example.com`.replace('enc', 'ENC');
    expect(await encryption.getUserKeysByEmail(typed)).toEqual(
      expect.objectContaining({ found: true }),
    );
  });

  describe('a contact who accepted', () => {
    const withoutContactCopy = [
      `device:${OWNER}:1:for-phone`,
      `device:${OWNER}:2:for-tablet`,
      `escrow:${OWNER}:1:for-escrow`,
      `recovery:${OWNER}:2:old-document`,
    ];
    const acceptedContactId = async () => {
      const [row] = await asOwner((tx) =>
        tx
          .select({ id: trustedContacts.id })
          .from(trustedContacts)
          .where(eq(trustedContacts.clerkUserId, CONTACT)),
      );
      return row.id;
    };

    it('loses their copy when the owner revokes them', async () => {
      await contacts.revoke(await acceptedContactId(), planId);

      expect(await copiesOnServer()).toEqual(withoutContactCopy);
    });

    it('loses their copy when the owner deletes them', async () => {
      await contacts.delete(await acceptedContactId(), planId);

      expect(await copiesOnServer()).toEqual(withoutContactCopy);
    });
  });

  describe('whether a contact can open the plan', () => {
    const newPhone = { userId: CONTACT, keyVersion: 2, keyType: 'device' };
    /** What the owner's app is told, from the list and from the one page. */
    const isShared = async () => {
      const [listed] = await contacts.findAll(planId);
      const opened = await contacts.findOne(listed.id, planId);
      expect(opened.dekShared).toBe(listed.dekShared);
      return listed.dekShared;
    };

    it('is true while their only phone has a copy', async () => {
      expect(await isShared()).toBe(true);
    });

    it('turns false with a new phone, until the owner shares again', async () => {
      await asOwner((tx) =>
        tx.insert(userKeys).values({ ...newPhone, publicKey: 'new-phone' }),
      );
      expect(await isShared()).toBe(false);

      await encryption.storeEncryptedDek({
        planId,
        recipientId: CONTACT,
        dekType: 'contact',
        encryptedDek: 'for-new-phone',
        keyVersion: 2,
      });
      expect(await isShared()).toBe(true);
    });

    it("doesn't count a phone that is no longer used", async () => {
      await asOwner((tx) =>
        tx
          .insert(userKeys)
          .values({ ...newPhone, publicKey: 'lost', isActive: false }),
      );
      expect(await isShared()).toBe(true);
    });

    it('is false when nothing was ever shared', async () => {
      await asOwner((tx) =>
        tx.delete(encryptedDeks).where(eq(encryptedDeks.recipientId, CONTACT)),
      );
      expect(await isShared()).toBe(false);
    });
  });

  describe('a device key that is removed or reported lost', () => {
    // The tablet (key 2) saved the recovery document, so that copy carries
    // key version 2. It is wrapped with the document's words, not the
    // tablet's key, and has to outlive the tablet.
    const withoutTabletCopy = [
      `contact:${CONTACT}:1:for-contact`,
      `device:${OWNER}:1:for-phone`,
      `escrow:${OWNER}:1:for-escrow`,
      `recovery:${OWNER}:2:old-document`,
    ];

    it("deactivating the owner's device removes its copy and keeps the recovery document", async () => {
      await encryption.deactivateKey(2);

      expect(await copiesOnServer()).toEqual(withoutTabletCopy);
    });

    it("deleting the owner's device removes its copy and keeps the recovery document", async () => {
      await encryption.deleteKey(2);

      expect(await copiesOnServer()).toEqual(withoutTabletCopy);
    });

    describe('reported lost', () => {
      /** The sign-in the report is sent from (the owner's phone). */
      const PHONE_SESSION = 'sess_phone';
      /** What the app sends once the user was told others are signed out. */
      const SIGN_OUT = { signOutOtherDevices: true };
      let endedSessions: string[];
      let clerkIsDown: boolean;
      let lostDevice: LostDeviceService;

      /** The owner's keys as `version:active|inactive`, sorted. */
      const ownerKeys = async (): Promise<string[]> => {
        const rows = await asOwner((tx) =>
          tx.select().from(userKeys).where(eq(userKeys.userId, OWNER)),
        );
        return rows
          .map(
            (row) =>
              `${row.keyVersion}:${row.isActive ? 'active' : 'inactive'}`,
          )
          .sort();
      };

      beforeEach(() => {
        endedSessions = [];
        clerkIsDown = false;
        // Clerk with the phone and the tablet signed in, and an old session.
        const clerk = {
          sessions: {
            getSessionList: ({ offset }: { offset: number }) => {
              if (clerkIsDown) {
                return Promise.reject(new Error('Clerk is down'));
              }
              const sessions = [
                { id: PHONE_SESSION, status: 'active' },
                { id: 'sess_tablet', status: 'active' },
                { id: 'sess_old', status: 'ended' },
              ].filter((session) => !endedSessions.includes(session.id));
              return Promise.resolve({
                data: sessions.slice(offset),
                totalCount: sessions.length,
              });
            },
            revokeSession: (sessionId: string) => {
              endedSessions.push(sessionId);
              return Promise.resolve({ id: sessionId });
            },
          },
        } as unknown as ClerkClient;
        lostDevice = new LostDeviceService(
          clerk,
          cls as unknown as ApiClsService,
          encryption,
        );
        cls.set('sessionId', PHONE_SESSION);
      });

      it('signs nobody out unless the request asks for it', async () => {
        const key = await lostDevice.reportLost(2, {
          signOutOtherDevices: false,
        });

        expect(key).toMatchObject({ keyVersion: 2, isActive: false });
        expect(endedSessions).toEqual([]);
        expect(await ownerKeys()).toEqual(['1:active', '2:inactive']);
        expect(await copiesOnServer()).toEqual(withoutTabletCopy);
      });

      it("ends the tablet's session, deactivates its key and removes its copy", async () => {
        const key = await lostDevice.reportLost(2, SIGN_OUT);

        expect(key).toMatchObject({ keyVersion: 2, isActive: false });
        expect(endedSessions).toEqual(['sess_tablet']);
        expect(await ownerKeys()).toEqual(['1:active', '2:inactive']);
        expect(await copiesOnServer()).toEqual(withoutTabletCopy);
      });

      it('changes nothing when Clerk cannot be reached, so the report can be sent again', async () => {
        clerkIsDown = true;
        await expect(lostDevice.reportLost(2, SIGN_OUT)).rejects.toThrow(
          ServiceUnavailableException,
        );

        expect(await ownerKeys()).toEqual(['1:active', '2:active']);
        expect(await copiesOnServer()).toHaveLength(5);

        clerkIsDown = false;
        await lostDevice.reportLost(2, SIGN_OUT);

        expect(endedSessions).toEqual(['sess_tablet']);
        expect(await ownerKeys()).toEqual(['1:active', '2:inactive']);
      });

      it('signs nobody out for a key that was already reported lost', async () => {
        await lostDevice.reportLost(2, SIGN_OUT);
        endedSessions = [];

        await expect(lostDevice.reportLost(2, SIGN_OUT)).rejects.toThrow(
          'Key is already deactivated',
        );

        expect(endedSessions).toEqual([]);
      });

      it('changes nothing when the report comes from a session that has ended', async () => {
        // Its last token still passes the API's own check for a minute.
        cls.set('sessionId', 'sess_old');

        await expect(lostDevice.reportLost(2, SIGN_OUT)).rejects.toThrow(
          UnauthorizedException,
        );

        expect(endedSessions).toEqual([]);
        expect(await ownerKeys()).toEqual(['1:active', '2:active']);
        expect(await copiesOnServer()).toHaveLength(5);
      });

      it("signs nobody out for a key that is not the owner's", async () => {
        await expect(lostDevice.reportLost(7, SIGN_OUT)).rejects.toThrow(
          'Key not found',
        );

        expect(endedSessions).toEqual([]);
        expect(await copiesOnServer()).toHaveLength(5);
      });
    });

    describe('the version of a deleted key', () => {
      // Device linking looks the new device's key up by its version, so a
      // deleted key's version must never come back as another key.
      const registerDevice = () =>
        encryption.registerPublicKey({
          publicKey: 'another-device',
          keyType: 'device',
        });

      it('is not given to the next key when the newest key was deleted', async () => {
        await encryption.deleteKey(2);

        expect((await registerDevice()).keyVersion).toBe(3);
      });

      it('is not given to the next key when an older key was deleted', async () => {
        await encryption.deleteKey(1);

        expect((await registerDevice()).keyVersion).toBe(3);
      });

      it('is not given out after every key was deleted, newest first', async () => {
        await encryption.deleteKey(2);
        await encryption.deleteKey(1);

        // The plan is already encrypted, so the account's next device
        // registers a key and then recovers or links.
        expect((await registerDevice()).keyVersion).toBe(3);
      });

      it('is not given out when the delete and a registration run together', async () => {
        const [, registered] = await Promise.all([
          encryption.deleteKey(2),
          registerDevice(),
        ]);

        expect(registered.keyVersion).toBe(3);
        expect((await registerDevice()).keyVersion).toBe(4);
      });

      it('is unaffected by a deactivation, which keeps the key row', async () => {
        await encryption.deactivateKey(2);

        expect((await registerDevice()).keyVersion).toBe(3);
      });

      const byNumber = (a: number, b: number) => a - b;

      /** Run `deleteKey(keyVersion)` several times, a moment apart. */
      const deleteRepeatedly = (keyVersion: number) =>
        Array.from({ length: 6 }, async (_, attempt) => {
          await new Promise((resolve) => setTimeout(resolve, attempt / 2));
          return encryption.deleteKey(keyVersion);
        });

      // Two registrations and a delete of the version the first of them
      // gets. Locking only the key rows let the second registration take
      // that version again about half the time, so a few rounds catch it.
      it('is not given out when two registrations race a delete of the first one', async () => {
        const ROUNDS = 12;
        for (let round = 0; round < ROUNDS; round++) {
          // No version is reused, so each round uses the next two.
          const nextVersion = 3 + round * 2;

          const [first, second] = await Promise.all([
            registerDevice(),
            registerDevice(),
            Promise.allSettled(deleteRepeatedly(nextVersion)),
          ]);

          expect([first.keyVersion, second.keyVersion].sort(byNumber)).toEqual([
            nextVersion,
            nextVersion + 1,
          ]);
        }
      }, 30_000);

      // The same race on an account that deleted every key, where the next
      // version comes from the floor alone.
      it('is not given out when two registrations race a delete on an account with no keys', async () => {
        await encryption.deleteKey(2);
        await encryption.deleteKey(1);

        const ROUNDS = 12;
        for (let round = 0; round < ROUNDS; round++) {
          const nextVersion = 3 + round * 2;

          const [first, second] = await Promise.all([
            registerDevice(),
            registerDevice(),
            Promise.allSettled(deleteRepeatedly(nextVersion)),
          ]);

          expect([first.keyVersion, second.keyVersion].sort(byNumber)).toEqual([
            nextVersion,
            nextVersion + 1,
          ]);

          // Leave the account with no key for the next round.
          for (const version of [nextVersion, nextVersion + 1]) {
            await encryption.deleteKey(version).catch(() => undefined);
          }
        }
      }, 30_000);
    });

    describe("when it is a trusted contact's device", () => {
      const withoutContactPhoneCopy = [
        `contact:${CONTACT}:2:for-contact-tablet`,
        `device:${OWNER}:1:for-phone`,
        `device:${OWNER}:2:for-tablet`,
        `escrow:${OWNER}:1:for-escrow`,
        `recovery:${OWNER}:2:old-document`,
      ];

      /** A plan the contact owns, shared with the first plan's owner. */
      let contactsPlanId: string;

      // The contact has a second device, with its own copy of the plan's DEK.
      // They also own a plan and shared it with the first plan's owner, whose
      // phone is key version 1 too.
      beforeEach(async () => {
        contactsPlanId = await asOwner(async (tx) => {
          const [plan] = await tx
            .insert(plans)
            .values({ userId: CONTACT })
            .returning({ id: plans.id });
          await tx.insert(encryptedDeks).values({
            planId: plan.id,
            ownerId: CONTACT,
            recipientId: OWNER,
            dekType: 'contact',
            encryptedDek: 'shared-with-owner',
            keyVersion: 1,
          });
          return plan.id;
        });
        await asOwner(async (tx) => {
          await tx.insert(userKeys).values({
            userId: CONTACT,
            publicKey: 'contact-tablet',
            keyVersion: 2,
            keyType: 'device',
          });
          await tx.insert(encryptedDeks).values({
            planId,
            ownerId: OWNER,
            recipientId: CONTACT,
            dekType: 'contact',
            encryptedDek: 'for-contact-tablet',
            keyVersion: 2,
          });
        });
        cls.set('userId', CONTACT);
      });

      it('deactivating it removes the copy the owner shared with it', async () => {
        await encryption.deactivateKey(1);

        expect(await copiesOnServer()).toEqual(withoutContactPhoneCopy);
      });

      it("leaves copies for other people's keys with the same version", async () => {
        await encryption.deactivateKey(1);

        // The copy the contact shared with the owner's key 1 is not theirs
        // to lose.
        expect(await copiesOnServer(contactsPlanId)).toEqual([
          `contact:${OWNER}:1:shared-with-owner`,
        ]);
      });

      it('refuses a key that is not a device key of theirs, and deletes nothing', async () => {
        await expect(encryption.deactivateKey(7)).rejects.toThrow(
          'Key not found',
        );
        await expect(encryption.deleteKey(7)).rejects.toThrow(
          'Device key not found',
        );

        expect(await copiesOnServer()).toHaveLength(6);
      });

      it('deleting it removes the copy the owner shared with it', async () => {
        await encryption.deleteKey(1);

        expect(await copiesOnServer()).toEqual(withoutContactPhoneCopy);
        const keys = await asOwner((tx) =>
          tx
            .select({ keyVersion: userKeys.keyVersion })
            .from(userKeys)
            .where(and(eq(userKeys.userId, CONTACT))),
        );
        expect(keys).toEqual([{ keyVersion: 2 }]);
      });
    });
  });
});
