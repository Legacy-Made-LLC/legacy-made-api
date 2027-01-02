import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { ApiConfigService } from '../config/api-config.service';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { EncryptionService } from '../encryption/encryption.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { sameEmail } from '../lib/same-email';
import { AccessLevel } from '../lib/types/cls';
import { PlanAccessService } from '../plan-access/plan-access.service';
import {
  getPlanDisplay,
  UNNAMED_OWNER,
  type DependentPlanSubject,
  type PlanDisplayInput,
} from '../plans/plan-display';
import { planIsLive } from '../plans/plans.constants';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import {
  encryptedDeks,
  plans,
  trustedContacts,
  userKeys,
  users,
  type TrustedContact,
} from '../schema';
import { CreateTrustedContactDto } from './dto/create-trusted-contact.dto';
import { UpdateTrustedContactDto } from './dto/update-trusted-contact.dto';
import { InvitationTokenService } from './invitation-token.service';

@Injectable()
export class TrustedContactsService {
  private readonly logger = new Logger(TrustedContactsService.name);

  private readonly invitationBaseUrl: string;

  constructor(
    private readonly db: DbService,
    private readonly emailService: EmailService,
    private readonly encryptionService: EncryptionService,
    private readonly invitationTokenService: InvitationTokenService,
    private readonly activityLog: ActivityLogService,
    private readonly config: ApiConfigService,
    private readonly pushNotifications: PushNotificationsService,
    private readonly entitlements: EntitlementsService,
    private readonly planAccess: PlanAccessService,
  ) {
    this.invitationBaseUrl = this.config.get('INVITATION_BASE_URL');
  }

  /**
   * Refuse a request for one contact of a deleted plan.
   *
   * These routes aren't behind PlanAccessGuard; RLS keeps them to the plan's
   * owner (and a contact's own row), and RLS doesn't hide a deleted plan. A
   * deleted plan's contacts stay stored for a restore, but read as not there.
   *
   * @param planId - the plan in the route
   * @throws NotFoundException ('Trusted contact not found', the answer for
   *   an unknown plan or contact) when the plan is deleted
   */
  private async assertContactPlanNotDeleted(planId: string): Promise<void> {
    if (await this.planAccess.isPlanDeleted(planId)) {
      throw new NotFoundException('Trusted contact not found');
    }
  }

