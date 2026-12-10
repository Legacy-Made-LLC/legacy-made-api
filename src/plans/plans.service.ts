import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, count, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { ApiClsService } from '../lib/api-cls.service';
import { sleep } from '../lib/sleep';
import { waitForUserRow } from '../lib/wait-for-user';
import {
  encryptedDeks,
  Plan,
  plans,
  trustedContacts,
  userKeys,
  userPreferences,
  users,
} from '../schema';
import { AppUpdateRequiredException } from './app-update-required.exception';
import { DeletedPlansLimitException } from './deleted-plans-limit.exception';
import { CreatePlanDto, PlanDekCopyDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import {
  OriginalPlanState,
  readOriginalPlanStateInTx,
  withOriginalPlanFlag,
  WithOriginalPlanFlag,
} from './original-plan';
import { getPlanDisplay } from './plan-display';
import {
  MAX_PLANS_IN_RECOVERY_WINDOW,
  oldestPlanFirst,
  PLAN_NOTICE_EMAIL_GAP_MS,
  planInRecoveryWindow,
  planIsLive,
  planPurgeAt,
  SignupIntent,
} from './plans.constants';

/** Columns that describe the subject of a dependent plan. */
const SUBJECT_FIELDS = [
  'forName',
  'forLastName',
  'forCalledName',
  'forRelationship',
  'forEmail',
] as const;

/** A live plan as returned to its owner: the row plus `isOriginalPlan`. */
export type OwnedPlan = WithOriginalPlanFlag<Plan>;

/**
 * A plan its owner deleted that can still be restored: the plan's own
 * columns, `isOriginalPlan`, and when the recovery window ends.
 */
export type DeletedPlan = WithOriginalPlanFlag<
  Omit<Plan, 'deletedAt'> & {
    /** When the owner deleted the plan. */
    deletedAt: Date;
    /** When the plan stops being restorable and may be removed for good. */
    purgeAt: Date;
  }
>;

/** An accepted trusted contact to email about a plan's deletion or restore. */
interface PlanNoticeContact {
  /** The trusted contact row's id. Used to name them in logs. */
  id: string;
  /** The address their invitation was sent to. */
  email: string;
  firstName: string;
  accessTiming: 'immediate' | 'upon_passing';
}

/** What the emails about a plan's deletion or restore need, read in the transaction. */
interface PlanNotice {
  owner: {
    email: string | null;
    firstName: string | null;
    lastName: string | null;
    /** IANA time zone from the owner's preferences; 'UTC' when unset. */
    timeZone: string;
  };
  contacts: PlanNoticeContact[];
}

/** One email of a round of notices about a plan. */
interface PlanNoticeEmail {
  /**
   * Who it is for, in words safe to log: 'owner', or 'contact:<trusted
   * contact id>'. Never an email address.
   */
  recipient: string;
  send: () => Promise<void>;
}

@Injectable()
export class PlansService {
  private readonly logger = new Logger(PlansService.name);

  /** Rounds of notice emails that are still being sent. */
  private readonly noticeRounds = new Set<Promise<void>>();

  /**
   * The newest round of notice emails for each plan that has one underway,
   * by plan id. A plan's next round waits for it (see sendInBackground).
   */
  private readonly lastNoticeRoundByPlan = new Map<string, Promise<void>>();

  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
    private readonly entitlements: EntitlementsService,
    private readonly email: EmailService,
  ) {}

  /**
   * List the live plans the current user owns. Deleted plans are at
   * `findDeleted`.
   * @returns their own (self) plan first, then the rest oldest first, each
   *   with `isOriginalPlan`
   */
  async findAll(): Promise<OwnedPlan[]> {
    const userId = this.cls.requireUserId();
    return this.db.rls(async (tx) => {
      const livePlans = await tx
        .select()
        .from(plans)
        .where(and(eq(plans.userId, userId), planIsLive()))
        .orderBy(
          sql`CASE WHEN ${plans.planType} = 'self' THEN 0 ELSE 1 END`,
          ...oldestPlanFirst(),
        );
      // One lookup for the whole list, not one per plan.
      const originalPlan = await readOriginalPlanStateInTx(tx, userId);
      return livePlans.map((plan) => withOriginalPlanFlag(plan, originalPlan));
    });
  }

  /**
   * List the current user's deleted plans that can still be restored.
   *
   * A plan whose recovery window has ended is left out, even if the purge
   * job hasn't removed it yet.
   *
   * @returns the plans, most recently deleted first, each with `purgeAt` and
   *   `isOriginalPlan`
   */
  async findDeleted(): Promise<DeletedPlan[]> {
    const userId = this.cls.requireUserId();
    return this.db.rls(async (tx) => {
      const deletedPlans = await tx
        .select()
        .from(plans)
        .where(and(eq(plans.userId, userId), planInRecoveryWindow()))
        .orderBy(desc(plans.deletedAt), desc(plans.id));
      // One lookup for the whole list, not one per plan.
      const originalPlan = await readOriginalPlanStateInTx(tx, userId);
      return deletedPlans.map((plan) => this.toDeletedPlan(plan, originalPlan));
    });
  }

  /**
   * Delete one of the current user's plans. Owner only.
   *
   * - Nothing is removed: the plan is marked deleted and can be restored for
   *   PLAN_RECOVERY_WINDOW_DAYS. Every other route treats it as not there.
   * - The owner and the plan's accepted trusted contacts are emailed after
   *   the change is committed. The request doesn't wait for the emails: they
   *   go out one at a time after it answers. A failed email is logged, and
   *   changes neither the answer nor the deletion.
   * - Deleting a plan that is already deleted answers the same body and sends
   *   no emails.
   * - An account keeps at most MAX_PLANS_IN_RECOVERY_WINDOW deleted plans in
   *   their recovery window. One more delete is refused. Checked under the
   *   same per-user lock as plan creation and restore.
   *
   * @returns the plan with `deletedAt`, `purgeAt` and `isOriginalPlan`
   * @throws NotFoundException when the user doesn't own the plan, or its
   *   recovery window has ended
   * @throws DeletedPlansLimitException (409) when the plan is live and the
   *   account already has the most deleted plans it may keep
   */
  async remove(planId: string): Promise<DeletedPlan> {
    const userId = this.cls.requireUserId();
    const ownsPlan = and(eq(plans.id, planId), eq(plans.userId, userId));

    const { deletedPlan, notice } = await this.db.rls(async (tx) => {
      // One delete, restore or create at a time per user, so two deletes at
      // once can't both pass the check below.
      await this.lockUserPlans(tx);

      // Step 1: the account's limit on deleted plans it can still restore.
      // Only deleting a live plan adds one. A repeated delete, or one for a
      // plan the user doesn't own, goes on to its usual answer in step 3.
      const [{ recentlyDeleted }] = await tx
        .select({ recentlyDeleted: count() })
        .from(plans)
        .where(and(eq(plans.userId, userId), planInRecoveryWindow()));
      if (recentlyDeleted >= MAX_PLANS_IN_RECOVERY_WINDOW) {
        const [livePlan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(and(ownsPlan, planIsLive()));
        if (livePlan) {
          throw new DeletedPlansLimitException();
        }
      }

      // Step 2: mark the plan deleted, by the database clock. Only a live
      // plan matches, so a repeated delete changes nothing and sends no
      // emails.
      const [justDeleted] = await tx
        .update(plans)
        .set({ deletedAt: sql`now()` })
        .where(and(ownsPlan, planIsLive()))
        .returning();
      if (justDeleted) {
        return {
          deletedPlan: this.toDeletedPlan(
            justDeleted,
            await readOriginalPlanStateInTx(tx, userId),
          ),
          notice: await this.loadPlanNoticeInTx(tx, justDeleted),
        };
      }

      // Step 3: nothing changed. The plan was already deleted (answer the
      // same body, no emails), or the user has no such plan.
      const [alreadyDeleted] = await tx
        .select()
        .from(plans)
        .where(and(ownsPlan, planInRecoveryWindow()));
      if (!alreadyDeleted) {
        throw new NotFoundException('Plan not found');
      }
      return {
        deletedPlan: this.toDeletedPlan(
          alreadyDeleted,
          await readOriginalPlanStateInTx(tx, userId),
        ),
        notice: null,
      };
    });

    if (notice) {
      this.sendInBackground(deletedPlan.id, () =>
        this.sendPlanDeletedEmails(deletedPlan, notice),
      );
    }
    return deletedPlan;
  }

  /**
   * Restore a plan the current user deleted, while its recovery window is
   * open. Owner only.
   *
   * - Needs a free plan slot, checked like a new plan (same rule, same
   *   per-user lock), because a deleted plan holds no slot.
   * - A self plan can't come back while the account has another live one.
   * - Item, file and storage limits are not checked: everything in the plan
   *   comes back as it was.
   * - The plan's accepted trusted contacts are emailed after the change is
   *   committed. The request doesn't wait for the emails: they go out one at
   *   a time after it answers. A failed email is logged, and changes neither
   *   the answer nor the restore.
   * - Restoring a plan that isn't deleted answers the plan and sends no
   *   emails.
   *
   * @returns the live plan, with `isOriginalPlan`
   * @throws NotFoundException when the user doesn't own the plan, its
   *   recovery window has ended, or it was already removed for good
   * @throws ConflictException when it is a self plan and the account has
   *   another live one
   * @throws EntitlementException when the plan limit is reached
   */
  async restore(planId: string): Promise<OwnedPlan> {
    const userId = this.cls.requireUserId();
    const ownsPlan = and(eq(plans.id, planId), eq(plans.userId, userId));

    const { plan, notice } = await this.db.rls(async (tx) => {
      // The same per-user lock as plan creation, so two restores (or a
      // restore and a create) can't both take the last plan slot.
      await this.lockUserPlans(tx);

      // Step 1: lock the plan row and read it. The purge job takes this lock
      // before it reads a plan as due and again before it removes the rows,
      // and skips a plan whose row is held. So from here on it can't start
      // on this plan, and if it already removed it there is no row.
      const [current] = await tx
        .select()
        .from(plans)
        .where(ownsPlan)
        .for('update');
      if (!current) {
        throw new NotFoundException('Plan not found');
      }
      if (!current.deletedAt) {
        return {
          plan: withOriginalPlanFlag(
            current,
            await readOriginalPlanStateInTx(tx, userId),
          ),
          notice: null,
        };
      }

      // Step 2: the recovery window must still be open, by the database
      // clock, read while the row lock is held. A plan past its window reads
      // as gone, whether or not the purge job has removed it yet (a failed
      // purge may already have deleted some of its files).
      const [stillRestorable] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(and(ownsPlan, planInRecoveryWindow()));
      if (!stillRestorable) {
        throw new NotFoundException('Plan not found');
      }

      // Step 3: one live self plan per account.
      if (current.planType === 'self') {
        const [liveSelfPlan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(
            and(
              eq(plans.userId, userId),
              eq(plans.planType, 'self'),
              planIsLive(),
              ne(plans.id, planId),
            ),
          );
        if (liveSelfPlan) {
          throw new ConflictException('You already have your own plan');
        }
      }

      // Step 4: plan limit for the user's tier, counting live plans only.
      await this.entitlements.requirePlanSlotInTx(tx);

      // Step 5: bring it back.
      const [restored] = await tx
        .update(plans)
        .set({ deletedAt: null })
        .where(ownsPlan)
        .returning();

      return {
        plan: withOriginalPlanFlag(
          restored,
          await readOriginalPlanStateInTx(tx, userId),
        ),
        notice: await this.loadPlanNoticeInTx(tx, restored),
      };
    });

    if (notice) {
      this.sendInBackground(plan.id, () =>
        this.sendPlanRestoredEmails(plan, notice),
      );
    }
    return plan;
  }

  /**
   * Get the plan a single-plan client should open, creating a self plan if
   * the user has none. Kept for app versions before multi-plan (GET /plans/me).
   *
   * Always the user's oldest plan, never "their own plan first": those app
   * versions keep one plan key per device, so the answer must not move to
   * another plan when the user adds one from a newer app.
   *
   * For the same reason it never moves to another plan when the oldest one
   * is deleted. It answers "update the app" instead:
   * - while the oldest plan (deleted ones included) is deleted, and
   * - for good once a purge has removed the account's oldest plan
   *   (`users.plans_me_retired_at`), even though a newer plan may now be the
   *   oldest one left.
   *
   * Nearly every call finds a plan, so the per-user lock is only taken when
   * the first read finds none.
   *
   * @throws AppUpdateRequiredException (426) in the two cases above
   */
  async getOrCreate(): Promise<OwnedPlan> {
    // Step 1: the usual case. The plan exists; no lock needed to read it.
    const existingPlan = await this.db.rls((tx) =>
      this.findSinglePlanClientPlanInTx(tx),
    );
    if (existingPlan) {
      return existingPlan;
    }

    // Step 2: no plan yet. The user row can lag sign-up; wait for it with
    // no transaction open, so the wait holds no connection and no lock.
    await this.waitForUser();

    return this.db.rls(async (tx) => {
      await this.lockUserPlans(tx);

      // Step 3: read again under the lock. A concurrent first request may
      // have created the plan while this one waited. This also repeats the
      // "update the app" checks, so no plan is created for a retired account.
      const planCreatedMeanwhile = await this.findSinglePlanClientPlanInTx(tx);
      if (planCreatedMeanwhile) {
        return planCreatedMeanwhile;
      }

      // Step 4: create the user's own plan (user_id defaults to the current
      // user, and RLS rejects any other).
      const [newPlan] = await tx.insert(plans).values({}).returning();
      await this.recordSignupIntent(tx, 'self');

      // Under the lock the account had no plan and was not retired, so the
      // new plan is its oldest: the original plan.
      return withOriginalPlanFlag(newPlan, { originalPlanId: newPlan.id });
    });
  }

  /**
   * Create a plan for the current user or for someone they help.
   *
   * Rules:
   * - One live self plan per account. A deleted one doesn't count.
   * - The first plan is always allowed; more need a free `family_profiles`
   *   slot on the user's tier.
   * - A user with active device keys must send the new plan's DEK wrapped for
   *   at least one of them (the app sends one copy, for the device creating
   *   the plan), so the plan never starts with a key no server copy holds.
   * - A user with no active device key sends none. The plan is created without
   *   a key and the client sets one up afterwards with POST /encryption/setup,
   *   which works while the plan has no DEK copy.
   *
   * @throws ConflictException when a second self plan is requested
   * @throws EntitlementException when the plan limit is reached
   * @throws BadRequestException for missing, unexpected or mismatched DEK
   *   copies, or when forEmail is the user's own address
   */
  async create(dto: CreatePlanDto): Promise<OwnedPlan> {
    const userId = this.cls.requireUserId();
    const { deks, ...planFields } = dto;

    // The user row can lag sign-up. Wait for it with no transaction open, so
    // the wait holds no connection and no lock.
    const user = await this.waitForUser();

    return this.db.rls(async (tx) => {
      await this.lockUserPlans(tx);

      // Step 1: one self plan per account.
      if (planFields.planType === 'self') {
        const [selfPlan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(
            and(
              eq(plans.userId, userId),
              eq(plans.planType, 'self'),
              // A deleted self plan doesn't block a new one.
              planIsLive(),
            ),
          );
        if (selfPlan) {
          throw new ConflictException('You already have your own plan');
        }
      }

      // Step 2: plan limit for the user's tier.
      await this.entitlements.requirePlanSlotInTx(tx);

      // Step 3: field checks that need the database.
      if (planFields.planType === 'dependent') {
        this.assertNotOwnEmail(planFields.forEmail, user.email);
      }
      await this.assertDekCopiesMatchKeys(tx, userId, deks);

      // Step 4: the plan and its DEK copies, in this one transaction.
      const [plan] = await tx
        .insert(plans)
        .values({ ...planFields, e2eeEnabled: !!deks?.length })
        .returning();

      if (deks?.length) {
        await tx.insert(encryptedDeks).values(
          deks.map((dek) => ({
            planId: plan.id,
            ownerId: userId,
            recipientId: userId,
            dekType: 'device',
            encryptedDek: dek.encryptedDek,
            keyVersion: dek.keyVersion,
          })),
        );
      }

      await this.recordSignupIntent(
        tx,
        planFields.planType === 'self' ? 'self' : 'other',
      );

      // An account's first plan is its original plan, whichever app version
      // creates it.
      return withOriginalPlanFlag(
        plan,
        await readOriginalPlanStateInTx(tx, userId),
      );
    });
  }

  /**
   * Update a plan's nickname or the details of who it's for. Owner only
   * (the queries filter by owner, and RLS enforces it too).
   *
   * On a self plan the subject fields are always empty: a value for one is
   * refused, and a null for one (clearing what is already empty) is ignored.
   *
   * @throws NotFoundException when the user doesn't own the plan, or it is
   *   deleted
   * @throws BadRequestException when a subject value is sent for a self plan,
   *   or forEmail is the user's own address
   */
  async update(planId: string, dto: UpdatePlanDto): Promise<OwnedPlan> {
    const userId = this.cls.requireUserId();
    const ownsPlan = and(
      eq(plans.id, planId),
      eq(plans.userId, userId),
      planIsLive(),
    );

    return this.db.rls(async (tx) => {
      const [plan] = await tx.select().from(plans).where(ownsPlan);

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }
      const originalPlan = await readOriginalPlanStateInTx(tx, userId);

      // Step 1: on a self plan, refuse subject values and drop subject nulls.
      const changes: UpdatePlanDto = { ...dto };
      if (plan.planType === 'self') {
        const setsSubject = SUBJECT_FIELDS.some((field) => dto[field] != null);
        if (setsSubject) {
          throw new BadRequestException(
            "Your own plan can't have details for another person",
          );
        }
        for (const field of SUBJECT_FIELDS) {
          delete changes[field];
        }
      }

      // Step 2: nothing to change. Drizzle rejects an empty SET.
      if (Object.values(changes).every((value) => value === undefined)) {
        return withOriginalPlanFlag(plan, originalPlan);
      }

      // Step 3: field checks that need the database.
      if (changes.forEmail) {
        const [user] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId));
        this.assertNotOwnEmail(changes.forEmail, user?.email);
      }

      const [updated] = await tx
        .update(plans)
        .set(changes)
        .where(ownsPlan)
        .returning();

      return withOriginalPlanFlag(updated, originalPlan);
    });
  }

  /**
   * The plan GET /plans/me returns: the current user's oldest plan.
   *
   * "Oldest" counts deleted plans too, on purpose: a single-plan client
   * holds the key of that one plan, so a newer plan must never take its
   * place.
   *
   * @returns the plan (always the original plan), or undefined when the user
   *   owns none and one may be created
   * @throws AppUpdateRequiredException when the oldest plan is deleted, or a
   *   purge has already removed the account's oldest plan
   */
  private async findSinglePlanClientPlanInTx(
    tx: DrizzleTransaction,
  ): Promise<OwnedPlan | undefined> {
    const originalPlan = await readOriginalPlanStateInTx(
      tx,
      this.cls.requireUserId(),
    );

    // Case 1: a purge removed the plan this client was built around.
    if (originalPlan.plansMeRetiredAt) {
      throw new AppUpdateRequiredException();
    }

    // Case 2: the oldest plan, deleted ones included, is deleted.
    const { oldestPlan } = originalPlan;
    if (oldestPlan?.deletedAt) {
      throw new AppUpdateRequiredException();
    }

    return oldestPlan
      ? withOriginalPlanFlag(oldestPlan, originalPlan)
      : undefined;
  }

  /**
   * Shape a deleted plan row for a response.
   *
   * @param plan - a plan row whose `deletedAt` is set
   * @param originalPlan - the owner's state, for `isOriginalPlan`
   * @returns the row with `purgeAt` and `isOriginalPlan` added
   */
  private toDeletedPlan(
    plan: Plan,
    originalPlan: OriginalPlanState,
  ): DeletedPlan {
    // Every caller selects on deleted_at, so it is set. The fallback only
    // satisfies the type.
    const deletedAt = plan.deletedAt ?? new Date();
    return withOriginalPlanFlag(
      { ...plan, deletedAt, purgeAt: planPurgeAt(deletedAt) },
      originalPlan,
    );
  }

  /**
   * Read who to email about a plan being deleted or restored.
   *
   * Runs in the request's RLS transaction: the owner can read their own
   * user row, preferences and the contacts of a plan they own.
   *
   * @param tx - the owner's RLS transaction
   * @param plan - the plan that was just deleted or restored
   * @returns the owner's details, and the plan's accepted trusted contacts
   *   who still have an account
   */
  private async loadPlanNoticeInTx(
    tx: DrizzleTransaction,
    plan: Plan,
  ): Promise<PlanNotice> {
    const [owner] = await tx
      .select({
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        timeZone: userPreferences.timezone,
      })
      .from(users)
      .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
      .where(eq(users.id, plan.userId));

    // Who has access to lose or get back:
    // - Accepted contacts only, not pending, declined or revoked ones.
    // - With an account. Accepting sets `clerk_user_id`, and deleting the
    //   account clears it while the row stays 'accepted'. Someone who left
    //   Legacy Made is not emailed about it again.
    const contacts = await tx
      .select({
        id: trustedContacts.id,
        email: trustedContacts.email,
        firstName: trustedContacts.firstName,
        accessTiming: trustedContacts.accessTiming,
      })
      .from(trustedContacts)
      .where(
        and(
          eq(trustedContacts.planId, plan.id),
          eq(trustedContacts.accessStatus, 'accepted'),
          isNotNull(trustedContacts.clerkUserId),
        ),
      );

    return {
      owner: {
        email: owner?.email ?? null,
        firstName: owner?.firstName ?? null,
        lastName: owner?.lastName ?? null,
        timeZone: owner?.timeZone ?? 'UTC',
      },
      contacts: contacts.map((contact) => ({
        id: contact.id,
        email: contact.email,
        firstName: contact.firstName,
        accessTiming:
          contact.accessTiming === 'upon_passing'
            ? 'upon_passing'
            : 'immediate',
      })),
    };
  }

  /**
   * Email the owner and the accepted trusted contacts that a plan was
   * deleted. Call it after the delete is committed.
   *
   * Never throws: each failed email is logged and the rest still go out.
   */
  private async sendPlanDeletedEmails(
    plan: DeletedPlan,
    notice: PlanNotice,
  ): Promise<void> {
    const display = getPlanDisplay({
      ...plan,
      ownerFirstName: notice.owner.firstName,
      ownerLastName: notice.owner.lastName,
    });
    const ownerEmail = notice.owner.email;

    await this.sendEach('deleted', plan.id, [
      // The owner: the only email that may use their private called name.
      ...(ownerEmail
        ? [
            {
              recipient: 'owner',
              send: () =>
                this.email.sendPlanDeletedToOwner({
                  to: ownerEmail,
                  firstName: notice.owner.firstName ?? 'there',
                  restoreUntil: plan.purgeAt,
                  timeZone: notice.owner.timeZone,
                  planSubjectName: display.ownerFacingName ?? undefined,
                }),
            },
          ]
        : []),
      // Each accepted contact: the subject's first name only.
      ...notice.contacts.map((contact) => ({
        recipient: `contact:${contact.id}`,
        send: () =>
          this.email.sendPlanDeletedToContact({
            to: contact.email,
            contactFirstName: contact.firstName,
            ownerName: display.ownerFullName || undefined,
            accessTiming: contact.accessTiming,
            subjectFirstName: display.isDependent
              ? display.subjectFirstName
              : undefined,
          }),
      })),
    ]);
  }

  /**
   * Email the accepted trusted contacts that a plan was restored. Call it
   * after the restore is committed.
   *
   * Never throws: each failed email is logged and the rest still go out.
   */
  private async sendPlanRestoredEmails(
    plan: Plan,
    notice: PlanNotice,
  ): Promise<void> {
    const display = getPlanDisplay({
      ...plan,
      ownerFirstName: notice.owner.firstName,
      ownerLastName: notice.owner.lastName,
    });

    await this.sendEach(
      'restored',
      plan.id,
      notice.contacts.map((contact) => ({
        recipient: `contact:${contact.id}`,
        send: () =>
          this.email.sendPlanRestoredToContact({
            to: contact.email,
            contactFirstName: contact.firstName,
            ownerName: display.ownerFullName || undefined,
            accessTiming: contact.accessTiming,
            subjectFirstName: display.isDependent
              ? display.subjectFirstName
              : undefined,
          }),
      })),
    );
  }

  /**
   * Send one round of notice emails and log how it went. Never throws.
   *
   * - One email at a time, with a short pause between two, so a plan with
   *   many contacts doesn't reach the email provider as a burst.
   * - A failed email doesn't stop the ones after it.
   * - The log names the plan and the recipients by id, never by address.
   *
   * @param event - what happened to the plan
   * @param planId - the plan the emails are about
   * @param emails - the emails to send, in order
   */
  private async sendEach(
    event: 'deleted' | 'restored',
    planId: string,
    emails: PlanNoticeEmail[],
  ): Promise<void> {
    const failures: Array<{ recipient: string; error: unknown }> = [];

    // Step 1: send them in order, remembering the ones that fail.
    for (const [position, email] of emails.entries()) {
      if (position > 0) {
        await sleep(PLAN_NOTICE_EMAIL_GAP_MS);
      }
      try {
        await email.send();
      } catch (error) {
        failures.push({ recipient: email.recipient, error });
      }
    }

    // Step 2: one log line for the round.
    if (failures.length > 0) {
      this.logger.error(
        {
          msg: 'plan_notice_emails_failed',
          planId,
          event,
          failed: failures.length,
          attempted: emails.length,
          failedRecipients: failures.map((failure) => failure.recipient),
        },
        // The first failure stands for the rest: in practice they share a
        // cause (the provider is down, or is limiting the rate).
        failures[0].error instanceof Error
          ? failures[0].error
          : new Error(String(failures[0].error)),
      );
    } else if (emails.length > 0) {
      this.logger.log({
        msg: 'plan_notice_emails_sent',
        planId,
        event,
        sent: emails.length,
      });
    }
  }

  /**
   * Start a round of notice emails without waiting for it, so the request
   * that caused it answers right away.
   *
   * - A plan's rounds go out one after another, in the order they were
   *   started. Otherwise a restore soon after a delete could reach a contact
   *   before the delete did, since a delete's round writes to the owner
   *   first.
   * - The order holds within one API instance. Two instances don't know of
   *   each other's rounds.
   *
   * @param planId - the plan the round is about
   * @param sendRound - sends the round; its own failures are already logged
   */
  private sendInBackground(
    planId: string,
    sendRound: () => Promise<void>,
  ): void {
    // The plan's earlier round, if one is still going out. Every round ends
    // in the catch below, so it shouldn't reject; this round starts either
    // way.
    const earlierRound =
      this.lastNoticeRoundByPlan.get(planId) ?? Promise.resolve();
    const round = earlierRound
      .then(sendRound, sendRound)
      .catch((error: unknown) => {
        // Not expected (a round logs its own failed emails), but a rejection
        // nobody handles would otherwise go unreported.
        this.logger.error(
          { msg: 'plan_notice_round_failed', planId },
          error instanceof Error ? error : new Error(String(error)),
        );
      })
      .finally(() => {
        this.noticeRounds.delete(round);
        if (this.lastNoticeRoundByPlan.get(planId) === round) {
          this.lastNoticeRoundByPlan.delete(planId);
        }
      });
    this.noticeRounds.add(round);
    this.lastNoticeRoundByPlan.set(planId, round);
  }

  /**
   * Wait for the notice emails that are being sent in the background.
   *
   * For tests. Requests never call it.
   *
   * @returns once every round started so far has finished
   */
  async whenNoticesSent(): Promise<void> {
    while (this.noticeRounds.size > 0) {
      await Promise.all(this.noticeRounds);
    }
  }

  /**
   * Serialize plan creation, restore and deletion per user for the rest of
   * the transaction, so two concurrent requests can't both pass the "no plan
   * yet" check, the plan limit, or the limit on deleted plans.
   */
  private async lockUserPlans(tx: DrizzleTransaction): Promise<void> {
    const userId = this.cls.requireUserId();
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${'plans:' + userId}))`,
    );
  }

  /**
   * Wait for the current user's row. A just-created user may not be synced
   * yet, because the Clerk webhook that inserts it can lag the first request.
   * Call it with no transaction open.
   * @returns the user's id and email
   */
  private waitForUser(): Promise<{ id: string; email: string | null }> {
    return waitForUserRow(this.db, this.cls.requireUserId());
  }

  /** Store why the user signed up, the first time they get a plan. */
  private async recordSignupIntent(
    tx: DrizzleTransaction,
    intent: SignupIntent,
  ): Promise<void> {
    const userId = this.cls.requireUserId();
    await tx
      .update(users)
      .set({ signupIntent: intent })
      .where(and(eq(users.id, userId), isNull(users.signupIntent)));
  }

  /**
   * Reject the user's own email as the subject's email. People type their own
   * address when the person they help has none; it should be left blank.
   */
  private assertNotOwnEmail(
    forEmail: string | null | undefined,
    ownEmail: string | null | undefined,
  ): void {
    if (forEmail && ownEmail && forEmail === ownEmail.toLowerCase()) {
      throw new BadRequestException(
        "That's your own email. Leave it blank if they don't have one.",
      );
    }
  }

  /**
   * Check the DEK copies sent with a new plan against the user's device keys.
   *
   * - No active device key: no copies may be sent, because there is no key
   *   for them to match. The error says what to do next.
   * - Otherwise: at least one copy, each for a different active device key.
   *
   * A copy for every device key is not required. A device wraps the new
   * plan's DEK only for its own key: the list of an account's device keys is
   * not proof that each one belongs to the owner (any signed-in session can
   * register a key), so the app does not hand new plan keys to all of them.
   * The owner's other devices get the plan's key by device linking or a
   * recovery method. One copy is enough to guarantee the plan is never
   * created with a key that exists nowhere on the server.
   *
   * @param deks - the copies sent with the request; an empty array is the
   *   same as none
   * @throws BadRequestException when the copies don't match the keys
   */
  private async assertDekCopiesMatchKeys(
    tx: DrizzleTransaction,
    userId: string,
    deks: PlanDekCopyDto[] | undefined,
  ): Promise<void> {
    const accountKeys = await tx
      .select({
        keyVersion: userKeys.keyVersion,
        keyType: userKeys.keyType,
        isActive: userKeys.isActive,
      })
      .from(userKeys)
      .where(eq(userKeys.userId, userId));
    const deviceKeys = accountKeys.filter(
      (key) => key.isActive && key.keyType === 'device',
    );

    if (deviceKeys.length === 0) {
      if (deks?.length) {
        throw new BadRequestException(
          accountKeys.length === 0
            ? "deks: encryption isn't set up on this account yet. Create the plan without deks, then call POST /encryption/setup for it."
            : "deks: this account has no active device key. Register this device's key with POST /encryption/keys first, or create the plan without deks.",
        );
      }
      return;
    }

    const copies = deks ?? [];
    const activeVersions = new Set(deviceKeys.map((key) => key.keyVersion));
    const sentVersions = new Set<number>();
    for (const dek of copies) {
      if (!activeVersions.has(dek.keyVersion)) {
        throw new BadRequestException(
          `deks: key version ${dek.keyVersion} is not one of your active device keys`,
        );
      }
      if (sentVersions.has(dek.keyVersion)) {
        throw new BadRequestException(
          `deks: key version ${dek.keyVersion} appears more than once`,
        );
      }
      sentVersions.add(dek.keyVersion);
    }

    if (sentVersions.size === 0) {
      throw new BadRequestException(
        "deks must include a copy of the new plan key wrapped for this device's key",
      );
    }
  }
}
