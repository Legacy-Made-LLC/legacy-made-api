/**
 * Deleting a plan — integration test against a real Postgres.
 *
 * Covers DELETE /plans/:planId, POST /plans/:planId/restore, GET
 * /plans/deleted, a deleted plan being invisible to every other route (for
 * its owner, its trusted contacts and strangers), the plan limit and pooled
 * quotas, what GET /plans/me answers in each state, `isOriginalPlan`, the
 * emails, and the purge job.
 *
 * - Real services against the real database. Only the outside world is
 *   replaced: email, push, KMS, and object storage (an in-memory set of keys).
 * - Runs migrations itself, then creates a non-superuser role for the app
 *   connection so RLS is actually enforced (a superuser bypasses it).
 * - Only touches users whose id starts with `plan_del_test_`.
 * - The purge job looks at every plan in the database, so point this at a
 *   database no other suite is using at the same time.
 *
 * Gated by `DATABASE_URL_TEST` (an owner/superuser URL). Run via:
 *   DATABASE_URL_TEST=postgresql://... npm run test:integration
 */
import {
  BadRequestException,
  ConflictException,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like, or, SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { ClsService } from 'nestjs-cls';
import { Pool } from 'pg';
import { AccessInvitationsService } from '../src/access-invitations/access-invitations.service';
import { InvitationActionsService } from '../src/access-invitations/invitation-actions.service';
import { ActivityLogService } from '../src/activity-log/activity-log.service';
import { ApiConfigService } from '../src/config/api-config.service';
import { DbService } from '../src/db/db.service';
import { EmailService } from '../src/email/email.service';
import { EncryptionService } from '../src/encryption/encryption.service';
import { KmsService } from '../src/encryption/kms.service';
import { EntitlementException } from '../src/entitlements/entitlements.exception';
import { EntitlementsService } from '../src/entitlements/entitlements.service';
import { EntriesService } from '../src/entries/entries.service';
import { DeletedFilesPurgeService } from '../src/files/deleted-files-purge.service';
import { FilesService } from '../src/files/files.service';
import { R2Service } from '../src/files/r2.service';
import { ApiClsService } from '../src/lib/api-cls.service';
import type { ApiClsStore } from '../src/lib/types/cls';
import { MessagesService } from '../src/messages/messages.service';
import {
  FilePlanAccessGuard,
  PlanAccessGuard,
} from '../src/plan-access/plan-access.guard';
import { PlanAccessService } from '../src/plan-access/plan-access.service';
import {
  APP_UPDATE_REQUIRED_CODE,
  APP_UPDATE_REQUIRED_STATUS,
  AppUpdateRequiredException,
} from '../src/plans/app-update-required.exception';
import { createPlanSchema } from '../src/plans/dto/create-plan.dto';
import { PlanPurgeService } from '../src/plans/plan-purge.service';
import {
  MAX_PLANS_IN_RECOVERY_WINDOW,
  PLAN_RECOVERY_WINDOW_DAYS,
  planRecoveryWindowEnded,
} from '../src/plans/plans.constants';
import { PlansService } from '../src/plans/plans.service';
import { PushNotificationsService } from '../src/push-notifications/push-notifications.service';
import {
  accountDeletions,
  encryptedDeks,
  entries,
  files,
  keyRecoveryEvents,
  messages,
  planActivityLog,
  plans,
  progress,
  subscriptions,
  trustedContacts,
  userKeys,
  userPreferences,
  users,
  wishes,
} from '../src/schema';
import { SharedPlansService } from '../src/shared-plans/shared-plans.service';
import { createTrustedContactSchema } from '../src/trusted-contacts/dto/create-trusted-contact.dto';
import { InvitationTokenService } from '../src/trusted-contacts/invitation-token.service';
import { TrustedContactsService } from '../src/trusted-contacts/trusted-contacts.service';
import { UsersService } from '../src/users/users.service';
import { WishesService } from '../src/wishes/wishes.service';

// EmailService imports React Email templates (.tsx), which this Jest config
// doesn't transform. Every email goes to the fake below, so the module is
// replaced. The emails' wording is covered by email.service.spec.ts.
jest.mock('../src/email/email.service', () => ({ EmailService: class {} }));

// The pause between two notice emails. The tests don't wait it out.
jest.mock('../src/lib/sleep', () => ({ sleep: () => Promise.resolve() }));

// Other suites sharing the machine can slow a database round trip well past
// Jest's 5 second default.
jest.setTimeout(30000);

const DB_URL = process.env.DATABASE_URL_TEST;
const describeIfEnv = DB_URL ? describe : describe.skip;

const APP_ROLE = 'plan_delete_test_app';
const APP_ROLE_PASSWORD = 'plan-delete-test-only';
const USER_PREFIX = 'plan_del_test_';

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = PLAN_RECOVERY_WINDOW_DAYS * DAY_MS;

/** Build the app-role URL from the owner URL by swapping the credentials. */
function appRoleUrl(ownerUrl: string): string {
  const url = new URL(ownerUrl);
  url.username = APP_ROLE;
  url.password = APP_ROLE_PASSWORD;
  return url.toString();
}

function fakeConfig(
  appUrl: string,
  overrides: Record<string, unknown> = {},
): ApiConfigService {
  const values: Record<string, unknown> = {
    DATABASE_URL_APP: appUrl,
    INVITATION_BASE_URL: 'https://app.example.com',
    INVITATION_TOKEN_SECRET: 'plan-delete-test-secret',
    MULTIPART_THRESHOLD_BYTES: 100 * 1024 * 1024,
    NODE_ENV: 'test',
    PLAN_PURGE_ENABLED: true,
    ...overrides,
  };
  return { get: (key: string) => values[key] } as unknown as ApiConfigService;
}

/**
 * Object storage held in memory: the keys that exist, and every delete that
 * was asked for.
 */
class FakeStorage {
  /** Keys of the objects that exist. */
  readonly objects = new Set<string>();
  /** Every key `deleteObject` was called with, in order. */
  readonly deleteCalls: string[] = [];
  /** Keys whose delete fails, as when storage is down. */
  readonly failingKeys = new Set<string>();
  /** How long each delete takes, to make two runs overlap. */
  deleteDelayMs = 0;
  /** Runs inside every delete, while the caller waits on storage. */
  duringDelete: (() => Promise<void>) | null = null;

  async deleteObject(key: string): Promise<void> {
    this.deleteCalls.push(key);
    await this.duringDelete?.();
    if (this.deleteDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.deleteDelayMs));
    }
    if (this.failingKeys.has(key)) {
      throw new Error('storage is down');
    }
    this.objects.delete(key);
  }

  createPresignedDownloadUrl(key: string): Promise<string> {
    return Promise.resolve(`https://storage.example.com/${key}`);
  }

  createPresignedUploadUrl(key: string): Promise<string> {
    return Promise.resolve(`https://storage.example.com/upload/${key}`);
  }

  getObjectSize(): Promise<number | null> {
    return Promise.resolve(1024);
  }

  reset(): void {
    this.objects.clear();
    this.deleteCalls.length = 0;
    this.failingKeys.clear();
    this.deleteDelayMs = 0;
    this.duringDelete = null;
  }
}

/** Carries no route metadata: a plain owner-or-contact route. */
class PlanRoute {
  handler(): void {}
}

/**
 * Build what the plan guards read from a request.
 *
 * @param params - the route parameters, e.g. `{ planId }` or `{ id: fileId }`
 */
function requestWith(params: Record<string, string>): ExecutionContext {
  return {
    getHandler: () => PlanRoute.prototype.handler,
    getClass: () => PlanRoute,
    switchToHttp: () => ({
      getRequest: () => ({ params, query: {}, method: 'GET', path: '/test' }),
    }),
  } as unknown as ExecutionContext;
}