  /**
   * Create a new trusted contact and send invitation email.
   *
   * The plan's trusted-contact limit is checked here, inside the transaction
   * and under a per-plan lock. EntitlementsGuard checks it first, but in its
   * own transaction, so on its own it lets parallel requests pass together.
   *
   * @throws BadRequestException when the email is already pending or accepted
   *   on this plan
   * @throws EntitlementException (quota_exceeded, feature 'trusted_contacts')
   *   when the plan has no free slot
   * @throws NotFoundException ('Plan not found') unless the plan is the
   *   caller's own and live. A deleted plan, a plan that doesn't exist and
   *   someone else's plan all get this one answer, so it tells a stranger
   *   nothing about a plan id.
   */
  async create(
    planId: string,
    dto: CreateTrustedContactDto,
  ): Promise<TrustedContact> {
    // Step 1: save the contact, in one transaction.
    const saved = await this.db.rls(async (tx) => {
      const { deks: deksData, ...contactFields } = dto;

      // Only the owner of a live plan gets past here. Decided before
      // anything is locked, counted or written, and by this transaction
      // alone, so every other caller gets the same answer.
      const [ownLivePlan] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(
          and(
            eq(plans.id, planId),
            eq(plans.userId, sql`current_setting('app.user_id', true)`),
            planIsLive(),
          ),
        );
      if (!ownLivePlan) {
        throw new NotFoundException('Plan not found');
      }

      // One invitation at a time per plan, until this transaction ends.
      await this.lockPlanContacts(tx, planId);

      // Check if a trusted contact with this email already exists for this plan
      const [existing] = await tx
        .select()
        .from(trustedContacts)
        .where(
          and(
            eq(trustedContacts.planId, planId),
            sameEmail(trustedContacts.email, contactFields.email),
          ),
        );

      let trustedContact: TrustedContact;

      if (existing) {
        // If already pending or accepted, reject
        if (
          existing.accessStatus === 'pending' ||
          existing.accessStatus === 'accepted'
        ) {
          throw new BadRequestException(
            `A trusted contact with this email already exists (status: ${existing.accessStatus})`,
          );
        }

        // Re-invite: a declined or revoked contact holds no slot, so inviting
        // them again takes one.
        await this.entitlements.requireQuotaInTx(
          tx,
          'trusted_contacts',
          planId,
        );

        // Update the existing record with new values, reset status
        const [updated] = await tx
          .update(trustedContacts)
          .set({
            ...contactFields,
            accessStatus: 'pending',
            acceptedAt: null,
            declinedAt: null,
            revokedAt: null,
          })
          .where(eq(trustedContacts.id, existing.id))
          .returning();

        trustedContact = updated;
      } else {
        // A new contact takes a slot.
        await this.entitlements.requireQuotaInTx(
          tx,
          'trusted_contacts',
          planId,
        );

        // Insert new trusted contact
        const [inserted] = await tx
          .insert(trustedContacts)
          .values({
            planId,
            ...contactFields,
            accessStatus: 'pending',
          })
          .returning();

        trustedContact = inserted;
      }

      // Get plan owner information for the email. A plan deleted since the
      // check at the top isn't found, and the invitation is rolled back.
      const [plan] = await tx
        .select({
          ownerId: plans.userId,
          ownerFirstName: users.firstName,
          ownerLastName: users.lastName,
          planType: plans.planType,
          forName: plans.forName,
          forLastName: plans.forLastName,
        })
        .from(plans)
        .innerJoin(users, eq(plans.userId, users.id))
        .where(and(eq(plans.id, planId), planIsLive()));

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      // Atomically insert DEK copies if provided
      if (deksData?.length) {
        await this.encryptionService.storeContactDekCopies(
          tx,
          planId,
          plan.ownerId,
          deksData,
        );
      }

      await this.activityLog.log(tx, {
        planId,
        action: existing ? 'updated' : 'created',
        resourceType: 'trusted_contact',
        resourceId: trustedContact.id,
        details: existing
          ? { statusChange: 'pending', reinvited: true }
          : undefined,
      });

      return { trustedContact, ...this.invitationNames(plan) };
    });

    // Step 2: tell the invitee, after the transaction has committed.
    // - Nothing is sent for an invitation that was rolled back.
    // - The per-plan lock and the transaction's connection aren't held while
    //   the email provider is called or the push lookup takes a second
    //   connection.
    const { trustedContact, ownerName, dependentSubject } = saved;

    try {
      const invitationToken = this.invitationTokenService.generateToken({
        trustedContactId: trustedContact.id,
        planId: trustedContact.planId,
        email: trustedContact.email,
      });

      const invitationUrl = `${this.invitationBaseUrl}/invitations/${invitationToken}`;

      await this.emailService.sendInvitation({
        to: trustedContact.email,
        contactFirstName: trustedContact.firstName,
        ownerName,
        accessLevel: trustedContact.accessLevel as AccessLevel,
        accessTiming: trustedContact.accessTiming as
          | 'immediate'
          | 'upon_passing',
        invitationUrl,
        dependentSubject,
      });

      this.logger.log(
        `Invitation sent to ${trustedContact.email} for plan ${planId}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to send invitation email to ${trustedContact.email}`,
        error,
      );
      // We don't throw here - the contact was created, email can be resent
    }

    // Send push notification if the invitee is already a user
    await this.sendInvitationPushNotification(
      trustedContact.email,
      ownerName,
      planId,
      dependentSubject,
    );

    return trustedContact;
  }

  /**
   * Get all trusted contacts for a plan, with dekShared status.
   * Empty for a deleted plan, as for an unknown one.
   */
  async findAll(planId: string) {
    if (await this.planAccess.isPlanDeleted(planId)) {
      return [];
    }

    return this.db.rls(async (tx) => {
      const contacts = await tx
        .select()
        .from(trustedContacts)
        .where(eq(trustedContacts.planId, planId))
        .orderBy(trustedContacts.createdAt);

      const withKey = await this.contactsWithKeyInTx(
        tx,
        planId,
        contacts.map((contact) => contact.clerkUserId),
      );

      return contacts.map((contact) => ({
        ...contact,
        dekShared: contact.clerkUserId
          ? withKey.has(contact.clerkUserId)
          : false,
      }));
    });
  }

  /**
   * Which of these people can open the plan on every phone they use.
   *
   * Each device has its own key, so a copy made for someone's old phone
   * doesn't open the plan on a new one. They count only when every active
   * device has a copy. Otherwise the owner would be told the plan is shared,
   * with no way to share it again.
   *
   * @returns the user ids that don't need the owner to share again
   */
  private async contactsWithKeyInTx(
    tx: DrizzleTransaction,
    planId: string,
    clerkUserIds: (string | null)[],
  ): Promise<Set<string>> {
    const userIds = clerkUserIds.filter((id) => id !== null);
    if (userIds.length === 0) return new Set();

    const copies = await tx
      .select({
        userId: encryptedDeks.recipientId,
        keyVersion: encryptedDeks.keyVersion,
      })
      .from(encryptedDeks)
      .where(
        and(
          eq(encryptedDeks.planId, planId),
          eq(encryptedDeks.dekType, 'contact'),
          inArray(encryptedDeks.recipientId, userIds),
        ),
      );
    const deviceKeys = await tx
      .select({ userId: userKeys.userId, keyVersion: userKeys.keyVersion })
      .from(userKeys)
      .where(
        and(inArray(userKeys.userId, userIds), eq(userKeys.isActive, true)),
      );

    const withKey = new Set(copies.map((copy) => copy.userId));
    for (const { userId, keyVersion } of deviceKeys) {
      const hasCopy = copies.some(
        (copy) => copy.userId === userId && copy.keyVersion === keyVersion,
      );
      if (!hasCopy) withKey.delete(userId);
    }
    return withKey;
  }