describeIfEnv('Plan deletion integration', () => {
  let ownerPool: Pool;
  let owner: ReturnType<typeof drizzle>;
  let appDb: DbService;
  let clsStore: Partial<ApiClsStore>;
  let storage: FakeStorage;
  let entitlements: EntitlementsService;
  let planAccess: PlanAccessService;
  let planGuard: PlanAccessGuard;
  let fileGuard: FilePlanAccessGuard;
  let plansService: PlansService;
  let purge: PlanPurgeService;
  let filesService: FilesService;
  let filesPurge: DeletedFilesPurgeService;
  let usersService: UsersService;
  let entriesService: EntriesService;
  let wishesService: WishesService;
  let messagesService: MessagesService;
  let trustedContactsService: TrustedContactsService;
  let encryption: EncryptionService;
  let sharedPlans: SharedPlansService;
  let accessInvitations: AccessInvitationsService;
  let invitationTokens: InvitationTokenService;

  /** Every email the services can send. Each test starts with none sent. */
  const email = {
    sendPlanDeletedToOwner: jest.fn(),
    sendPlanDeletedToContact: jest.fn(),
    sendPlanRestoredToContact: jest.fn(),
    sendInvitation: jest.fn(),
    sendAccessAccepted: jest.fn(),
    sendAccessDeclined: jest.fn(),
    sendAccessRevokedByContact: jest.fn(),
    sendEscrowEnabledNotification: jest.fn(),
    sendEscrowRevokedNotification: jest.fn(),
    sendRecoveryNotification: jest.fn(),
  };
  /** Stands in for AWS KMS. Each test starts with no answer set. */
  const kms = { decryptDek: jest.fn() };

  /**
   * Every email sent so far in the test. Waits first for the notices that a
   * delete or restore sends in the background, after it has answered.
   */
  const allEmailSends = async () => {
    await plansService.whenNoticesSent();
    return Object.values(email).flatMap((send) => send.mock.calls);
  };

  /** Forget the emails sent so far, background notices included. */
  const forgetSentEmails = async () => {
    await plansService.whenNoticesSent();
    Object.values(email).forEach((send) => send.mockClear());
  };

  let userCounter = 0;

  /** Run `work` as the owner with RLS bypass on, in one transaction. */
  const asOwner = <T>(work: (tx: typeof owner) => Promise<T>) =>
    owner.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
      );
      return work(tx as unknown as typeof owner);
    });

  /**
   * LIKE patterns (lowercase) for waitForLockWait: a key-copy call's lookup
   * of the plan, which holds the plan's row.
   * - PLAN_LOOKUP_WITH_LOCK: any of them, whatever columns it reads.
   * - OWN_PLAN_LOOKUP_WITH_LOCK: the one that reads the id alone, which is
   *   the second lookup of a copy added to a deleted plan. The first, for
   *   a live plan, reads more columns.
   */
  const PLAN_LOOKUP_WITH_LOCK = 'select "id"%from "plans"%for share';
  const OWN_PLAN_LOOKUP_WITH_LOCK = 'select "id" from "plans"%for share';

  /**
   * Wait until another session's statement in this database is waiting for
   * a lock.
   * @param statementStart - how the waiting statement begins, lowercase; a
   *   LIKE pattern, so `%` stands for any text
   * @throws when none is waiting after 10 seconds
   */
  const waitForLockWait = async (statementStart: string) => {
    const giveUpAt = Date.now() + 10_000;
    while (Date.now() < giveUpAt) {
      const result = await owner.execute<{ waiting: number }>(
        sql`SELECT count(*)::int AS waiting
            FROM pg_stat_activity
            WHERE datname = current_database()
              AND pid <> pg_backend_pid()
              AND wait_event_type = 'Lock'
              AND lower(query) LIKE ${`${statementStart}%`}`,
      );
      if (result.rows[0].waiting > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`No statement starting "${statementStart}" is waiting`);
  };

  /** Start a new request as this user: no plan context from a guard yet. */
  const actAs = (userId: string) => {
    for (const key of Object.keys(clsStore)) {
      delete clsStore[key as keyof ApiClsStore];
    }
    clsStore.userId = userId;
  };

  /** Delete the file rows of these plans, which a plan's delete needs gone. */
  const deleteFileRows = async (tx: typeof owner, whichPlans: SQL) => {
    const testPlans = tx.select({ id: plans.id }).from(plans).where(whichPlans);
    const testItems = (
      table: typeof entries | typeof wishes | typeof messages,
    ) =>
      tx
        .select({ id: table.id })
        .from(table)
        .where(inArray(table.planId, testPlans));
    await tx
      .delete(files)
      .where(
        or(
          inArray(files.entryId, testItems(entries)),
          inArray(files.wishId, testItems(wishes)),
          inArray(files.messageId, testItems(messages)),
        ),
      );
  };

  const deleteTestUsers = () =>
    asOwner(async (tx) => {
      await deleteFileRows(tx, like(plans.userId, `${USER_PREFIX}%`));
      await tx.delete(users).where(like(users.id, `${USER_PREFIX}%`));
      await tx
        .delete(accountDeletions)
        .where(like(accountDeletions.userId, `${USER_PREFIX}%`));
    });

  /**
   * Seed a user and subscription, with no plan.
   *
   * @param label - what the user is in the test, for readable ids
   * @param tier - free allows 1 plan, individual 3, lifetime 5
   * @returns the user's id
   */
  async function seedUser(
    label: string,
    tier: 'free' | 'individual' | 'lifetime' = 'individual',
    name: { firstName?: string; lastName?: string } = {},
  ): Promise<string> {
    userCounter += 1;
    const id = `${USER_PREFIX}${userCounter}_${label}`;
    await asOwner(async (tx) => {
      await tx
        .insert(users)
        .values({ id, email: `${id}@example.com`, ...name });
      await tx.insert(subscriptions).values({
        userId: id,
        tier,
        status: tier === 'individual' ? 'active' : null,
        currentPeriodEnd:
          tier === 'individual' ? new Date(Date.now() + 30 * DAY_MS) : null,
      });
    });
    return id;
  }

  /**
   * Register a key for a user directly.
   *
   * @param keyVersion - the key's version, unique per user
   * @param key - `keyType` defaults to 'device', `isActive` to true
   */
  async function seedUserKey(
    userId: string,
    keyVersion: number,
    key: { keyType?: 'device' | 'recovery'; isActive?: boolean } = {},
  ): Promise<void> {
    await asOwner((tx) =>
      tx.insert(userKeys).values({
        userId,
        keyVersion,
        publicKey: `public-key-${keyVersion}-of-${userId}`,
        keyType: key.keyType ?? 'device',
        isActive: key.isActive ?? true,
      }),
    );
  }

  /**
   * Insert a plan directly, as if it had been created some time ago.
   *
   * @param ageDays - how long ago the plan was created; older plans first
   * @returns the plan's id
   */
  async function seedPlan(
    userId: string,
    {
      planType = 'dependent',
      forName = 'Linda',
      ageDays = 0,
      ...rest
    }: {
      planType?: 'self' | 'dependent';
      forName?: string | null;
      forLastName?: string;
      forCalledName?: string;
      ageDays?: number;
    } = {},
  ): Promise<string> {
    const [plan] = await asOwner((tx) =>
      tx
        .insert(plans)
        .values({
          userId,
          planType,
          forName: planType === 'self' ? null : forName,
          createdAt: new Date(Date.now() - ageDays * DAY_MS),
          ...rest,
        })
        .returning({ id: plans.id }),
    );
    return plan.id;
  }

  /**
   * Move a plan's deletion into the past, as if time had gone by.
   *
   * @param agoMs - how long ago the plan was deleted, in milliseconds
   */
  const setDeletedAgo = (planId: string, agoMs: number) =>
    asOwner((tx) =>
      tx
        .update(plans)
        .set({
          deletedAt: sql`now() - make_interval(secs => ${agoMs / 1000})`,
        })
        .where(eq(plans.id, planId)),
    );

  /** Delete a plan as its owner and move the deletion past the window. */
  async function deleteAndExpire(ownerId: string, planId: string) {
    actAs(ownerId);
    await plansService.remove(planId);
    await setDeletedAgo(planId, WINDOW_MS + 60 * 1000);
  }

  const planRow = async (planId: string) => {
    const [plan] = await asOwner((tx) =>
      tx.select().from(plans).where(eq(plans.id, planId)),
    );
    return plan as typeof plan | undefined;
  };

  const retiredAtOf = async (userId: string) => {
    const [user] = await asOwner((tx) =>
      tx
        .select({ plansMeRetiredAt: users.plansMeRetiredAt })
        .from(users)
        .where(eq(users.id, userId)),
    );
    return user.plansMeRetiredAt;
  };

  /** Everything `fillPlan` put in a plan. */
  interface PlanContents {
    planId: string;
    entryId: string;
    wishId: string;
    messageId: string;
    /** The entry's file: complete, with a live share link. */
    fileId: string;
    shareToken: string;
    /** Every file row: three attached files and a thumbnail. */
    fileIds: string[];
    storageKeys: string[];
    /** The accepted contact's row, when the plan was given one. */
    acceptedContactRowId: string | null;
    pendingContactRowId: string;
    pendingContactEmail: string;
  }

  /**
   * Put one of everything in a plan: an entry, a wish and a message with a
   * file each (plus a thumbnail), progress, an activity log line, trusted
   * contacts and key copies. Each file's object is added to storage.
   *
   * @param contactId - a user to make an accepted contact with edit access
   *   from now on, holding a key copy
   * @param pendingEmail - who the pending invitation is for
   */
  async function fillPlan(
    planId: string,
    ownerId: string,
    {
      contactId,
      pendingEmail = `pending_${planId}@example.com`,
    }: { contactId?: string; pendingEmail?: string } = {},
  ): Promise<PlanContents> {
    const contents = await asOwner(async (tx) => {
      const [entry] = await tx
        .insert(entries)
        .values({ planId, taskKey: 'contacts.primary', title: 'Entry' })
        .returning({ id: entries.id });
      const [wish] = await tx
        .insert(wishes)
        .values({ planId, taskKey: 'test.task', title: 'Wish' })
        .returning({ id: wishes.id });
      const [message] = await tx
        .insert(messages)
        .values({ planId, taskKey: 'test.task', title: 'Message' })
        .returning({ id: messages.id });

      const fileBase = {
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        storageType: 'r2',
        uploadStatus: 'complete',
      };
      const shareToken = `share-${planId}`;
      const [entryFile] = await tx
        .insert(files)
        .values({
          ...fileBase,
          entryId: entry.id,
          filename: 'will.pdf',
          storageKey: `entries/${entry.id}/will.pdf`,
          accessLevel: 'shareable',
          shareToken,
          shareExpiresAt: new Date(Date.now() + DAY_MS),
        })
        .returning({ id: files.id, storageKey: files.storageKey });
      const otherFiles = await tx
        .insert(files)
        .values([
          {
            ...fileBase,
            entryId: entry.id,
            parentFileId: entryFile.id,
            role: 'thumbnail',
            filename: 'will-thumb.jpg',
            mimeType: 'image/jpeg',
            storageKey: `entries/${entry.id}/will-thumb.jpg`,
          },
          {
            ...fileBase,
            wishId: wish.id,
            filename: 'wish.pdf',
            storageKey: `wishes/${wish.id}/wish.pdf`,
          },
          {
            // Never finished uploading: its object is still removed.
            ...fileBase,
            messageId: message.id,
            filename: 'message.mp4',
            mimeType: 'video/mp4',
            storageKey: `messages/${message.id}/message.mp4`,
            uploadStatus: 'pending',
          },
        ])
        .returning({ id: files.id, storageKey: files.storageKey });

      await tx.insert(progress).values({ planId, key: 'onboarding' });
      await tx.insert(planActivityLog).values({
        planId,
        actorUserId: ownerId,
        actorType: 'owner',
        action: 'created',
        resourceType: 'entry',
        resourceId: entry.id,
        details: { title: 'Entry' },
      });

      const contactBase = {
        planId,
        firstName: 'Dana',
        lastName: 'Rivera',
        accessLevel: 'full_edit',
        accessTiming: 'immediate',
      };
      const [pendingContact] = await tx
        .insert(trustedContacts)
        .values({ ...contactBase, email: pendingEmail })
        .returning({ id: trustedContacts.id });
      let acceptedContactRowId: string | null = null;
      if (contactId) {
        const [acceptedContact] = await tx
          .insert(trustedContacts)
          .values({
            ...contactBase,
            email: `${contactId}@example.com`,
            accessStatus: 'accepted',
            acceptedAt: new Date(),
            clerkUserId: contactId,
          })
          .returning({ id: trustedContacts.id });
        acceptedContactRowId = acceptedContact.id;
      }

      const keyCopy = (dekType: string, recipientId: string) => ({
        planId,
        ownerId,
        recipientId,
        dekType,
        encryptedDek: `${dekType}-copy-for-${recipientId}`,
        keyVersion: 1,
      });
      await tx
        .insert(encryptedDeks)
        .values([
          keyCopy('device', ownerId),
          keyCopy('escrow', ownerId),
          ...(contactId ? [keyCopy('contact', contactId)] : []),
        ]);

      const allFiles = [entryFile, ...otherFiles];
      return {
        planId,
        entryId: entry.id,
        wishId: wish.id,
        messageId: message.id,
        fileId: entryFile.id,
        shareToken,
        fileIds: allFiles.map((file) => file.id),
        storageKeys: allFiles.map((file) => file.storageKey),
        acceptedContactRowId,
        pendingContactRowId: pendingContact.id,
        pendingContactEmail: pendingEmail,
      };
    });
    contents.storageKeys.forEach((key) => storage.objects.add(key));
    return contents;
  }

  /**
   * Count what is left of a plan, table by table.
   *
   * @returns row counts, and how many of the plan's objects are in storage
   */
  async function census(contents: PlanContents) {
    const { planId } = contents;
    const countIn = async (
      tx: typeof owner,
      table:
        | typeof plans
        | typeof entries
        | typeof wishes
        | typeof messages
        | typeof progress
        | typeof trustedContacts
        | typeof planActivityLog
        | typeof encryptedDeks
        | typeof files,
      condition: ReturnType<typeof eq>,
    ) => {
      const rows = await tx
        .select({ id: table.id })
        .from(table)
        .where(condition);
      return rows.length;
    };
    return asOwner(async (tx) => ({
      plans: await countIn(tx, plans, eq(plans.id, planId)),
      entries: await countIn(tx, entries, eq(entries.planId, planId)),
      wishes: await countIn(tx, wishes, eq(wishes.planId, planId)),
      messages: await countIn(tx, messages, eq(messages.planId, planId)),
      progress: await countIn(tx, progress, eq(progress.planId, planId)),
      trustedContacts: await countIn(
        tx,
        trustedContacts,
        eq(trustedContacts.planId, planId),
      ),
      activityLog: await countIn(
        tx,
        planActivityLog,
        eq(planActivityLog.planId, planId),
      ),
      keyCopies: await countIn(
        tx,
        encryptedDeks,
        eq(encryptedDeks.planId, planId),
      ),
      files: await countIn(tx, files, inArray(files.id, contents.fileIds)),
      storedObjects: contents.storageKeys.filter((key) =>
        storage.objects.has(key),
      ).length,
    }));
  }

  /** What `census` answers for a plan `fillPlan` filled, with a contact. */
  const FULL_PLAN = {
    plans: 1,
    entries: 1,
    wishes: 1,
    messages: 1,
    progress: 1,
    trustedContacts: 2,
    activityLog: 1,
    keyCopies: 3,
    files: 4,
    storedObjects: 4,
  };
  /** What `census` answers once a plan was removed for good. */
  const NOTHING_LEFT = {
    plans: 0,
    entries: 0,
    wishes: 0,
    messages: 0,
    progress: 0,
    trustedContacts: 0,
    activityLog: 0,
    keyCopies: 0,
    files: 0,
    storedObjects: 0,
  };

  /** Run PlanAccessGuard as it runs for a `plans/:planId/...` route. */
  const passPlanGuard = (planId: string) =>
    planGuard.canActivate(requestWith({ planId }));

  /**
   * Run each call and expect every one to be refused with one error type.
   * Reports all the calls that weren't, by name.
   *
   * @param errorType - the exception class each call must throw
   * @param calls - a name and the call, per route
   */
  async function expectAllRefused(
    errorType:
      | typeof NotFoundException
      | typeof ForbiddenException
      | typeof BadRequestException,
    calls: Array<[string, () => Promise<unknown>]>,
  ): Promise<void> {
    const outcomes: Array<[string, string]> = [];
    for (const [name, call] of calls) {
      const outcome = await call().then(
        () => 'answered',
        (error: unknown) =>
          error instanceof errorType
            ? 'refused'
            : `threw ${error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error)}`,
      );
      outcomes.push([name, outcome]);
    }
    expect(outcomes).toEqual(calls.map(([name]) => [name, 'refused']));
  }

  /** Expect the plan-limit refusal. */
  async function expectPlanLimit(attempt: Promise<unknown>): Promise<void> {
    const error: unknown = await attempt.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(EntitlementException);
    const body = (error as EntitlementException).getResponse() as {
      code: string;
      details?: { feature?: string };
    };
    expect(body.code).toBe('QUOTA_EXCEEDED');
    expect(body.details?.feature).toBe('family_profiles');
  }

  /** Expect the "update the app" answer of GET /plans/me. */
  async function expectAppUpdateRequired(
    attempt: Promise<unknown>,
  ): Promise<void> {
    const error: unknown = await attempt.then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AppUpdateRequiredException);
    expect((error as HttpException).getStatus()).toBe(
      APP_UPDATE_REQUIRED_STATUS,
    );
    expect(APP_UPDATE_REQUIRED_STATUS).toBe(426);
    expect((error as HttpException).getResponse()).toEqual({
      message: 'Please update Legacy Made to keep using your plans.',
      code: APP_UPDATE_REQUIRED_CODE,
    });
    expect(APP_UPDATE_REQUIRED_CODE).toBe('app_update_required');
  }

  const createPlan = (body: unknown) =>
    plansService.create(createPlanSchema.parse(body));
  const createFor = (forName: string) =>
    createPlan({ planType: 'dependent', forName });

  const livePlanIds = async () =>
    (await plansService.findAll()).map((plan) => plan.id);
  const deletedPlanIds = async () =>
    (await plansService.findDeleted()).map((plan) => plan.id);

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

    // The real ApiClsService over a plain object, so the guards and services
    // read and write the request context exactly as they do in the app.
    clsStore = {};
    const apiCls = new ApiClsService({
      get: (key: keyof ApiClsStore) => clsStore[key],
      set: (key: keyof ApiClsStore, value: never) => {
        clsStore[key] = value;
      },
    } as unknown as ClsService<ApiClsStore>);

    const config = fakeConfig(appRoleUrl(DB_URL!));
    const db = new DbService(config, apiCls);
    appDb = db;
    storage = new FakeStorage();
    const r2 = storage as unknown as R2Service;
    const emailService = email as unknown as EmailService;
    const push = {
      sendToUser: () => Promise.resolve(),
    } as unknown as PushNotificationsService;
    const activityLog = new ActivityLogService(apiCls);

    entitlements = new EntitlementsService(db, apiCls);
    planAccess = new PlanAccessService(db, apiCls);
    planGuard = new PlanAccessGuard(planAccess, new Reflector(), apiCls);
    fileGuard = new FilePlanAccessGuard(planAccess, new Reflector(), apiCls);
    plansService = new PlansService(db, apiCls, entitlements, emailService);
    purge = new PlanPurgeService(db, r2, config);
    filesService = new FilesService(db, config, r2, entitlements, planAccess);
    filesPurge = new DeletedFilesPurgeService(db, r2);
    usersService = new UsersService(db, config, emailService);
    entriesService = new EntriesService(
      db,
      entitlements,
      filesService,
      apiCls,
      activityLog,
    );
    wishesService = new WishesService(
      db,
      entitlements,
      filesService,
      apiCls,
      activityLog,
    );
    messagesService = new MessagesService(
      db,
      entitlements,
      filesService,
      apiCls,
      activityLog,
    );
    // A deleted plan is refused before KMS is asked anything. The one test
    // that reaches KMS sets what it answers.
    encryption = new EncryptionService(
      db,
      apiCls,
      kms as unknown as KmsService,
      emailService,
      push,
      planAccess,
    );
    invitationTokens = new InvitationTokenService(config);
    trustedContactsService = new TrustedContactsService(
      db,
      emailService,
      encryption,
      invitationTokens,
      activityLog,
      config,
      push,
      entitlements,
      planAccess,
    );
    const invitationActions = new InvitationActionsService(
      activityLog,
      emailService,
      encryption,
      push,
    );
    sharedPlans = new SharedPlansService(db, apiCls, invitationActions);
    accessInvitations = new AccessInvitationsService(
      db,
      apiCls,
      emailService,
      invitationTokens,
      activityLog,
      invitationActions,
    );
  });

  afterAll(async () => {
    await deleteTestUsers();
    await ownerPool.end();
    await (appDb.drizzle as unknown as { $client: Pool }).$client.end();
  });

  // A delete or restore sends its emails after it answers. Let them finish,
  // so none lands in the next test.
  afterEach(() => plansService.whenNoticesSent());

  beforeEach(async () => {
    await deleteTestUsers();
    storage.reset();
    Object.values(email).forEach((send) => {
      send.mockReset();
      send.mockResolvedValue(undefined);
    });
    kms.decryptDek.mockReset();
  });

  // ---------------------------------------------------------------------------
  // Migration 0024
  // ---------------------------------------------------------------------------

  describe('the schema', () => {
    it('lets a user have one live self plan, whatever they have deleted', async () => {
      const result = await owner.execute<{ definition: string }>(
        sql`SELECT pg_get_indexdef(to_regclass('public.plans_one_self_per_user_uniq')) AS definition`,
      );

      const definition = result.rows[0].definition;
      expect(definition).toContain('UNIQUE INDEX');
      expect(definition).toContain("plan_type = 'self'");
      expect(definition).toContain('deleted_at IS NULL');
    });

    it('removes everything that points at a plan when the plan row goes, except file rows', async () => {
      // Every foreign key that references plans, entries, wishes, messages
      // or files, and what it does on delete: 'c' is CASCADE, 'n' SET NULL.
      // The purge job removes the file rows itself.
      const result = await owner.execute<{
        fromTable: string;
        toTable: string;
        onDelete: string;
      }>(sql`
        SELECT conrelid::regclass::text AS "fromTable",
               confrelid::regclass::text AS "toTable",
               confdeltype AS "onDelete"
        FROM pg_constraint
        WHERE contype = 'f'
          AND confrelid::regclass::text IN ('plans', 'entries', 'wishes', 'messages', 'files')
        ORDER BY 1, 2
      `);

      const references = result.rows.map(
        (row) => `${row.fromTable} -> ${row.toTable}: ${row.onDelete}`,
      );
      expect(references).toEqual([
        'encrypted_deks -> plans: c',
        'entries -> plans: c',
        'files -> entries: n',
        'files -> files: n',
        'files -> messages: n',
        'files -> wishes: n',
        'messages -> plans: c',
        'plan_activity_log -> plans: c',
        'progress -> plans: c',
        'trusted_contacts -> plans: c',
        'wishes -> plans: c',
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // DELETE /plans/:planId
  // ---------------------------------------------------------------------------

  describe('deleting a plan', () => {
    it('marks the plan deleted and answers when it can be restored until', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      actAs(ownerId);

      const deleted = await plansService.remove(planId);

      const row = await planRow(planId);
      expect(row?.deletedAt).toBeInstanceOf(Date);
      expect(deleted.id).toBe(planId);
      expect(deleted.deletedAt).toEqual(row?.deletedAt);
      expect(deleted.purgeAt.getTime() - deleted.deletedAt.getTime()).toBe(
        WINDOW_MS,
      );
      expect(deleted.isOriginalPlan).toBe(true);
    });

    it('removes nothing from the plan', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      const contents = await fillPlan(planId, ownerId, { contactId });
      actAs(ownerId);

      await plansService.remove(planId);

      expect(await census(contents)).toEqual(FULL_PLAN);
      expect(storage.deleteCalls).toEqual([]);
    });

    it('lists the plan as deleted, not as a plan', async () => {
      const ownerId = await seedUser('owner');
      const keptPlanId = await seedPlan(ownerId, { ageDays: 2 });
      const planId = await seedPlan(ownerId, { ageDays: 1 });
      actAs(ownerId);

      await plansService.remove(planId);

      expect(await livePlanIds()).toEqual([keptPlanId]);
      const deletedPlans = await plansService.findDeleted();
      expect(deletedPlans.map((plan) => plan.id)).toEqual([planId]);
      expect(deletedPlans[0].deletedAt).toBeInstanceOf(Date);
      expect(
        deletedPlans[0].purgeAt.getTime() - deletedPlans[0].deletedAt.getTime(),
      ).toBe(WINDOW_MS);
    });

    it('lists deleted plans newest deletion first, and only the caller’s', async () => {
      const ownerId = await seedUser('owner');
      const otherOwnerId = await seedUser('other_owner');
      const firstDeleted = await seedPlan(ownerId, { ageDays: 3 });
      const lastDeleted = await seedPlan(ownerId, { ageDays: 2 });
      const othersPlan = await seedPlan(otherOwnerId);
      actAs(otherOwnerId);
      await plansService.remove(othersPlan);
      actAs(ownerId);
      await plansService.remove(firstDeleted);
      await plansService.remove(lastDeleted);
      await setDeletedAgo(firstDeleted, 2 * DAY_MS);
      await setDeletedAgo(lastDeleted, 1 * DAY_MS);

      expect(await deletedPlanIds()).toEqual([lastDeleted, firstDeleted]);
    });

    it('lets the owner delete their only plan', async () => {
      const ownerId = await seedUser('owner', 'free');
      const planId = await seedPlan(ownerId, { planType: 'self' });
      actAs(ownerId);

      await plansService.remove(planId);

      expect(await livePlanIds()).toEqual([]);
      expect(await deletedPlanIds()).toEqual([planId]);
    });

    it('answers the same body when the plan is already deleted', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      actAs(ownerId);

      const first = await plansService.remove(planId);
      const second = await plansService.remove(planId);

      expect(second).toEqual(first);
    });

    it('answers not-found for a plan that does not exist', async () => {
      const ownerId = await seedUser('owner');
      actAs(ownerId);

      await expect(
        plansService.remove('0b9f6c1e-4d2a-4c57-9a55-3f1f1c2d7e10'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('is refused for a trusted contact, even one who can edit the plan', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      await fillPlan(planId, ownerId, { contactId });

      actAs(contactId);
      // The contact really has edit access to the plan.
      await expect(passPlanGuard(planId)).resolves.toBe(true);
      expect(clsStore.planAccessLevel).toBe('full_edit');

      await expect(plansService.remove(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect((await planRow(planId))?.deletedAt).toBeNull();
      expect(await allEmailSends()).toEqual([]);
    });

    it('is refused for a stranger', async () => {
      const ownerId = await seedUser('owner');
      const strangerId = await seedUser('stranger');
      const planId = await seedPlan(ownerId);

      actAs(strangerId);

      await expect(plansService.remove(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect((await planRow(planId))?.deletedAt).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // POST /plans/:planId/restore
  // ---------------------------------------------------------------------------

  describe('restoring a plan', () => {
    it('brings the plan back with everything in it', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      const contents = await fillPlan(planId, ownerId, { contactId });
      actAs(ownerId);
      await plansService.remove(planId);

      const restored = await plansService.restore(planId);

      expect(restored.id).toBe(planId);
      expect(restored.deletedAt).toBeNull();
      expect(restored).not.toHaveProperty('purgeAt');
      expect(await livePlanIds()).toEqual([planId]);
      expect(await deletedPlanIds()).toEqual([]);
      expect(await census(contents)).toEqual(FULL_PLAN);
    });

    it('gives the owner and the contact the same access as before', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      const contents = await fillPlan(planId, ownerId, { contactId });
      actAs(ownerId);
      await plansService.remove(planId);
      await plansService.restore(planId);

      // The owner.
      actAs(ownerId);
      await expect(passPlanGuard(planId)).resolves.toBe(true);
      expect(clsStore.planAccessRole).toBe('owner');
      expect((await entriesService.findAll(planId)).data).toHaveLength(1);
      expect(await trustedContactsService.findAll(planId)).toHaveLength(2);
      expect(await encryption.getEncryptedDeksForOwner(planId)).toHaveLength(3);
      await expect(
        filesService.accessSharedFile(contents.shareToken),
      ).resolves.toMatchObject({ expiresIn: 3600 });

      // The contact: same level, same key copy, same files.
      actAs(contactId);
      await expect(passPlanGuard(planId)).resolves.toBe(true);
      expect(clsStore.planAccessRole).toBe('trusted_contact');
      expect(clsStore.planAccessLevel).toBe('full_edit');
      expect((await sharedPlans.findAll()).map((plan) => plan.planId)).toEqual([
        planId,
      ]);
      expect(await encryption.getMyEncryptedDeks(ownerId, planId)).toHaveLength(
        1,
      );
      expect((await entriesService.findAll(planId)).data).toHaveLength(1);
      await expect(
        filesService.findOne(contents.fileId),
      ).resolves.toMatchObject({ id: contents.fileId });
    });

    it('answers a plan that is not deleted, and changes nothing', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      await fillPlan(planId, ownerId, { contactId });
      actAs(ownerId);

      const plan = await plansService.restore(planId);

      expect(plan.id).toBe(planId);
      expect(plan.deletedAt).toBeNull();
      expect(await allEmailSends()).toEqual([]);
    });

    it('is refused for a trusted contact and for a stranger', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const strangerId = await seedUser('stranger');
      const planId = await seedPlan(ownerId);
      await fillPlan(planId, ownerId, { contactId });
      actAs(ownerId);
      await plansService.remove(planId);
      await forgetSentEmails();

      actAs(contactId);
      await expect(plansService.restore(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      actAs(strangerId);
      await expect(plansService.restore(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect((await planRow(planId))?.deletedAt).toBeInstanceOf(Date);
      expect(email.sendPlanRestoredToContact).not.toHaveBeenCalled();
    });

    it('answers not-found for a plan that never existed', async () => {
      const ownerId = await seedUser('owner');
      actAs(ownerId);

      await expect(
        plansService.restore('0b9f6c1e-4d2a-4c57-9a55-3f1f1c2d7e10'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('works until the window ends, and not after', async () => {
      const ownerId = await seedUser('owner', 'lifetime');
      const almostExpired = await seedPlan(ownerId, { ageDays: 3 });
      const justExpired = await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);
      await plansService.remove(almostExpired);
      await plansService.remove(justExpired);
      await setDeletedAgo(almostExpired, WINDOW_MS - 60 * 1000);
      await setDeletedAgo(justExpired, WINDOW_MS + 60 * 1000);

      // A plan past its window reads as gone before the purge job runs.
      expect(await deletedPlanIds()).toEqual([almostExpired]);
      await expect(plansService.restore(justExpired)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(plansService.remove(justExpired)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect((await planRow(justExpired))?.deletedAt).toBeInstanceOf(Date);

      await expect(plansService.restore(almostExpired)).resolves.toMatchObject({
        id: almostExpired,
        deletedAt: null,
      });
    });

    it('answers not-found once the plan was removed for good', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      await deleteAndExpire(ownerId, planId);
      await purge.purgeDuePlans();

      actAs(ownerId);
      await expect(plansService.restore(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(plansService.remove(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // A deleted plan is invisible to every other route
  // ---------------------------------------------------------------------------

  describe('a deleted plan, everywhere else', () => {
    let ownerId: string;
    let contactId: string;
    let invitedId: string;
    /** The deleted plan and what is in it. */
    let deleted: PlanContents;
    /** A live plan of the same owner, shared with the same contact. */
    let live: PlanContents;
    /** A valid invitation link for the deleted plan's pending contact. */
    let invitationToken: string;

    beforeEach(async () => {
      ownerId = await seedUser('owner', 'lifetime');
      contactId = await seedUser('contact');
      invitedId = await seedUser('invited');
      const livePlanId = await seedPlan(ownerId, { ageDays: 2 });
      const deletedPlanId = await seedPlan(ownerId, { ageDays: 1 });
      live = await fillPlan(livePlanId, ownerId, { contactId });
      deleted = await fillPlan(deletedPlanId, ownerId, {
        contactId,
        pendingEmail: `${invitedId}@example.com`,
      });
      invitationToken = invitationTokens.generateToken({
        trustedContactId: deleted.pendingContactRowId,
        planId: deletedPlanId,
        email: deleted.pendingContactEmail,
      });

      actAs(ownerId);
      await plansService.remove(deletedPlanId);
      await forgetSentEmails();
    });

    afterEach(async () => {
      // Nothing a refused call did may have changed the plan.
      expect(await census(deleted)).toEqual(FULL_PLAN);
      expect(storage.deleteCalls).toEqual([]);
      expect(await allEmailSends()).toEqual([]);
    });

    it('is refused by the plan guard for its owner, like a plan that does not exist', async () => {
      // PlanAccessGuard is in front of entries, wishes, messages, progress
      // and GET /plans/:planId/entitlements. It answers 403 for a plan the
      // caller has no access to, whether or not the plan exists.
      actAs(ownerId);

      expect(await planAccess.getPlanAccess(deleted.planId)).toBeNull();
      await expectAllRefused(ForbiddenException, [
        ['deleted plan', () => passPlanGuard(deleted.planId)],
        [
          'unknown plan',
          () => passPlanGuard('0b9f6c1e-4d2a-4c57-9a55-3f1f1c2d7e10'),
        ],
      ]);
      await expect(passPlanGuard(live.planId)).resolves.toBe(true);
    });

    it('is refused by the plan guard for its trusted contact', async () => {
      actAs(contactId);

      expect(await planAccess.getPlanAccess(deleted.planId)).toBeNull();
      await expectAllRefused(ForbiddenException, [
        ['deleted plan', () => passPlanGuard(deleted.planId)],
      ]);
      expect(clsStore.planAccessRole).toBeUndefined();
      await expect(passPlanGuard(live.planId)).resolves.toBe(true);
    });

    it('cannot be updated by its owner', async () => {
      actAs(ownerId);

      await expectAllRefused(NotFoundException, [
        [
          'PATCH /plans/:planId',
          () => plansService.update(deleted.planId, { nickname: 'Renamed' }),
        ],
      ]);
      expect((await planRow(deleted.planId))?.nickname).toBeNull();
    });

    it('has no entries, wishes or messages reachable through another plan’s routes, for the owner', async () => {
      // The guard passes for the live plan in the route; the record belongs
      // to the deleted plan.
      actAs(ownerId);
      await passPlanGuard(live.planId);

      await expectAllRefused(NotFoundException, [
        [
          'GET entry',
          () => entriesService.findOne(deleted.entryId, live.planId),
        ],
        [
          'PATCH entry',
          () =>
            entriesService.update(deleted.entryId, live.planId, {
              title: 'Changed',
            }),
        ],
        [
          'DELETE entry',
          () => entriesService.remove(deleted.entryId, live.planId),
        ],
        ['GET wish', () => wishesService.findOne(deleted.wishId, live.planId)],
        [
          'PATCH wish',
          () =>
            wishesService.update(deleted.wishId, live.planId, {
              title: 'Changed',
            }),
        ],
        [
          'DELETE wish',
          () => wishesService.remove(deleted.wishId, live.planId),
        ],
        [
          'GET message',
          () => messagesService.findOne(deleted.messageId, live.planId),
        ],
        [
          'PATCH message',
          () =>
            messagesService.update(deleted.messageId, live.planId, {
              title: 'Changed',
            }),
        ],
        [
          'DELETE message',
          () => messagesService.remove(deleted.messageId, live.planId),
        ],
      ]);

      // The live plan's own records are still there.
      await expect(
        entriesService.findOne(live.entryId, live.planId),
      ).resolves.toMatchObject({ id: live.entryId });
    });

    it('has no entries, wishes or messages reachable through another plan’s routes, for the contact', async () => {
      actAs(contactId);
      await passPlanGuard(live.planId);

      await expectAllRefused(NotFoundException, [
        [
          'GET entry',
          () => entriesService.findOne(deleted.entryId, live.planId),
        ],
        [
          'PATCH entry',
          () =>
            entriesService.update(deleted.entryId, live.planId, {
              title: 'Changed',
            }),
        ],
        [
          'DELETE entry',
          () => entriesService.remove(deleted.entryId, live.planId),
        ],
        ['GET wish', () => wishesService.findOne(deleted.wishId, live.planId)],
        [
          'DELETE wish',
          () => wishesService.remove(deleted.wishId, live.planId),
        ],
        [
          'GET message',
          () => messagesService.findOne(deleted.messageId, live.planId),
        ],
        [
          'DELETE message',
          () => messagesService.remove(deleted.messageId, live.planId),
        ],
      ]);
    });

    it('has no files, for the owner', async () => {
      actAs(ownerId);
      // FilePlanAccessGuard lets the request through with no plan context;
      // the service answers.
      await expect(
        fileGuard.canActivate(requestWith({ id: deleted.fileId })),
      ).resolves.toBe(true);
      expect(clsStore.planAccessRole).toBeUndefined();

      expect(await filesService.findAllForEntry(deleted.entryId)).toEqual([]);
      expect(await filesService.findAllForWish(deleted.wishId)).toEqual([]);
      expect(await filesService.findAllForMessage(deleted.messageId)).toEqual(
        [],
      );
      const upload = {
        role: 'primary',
        filename: 'new.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1024,
        isEncrypted: false,
      } as Parameters<FilesService['initiateUpload']>[1];
      await expectAllRefused(NotFoundException, [
        ['GET file', () => filesService.findOne(deleted.fileId)],
        ['GET download URL', () => filesService.getDownloadUrl(deleted.fileId)],
        [
          'POST share link',
          () =>
            filesService.createShareLink(deleted.fileId, {
              expiresInHours: 24,
            }),
        ],
        [
          'DELETE share link',
          () => filesService.revokeShareLink(deleted.fileId),
        ],
        ['DELETE file', () => filesService.remove(deleted.fileId)],
        [
          'POST complete upload',
          () => filesService.completeUpload(deleted.fileIds[3], {}),
        ],
        [
          'POST upload to entry',
          () =>
            filesService.initiateUpload(
              { type: 'entry', id: deleted.entryId },
              upload,
            ),
        ],
        [
          'POST upload to wish',
          () =>
            filesService.initiateUpload(
              { type: 'wish', id: deleted.wishId },
              upload,
            ),
        ],
        [
          'POST upload to message',
          () =>
            filesService.initiateUpload(
              { type: 'message', id: deleted.messageId },
              upload,
            ),
        ],
      ]);

      // The live plan's files still answer.
      expect(await filesService.findAllForEntry(live.entryId)).toHaveLength(2);
    });

    it('has no files, for the contact', async () => {
      actAs(contactId);

      expect(await filesService.findAllForEntry(deleted.entryId)).toEqual([]);
      await expectAllRefused(NotFoundException, [
        ['GET file', () => filesService.findOne(deleted.fileId)],
        ['GET download URL', () => filesService.getDownloadUrl(deleted.fileId)],
        ['DELETE file', () => filesService.remove(deleted.fileId)],
      ]);
      await expect(filesService.findOne(live.fileId)).resolves.toMatchObject({
        id: live.fileId,
      });
    });

    it('has no working share links, for anyone holding one', async () => {
      await expectAllRefused(NotFoundException, [
        [
          'GET shared file',
          () => filesService.accessSharedFile(deleted.shareToken),
        ],
      ]);
      await expect(
        filesService.accessSharedFile(live.shareToken),
      ).resolves.toMatchObject({ expiresIn: 3600 });
    });

    it('has no trusted contacts to list or manage, for the owner', async () => {
      actAs(ownerId);
      const contactRowId = deleted.acceptedContactRowId!;

      expect(await trustedContactsService.findAll(deleted.planId)).toEqual([]);
      await expectAllRefused(NotFoundException, [
        [
          'POST contact',
          () =>
            trustedContactsService.create(
              deleted.planId,
              createTrustedContactSchema.parse({
                email: 'new-contact@example.com',
                firstName: 'Alex',
                lastName: 'Rivera',
                accessLevel: 'full_view',
                accessTiming: 'immediate',
              }),
            ),
        ],
        [
          'GET contact',
          () => trustedContactsService.findOne(contactRowId, deleted.planId),
        ],
        [
          'PATCH contact',
          () =>
            trustedContactsService.update(contactRowId, deleted.planId, {
              notes: 'Changed',
            }),
        ],
        [
          'POST revoke contact',
          () => trustedContactsService.revoke(contactRowId, deleted.planId),
        ],
        [
          'DELETE contact',
          () => trustedContactsService.delete(contactRowId, deleted.planId),
        ],
        [
          'POST resend invitation',
          () =>
            trustedContactsService.resendInvitation(
              deleted.pendingContactRowId,
              deleted.planId,
            ),
        ],
      ]);

      const [contactRow] = await asOwner((tx) =>
        tx
          .select()
          .from(trustedContacts)
          .where(eq(trustedContacts.id, contactRowId)),
      );
      expect(contactRow.accessStatus).toBe('accepted');
      expect(contactRow.notes).toBeNull();
    });

    it('does not let its own contact read their contact record', async () => {
      // RLS lets a contact read their own trusted_contacts row.
      actAs(contactId);

      expect(await trustedContactsService.findAll(deleted.planId)).toEqual([]);
      await expectAllRefused(NotFoundException, [
        [
          'GET contact',
          () =>
            trustedContactsService.findOne(
              deleted.acceptedContactRowId!,
              deleted.planId,
            ),
        ],
      ]);
    });

    it('has no keys to read or change, for the owner', async () => {
      // The device both plans were set up on.
      await seedUserKey(ownerId, 1);
      actAs(ownerId);

      expect(await encryption.getEncryptedDeksForOwner(deleted.planId)).toEqual(
        [],
      );
      // With no plan in the request, only the live plan's copies come back.
      const allCopies = await encryption.getEncryptedDeksForOwner();
      expect(new Set(allCopies.map((copy) => copy.planId))).toEqual(
        new Set([live.planId]),
      );

      const newCopy = {
        recipientId: ownerId,
        dekType: 'device' as const,
        encryptedDek: 'new-copy',
        keyVersion: 1,
      };
      // A deleted plan takes two writes from its owner: a copy added for a
      // key that has none, and its recovery copies replaced or removed (see
      // "a deleted plan's key copies"). This key has a device copy, and it
      // is not replaced.
      await expect(
        encryption.storeEncryptedDek({ planId: deleted.planId, ...newCopy }),
      ).rejects.toBeInstanceOf(ConflictException);
      const storedCopies = await asOwner((tx) =>
        tx
          .select({ encryptedDek: encryptedDeks.encryptedDek })
          .from(encryptedDeks)
          .where(
            and(
              eq(encryptedDeks.planId, deleted.planId),
              eq(encryptedDeks.dekType, 'device'),
            ),
          ),
      );
      expect(storedCopies).toEqual([
        { encryptedDek: `device-copy-for-${ownerId}` },
      ]);

      await expectAllRefused(NotFoundException, [
        [
          'POST DEK copy for a contact',
          () =>
            encryption.storeEncryptedDek({
              planId: deleted.planId,
              ...newCopy,
              dekType: 'contact',
              recipientId: contactId,
            }),
        ],
        [
          'POST rotate DEKs',
          () =>
            encryption.rotateDeks({
              planId: deleted.planId,
              newDeks: [newCopy],
            }),
        ],
        [
          'DELETE DEK copies',
          () => encryption.deleteDeks(deleted.planId, 'device'),
        ],
        [
          'POST escrow',
          () =>
            encryption.enableEscrow({
              planId: deleted.planId,
              encryptedDek: 'x'.repeat(684),
            }),
        ],
        ['DELETE escrow', () => encryption.revokeEscrow(deleted.planId)],
        [
          'POST recovery',
          () =>
            encryption.initiateRecovery({
              planId: deleted.planId,
              newPublicKey: 'new-public-key',
            }),
        ],
        ['POST E2EE on', () => encryption.enableE2ee(deleted.planId)],
        ['GET E2EE status', () => encryption.getE2eeStatus(deleted.planId)],
      ]);

      // No recovery or escrow event was recorded for the refused calls.
      const events = await asOwner((tx) =>
        tx
          .select({ id: keyRecoveryEvents.id })
          .from(keyRecoveryEvents)
          .where(eq(keyRecoveryEvents.userId, ownerId)),
      );
      expect(events).toEqual([]);
    });

    it('hands its trusted contact no key copy', async () => {
      actAs(contactId);

      expect(
        await encryption.getMyEncryptedDeks(ownerId, deleted.planId),
      ).toEqual([]);
      expect(
        await encryption.getMyEncryptedDeks(ownerId, live.planId),
      ).toHaveLength(1);
    });

    it('is not among the plans shared with its contact', async () => {
      actAs(contactId);

      expect((await sharedPlans.findAll()).map((plan) => plan.planId)).toEqual([
        live.planId,
      ]);
      await expectAllRefused(NotFoundException, [
        ['GET shared plan', () => sharedPlans.findOne(deleted.planId)],
        [
          'DELETE own access',
          () => accessInvitations.revokeOwnAccess(deleted.planId),
        ],
      ]);
    });

    it('cannot be joined or declined by an invited person, in the app', async () => {
      actAs(invitedId);

      expect(await sharedPlans.findAll()).toEqual([]);
      await expectAllRefused(NotFoundException, [
        ['GET shared plan', () => sharedPlans.findOne(deleted.planId)],
        ['POST accept', () => sharedPlans.acceptInvitation(deleted.planId)],
        ['POST decline', () => sharedPlans.declineInvitation(deleted.planId)],
      ]);

      const [pendingRow] = await asOwner((tx) =>
        tx
          .select()
          .from(trustedContacts)
          .where(eq(trustedContacts.id, deleted.pendingContactRowId)),
      );
      expect(pendingRow.accessStatus).toBe('pending');
    });

    it('answers not-found on every invitation link route', async () => {
      // The link's token is valid; the plan behind it is deleted.
      actAs(invitedId);

      await expectAllRefused(NotFoundException, [
        [
          'GET invitation',
          () => accessInvitations.getInvitationDetails(invitationToken),
        ],
        [
          'POST accept invitation',
          () => accessInvitations.acceptInvitation(invitationToken),
        ],
        [
          'POST decline invitation',
          () => accessInvitations.declineInvitation(invitationToken),
        ],
      ]);

      const [pendingRow] = await asOwner((tx) =>
        tx
          .select()
          .from(trustedContacts)
          .where(eq(trustedContacts.id, deleted.pendingContactRowId)),
      );
      expect(pendingRow.accessStatus).toBe('pending');
      expect(pendingRow.clerkUserId).toBeNull();
    });

    it('makes the invitation link work again once the plan is restored', async () => {
      actAs(ownerId);
      await plansService.restore(deleted.planId);
      await forgetSentEmails();

      await expect(
        accessInvitations.getInvitationDetails(invitationToken),
      ).resolves.toMatchObject({
        planId: deleted.planId,
        accessStatus: 'pending',
      });
    });

    it('is refused to a stranger exactly like a plan that does not exist', async () => {
      const strangerId = await seedUser('stranger');
      actAs(strangerId);

      await expectAllRefused(ForbiddenException, [
        ['plan guard', () => passPlanGuard(deleted.planId)],
      ]);
      await expectAllRefused(NotFoundException, [
        ['GET shared plan', () => sharedPlans.findOne(deleted.planId)],
        ['GET file', () => filesService.findOne(deleted.fileId)],
        [
          'GET contact',
          () =>
            trustedContactsService.findOne(
              deleted.acceptedContactRowId!,
              deleted.planId,
            ),
        ],
      ]);
      expect(
        await encryption.getMyEncryptedDeks(ownerId, deleted.planId),
      ).toEqual([]);
    });

    it('answers a stranger who tries to invite a contact the same for a deleted, a live and an unknown plan', async () => {
      const livePlanId = await seedPlan(ownerId, { forName: 'Pat' });
      const strangerId = await seedUser('stranger');
      actAs(strangerId);

      const invite = (planId: string) =>
        trustedContactsService
          .create(
            planId,
            createTrustedContactSchema.parse({
              email: 'new-contact@example.com',
              firstName: 'Alex',
              lastName: 'Rivera',
              accessLevel: 'full_view',
              accessTiming: 'immediate',
            }),
          )
          .then(
            () => 'answered',
            (error: unknown) =>
              error instanceof HttpException
                ? `${error.getStatus()} ${error.message}`
                : `threw ${error instanceof Error ? error.message : String(error)}`,
          );

      // Nothing in the answer tells the three apart, so a stranger can't
      // learn that a plan id exists, or that the plan was deleted.
      expect({
        deleted: await invite(deleted.planId),
        live: await invite(livePlanId),
        unknown: await invite(randomUUID()),
      }).toEqual({
        deleted: '404 Plan not found',
        live: '404 Plan not found',
        unknown: '404 Plan not found',
      });
      // No invitation was stored, and nobody was emailed.
      const invited = await asOwner((tx) =>
        tx
          .select({ id: trustedContacts.id })
          .from(trustedContacts)
          .where(eq(trustedContacts.email, 'new-contact@example.com')),
      );
      expect(invited).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // The limit on deleted plans
  // ---------------------------------------------------------------------------

  describe('the limit on deleted plans an account can still restore', () => {
    let ownerId: string;

    /** Give the owner this many plans deleted `agoMs` ago. */
    const seedDeletedPlans = async (howMany: number, agoMs = 60 * 1000) => {
      const planIds: string[] = [];
      for (let made = 0; made < howMany; made++) {
        const planId = await seedPlan(ownerId, { forName: 'Pat' });
        await setDeletedAgo(planId, agoMs);
        planIds.push(planId);
      }
      return planIds;
    };

    /** What a delete answered: 'deleted', or the refusal's status and body. */
    const outcomeOf = (attempt: Promise<unknown>) =>
      attempt.then(
        () => 'deleted' as const,
        (error: unknown) =>
          error instanceof HttpException
            ? { status: error.getStatus(), body: error.getResponse() }
            : { status: 0, body: String(error) },
      );

    const LIMIT_REFUSAL = {
      status: 409,
      body: {
        message:
          'You have 10 recently deleted plans, the most an account can have at one time. Each one is removed for good 30 days after it was deleted, and then you can delete another.',
        code: 'deleted_plans_limit_reached',
      },
    };

    beforeEach(async () => {
      ownerId = await seedUser('owner');
      actAs(ownerId);
    });

    it('lets the tenth plan be deleted and refuses the eleventh, leaving it live', async () => {
      await seedDeletedPlans(MAX_PLANS_IN_RECOVERY_WINDOW - 1);
      const tenth = await seedPlan(ownerId);
      const eleventh = await seedPlan(ownerId);

      expect(await outcomeOf(plansService.remove(tenth))).toBe('deleted');
      await forgetSentEmails();
      expect(await outcomeOf(plansService.remove(eleventh))).toEqual(
        LIMIT_REFUSAL,
      );

      expect((await planRow(eleventh))?.deletedAt).toBeNull();
      expect(await allEmailSends()).toEqual([]);
      expect(await plansService.findDeleted()).toHaveLength(
        MAX_PLANS_IN_RECOVERY_WINDOW,
      );
    });

    it('still answers a repeated delete at the limit, and not-found for a stranger’s plan', async () => {
      const [alreadyDeleted] = await seedDeletedPlans(
        MAX_PLANS_IN_RECOVERY_WINDOW,
      );
      const strangerId = await seedUser('stranger');
      const strangersPlan = await seedPlan(strangerId);

      await expect(plansService.remove(alreadyDeleted)).resolves.toMatchObject({
        id: alreadyDeleted,
      });
      // Not the limit's answer: that would say the plan exists.
      await expect(plansService.remove(strangersPlan)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      await expect(plansService.remove(randomUUID())).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('makes room when a deleted plan is restored', async () => {
      const [restorable] = await seedDeletedPlans(MAX_PLANS_IN_RECOVERY_WINDOW);
      const livePlan = await seedPlan(ownerId);
      expect(await outcomeOf(plansService.remove(livePlan))).toEqual(
        LIMIT_REFUSAL,
      );

      await plansService.restore(restorable);

      expect(await outcomeOf(plansService.remove(livePlan))).toBe('deleted');
    });

    it('does not count a plan whose recovery window has ended', async () => {
      await seedDeletedPlans(MAX_PLANS_IN_RECOVERY_WINDOW - 1);
      // Past its window, waiting for the purge job.
      await seedDeletedPlans(1, WINDOW_MS + 60 * 1000);
      const livePlan = await seedPlan(ownerId);

      expect(await outcomeOf(plansService.remove(livePlan))).toBe('deleted');
    });

    it('does not count another account’s deleted plans', async () => {
      await seedDeletedPlans(MAX_PLANS_IN_RECOVERY_WINDOW);
      const otherOwnerId = await seedUser('other_owner');
      const othersPlan = await seedPlan(otherOwnerId);

      actAs(otherOwnerId);

      expect(await outcomeOf(plansService.remove(othersPlan))).toBe('deleted');
    });

    it('lets only one of two deletes at the same moment take the last place', async () => {
      await seedDeletedPlans(MAX_PLANS_IN_RECOVERY_WINDOW - 1);
      const first = await seedPlan(ownerId);
      const second = await seedPlan(ownerId);

      const outcomes = await Promise.all([
        outcomeOf(plansService.remove(first)),
        outcomeOf(plansService.remove(second)),
      ]);

      expect(outcomes).toContain('deleted');
      expect(outcomes).toContainEqual(LIMIT_REFUSAL);
      const stillLive = [await planRow(first), await planRow(second)].filter(
        (plan) => plan?.deletedAt === null,
      );
      expect(stillLive).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // The plan limit
  // ---------------------------------------------------------------------------

  describe('the plan limit', () => {
    it('frees a slot when a plan is deleted', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);
      const first = await createFor('Linda');
      await expectPlanLimit(createFor('Frank'));

      await plansService.remove(first.id);

      const second = await createFor('Frank');
      expect(await livePlanIds()).toEqual([second.id]);
    });

    it('needs a free slot to restore', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);
      const first = await createFor('Linda');
      await plansService.remove(first.id);
      const second = await createFor('Frank');

      await expectPlanLimit(plansService.restore(first.id));
      expect((await planRow(first.id))?.deletedAt).toBeInstanceOf(Date);

      // Deleting the other plan makes room.
      await plansService.remove(second.id);
      await expect(plansService.restore(first.id)).resolves.toMatchObject({
        id: first.id,
        deletedAt: null,
      });
      await expectPlanLimit(plansService.restore(second.id));
    });

    it('does not count deleted plans, however many there are', async () => {
      const ownerId = await seedUser('owner', 'individual');
      actAs(ownerId);
      for (const name of ['Linda', 'Frank', 'Rosa', 'Omar', 'Mei']) {
        const plan = await createFor(name);
        await plansService.remove(plan.id);
      }

      expect(await plansService.findDeleted()).toHaveLength(5);
      expect(
        (await entitlements.getQuotaStatus('family_profiles')).current,
      ).toBe(0);
      // Individual allows three live plans.
      await createFor('Ana');
      await createFor('Ben');
      await createFor('Cam');
      await expectPlanLimit(createFor('Dee'));
    });

    it('lets only one of two restores at once take the last slot', async () => {
      const ownerId = await seedUser('owner', 'individual');
      actAs(ownerId);
      // Individual allows three plans: two live, so one slot for two
      // deleted plans.
      await createFor('Ana');
      await createFor('Ben');
      const third = await createFor('Cam');
      await plansService.remove(third.id);
      const fourth = await createFor('Dee');
      await plansService.remove(fourth.id);

      const outcomes = await Promise.allSettled([
        plansService.restore(third.id),
        plansService.restore(fourth.id),
      ]);

      const restored = outcomes.filter(
        (outcome) => outcome.status === 'fulfilled',
      );
      const refused = outcomes.filter(
        (outcome) => outcome.status === 'rejected',
      );
      expect(restored).toHaveLength(1);
      expect(refused).toHaveLength(1);
      await expectPlanLimit(Promise.reject(refused[0].reason));
      expect(await plansService.findAll()).toHaveLength(3);
      expect(await plansService.findDeleted()).toHaveLength(1);
    });

    it('lets only one of a restore and a create at once take the last slot', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);
      const first = await createFor('Linda');
      await plansService.remove(first.id);

      const outcomes = await Promise.allSettled([
        plansService.restore(first.id),
        createFor('Frank'),
      ]);

      expect(
        outcomes.filter((outcome) => outcome.status === 'fulfilled'),
      ).toHaveLength(1);
      expect(await plansService.findAll()).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // One self plan per account
  // ---------------------------------------------------------------------------

  describe('one self plan per account', () => {
    it('lets a user start a new own plan after deleting the old one', async () => {
      const ownerId = await seedUser('owner', 'individual');
      actAs(ownerId);
      const oldSelfPlan = await createPlan({ planType: 'self' });
      await expect(createPlan({ planType: 'self' })).rejects.toBeInstanceOf(
        ConflictException,
      );

      await plansService.remove(oldSelfPlan.id);

      const newSelfPlan = await createPlan({ planType: 'self' });
      expect(await livePlanIds()).toEqual([newSelfPlan.id]);
    });

    it('refuses to restore an own plan while another one is live', async () => {
      const ownerId = await seedUser('owner', 'individual');
      actAs(ownerId);
      const oldSelfPlan = await createPlan({ planType: 'self' });
      await plansService.remove(oldSelfPlan.id);
      const newSelfPlan = await createPlan({ planType: 'self' });

      await expect(plansService.restore(oldSelfPlan.id)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect((await planRow(oldSelfPlan.id))?.deletedAt).toBeInstanceOf(Date);

      // Once the new one is deleted, the old one can come back.
      await plansService.remove(newSelfPlan.id);
      await expect(plansService.restore(oldSelfPlan.id)).resolves.toMatchObject(
        { id: oldSelfPlan.id, deletedAt: null },
      );
      await expect(plansService.restore(newSelfPlan.id)).rejects.toBeInstanceOf(
        ConflictException,
      );
    });

    it('is enforced by the database for live plans only', async () => {
      const ownerId = await seedUser('owner', 'individual');
      const liveSelfPlan = await seedPlan(ownerId, { planType: 'self' });
      const deletedSelfPlan = await asOwner(async (tx) => {
        // Two deleted self plans next to a live one: allowed.
        const rows = await tx
          .insert(plans)
          .values([
            { userId: ownerId, planType: 'self', deletedAt: new Date() },
            { userId: ownerId, planType: 'self', deletedAt: new Date() },
          ])
          .returning({ id: plans.id });
        return rows[0].id;
      });

      // Bringing one back behind the service's back is not.
      await expect(
        asOwner((tx) =>
          tx
            .update(plans)
            .set({ deletedAt: null })
            .where(eq(plans.id, deletedSelfPlan)),
        ),
      ).rejects.toMatchObject({
        cause: { constraint: 'plans_one_self_per_user_uniq' },
      });
      expect((await planRow(liveSelfPlan))?.deletedAt).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------
  // Pooled items and storage
  // ---------------------------------------------------------------------------

  describe('pooled items and storage', () => {
    const usage = async () => ({
      entries: (await entitlements.getQuotaStatus('entries')).current,
      wishes: (await entitlements.getQuotaStatus('wishes')).current,
      messages: (await entitlements.getQuotaStatus('legacy_messages')).current,
      storageMb: (await entitlements.getQuotaStatus('storage_mb')).current,
    });

    /** Give an entry a completed file of `megabytes` MB. */
    const addFile = (entryId: string, megabytes: number) =>
      asOwner((tx) =>
        tx.insert(files).values({
          entryId,
          filename: `big-${megabytes}.pdf`,
          mimeType: 'application/pdf',
          sizeBytes: megabytes * 1024 * 1024,
          storageType: 'r2',
          storageKey: `entries/${entryId}/big-${megabytes}.pdf`,
          uploadStatus: 'complete',
        }),
      );

    it('stops counting a deleted plan’s items and files, and counts them again after a restore', async () => {
      const ownerId = await seedUser('owner', 'individual');
      const keptPlan = await fillPlan(await seedPlan(ownerId), ownerId);
      const otherPlan = await fillPlan(await seedPlan(ownerId), ownerId);
      await addFile(keptPlan.entryId, 10);
      await addFile(otherPlan.entryId, 40);
      actAs(ownerId);
      expect(await usage()).toEqual({
        entries: 2,
        wishes: 2,
        messages: 2,
        storageMb: 51,
      });

      await plansService.remove(otherPlan.planId);
      expect(await usage()).toEqual({
        entries: 1,
        wishes: 1,
        messages: 1,
        storageMb: 11,
      });

      await plansService.restore(otherPlan.planId);
      expect(await usage()).toEqual({
        entries: 2,
        wishes: 2,
        messages: 2,
        storageMb: 51,
      });
    });

    it('gives a free account its item allowance back when its plan is deleted', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);
      const first = await createFor('Linda');
      const fiveEntries = Array.from({ length: 5 }, (_, index) => ({
        planId: first.id,
        taskKey: 'contacts.primary',
        title: `Entry ${index}`,
      }));
      await asOwner((tx) => tx.insert(entries).values(fiveEntries));
      // Free allows five entries: the account is full.
      expect((await entitlements.canUseQuota('entries')).allowed).toBe(false);

      await plansService.remove(first.id);
      const second = await createFor('Frank');

      expect((await entitlements.canUseQuota('entries')).allowed).toBe(true);
      expect(await entitlements.getQuotaStatus('entries', second.id)).toEqual({
        limit: 5,
        current: 0,
        remaining: 5,
        unlimited: false,
      });
    });

    it('restores a plan without checking item or storage limits', async () => {
      const ownerId = await seedUser('owner', 'individual');
      const keptPlan = await fillPlan(await seedPlan(ownerId), ownerId);
      const otherPlan = await fillPlan(await seedPlan(ownerId), ownerId);
      actAs(ownerId);
      // While the other plan is deleted, the kept plan fills the 10 GB of
      // storage on its own.
      await plansService.remove(otherPlan.planId);
      for (const megabytes of [2000, 2001, 2002, 2003, 2004, 2005]) {
        await addFile(keptPlan.entryId, megabytes);
      }
      await addFile(otherPlan.entryId, 2006);
      expect((await entitlements.canUseQuota('storage_mb')).allowed).toBe(
        false,
      );

      await expect(
        plansService.restore(otherPlan.planId),
      ).resolves.toMatchObject({ id: otherPlan.planId, deletedAt: null });

      // Everything came back; the account is over its limit until the user
      // removes something.
      const storageQuota = await entitlements.getQuotaStatus('storage_mb');
      expect(storageQuota.limit).toBe(10 * 1024);
      // Seven files of about 2 GB each, plus the eight small ones.
      expect(storageQuota.current).toBe(
        2000 + 2001 + 2002 + 2003 + 2004 + 2005 + 2006 + 1,
      );
      expect((await entitlements.canUseQuota('storage_mb')).allowed).toBe(
        false,
      );
    });

    it('reports no trusted contacts to an old app whose plan is deleted', async () => {
      // GET /entitlements has no plan in the request: it reports the plan
      // GET /plans/me is pinned to, never a newer one.
      const ownerId = await seedUser('owner', 'individual');
      const oldest = await fillPlan(
        await seedPlan(ownerId, { ageDays: 2 }),
        ownerId,
      );
      await fillPlan(await seedPlan(ownerId, { ageDays: 1 }), ownerId);
      actAs(ownerId);
      expect(
        (await entitlements.getQuotaStatus('trusted_contacts')).current,
      ).toBe(1);

      await plansService.remove(oldest.planId);

      expect(
        (await entitlements.getQuotaStatus('trusted_contacts')).current,
      ).toBe(0);
    });
  });

  // ---------------------------------------------------------------------------
  // GET /plans/me
  // ---------------------------------------------------------------------------

  describe('GET /plans/me', () => {
    const countPlansOf = async (userId: string) => {
      const rows = await asOwner((tx) =>
        tx.select({ id: plans.id }).from(plans).where(eq(plans.userId, userId)),
      );
      return rows.length;
    };

    it('creates a plan for a user with none, as before', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);

      const plan = await plansService.getOrCreate();

      expect(plan.planType).toBe('self');
      expect(plan.deletedAt).toBeNull();
      expect(plan.isOriginalPlan).toBe(true);
      expect((await plansService.getOrCreate()).id).toBe(plan.id);
      expect(await countPlansOf(ownerId)).toBe(1);
    });

    it('answers the oldest plan while it is live, whatever else is deleted', async () => {
      const ownerId = await seedUser('owner');
      const oldest = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);

      await plansService.remove(newer);

      const plan = await plansService.getOrCreate();
      expect(plan.id).toBe(oldest);
      expect(plan.isOriginalPlan).toBe(true);
    });

    it('answers "update the app" while the oldest plan is deleted, never a newer plan', async () => {
      const ownerId = await seedUser('owner');
      const oldest = await seedPlan(ownerId, { ageDays: 3 });
      await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);

      await plansService.remove(oldest);

      await expectAppUpdateRequired(plansService.getOrCreate());
      expect(await countPlansOf(ownerId)).toBe(2);
    });

    it('does not create a plan while the user’s only plan is deleted', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);
      const onlyPlan = await plansService.getOrCreate();

      await plansService.remove(onlyPlan.id);

      await expectAppUpdateRequired(plansService.getOrCreate());
      expect(await countPlansOf(ownerId)).toBe(1);
      expect(await livePlanIds()).toEqual([]);
    });

    it('answers the plan again once it is restored', async () => {
      const ownerId = await seedUser('owner');
      const oldest = await seedPlan(ownerId, { ageDays: 3 });
      await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);
      await plansService.remove(oldest);

      await plansService.restore(oldest);

      expect((await plansService.getOrCreate()).id).toBe(oldest);
    });

    it('answers "update the app" for good once the oldest plan was purged', async () => {
      const ownerId = await seedUser('owner');
      const oldest = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      await deleteAndExpire(ownerId, oldest);

      await purge.purgeDuePlans();

      expect(await planRow(oldest)).toBeUndefined();
      expect(await retiredAtOf(ownerId)).toBeInstanceOf(Date);
      actAs(ownerId);
      // The newer plan is now the oldest one left. It is still not handed
      // to an app that holds the purged plan's key.
      expect(await livePlanIds()).toEqual([newer]);
      await expectAppUpdateRequired(plansService.getOrCreate());
      await createFor('Frank');
      await expectAppUpdateRequired(plansService.getOrCreate());
    });

    it('does not create a plan after the user’s only plan was purged', async () => {
      const ownerId = await seedUser('owner', 'free');
      actAs(ownerId);
      const onlyPlan = await plansService.getOrCreate();
      await deleteAndExpire(ownerId, onlyPlan.id);

      await purge.purgeDuePlans();

      actAs(ownerId);
      expect(await countPlansOf(ownerId)).toBe(0);
      await expectAppUpdateRequired(plansService.getOrCreate());
      expect(await countPlansOf(ownerId)).toBe(0);
    });

    it('keeps working when a plan that is not the oldest was purged', async () => {
      const ownerId = await seedUser('owner');
      const oldest = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      await deleteAndExpire(ownerId, newer);

      await purge.purgeDuePlans();

      expect(await planRow(newer)).toBeUndefined();
      expect(await retiredAtOf(ownerId)).toBeNull();
      actAs(ownerId);
      expect((await plansService.getOrCreate()).id).toBe(oldest);
    });
  });

  // ---------------------------------------------------------------------------
  // isOriginalPlan
  // ---------------------------------------------------------------------------

  describe('isOriginalPlan', () => {
    /** Which plans have the flag, by route. */
    const originalFlags = async () => ({
      live: Object.fromEntries(
        (await plansService.findAll()).map((plan) => [
          plan.id,
          plan.isOriginalPlan,
        ]),
      ),
      deleted: Object.fromEntries(
        (await plansService.findDeleted()).map((plan) => [
          plan.id,
          plan.isOriginalPlan,
        ]),
      ),
    });

    it('is true for the oldest plan only, on an account that never deleted one', async () => {
      const ownerId = await seedUser('owner');
      const original = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);

      expect(await originalFlags()).toEqual({
        live: { [original]: true, [newer]: false },
        deleted: {},
      });
      expect(
        (await plansService.update(original, { nickname: 'First' }))
          .isOriginalPlan,
      ).toBe(true);
      expect(
        (await plansService.update(newer, { nickname: 'Second' }))
          .isOriginalPlan,
      ).toBe(false);
      expect((await plansService.getOrCreate()).isOriginalPlan).toBe(true);
    });

    it('stays on the original plan while it is deleted: no live plan has it', async () => {
      const ownerId = await seedUser('owner');
      const original = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);

      const deleted = await plansService.remove(original);

      expect(deleted.isOriginalPlan).toBe(true);
      expect(await originalFlags()).toEqual({
        live: { [newer]: false },
        deleted: { [original]: true },
      });
      // A plan created meanwhile doesn't get it either.
      const created = await createFor('Frank');
      expect(created.isOriginalPlan).toBe(false);
      expect(
        (await plansService.update(newer, { nickname: 'Second' }))
          .isOriginalPlan,
      ).toBe(false);
    });

    it('is true again on the original plan after a restore', async () => {
      const ownerId = await seedUser('owner');
      const original = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);
      await plansService.remove(original);

      const restored = await plansService.restore(original);

      expect(restored.isOriginalPlan).toBe(true);
      expect(await originalFlags()).toEqual({
        live: { [original]: true, [newer]: false },
        deleted: {},
      });
    });

    it('is never true again once the original plan was purged', async () => {
      const ownerId = await seedUser('owner');
      const original = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      await deleteAndExpire(ownerId, original);
      await purge.purgeDuePlans();
      actAs(ownerId);

      // The newer plan is the oldest one left, and still isn't the original.
      expect(await originalFlags()).toEqual({
        live: { [newer]: false },
        deleted: {},
      });
      const created = await createFor('Frank');
      expect(created.isOriginalPlan).toBe(false);
      expect(
        (await plansService.update(newer, { nickname: 'Second' }))
          .isOriginalPlan,
      ).toBe(false);
      const deletedLater = await plansService.remove(newer);
      expect(deletedLater.isOriginalPlan).toBe(false);
      expect((await plansService.restore(newer)).isOriginalPlan).toBe(false);
    });

    it('is true for a first plan made by an app that creates plans itself', async () => {
      // App 1.5.0 creates the first plan with POST /plans, not GET /plans/me.
      const ownerId = await seedUser('owner');
      actAs(ownerId);

      const first = await createFor('Linda');
      const second = await createPlan({ planType: 'self' });

      expect(first.isOriginalPlan).toBe(true);
      expect(second.isOriginalPlan).toBe(false);
      // findAll lists the user's own plan first; the flag follows age.
      expect(await originalFlags()).toEqual({
        live: { [first.id]: true, [second.id]: false },
        deleted: {},
      });
    });

    it('is false for a deleted plan that is not the original', async () => {
      const ownerId = await seedUser('owner');
      const original = await seedPlan(ownerId, { ageDays: 3 });
      const newer = await seedPlan(ownerId, { ageDays: 2 });
      actAs(ownerId);

      const deleted = await plansService.remove(newer);

      expect(deleted.isOriginalPlan).toBe(false);
      expect(await originalFlags()).toEqual({
        live: { [original]: true },
        deleted: { [newer]: false },
      });
    });

    it('is the caller’s own: another account’s plans never change it', async () => {
      const ownerId = await seedUser('owner');
      const otherOwnerId = await seedUser('other_owner');
      await seedPlan(otherOwnerId, { ageDays: 9 });
      const original = await seedPlan(ownerId, { ageDays: 3 });
      actAs(ownerId);

      expect(await originalFlags()).toEqual({
        live: { [original]: true },
        deleted: {},
      });
    });

    it('is not shown to a trusted contact', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      await fillPlan(planId, ownerId, { contactId });
      actAs(contactId);

      const [listed] = await sharedPlans.findAll();
      const shared = await sharedPlans.findOne(planId);

      expect(listed.planId).toBe(planId);
      expect(listed).not.toHaveProperty('isOriginalPlan');
      expect(shared).not.toHaveProperty('isOriginalPlan');
    });
  });

  // ---------------------------------------------------------------------------
  // Emails
  // ---------------------------------------------------------------------------

  describe('emails', () => {
    let ownerId: string;
    let planId: string;
    let otherPlanId: string;

    /**
     * A plan for "Linda", called "Mom" by its owner, with a contact in every
     * state, and a second plan of the same owner with a contact of its own.
     *
     * Only Dana and Alex should hear about the first plan.
     */
    beforeEach(async () => {
      ownerId = await seedUser('owner', 'individual', {
        firstName: 'Sam',
        lastName: 'Rivers',
      });
      planId = await seedPlan(ownerId, {
        forName: 'Linda',
        forLastName: 'Rivers',
        forCalledName: 'Mom',
      });
      otherPlanId = await seedPlan(ownerId, { forName: 'Pat' });

      /**
       * A trusted contact row. Contacts who accepted have an account, as the
       * accept step requires one.
       */
      const contact = async (
        firstName: string,
        accessStatus: string,
        {
          accessTiming = 'immediate',
          onPlanId = planId,
          hasAccount = accessStatus === 'accepted',
        } = {},
      ) => ({
        planId: onPlanId,
        email: `${firstName.toLowerCase()}@example.com`,
        firstName,
        lastName: 'Lopez',
        accessLevel: 'full_view',
        accessTiming,
        accessStatus,
        clerkUserId: hasAccount
          ? await seedUser(firstName.toLowerCase())
          : null,
      });
      const contacts = [
        await contact('Dana', 'accepted'),
        await contact('Alex', 'accepted', { accessTiming: 'upon_passing' }),
        // Accepted, then deleted their account (below).
        await contact('Lee', 'accepted'),
        await contact('Pat', 'pending'),
        await contact('Robin', 'revoked_by_owner', { hasAccount: true }),
        await contact('Kit', 'revoked_by_contact', { hasAccount: true }),
        await contact('Jo', 'declined'),
        // Accepted, on the owner's other plan.
        await contact('Morgan', 'accepted', { onPlanId: otherPlanId }),
      ];
      await asOwner(async (tx) => {
        await tx
          .insert(userPreferences)
          .values({ userId: ownerId, timezone: 'America/Denver' });
        await tx.insert(trustedContacts).values(contacts);
        // Deleting the account leaves the contact row 'accepted' with no
        // user on it.
        const leeUserId = contacts[2].clerkUserId;
        if (leeUserId) {
          await tx.delete(users).where(eq(users.id, leeUserId));
        }
      });
      actAs(ownerId);
    });

    const contactRecipients = (send: jest.Mock) =>
      send.mock.calls
        .map(([data]: [{ to: string }]) => data.to)
        .sort((left, right) => left.localeCompare(right));

    it('seeds a contact whose account was deleted as accepted with no user', async () => {
      const [lee] = await asOwner((tx) =>
        tx
          .select({
            accessStatus: trustedContacts.accessStatus,
            clerkUserId: trustedContacts.clerkUserId,
          })
          .from(trustedContacts)
          .where(eq(trustedContacts.email, 'lee@example.com')),
      );

      expect(lee).toEqual({ accessStatus: 'accepted', clerkUserId: null });
    });

    it('tells the owner once, with the date the plan can be restored until', async () => {
      const deleted = await plansService.remove(planId);
      await plansService.whenNoticesSent();

      expect(email.sendPlanDeletedToOwner.mock.calls).toEqual([
        [
          {
            to: `${ownerId}@example.com`,
            firstName: 'Sam',
            restoreUntil: deleted.purgeAt,
            timeZone: 'America/Denver',
            planSubjectName: 'Mom',
          },
        ],
      ]);
    });

    it('tells each accepted contact of that plan who has an account, and nobody else', async () => {
      await plansService.remove(planId);
      await plansService.whenNoticesSent();

      // Not Lee (account deleted), Pat (pending), Robin and Kit (revoked),
      // Jo (declined) or Morgan (the owner's other plan).
      expect(contactRecipients(email.sendPlanDeletedToContact)).toEqual([
        'alex@example.com',
        'dana@example.com',
      ]);
      expect(email.sendPlanDeletedToContact).toHaveBeenCalledWith({
        to: 'dana@example.com',
        contactFirstName: 'Dana',
        ownerName: 'Sam Rivers',
        accessTiming: 'immediate',
        subjectFirstName: 'Linda',
      });
      expect(email.sendPlanDeletedToContact).toHaveBeenCalledWith({
        to: 'alex@example.com',
        contactFirstName: 'Alex',
        ownerName: 'Sam Rivers',
        accessTiming: 'upon_passing',
        subjectFirstName: 'Linda',
      });
      expect(email.sendPlanRestoredToContact).not.toHaveBeenCalled();
    });

    it('tells only the other plan’s contact when the other plan is deleted', async () => {
      await plansService.remove(otherPlanId);
      await plansService.whenNoticesSent();

      expect(contactRecipients(email.sendPlanDeletedToContact)).toEqual([
        'morgan@example.com',
      ]);
    });

    it('never gives a contact the owner’s private name for the person', async () => {
      await plansService.remove(planId);
      await plansService.restore(planId);
      await plansService.whenNoticesSent();

      const toContacts = JSON.stringify([
        ...email.sendPlanDeletedToContact.mock.calls,
        ...email.sendPlanRestoredToContact.mock.calls,
      ]);
      expect(toContacts).toContain('Linda');
      expect(toContacts).not.toContain('Mom');
    });

    it('sends one round of emails however often the delete is repeated', async () => {
      await plansService.remove(planId);
      await plansService.remove(planId);
      await plansService.remove(planId);
      await plansService.whenNoticesSent();

      expect(email.sendPlanDeletedToOwner).toHaveBeenCalledTimes(1);
      expect(email.sendPlanDeletedToContact).toHaveBeenCalledTimes(2);
    });

    it('sends one round of emails for two deletes at the same moment', async () => {
      const [first, second] = await Promise.all([
        plansService.remove(planId),
        plansService.remove(planId),
      ]);
      await plansService.whenNoticesSent();

      expect(second).toEqual(first);
      expect(email.sendPlanDeletedToOwner).toHaveBeenCalledTimes(1);
      expect(email.sendPlanDeletedToContact).toHaveBeenCalledTimes(2);
    });

    it('tells each accepted contact when the plan is restored, not the owner', async () => {
      await plansService.remove(planId);
      await forgetSentEmails();

      await plansService.restore(planId);
      // A second restore finds the plan live: no emails.
      await plansService.restore(planId);
      await plansService.whenNoticesSent();

      expect(contactRecipients(email.sendPlanRestoredToContact)).toEqual([
        'alex@example.com',
        'dana@example.com',
      ]);
      expect(email.sendPlanRestoredToContact).toHaveBeenCalledWith({
        to: 'dana@example.com',
        contactFirstName: 'Dana',
        ownerName: 'Sam Rivers',
        accessTiming: 'immediate',
        subjectFirstName: 'Linda',
      });
      expect(email.sendPlanDeletedToOwner).not.toHaveBeenCalled();
      expect(email.sendPlanDeletedToContact).not.toHaveBeenCalled();
    });

    it('names no subject for the owner’s own plan', async () => {
      const selfPlanId = await seedPlan(ownerId, { planType: 'self' });
      const contactUserId = await seedUser('riley');
      await asOwner((tx) =>
        tx.insert(trustedContacts).values({
          planId: selfPlanId,
          email: 'riley@example.com',
          firstName: 'Riley',
          lastName: 'Lopez',
          accessLevel: 'full_view',
          accessTiming: 'immediate',
          accessStatus: 'accepted',
          clerkUserId: contactUserId,
        }),
      );

      await plansService.remove(selfPlanId);
      await plansService.whenNoticesSent();

      expect(email.sendPlanDeletedToOwner.mock.calls[0][0]).toMatchObject({
        planSubjectName: undefined,
      });
      expect(email.sendPlanDeletedToContact.mock.calls[0][0]).toMatchObject({
        ownerName: 'Sam Rivers',
        subjectFirstName: undefined,
      });
    });

    it('leaves the owner’s name out when their account has none', async () => {
      await asOwner((tx) =>
        tx
          .update(users)
          .set({ firstName: null, lastName: null })
          .where(eq(users.id, ownerId)),
      );

      await plansService.remove(planId);
      await plansService.restore(planId);
      await plansService.whenNoticesSent();

      // No stand-in name: the email says "the plan's owner".
      for (const send of [
        email.sendPlanDeletedToContact,
        email.sendPlanRestoredToContact,
      ]) {
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[0][0]).toMatchObject({ ownerName: undefined });
      }
    });

    it('still deletes the plan when an email fails, and sends the rest', async () => {
      email.sendPlanDeletedToOwner.mockRejectedValue(
        new Error('email is down'),
      );
      email.sendPlanDeletedToContact.mockRejectedValueOnce(
        new Error('email is down'),
      );

      const deleted = await plansService.remove(planId);
      await plansService.whenNoticesSent();

      expect(deleted.id).toBe(planId);
      expect((await planRow(planId))?.deletedAt).toBeInstanceOf(Date);
      expect(email.sendPlanDeletedToContact).toHaveBeenCalledTimes(2);
    });

    it('still restores the plan when an email fails', async () => {
      await plansService.remove(planId);
      email.sendPlanRestoredToContact.mockRejectedValue(
        new Error('email is down'),
      );

      const restored = await plansService.restore(planId);
      await plansService.whenNoticesSent();

      expect(restored.deletedAt).toBeNull();
      expect((await planRow(planId))?.deletedAt).toBeNull();
      expect(email.sendPlanRestoredToContact).toHaveBeenCalledTimes(2);
    });

    it('answers a delete while its emails are still going out', async () => {
      let finishOwnerEmail: () => void = () => undefined;
      email.sendPlanDeletedToOwner.mockReturnValue(
        new Promise<void>((resolve) => {
          finishOwnerEmail = resolve;
        }),
      );

      // The delete answers with the first email not yet accepted.
      const deleted = await plansService.remove(planId);

      expect(deleted.id).toBe(planId);
      expect((await planRow(planId))?.deletedAt).toBeInstanceOf(Date);
      expect(email.sendPlanDeletedToContact).not.toHaveBeenCalled();

      finishOwnerEmail();
      await plansService.whenNoticesSent();
      expect(email.sendPlanDeletedToContact).toHaveBeenCalledTimes(2);
    });

    it('sends nothing when the delete is refused', async () => {
      const strangerId = await seedUser('stranger');
      actAs(strangerId);

      await expect(plansService.remove(planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(await allEmailSends()).toEqual([]);
    });

    it('sends nothing when the plan is removed for good', async () => {
      await deleteAndExpire(ownerId, planId);
      await forgetSentEmails();

      await purge.purgeDuePlans();

      expect(await planRow(planId)).toBeUndefined();
      expect(await allEmailSends()).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // The purge job
  // ---------------------------------------------------------------------------

  describe('the job that deletes files after their hold', () => {
    it('leaves the files of a plan that can still be restored', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId, {
        contactId,
      });
      actAs(ownerId);
      await plansService.remove(contents.planId);

      // The hold on deleted files is shorter than the plan's window. Run the
      // job as of the window's last minute.
      await filesPurge.purge(new Date(Date.now() + WINDOW_MS - 60 * 1000));

      expect(storage.deleteCalls).toEqual([]);
      await plansService.restore(contents.planId);
      expect(await census(contents)).toEqual(FULL_PLAN);
      await expect(
        filesService.getDownloadUrl(contents.fileIds[0]),
      ).resolves.toMatchObject({ expiresIn: 3600 });
    });

    it('removes the files of every plan when the account is deleted, deleted plans included', async () => {
      const ownerId = await seedUser('owner');
      const livePlan = await fillPlan(await seedPlan(ownerId), ownerId);
      const deletedPlan = await fillPlan(await seedPlan(ownerId), ownerId);
      actAs(ownerId);
      await plansService.remove(deletedPlan.planId);

      await usersService.deleteUser(ownerId);

      const fileIds = [...livePlan.fileIds, ...deletedPlan.fileIds];
      const rows = await asOwner((tx) =>
        tx
          .select({ filename: files.filename, deletedAt: files.deletedAt })
          .from(files)
          .where(inArray(files.id, fileIds)),
      );
      expect(rows).toEqual(
        fileIds.map(() => ({
          filename: '',
          deletedAt: expect.any(Date) as Date,
        })),
      );

      await filesPurge.purge(new Date(Date.now() + WINDOW_MS));
      expect(await census(livePlan)).toEqual(NOTHING_LEFT);
      expect(await census(deletedPlan)).toEqual(NOTHING_LEFT);
    });
  });

  // ---------------------------------------------------------------------------

  describe('the purge job', () => {
    it('removes a plan past its window: every row and every stored object', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      const contents = await fillPlan(planId, ownerId, { contactId });
      await deleteAndExpire(ownerId, planId);
      expect(await census(contents)).toEqual(FULL_PLAN);

      const counts = await purge.purgeDuePlans();

      expect(counts).toEqual({ purged: 1, skipped: 0, failed: 0 });
      expect(await census(contents)).toEqual(NOTHING_LEFT);
      expect([...storage.deleteCalls].sort()).toEqual(
        [...contents.storageKeys].sort(),
      );
    });

    it('removes files that were deleted before the plan was, too', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      // One file deleted on its own, and all files of a deleted wish.
      actAs(ownerId);
      await filesService.remove(contents.fileIds[0]);
      const [wish] = await asOwner((tx) =>
        tx
          .select({ id: wishes.id })
          .from(wishes)
          .where(eq(wishes.planId, contents.planId)),
      );
      await wishesService.remove(wish.id, contents.planId);
      await deleteAndExpire(ownerId, contents.planId);

      await expect(purge.purgePlan(contents.planId)).resolves.toBe('purged');

      // The wish's file no longer leads to the plan. It is the file job's.
      const wishKey = `wishes/${wish.id}/wish.pdf`;
      expect([...storage.objects]).toEqual([wishKey]);
      await filesPurge.purge(new Date(Date.now() + WINDOW_MS));
      expect(await census(contents)).toEqual(NOTHING_LEFT);
    });

    it('removes nothing else: live plans, plans still in their window, other accounts', async () => {
      const ownerId = await seedUser('owner', 'lifetime');
      const otherOwnerId = await seedUser('other_owner');
      const contactId = await seedUser('contact');
      const expired = await fillPlan(
        await seedPlan(ownerId, { ageDays: 4 }),
        ownerId,
        { contactId },
      );
      const livePlan = await fillPlan(
        await seedPlan(ownerId, { ageDays: 3 }),
        ownerId,
        { contactId },
      );
      const inWindow = await fillPlan(
        await seedPlan(ownerId, { ageDays: 2 }),
        ownerId,
        { contactId },
      );
      const othersPlan = await fillPlan(
        await seedPlan(otherOwnerId),
        otherOwnerId,
        {
          contactId,
        },
      );
      const othersDeleted = await fillPlan(
        await seedPlan(otherOwnerId),
        otherOwnerId,
        { contactId },
      );
      await deleteAndExpire(ownerId, expired.planId);
      actAs(ownerId);
      await plansService.remove(inWindow.planId);
      await setDeletedAgo(inWindow.planId, WINDOW_MS - 60 * 1000);
      actAs(otherOwnerId);
      await plansService.remove(othersDeleted.planId);

      const counts = await purge.purgeDuePlans();

      expect(counts).toEqual({ purged: 1, skipped: 0, failed: 0 });
      expect(await census(expired)).toEqual(NOTHING_LEFT);
      for (const untouched of [livePlan, inWindow, othersPlan, othersDeleted]) {
        expect(await census(untouched)).toEqual(FULL_PLAN);
      }
      // The people are still there; only the plan and what hung off it went.
      const remainingUsers = await asOwner((tx) =>
        tx
          .select({ id: users.id })
          .from(users)
          .where(inArray(users.id, [ownerId, otherOwnerId, contactId])),
      );
      expect(remainingUsers).toHaveLength(3);
      // The plan in its window can still be restored.
      actAs(ownerId);
      await expect(
        plansService.restore(inWindow.planId),
      ).resolves.toMatchObject({ deletedAt: null });
    });

    it('never touches a live plan or one inside its window, even when asked by id', async () => {
      const ownerId = await seedUser('owner');
      const livePlan = await fillPlan(await seedPlan(ownerId), ownerId);
      const inWindow = await fillPlan(await seedPlan(ownerId), ownerId);
      actAs(ownerId);
      await plansService.remove(inWindow.planId);
      const withoutContact = { ...FULL_PLAN, trustedContacts: 1, keyCopies: 2 };

      await expect(purge.purgePlan(livePlan.planId)).resolves.toBe('skipped');
      await expect(purge.purgePlan(inWindow.planId)).resolves.toBe('skipped');

      expect(await census(livePlan)).toEqual(withoutContact);
      expect(await census(inWindow)).toEqual(withoutContact);
      expect(storage.deleteCalls).toEqual([]);
    });

    it('records that the plan’s escrow key copy went with it', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      await fillPlan(planId, ownerId);
      await deleteAndExpire(ownerId, planId);

      await purge.purgeDuePlans();

      const events = await asOwner((tx) =>
        tx
          .select({
            eventType: keyRecoveryEvents.eventType,
            details: keyRecoveryEvents.details,
          })
          .from(keyRecoveryEvents)
          .where(eq(keyRecoveryEvents.userId, ownerId)),
      );
      expect(events).toEqual([
        {
          eventType: 'escrow_revoked',
          details: { planId, reason: 'plan_purged' },
        },
      ]);
    });

    it('records no escrow event for a plan that had no escrow copy', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      await deleteAndExpire(ownerId, planId);

      await purge.purgeDuePlans();

      expect(await planRow(planId)).toBeUndefined();
      const events = await asOwner((tx) =>
        tx
          .select({ id: keyRecoveryEvents.id })
          .from(keyRecoveryEvents)
          .where(eq(keyRecoveryEvents.userId, ownerId)),
      );
      expect(events).toEqual([]);
    });

    it('leaves the whole plan for the next run when storage fails, and purges the others', async () => {
      const ownerId = await seedUser('owner');
      const otherOwnerId = await seedUser('other_owner');
      const contactId = await seedUser('contact');
      const stuck = await fillPlan(await seedPlan(ownerId), ownerId, {
        contactId,
      });
      const fine = await fillPlan(await seedPlan(otherOwnerId), otherOwnerId, {
        contactId,
      });
      await deleteAndExpire(ownerId, stuck.planId);
      await deleteAndExpire(otherOwnerId, fine.planId);
      // The stuck plan was deleted first, so the job reaches it first.
      await setDeletedAgo(stuck.planId, WINDOW_MS + DAY_MS);
      storage.failingKeys.add(stuck.storageKeys[1]);

      const counts = await purge.purgeDuePlans();

      expect(counts).toEqual({ purged: 1, skipped: 0, failed: 1 });
      expect(await census(fine)).toEqual(NOTHING_LEFT);
      // Every row of the stuck plan is still there. The objects that could
      // be deleted are gone, which the next run doesn't mind.
      expect(await census(stuck)).toEqual({ ...FULL_PLAN, storedObjects: 1 });
      expect(await retiredAtOf(ownerId)).toBeNull();
      const events = await asOwner((tx) =>
        tx
          .select({ id: keyRecoveryEvents.id })
          .from(keyRecoveryEvents)
          .where(eq(keyRecoveryEvents.userId, ownerId)),
      );
      expect(events).toEqual([]);

      // It is still past its window: not restorable, not listed.
      actAs(ownerId);
      await expect(plansService.restore(stuck.planId)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(await deletedPlanIds()).toEqual([]);

      // Storage is back: the next run finishes the job.
      storage.failingKeys.clear();
      expect(await purge.purgeDuePlans()).toEqual({
        purged: 1,
        skipped: 0,
        failed: 0,
      });
      expect(await census(stuck)).toEqual(NOTHING_LEFT);
      expect(await retiredAtOf(ownerId)).toBeInstanceOf(Date);
    });

    it('does not throw from the scheduled run when a plan fails', async () => {
      const ownerId = await seedUser('owner');
      const stuck = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, stuck.planId);
      storage.failingKeys.add(stuck.storageKeys[0]);

      await expect(purge.purgeExpiredPlans()).resolves.toBeUndefined();

      expect((await census(stuck)).plans).toBe(1);
    });

    it('holds no transaction open while it waits on storage', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);
      // Asked from the owner connection during every storage call: how many
      // of the app's connections are inside a transaction right now?
      const openTransactionsDuringStorage: number[] = [];
      storage.duringDelete = async () => {
        const result = await owner.execute<{ open: number }>(
          sql`SELECT count(*)::int AS open
              FROM pg_stat_activity
              WHERE datname = current_database()
                AND usename = ${APP_ROLE}
                AND xact_start IS NOT NULL`,
        );
        openTransactionsDuringStorage.push(result.rows[0].open);
      };

      await expect(purge.purgePlan(contents.planId)).resolves.toBe('purged');

      expect(openTransactionsDuringStorage).toEqual(
        contents.storageKeys.map(() => 0),
      );
      expect(await census(contents)).toEqual(NOTHING_LEFT);
    });

    it('does nothing from the scheduled run when the purge is turned off', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);
      const switchedOff = new PlanPurgeService(
        appDb,
        storage as unknown as R2Service,
        fakeConfig(appRoleUrl(DB_URL!), { PLAN_PURGE_ENABLED: false }),
      );

      await expect(switchedOff.purgeExpiredPlans()).resolves.toBeUndefined();

      expect(storage.deleteCalls).toEqual([]);
      expect(await census(contents)).toEqual({
        ...FULL_PLAN,
        trustedContacts: 1,
        keyCopies: 2,
      });

      // Turned on again, the same plan goes.
      await purge.purgeExpiredPlans();
      expect(await census(contents)).toEqual(NOTHING_LEFT);
    });

    it('purges each plan once when two runs overlap', async () => {
      const ownerId = await seedUser('owner');
      const otherOwnerId = await seedUser('other_owner');
      const first = await fillPlan(await seedPlan(ownerId), ownerId);
      const second = await fillPlan(await seedPlan(otherOwnerId), otherOwnerId);
      await deleteAndExpire(ownerId, first.planId);
      await deleteAndExpire(otherOwnerId, second.planId);
      // Slow storage keeps each run on a plan long enough for the other run
      // to reach the same plan.
      storage.deleteDelayMs = 150;

      const [runA, runB] = await Promise.all([
        purge.purgeDuePlans(),
        purge.purgeDuePlans(),
      ]);

      // Each plan's row is removed by exactly one run.
      expect(runA.purged + runB.purged).toBe(2);
      expect(runA.failed + runB.failed).toBe(0);
      // Each run skips the plan the other one holds or already removed.
      expect(runA.skipped + runB.skipped).toBeLessThanOrEqual(2);
      expect(await census(first)).toEqual(NOTHING_LEFT);
      expect(await census(second)).toEqual(NOTHING_LEFT);
      // Both runs may delete the same objects (no lock is held while storage
      // is called, and a repeated delete is harmless). Every object was
      // deleted, none that isn't theirs, and there is one escrow event per
      // plan.
      expect([...new Set(storage.deleteCalls)].sort()).toEqual(
        [...first.storageKeys, ...second.storageKeys].sort(),
      );
      const events = await asOwner((tx) =>
        tx
          .select({ id: keyRecoveryEvents.id })
          .from(keyRecoveryEvents)
          .where(inArray(keyRecoveryEvents.userId, [ownerId, otherOwnerId])),
      );
      expect(events).toHaveLength(2);
    });

    it('lets only one of two purges of the same plan do the work', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);
      storage.deleteDelayMs = 150;

      const outcomes = await Promise.all([
        purge.purgePlan(contents.planId),
        purge.purgePlan(contents.planId),
      ]);

      // One removes the rows. Both may have deleted the objects.
      expect([...outcomes].sort()).toEqual(['purged', 'skipped']);
      expect([...new Set(storage.deleteCalls)].sort()).toEqual(
        [...contents.storageKeys].sort(),
      );
      expect(await census(contents)).toEqual(NOTHING_LEFT);
      const events = await asOwner((tx) =>
        tx
          .select({ id: keyRecoveryEvents.id })
          .from(keyRecoveryEvents)
          .where(eq(keyRecoveryEvents.userId, ownerId)),
      );
      expect(events).toHaveLength(1);
    });

    it('leaves a plan alone while a restore that began inside the window is still open', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      const beforeDelete = await census(contents);
      actAs(ownerId);
      await plansService.remove(contents.planId);
      // Three seconds of the recovery window are left.
      await setDeletedAgo(contents.planId, WINDOW_MS - 3000);

      // The restore passes its window check, then stays open, holding the
      // plan's row lock, until the test lets it go.
      let markWindowCheckPassed!: () => void;
      const windowCheckPassed = new Promise<void>((resolve) => {
        markWindowCheckPassed = resolve;
      });
      let letRestoreFinish!: () => void;
      const mayFinish = new Promise<void>((resolve) => {
        letRestoreFinish = resolve;
      });
      const realSlotCheck = entitlements.requirePlanSlotInTx.bind(entitlements);
      const slotCheck = jest
        .spyOn(entitlements, 'requirePlanSlotInTx')
        .mockImplementation(async (tx) => {
          markWindowCheckPassed();
          await mayFinish;
          return realSlotCheck(tx);
        });
      const restoring = plansService.restore(contents.planId);

      try {
        await Promise.race([windowCheckPassed, restoring]);
        // The window ends while the restore is still open.
        let windowEnded = false;
        while (!windowEnded) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          const due = await asOwner((tx) =>
            tx
              .select({ id: plans.id })
              .from(plans)
              .where(
                and(eq(plans.id, contents.planId), planRecoveryWindowEnded()),
              ),
          );
          windowEnded = due.length === 1;
        }

        // The purge must not read this plan as due: its stored objects
        // would be deleted, and then the restore would commit.
        await expect(purge.purgePlan(contents.planId)).resolves.toBe('skipped');
      } finally {
        letRestoreFinish();
        await restoring.catch(() => undefined);
        slotCheck.mockRestore();
      }

      await expect(restoring).resolves.toMatchObject({ deletedAt: null });
      expect(await census(contents)).toEqual(beforeDelete);
      expect(beforeDelete.storedObjects).toBe(4);
    });

    it('cannot be raced by a restore: a plan past its window stays gone', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);
      storage.deleteDelayMs = 150;
      actAs(ownerId);

      // The restore arrives while the purge is deleting the plan's stored
      // objects. The purge holds no lock then; the restore is refused because
      // the window has ended.
      const purging = purge.purgePlan(contents.planId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const restoring = plansService.restore(contents.planId);

      await expect(purging).resolves.toBe('purged');
      await expect(restoring).rejects.toBeInstanceOf(NotFoundException);
      expect(await census(contents)).toEqual(NOTHING_LEFT);
    });

    it('and an account delete at the same moment both finish', async () => {
      const ownerId = await seedUser('owner');
      // The account's oldest plan, so the purge also updates the user row.
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);

      // Hold the purge where it has claimed the plan and is about to update
      // the user row.
      const originalPlan = jest.requireActual<
        typeof import('../src/plans/original-plan')
      >('../src/plans/original-plan');
      const realRead = originalPlan.readOriginalPlanStateInTx;
      let markClaimed!: () => void;
      const claimed = new Promise<void>((resolve) => {
        markClaimed = resolve;
      });
      let letPurgeGoOn!: () => void;
      const mayGoOn = new Promise<void>((resolve) => {
        letPurgeGoOn = resolve;
      });
      const oldestPlanRead = jest
        .spyOn(originalPlan, 'readOriginalPlanStateInTx')
        .mockImplementation(async (...readArguments) => {
          markClaimed();
          await mayGoOn;
          return realRead(...readArguments);
        });

      try {
        const purging = purge.purgePlan(contents.planId);
        // A purge that ends before it claims the plan fails the test here,
        // not at the timeout.
        await Promise.race([
          claimed,
          purging.then((outcome) => {
            throw new Error(`The purge ended before its claim: ${outcome}`);
          }),
        ]);
        // What the Clerk webhook runs when the account is deleted.
        const deletingUser = usersService.deleteUser(ownerId);
        // Whichever statement meets the purge's lock on the user row.
        await waitForLockWait('%"users"');
        letPurgeGoOn();

        // If either of the two locked the plan or its file rows before the
        // user row, Postgres would find a deadlock here and end one of them.
        const outcomes = await Promise.allSettled([purging, deletingUser]);
        expect(outcomes).toEqual([
          { status: 'fulfilled', value: 'purged' },
          {
            status: 'fulfilled',
            value: expect.objectContaining({ id: ownerId }) as unknown,
          },
        ]);
      } finally {
        letPurgeGoOn();
        oldestPlanRead.mockRestore();
      }

      expect(await census(contents)).toEqual(NOTHING_LEFT);
      const ownerRows = await asOwner((tx) =>
        tx.select({ id: users.id }).from(users).where(eq(users.id, ownerId)),
      );
      expect(ownerRows).toEqual([]);
    });

    it('leaves a plan for the next run while its owner’s row is locked', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);

      // Something else holds the owner's row: a device key being deleted, say.
      let releaseOwnerRow!: () => void;
      const mayRelease = new Promise<void>((resolve) => {
        releaseOwnerRow = resolve;
      });
      let markOwnerRowHeld!: () => void;
      const ownerRowHeld = new Promise<void>((resolve) => {
        markOwnerRowHeld = resolve;
      });
      const holdingOwnerRow = asOwner(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, ownerId))
          .for('no key update');
        markOwnerRowHeld();
        await mayRelease;
      });

      let purging: Promise<string> | undefined;
      let stopWaiting: NodeJS.Timeout | undefined;
      try {
        await ownerRowHeld;
        purging = purge.purgePlan(contents.planId);
        // Answers at once: the purge doesn't wait for the row. The timer
        // makes a purge that does wait fail here, not hang the suite.
        const waitedTooLong = new Promise<string>((resolve) => {
          stopWaiting = setTimeout(() => resolve('still waiting'), 3000);
        });
        expect(await Promise.race([purging, waitedTooLong])).toBe('skipped');
      } finally {
        clearTimeout(stopWaiting);
        releaseOwnerRow();
        await holdingOwnerRow;
        await purging?.catch(() => undefined);
      }

      // The stored objects are gone, the rows are all there.
      const afterSkip = await census(contents);
      expect(afterSkip).toMatchObject({ plans: 1, files: 4, storedObjects: 0 });
      await expect(purge.purgePlan(contents.planId)).resolves.toBe('purged');
      expect(await census(contents)).toEqual(NOTHING_LEFT);
    });

    it('cannot be raced by a restore when the purge fails halfway either', async () => {
      const ownerId = await seedUser('owner');
      const contents = await fillPlan(await seedPlan(ownerId), ownerId);
      await deleteAndExpire(ownerId, contents.planId);
      storage.deleteDelayMs = 150;
      storage.failingKeys.add(contents.storageKeys[0]);
      actAs(ownerId);

      // The purge deletes three of four objects, then gives up without
      // touching a row. The restore must not bring that plan back.
      const purging = purge.purgePlan(contents.planId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const restoring = plansService.restore(contents.planId);

      await expect(purging).rejects.toThrow(
        'stored objects could not be deleted',
      );
      await expect(restoring).rejects.toBeInstanceOf(NotFoundException);
      expect((await planRow(contents.planId))?.deletedAt).toBeInstanceOf(Date);
      expect(await livePlanIds()).toEqual([]);
    });

    it('answers zero counts when nothing is due', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      actAs(ownerId);
      await plansService.remove(planId);

      expect(await purge.purgeDuePlans()).toEqual({
        purged: 0,
        skipped: 0,
        failed: 0,
      });
      expect(await planRow(planId)).toBeDefined();
    });
  });

  // ---------------------------------------------------------------------------
  // Key copies of a deleted plan are kept
  // ---------------------------------------------------------------------------

  describe('a deleted plan’s key copies', () => {
    it('are all still there after a restore, the contact’s and escrow’s included', async () => {
      const ownerId = await seedUser('owner');
      const contactId = await seedUser('contact');
      const planId = await seedPlan(ownerId);
      await fillPlan(planId, ownerId, { contactId });
      const copiesOnServer = async () => {
        const rows = await asOwner((tx) =>
          tx
            .select()
            .from(encryptedDeks)
            .where(and(eq(encryptedDeks.planId, planId))),
        );
        return rows
          .map((row) => `${row.dekType}:${row.recipientId}:${row.encryptedDek}`)
          .sort();
      };
      const before = await copiesOnServer();
      actAs(ownerId);

      await plansService.remove(planId);
      expect(await copiesOnServer()).toEqual(before);
      await plansService.restore(planId);

      expect(await copiesOnServer()).toEqual(before);
      expect(before).toHaveLength(3);
    });

    describe('changed while the plan is being deleted', () => {
      let ownerId: string;
      let planId: string;

      /** The plan's stored copies, as "type:keyVersion:ciphertext". */
      const storedCopies = async () => {
        const rows = await asOwner((tx) =>
          tx
            .select()
            .from(encryptedDeks)
            .where(eq(encryptedDeks.planId, planId)),
        );
        return rows
          .map((row) => `${row.dekType}:${row.keyVersion}:${row.encryptedDek}`)
          .sort();
      };

      /**
       * Run a key change while another transaction has marked the plan
       * deleted and not committed yet, then let that delete commit.
       *
       * @param change the key change; it must wait for the plan row
       * @returns how the change ended, once the delete was committed
       */
      const meetingADelete = async (change: () => Promise<unknown>) => {
        let commitDelete!: () => void;
        const mayCommit = new Promise<void>((resolve) => {
          commitDelete = resolve;
        });
        let markDeleted!: () => void;
        const deleted = new Promise<void>((resolve) => {
          markDeleted = resolve;
        });
        const deleting = asOwner(async (tx) => {
          await tx
            .update(plans)
            .set({ deletedAt: sql`now()` })
            .where(eq(plans.id, planId));
          markDeleted();
          await mayCommit;
        });

        let changing: Promise<string> | undefined;
        try {
          await deleted;
          changing = change().then(
            () => 'changed',
            (error: unknown) =>
              error instanceof HttpException
                ? `${error.getStatus()} ${error.message}`
                : `threw ${String(error)}`,
          );
          // The change waits on the plan row; it doesn't go on to the
          // copies of a plan that is about to be deleted.
          await waitForLockWait(PLAN_LOOKUP_WITH_LOCK);
        } finally {
          commitDelete();
          await deleting;
        }
        return changing;
      };

      beforeEach(async () => {
        ownerId = await seedUser('owner');
        planId = await seedPlan(ownerId);
        await fillPlan(planId, ownerId);
        await seedUserKey(ownerId, 1);
        actAs(ownerId);
      });

      it('a rotation waits for the delete and then replaces no device copy', async () => {
        const before = await storedCopies();

        const outcome = await meetingADelete(() =>
          encryption.rotateDeks({
            planId,
            newDeks: [
              {
                recipientId: ownerId,
                dekType: 'device',
                encryptedDek: 'a-different-device-copy',
                keyVersion: 1,
              },
            ],
          }),
        );

        expect(outcome).toBe('404 Plan not found');
        expect(await storedCopies()).toEqual(before);
      });

      it('a new copy waits for the delete and then replaces no device copy', async () => {
        const before = await storedCopies();

        // The same key as the stored device copy: on a live plan this
        // replaces it.
        const outcome = await meetingADelete(() =>
          encryption.storeEncryptedDek({
            planId,
            recipientId: ownerId,
            dekType: 'device',
            encryptedDek: 'a-different-device-copy',
            keyVersion: 1,
          }),
        );

        // Judged as a copy for a deleted plan, which never replaces one.
        expect(outcome).toMatch(/^409 /);
        expect(await storedCopies()).toEqual(before);
        expect(before.some((copy) => copy.startsWith('device:1:'))).toBe(true);
      });

      it('a removal waits for the delete and then removes no device copy', async () => {
        const before = await storedCopies();

        const outcome = await meetingADelete(() =>
          encryption.deleteDeks(planId, 'device'),
        );

        expect(outcome).toBe('404 Plan not found');
        expect(await storedCopies()).toEqual(before);
        expect(before.some((copy) => copy.startsWith('device:'))).toBe(true);
      });
    });

    describe('added while the plan is deleted', () => {
      let ownerId: string;
      let contactId: string;
      let planId: string;

      /** The owner's copy of the plan's key for a device linked later. */
      const copyForNewDevice = (ownerUserId: string) => ({
        planId,
        recipientId: ownerUserId,
        dekType: 'device' as const,
        encryptedDek: 'wrapped-for-the-new-device',
        keyVersion: 2,
      });

      /** The plan's stored copies, as "type:keyVersion:ciphertext". */
      const storedCopies = async () => {
        const rows = await asOwner((tx) =>
          tx
            .select()
            .from(encryptedDeks)
            .where(eq(encryptedDeks.planId, planId)),
        );
        return rows
          .map((row) => `${row.dekType}:${row.keyVersion}:${row.encryptedDek}`)
          .sort();
      };

      beforeEach(async () => {
        ownerId = await seedUser('owner');
        contactId = await seedUser('contact');
        planId = await seedPlan(ownerId);
        await fillPlan(planId, ownerId, { contactId });
        // Key 1 is the device the plan was set up on, key 2 a device linked
        // since.
        await seedUserKey(ownerId, 1);
        await seedUserKey(ownerId, 2);
        actAs(ownerId);
        await plansService.remove(planId);
      });

      it('lets the owner add a copy for a new device key, hides it until the restore, then lists it', async () => {
        const added = await encryption.storeEncryptedDek(
          copyForNewDevice(ownerId),
        );

        expect(added).toMatchObject({
          planId,
          ownerId,
          recipientId: ownerId,
          dekType: 'device',
          keyVersion: 2,
        });
        // Still a deleted plan: no read returns its copies, old or new.
        expect(await encryption.getEncryptedDeksForOwner(planId)).toEqual([]);
        expect(await encryption.getMyEncryptedDeks(ownerId, planId)).toEqual(
          [],
        );
        expect(
          (await encryption.getEncryptedDeksForOwner()).filter(
            (copy) => copy.planId === planId,
          ),
        ).toEqual([]);

        await plansService.restore(planId);

        const listed = await encryption.getEncryptedDeksForOwner(planId);
        expect(
          listed
            .filter((copy) => copy.dekType === 'device')
            .map((copy) => `${copy.keyVersion}:${copy.encryptedDek}`)
            .sort(),
        ).toEqual([
          `1:device-copy-for-${ownerId}`,
          '2:wrapped-for-the-new-device',
        ]);
      });

      it('adds a copy sent during a restore to the restored plan', async () => {
        // Another transaction restores the plan the way the service does
        // (row locked, then marked live) and hasn't committed yet.
        let commitRestore!: () => void;
        const mayCommit = new Promise<void>((resolve) => {
          commitRestore = resolve;
        });
        let markRestored!: () => void;
        const restored = new Promise<void>((resolve) => {
          markRestored = resolve;
        });
        const restoring = asOwner(async (tx) => {
          await tx
            .select({ id: plans.id })
            .from(plans)
            .where(eq(plans.id, planId))
            .for('update');
          await tx
            .update(plans)
            .set({ deletedAt: null })
            .where(eq(plans.id, planId));
          markRestored();
          await mayCommit;
        });

        let adding: Promise<unknown> | undefined;
        try {
          // Also ends when the restore itself fails, with its error.
          await Promise.race([restored, restoring]);
          adding = encryption.storeEncryptedDek(copyForNewDevice(ownerId));
          // The copy's live lookup still sees a deleted plan and doesn't
          // wait. Its second lookup waits for the plan's row.
          await waitForLockWait(OWN_PLAN_LOOKUP_WITH_LOCK);
        } finally {
          commitRestore();
          await restoring;
          // Handled here too, for when the wait above gave up.
          adding?.catch(() => undefined);
        }

        await expect(adding).resolves.toMatchObject({
          planId,
          dekType: 'device',
          keyVersion: 2,
        });
        expect(await storedCopies()).toContain(
          'device:2:wrapped-for-the-new-device',
        );
        expect((await planRow(planId))?.deletedAt).toBeNull();
      });

      it('answers not-found for a copy sent as the plan is removed for good', async () => {
        // Another transaction removes the plan's row and hasn't committed
        // yet.
        // - The purge itself only removes a plan past its 30 days, which
        //   the copy's lookup never matches, so that copy answers not-found
        //   without waiting.
        // - This is the harder case the lock is for: the row goes while the
        //   lookup still matches it.
        let commitRemoval!: () => void;
        const mayCommit = new Promise<void>((resolve) => {
          commitRemoval = resolve;
        });
        let markRemoved!: () => void;
        const removed = new Promise<void>((resolve) => {
          markRemoved = resolve;
        });
        const removing = asOwner(async (tx) => {
          await deleteFileRows(tx, eq(plans.id, planId));
          await tx.delete(plans).where(eq(plans.id, planId));
          markRemoved();
          await mayCommit;
        });

        let adding: Promise<string> | undefined;
        try {
          // Also ends when the removal itself fails, with its error.
          await Promise.race([removed, removing]);
          adding = encryption.storeEncryptedDek(copyForNewDevice(ownerId)).then(
            () => 'added',
            (error: unknown) =>
              error instanceof HttpException
                ? `${error.getStatus()} ${error.message}`
                : `threw ${String(error)}`,
          );
          // The copy still sees the plan and waits for its row.
          await waitForLockWait(OWN_PLAN_LOOKUP_WITH_LOCK);
        } finally {
          commitRemoval();
          await removing;
        }

        expect(await adding).toBe('404 Plan not found');
        expect(await planRow(planId)).toBeUndefined();
      });

      it('lets the owner add a recovery copy', async () => {
        await encryption.storeEncryptedDek({
          ...copyForNewDevice(ownerId),
          dekType: 'recovery',
          encryptedDek: 'wrapped-for-the-recovery-document',
          keyVersion: 1,
        });

        expect(await storedCopies()).toContain(
          'recovery:1:wrapped-for-the-recovery-document',
        );
      });

      it('does not replace a copy when the same key is stored twice', async () => {
        await encryption.storeEncryptedDek(copyForNewDevice(ownerId));
        const afterFirst = await storedCopies();

        await expect(
          encryption.storeEncryptedDek({
            ...copyForNewDevice(ownerId),
            encryptedDek: 'a-different-ciphertext',
          }),
        ).rejects.toBeInstanceOf(ConflictException);

        expect(await storedCopies()).toEqual(afterFirst);
        expect(afterFirst).toContain('device:2:wrapped-for-the-new-device');
      });

      it('takes a copy only for one of the owner’s active device keys', async () => {
        await seedUserKey(ownerId, 3, { isActive: false });
        await seedUserKey(ownerId, 4, { keyType: 'recovery' });
        // The contact has a key 6. The owner doesn't.
        await seedUserKey(contactId, 6);
        const before = await storedCopies();

        const refusals: Array<[string, () => Promise<unknown>]> = [];
        for (const [keyName, keyVersion] of [
          ['a deactivated key', 3],
          ['a key that is not a device key', 4],
          ['a key version nobody has', 5],
          ['someone else’s key', 6],
        ] as const) {
          for (const dekType of ['device', 'recovery'] as const) {
            refusals.push([
              `${dekType} copy for ${keyName}`,
              () =>
                encryption.storeEncryptedDek({
                  ...copyForNewDevice(ownerId),
                  dekType,
                  keyVersion,
                }),
            ]);
          }
        }
        await expectAllRefused(BadRequestException, refusals);

        expect(await storedCopies()).toEqual(before);
      });

      it('answers anyone but the owner as it does for a plan that does not exist', async () => {
        const before = await storedCopies();
        const strangerId = await seedUser('stranger');

        for (const callerId of [contactId, strangerId]) {
          actAs(callerId);
          const outcomes: Record<string, string> = {};
          for (const [name, targetPlanId] of [
            ['deleted plan', planId],
            ['unknown plan', randomUUID()],
          ]) {
            outcomes[name] = await encryption
              .storeEncryptedDek({
                ...copyForNewDevice(callerId),
                planId: targetPlanId,
              })
              .then(
                () => 'answered',
                (error: unknown) =>
                  error instanceof HttpException
                    ? `${error.getStatus()} ${error.message}`
                    : `threw ${String(error)}`,
              );
          }
          expect(outcomes).toEqual({
            'deleted plan': '404 Plan not found',
            'unknown plan': '404 Plan not found',
          });
        }

        expect(await storedCopies()).toEqual(before);
      });

      it('takes no copy for a contact, and none in someone else’s name', async () => {
        const before = await storedCopies();

        await expectAllRefused(NotFoundException, [
          [
            'contact copy',
            () =>
              encryption.storeEncryptedDek({
                ...copyForNewDevice(ownerId),
                dekType: 'contact',
                recipientId: contactId,
              }),
          ],
          [
            'device copy for the contact',
            () =>
              encryption.storeEncryptedDek({
                ...copyForNewDevice(ownerId),
                recipientId: contactId,
              }),
          ],
        ]);

        expect(await storedCopies()).toEqual(before);
      });

      it('takes no copy once the recovery window has ended', async () => {
        await setDeletedAgo(planId, WINDOW_MS + 60 * 1000);
        const before = await storedCopies();

        await expectAllRefused(NotFoundException, [
          [
            'device copy',
            () => encryption.storeEncryptedDek(copyForNewDevice(ownerId)),
          ],
        ]);

        expect(await storedCopies()).toEqual(before);
      });
    });

    describe('recovery copies while the plan is deleted', () => {
      let ownerId: string;
      let contactId: string;
      let planId: string;

      /** The plan's copy for the recovery document the owner makes now. */
      const copyForNewDocument = (ownerUserId: string) => ({
        recipientId: ownerUserId,
        dekType: 'recovery' as const,
        encryptedDek: 'wrapped-for-the-new-document',
        keyVersion: 2,
      });

      /** The plan's stored copies, as "type:keyVersion:ciphertext". */
      const storedCopies = async () => {
        const rows = await asOwner((tx) =>
          tx
            .select()
            .from(encryptedDeks)
            .where(eq(encryptedDeks.planId, planId)),
        );
        return rows
          .map((row) => `${row.dekType}:${row.keyVersion}:${row.encryptedDek}`)
          .sort();
      };

      /** The stored copies that aren't recovery copies. */
      const otherCopies = async () =>
        (await storedCopies()).filter((copy) => !copy.startsWith('recovery:'));

      /** The event types of the owner's recovery events, oldest first. */
      const recoveryEvents = async () => {
        const rows = await asOwner((tx) =>
          tx
            .select({ eventType: keyRecoveryEvents.eventType })
            .from(keyRecoveryEvents)
            .where(eq(keyRecoveryEvents.userId, ownerId))
            .orderBy(keyRecoveryEvents.createdAt, keyRecoveryEvents.eventType),
        );
        return rows.map((row) => row.eventType);
      };

      beforeEach(async () => {
        ownerId = await seedUser('owner');
        contactId = await seedUser('contact');
        planId = await seedPlan(ownerId);
        await fillPlan(planId, ownerId, { contactId });
        // Key 1 is the device the plan was set up on, key 2 a device linked
        // since.
        await seedUserKey(ownerId, 1);
        await seedUserKey(ownerId, 2);
        actAs(ownerId);
        // The recovery document the owner had when they deleted the plan.
        await encryption.storeEncryptedDek({
          planId,
          recipientId: ownerId,
          dekType: 'recovery',
          encryptedDek: 'wrapped-for-the-old-document',
          keyVersion: 1,
        });
        await plansService.remove(planId);
      });

      it('holds the plan while it replaces a copy, so the purge skips the plan instead of meeting the change halfway', async () => {
        // The window ends in a moment.
        const leftMs = 1_500;
        await setDeletedAgo(planId, WINDOW_MS - leftMs);
        const windowEndsAt = Date.now() + leftMs;

        // Another transaction holds the old recovery copy, so the rotation
        // stops at removing it, with the plan's row already locked.
        let release!: () => void;
        const mayRelease = new Promise<void>((resolve) => {
          release = resolve;
        });
        let markHeld!: () => void;
        const held = new Promise<void>((resolve) => {
          markHeld = resolve;
        });
        const holding = asOwner(async (tx) => {
          await tx
            .select({ id: encryptedDeks.id })
            .from(encryptedDeks)
            .where(
              and(
                eq(encryptedDeks.planId, planId),
                eq(encryptedDeks.dekType, 'recovery'),
              ),
            )
            .for('update');
          markHeld();
          await mayRelease;
        });

        let rotating: Promise<unknown> | undefined;
        let purging: Promise<string> | undefined;
        let stillWaiting: NodeJS.Timeout | undefined;
        try {
          await held;
          rotating = encryption.rotateDeks({
            planId,
            newDeks: [copyForNewDocument(ownerId)],
          });
          await waitForLockWait('delete from "encrypted_deks"');
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, windowEndsAt - Date.now()) + 200),
          );

          // Due now, but held by the rotation: the purge leaves it for its
          // next run. Without the hold it would start removing the plan and
          // wait on the copy above.
          purging = purge.purgePlan(planId);
          const outcome = await Promise.race([
            purging,
            new Promise<string>((resolve) => {
              stillWaiting = setTimeout(() => resolve('still waiting'), 3_000);
            }),
          ]);
          expect(outcome).toBe('skipped');
        } finally {
          clearTimeout(stillWaiting);
          release();
          await holding;
          await rotating?.catch(() => undefined);
          await purging?.catch(() => undefined);
        }

        expect(await planRow(planId)).toBeDefined();
        expect(
          (await storedCopies()).filter((copy) => copy.startsWith('recovery:')),
        ).toEqual(['recovery:2:wrapped-for-the-new-document']);
      });

      it('replaces the copy for a new recovery document, and the restored plan has only the new one', async () => {
        const untouched = await otherCopies();
        const eventsBefore = await recoveryEvents();

        const replaced = await encryption.rotateDeks({
          planId,
          newDeks: [copyForNewDocument(ownerId)],
        });

        expect(replaced).toHaveLength(1);
        expect(replaced[0]).toMatchObject({
          planId,
          ownerId,
          recipientId: ownerId,
          dekType: 'recovery',
          keyVersion: 2,
        });
        // The device, contact and escrow copies are as they were.
        expect(await otherCopies()).toEqual(untouched);
        expect(untouched).toHaveLength(3);
        // Still a deleted plan: no read returns its copies.
        expect(await encryption.getEncryptedDeksForOwner(planId)).toEqual([]);
        expect((await recoveryEvents()).slice(eventsBefore.length)).toEqual([
          'recovery_key_deregistered',
          'recovery_key_registered',
        ]);

        await plansService.restore(planId);

        const listed = await encryption.getEncryptedDeksForOwner(planId);
        expect(
          listed
            .filter((copy) => copy.dekType === 'recovery')
            .map((copy) => `${copy.keyVersion}:${copy.encryptedDek}`),
        ).toEqual(['2:wrapped-for-the-new-document']);
      });

      it('removes the copy when the owner removes their recovery document, and the restored plan has none', async () => {
        const untouched = await otherCopies();
        const eventsBefore = await recoveryEvents();

        await expect(
          encryption.deleteDeks(planId, 'recovery'),
        ).resolves.toEqual({ deleted: true });

        expect(await storedCopies()).toEqual(untouched);
        expect((await recoveryEvents()).slice(eventsBefore.length)).toEqual([
          'recovery_key_deregistered',
        ]);

        await plansService.restore(planId);

        const listed = await encryption.getEncryptedDeksForOwner(planId);
        expect(listed.map((copy) => copy.dekType).sort()).toEqual([
          'contact',
          'device',
          'escrow',
        ]);
      });

      it('replaces and removes nothing but recovery copies', async () => {
        const before = await storedCopies();
        const deviceCopy = {
          ...copyForNewDocument(ownerId),
          dekType: 'device' as const,
        };

        await expectAllRefused(NotFoundException, [
          [
            'rotate a device copy',
            () => encryption.rotateDeks({ planId, newDeks: [deviceCopy] }),
          ],
          [
            'rotate a device copy along with a recovery copy',
            () =>
              encryption.rotateDeks({
                planId,
                newDeks: [copyForNewDocument(ownerId), deviceCopy],
              }),
          ],
          [
            'rotate a contact copy',
            () =>
              encryption.rotateDeks({
                planId,
                newDeks: [
                  {
                    ...copyForNewDocument(ownerId),
                    dekType: 'contact',
                    recipientId: contactId,
                  },
                ],
              }),
          ],
          [
            'rotate a recovery copy in the contact’s name',
            () =>
              encryption.rotateDeks({
                planId,
                newDeks: [
                  { ...copyForNewDocument(ownerId), recipientId: contactId },
                ],
              }),
          ],
          [
            'delete device copies',
            () => encryption.deleteDeks(planId, 'device'),
          ],
          [
            'delete contact copies',
            () => encryption.deleteDeks(planId, 'contact'),
          ],
          [
            'delete escrow copies',
            () => encryption.deleteDeks(planId, 'escrow'),
          ],
        ]);

        expect(await storedCopies()).toEqual(before);
        expect(before).toContain('recovery:1:wrapped-for-the-old-document');
      });

      it('takes a recovery copy only for one of the owner’s active device keys', async () => {
        await seedUserKey(ownerId, 3, { isActive: false });
        await seedUserKey(ownerId, 4, { keyType: 'recovery' });
        // The contact has a key 6. The owner doesn't.
        await seedUserKey(contactId, 6);
        const before = await storedCopies();

        const refusals: Array<[string, () => Promise<unknown>]> = [];
        for (const [keyName, keyVersion] of [
          ['a deactivated key', 3],
          ['a key that is not a device key', 4],
          ['a key version nobody has', 5],
          ['someone else’s key', 6],
        ] as const) {
          refusals.push([
            `recovery copy for ${keyName}`,
            () =>
              encryption.rotateDeks({
                planId,
                newDeks: [{ ...copyForNewDocument(ownerId), keyVersion }],
              }),
          ]);
          refusals.push([
            `recovery copy for ${keyName} along with one for a good key`,
            () =>
              encryption.rotateDeks({
                planId,
                newDeks: [
                  copyForNewDocument(ownerId),
                  { ...copyForNewDocument(ownerId), keyVersion },
                ],
              }),
          ]);
        }
        await expectAllRefused(BadRequestException, refusals);

        // A refused rotation removed nothing: the old document's copy stays.
        expect(await storedCopies()).toEqual(before);
      });

      it('changes nothing for anyone but the owner', async () => {
        const before = await storedCopies();
        const strangerId = await seedUser('stranger');

        for (const callerId of [contactId, strangerId]) {
          await seedUserKey(callerId, 2);
          actAs(callerId);
          const outcomes: Record<string, string> = {};
          for (const [name, targetPlanId] of [
            ['deleted plan', planId],
            ['unknown plan', randomUUID()],
          ]) {
            outcomes[name] = await encryption
              .rotateDeks({
                planId: targetPlanId,
                newDeks: [copyForNewDocument(callerId)],
              })
              .then(
                () => 'answered',
                (error: unknown) =>
                  error instanceof HttpException
                    ? `${error.getStatus()} ${error.message}`
                    : `threw ${String(error)}`,
              );
          }
          expect(outcomes).toEqual({
            'deleted plan': '404 Plan not found',
            'unknown plan': '404 Plan not found',
          });
          // A delete answers as it does for any plan that isn't the
          // caller's, and removes nothing.
          await expect(
            encryption.deleteDeks(planId, 'recovery'),
          ).resolves.toEqual({ deleted: true });
        }

        expect(await storedCopies()).toEqual(before);
      });

      it('changes nothing once the recovery window has ended', async () => {
        await setDeletedAgo(planId, WINDOW_MS + 60 * 1000);
        const before = await storedCopies();

        await expectAllRefused(NotFoundException, [
          [
            'rotate recovery copy',
            () =>
              encryption.rotateDeks({
                planId,
                newDeks: [copyForNewDocument(ownerId)],
              }),
          ],
          [
            'delete recovery copies',
            () => encryption.deleteDeks(planId, 'recovery'),
          ],
        ]);

        expect(await storedCopies()).toEqual(before);
      });
    });
  });

  describe('turning recovery on while the plan is being deleted', () => {
    it('stores no escrow copy and sends no email when the plan is deleted during the KMS check', async () => {
      const ownerId = await seedUser('owner');
      const planId = await seedPlan(ownerId);
      actAs(ownerId);
      // The plan is live when the request starts, and is deleted while KMS
      // is checking the ciphertext, with no transaction open.
      kms.decryptDek.mockImplementationOnce(async () => {
        await plansService.remove(planId);
        await forgetSentEmails();
        return Buffer.from('plaintext-dek');
      });

      await expect(
        encryption.enableEscrow({ planId, encryptedDek: 'x'.repeat(684) }),
      ).rejects.toThrow(new NotFoundException('Plan not found'));

      expect(kms.decryptDek).toHaveBeenCalledTimes(1);
      const escrowCopies = await asOwner((tx) =>
        tx
          .select({ id: encryptedDeks.id })
          .from(encryptedDeks)
          .where(eq(encryptedDeks.planId, planId)),
      );
      expect(escrowCopies).toEqual([]);
      expect(await allEmailSends()).toEqual([]);
    });
  });
});