  /**
   * Get a specific trusted contact, with dekShared status.
   */
  async findOne(id: string, planId: string) {
    await this.assertContactPlanNotDeleted(planId);

    return this.db.rls(async (tx) => {
      const [trustedContact] = await tx
        .select()
        .from(trustedContacts)
        .where(
          and(eq(trustedContacts.id, id), eq(trustedContacts.planId, planId)),
        );

      if (!trustedContact) {
        throw new NotFoundException('Trusted contact not found');
      }

      const { clerkUserId } = trustedContact;
      const withKey = await this.contactsWithKeyInTx(tx, planId, [clerkUserId]);
      const dekShared = clerkUserId !== null && withKey.has(clerkUserId);

      return { ...trustedContact, dekShared };
    });
  }

  /**
   * Update a trusted contact
   * Cannot change email or clerk_user_id once set
   */
  async update(
    id: string,
    planId: string,
    dto: UpdateTrustedContactDto,
  ): Promise<TrustedContact> {
    await this.assertContactPlanNotDeleted(planId);

    return this.db.rls(async (tx) => {
      const [updated] = await tx
        .update(trustedContacts)
        .set(dto)
        .where(
          and(eq(trustedContacts.id, id), eq(trustedContacts.planId, planId)),
        )
        .returning();

      if (!updated) {
        throw new NotFoundException('Trusted contact not found');
      }

      await this.activityLog.log(tx, {
        planId,
        action: 'updated',
        resourceType: 'trusted_contact',
        resourceId: id,
      });

      this.logger.log(`Updated trusted contact ${id} for plan ${planId}`);
      return updated;
    });
  }

  /**
   * Revoke access (soft delete - sets status to revoked_by_owner)
   */
  async revoke(id: string, planId: string): Promise<void> {
    await this.assertContactPlanNotDeleted(planId);

    return this.db.rls(async (tx) => {
      const [trustedContact] = await tx
        .select()
        .from(trustedContacts)
        .where(
          and(eq(trustedContacts.id, id), eq(trustedContacts.planId, planId)),
        );

      if (!trustedContact) {
        throw new NotFoundException('Trusted contact not found');
      }

      await tx
        .update(trustedContacts)
        .set({
          accessStatus: 'revoked_by_owner',
          revokedAt: new Date(),
        })
        .where(eq(trustedContacts.id, id));

      // Delete the contact's encrypted DEK copy if they had one (atomic with revoke)
      const dekCopyDeleted =
        await this.encryptionService.deleteDekCopyForContact(
          trustedContact,
          tx,
        );

      await this.activityLog.log(tx, {
        planId,
        action: 'updated',
        resourceType: 'trusted_contact',
        resourceId: id,
        details: { statusChange: 'revoked_by_owner', dekCopyDeleted },
      });

      this.logger.log(`Revoked trusted contact ${id} from plan ${planId}`);
    });
  }

  /**
   * Permanently delete a trusted contact and its associated DEK copies
   */
  async delete(id: string, planId: string): Promise<void> {
    await this.assertContactPlanNotDeleted(planId);

    return this.db.rls(async (tx) => {
      const [trustedContact] = await tx
        .select()
        .from(trustedContacts)
        .where(
          and(eq(trustedContacts.id, id), eq(trustedContacts.planId, planId)),
        );

      if (!trustedContact) {
        throw new NotFoundException('Trusted contact not found');
      }

      // Delete the contact's encrypted DEK copy if they had one (atomic with delete)
      const dekCopyDeleted =
        await this.encryptionService.deleteDekCopyForContact(
          trustedContact,
          tx,
        );

      // Hard delete the trusted contact record
      await tx.delete(trustedContacts).where(eq(trustedContacts.id, id));

      await this.activityLog.log(tx, {
        planId,
        action: 'deleted',
        resourceType: 'trusted_contact',
        resourceId: id,
        details: {
          email: trustedContact.email,
          previousStatus: trustedContact.accessStatus,
          dekCopyDeleted,
        },
      });

      this.logger.log(`Deleted trusted contact ${id} from plan ${planId}`);
    });
  }

  /**
   * Resend invitation email
   */
  async resendInvitation(id: string, planId: string): Promise<void> {
    await this.assertContactPlanNotDeleted(planId);

    return this.db.rls(async (tx) => {
      const [trustedContact] = await tx
        .select()
        .from(trustedContacts)
        .where(
          and(eq(trustedContacts.id, id), eq(trustedContacts.planId, planId)),
        );

      if (!trustedContact) {
        throw new NotFoundException('Trusted contact not found');
      }

      // Only allow resending for pending invitations
      if (trustedContact.accessStatus !== 'pending') {
        throw new BadRequestException(
          `Cannot resend invitation - status is ${trustedContact.accessStatus}`,
        );
      }

      // Get plan owner information
      const [plan] = await tx
        .select({
          ownerFirstName: users.firstName,
          ownerLastName: users.lastName,
          planType: plans.planType,
          forName: plans.forName,
          forLastName: plans.forLastName,
        })
        .from(plans)
        .innerJoin(users, eq(plans.userId, users.id))
        .where(and(eq(plans.id, planId), planIsLive()));

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      const { ownerName, dependentSubject } = this.invitationNames(plan);

      // Generate new invitation token
      const invitationToken = this.invitationTokenService.generateToken({
        trustedContactId: trustedContact.id,
        planId: trustedContact.planId,
        email: trustedContact.email,
      });

      const invitationUrl = `${this.invitationBaseUrl}/invitations/${invitationToken}`;

      // Send invitation email
      await this.emailService.sendInvitation({
        to: trustedContact.email,
        contactFirstName: trustedContact.firstName,
        ownerName,
        accessLevel: trustedContact.accessLevel as AccessLevel,
        accessTiming: trustedContact.accessTiming as
          | 'immediate'
          | 'upon_passing',
        invitationUrl,
        dependentSubject,
      });

      // Send push notification if the invitee is already a user
      await this.sendInvitationPushNotification(
        trustedContact.email,
        ownerName,
        planId,
        dependentSubject,
      );

      this.logger.log(`Resent invitation to ${trustedContact.email}`);
    });
  }

  /**
   * Serialize invitations to one plan for the rest of the transaction, so
   * parallel requests can't each see a free slot and together pass the limit.
   *
   * The key is namespaced like the other advisory locks ('plans:<userId>',
   * 'push-tokens:<userId>', 'reminder:<userId>'), so it can't be mistaken for
   * one of them.
   *
   * @param tx the transaction that will hold the lock
   * @param planId plan being invited to
   */
  private async lockPlanContacts(
    tx: DrizzleTransaction,
    planId: string,
  ): Promise<void> {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${'trusted-contacts:' + planId}))`,
    );
  }

  /**
   * Names used in an invitation's email and push notification.
   *
   * @param plan the plan's type and subject name, with its owner's name. Must
   *   not carry `forCalledName`: invitations go to someone other than the owner.
   * @returns the owner's full name ("Someone" when their account has no
   *   name), plus the plan's subject for a dependent plan (undefined for a
   *   self plan)
   */
  private invitationNames(plan: Omit<PlanDisplayInput, 'forCalledName'>): {
    ownerName: string;
    dependentSubject?: DependentPlanSubject;
  } {
    const display = getPlanDisplay(plan);

    return {
      ownerName: display.ownerFullName || UNNAMED_OWNER,
      dependentSubject: display.isDependent
        ? {
            fullName: display.subjectFullName,
            firstName: display.subjectFirstName,
          }
        : undefined,
    };
  }

  /**
   * Send a push notification to an invitee if they already have an account.
   * Errors are logged, not thrown (fire-and-forget).
   *
   * @param inviteeEmail email the invitation was sent to
   * @param ownerName full name of the plan's owner, who sent the invitation
   * @param planId plan the invitation is for
   * @param dependentSubject dependent plans only: the person the plan is about
   */
  private async sendInvitationPushNotification(
    inviteeEmail: string,
    ownerName: string,
    planId: string,
    dependentSubject?: DependentPlanSubject,
  ): Promise<void> {
    try {
      const [existingUser] = await this.db.bypassRls(async (tx) => {
        return tx
          .select({ id: users.id })
          .from(users)
          .where(sameEmail(users.email, inviteeEmail))
          .limit(1);
      });

      if (existingUser) {
        await this.pushNotifications.sendToUser(
          existingUser.id,
          "You've Been Invited",
          dependentSubject
            ? `${ownerName} invited you as a trusted contact for ${dependentSubject.fullName}'s plan.`
            : `${ownerName} invited you as a trusted contact.`,
          { type: 'invitation_received', planId },
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to send invitation push notification to ${inviteeEmail}`,
        error,
      );
    }
  }
}
