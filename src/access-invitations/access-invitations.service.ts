import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { ACTIVE_TRUSTED_CONTACT_STATUSES } from '../entitlements/entitlements.config';
import { ApiClsService } from '../lib/api-cls.service';
import {
  cleanNamePart,
  getPlanDisplay,
  OWNER_FACING_PLAN_COLUMNS,
  UNNAMED_OWNER,
} from '../plans/plan-display';
import { planIsLive } from '../plans/plans.constants';
import {
  plans,
  trustedContacts,
  users,
  encryptedDeks,
  type TrustedContact,
} from '../schema';
import {
  InvitationTokenPayload,
  InvitationTokenService,
} from '../trusted-contacts/invitation-token.service';
import { InvitationActionsService } from './invitation-actions.service';

export interface InvitationDetails {
  id: string;
  planId: string;
  /** The owner's "First Last", or "Someone" when their account has no name. */
  ownerName: string;
  /** 'self' (the plan is about its owner) or 'dependent'. */
  planType: string;
  /**
   * Dependent plans: first name of the person the plan is about. Null for a
   * self plan, and once the invitation is no longer pending or accepted.
   */
  forName: string | null;
  /**
   * Dependent plans: that person's last name, when the owner gave one. Null
   * under the same conditions as `forName`.
   */
  forLastName: string | null;
  accessLevel: string;
  accessTiming: string;
  accessStatus: string;
  contactEmail: string;
  contactFirstName: string;
  contactLastName: string;
}

@Injectable()
export class AccessInvitationsService {
  private readonly logger = new Logger(AccessInvitationsService.name);

  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
    private readonly emailService: EmailService,
    private readonly invitationTokenService: InvitationTokenService,
    private readonly activityLog: ActivityLogService,
    private readonly invitationActions: InvitationActionsService,
  ) {}

  /**
   * Get invitation details from token (public endpoint, no auth required).
   *
   * Anyone holding the link can call this, so it names the plan's subject
   * only while the invitation is pending or accepted.
   *
   * An invitation to a deleted plan reads as one that no longer exists, so
   * the link names neither the owner nor the plan's subject. It works again
   * if the owner restores the plan.
   *
   * @param token the signed invitation token from the link
   * @throws NotFoundException when the invitation no longer exists, or its
   *   plan is deleted
   * @throws UnauthorizedException when the token doesn't match the invitation
   */
  async getInvitationDetails(token: string): Promise<InvitationDetails> {
    // Verify and decode the token
    const payload = this.invitationTokenService.verifyToken(token);

    // Fetch invitation details using bypass RLS (public endpoint)
    return this.db.bypassRls(async (tx) => {
      const [result] = await tx
        .select({
          id: trustedContacts.id,
          planId: trustedContacts.planId,
          ownerFirstName: users.firstName,
          ownerLastName: users.lastName,
          planType: plans.planType,
          forName: plans.forName,
          forLastName: plans.forLastName,
          accessLevel: trustedContacts.accessLevel,
          accessTiming: trustedContacts.accessTiming,
          accessStatus: trustedContacts.accessStatus,
          contactEmail: trustedContacts.email,
          contactFirstName: trustedContacts.firstName,
          contactLastName: trustedContacts.lastName,
        })
        .from(trustedContacts)
        .innerJoin(plans, eq(trustedContacts.planId, plans.id))
        .innerJoin(users, eq(plans.userId, users.id))
        .where(
          and(eq(trustedContacts.id, payload.trustedContactId), planIsLive()),
        );

      if (!result) {
        throw new NotFoundException('Invitation not found');
      }

      // Verify email matches
      if (result.contactEmail !== payload.email) {
        throw new UnauthorizedException('Invalid invitation token');
      }

      // Step 1: the owner's name. Either part may be null.
      const ownerName = getPlanDisplay(result).ownerFullName || UNNAMED_OWNER;

      // Step 2: the subject's name, only while the invitation is live
      // (pending or accepted). After a decline or a revoke the link stops
      // naming them.
      const liveStatuses: readonly string[] = ACTIVE_TRUSTED_CONTACT_STATUSES;
      const namesSubject = liveStatuses.includes(result.accessStatus);

      return {
        id: result.id,
        planId: result.planId,
        ownerName,
        planType: result.planType,
        forName: namesSubject ? cleanNamePart(result.forName) || null : null,
        forLastName: namesSubject
          ? cleanNamePart(result.forLastName) || null
          : null,
        accessLevel: result.accessLevel,
        accessTiming: result.accessTiming,
        accessStatus: result.accessStatus,
        contactEmail: result.contactEmail,
        contactFirstName: result.contactFirstName,
        contactLastName: result.contactLastName,
      };
    });
  }

  /**
   * Accept an invitation (authenticated endpoint)
   * Links the trusted contact to the current user's Clerk ID
   *
   * NOTE: We intentionally do NOT verify that the accepting user's email
   * matches the invitation email. This allows a user to accept with a
   * different sign-in email than the one the plan owner invited, avoiding
   * confusion about mismatched emails.
   */
  async acceptInvitation(
    token: string,
  ): Promise<Omit<TrustedContact, 'notes'>> {
    const currentUserId = this.cls.requireUserId();
    // Verify token
    const payload = this.invitationTokenService.verifyToken(token);

    return this.db.bypassRls(async (tx) => {
      const trustedContact = await this.findAndValidatePendingContact(
        tx,
        payload,
      );
      return this.invitationActions.performAccept(
        tx,
        trustedContact,
        currentUserId,
      );
    });
  }

  /**
   * Decline an invitation (can be done before or after login)
   */
  async declineInvitation(token: string): Promise<void> {
    const payload = this.invitationTokenService.verifyToken(token);

    return this.db.bypassRls(async (tx) => {
      const trustedContact = await this.findAndValidatePendingContact(
        tx,
        payload,
      );
      return this.invitationActions.performDecline(tx, trustedContact);
    });
  }

  /**
   * Self-revoke access (authenticated endpoint)
   * Trusted contact removes their own access to a plan
   */
  async revokeOwnAccess(planId: string): Promise<void> {
    const currentUserId = this.cls.requireUserId();
    return this.db.bypassRls(async (tx) => {
      // Find the trusted contact record for this user and plan. A deleted
      // plan reads as one the user has no access to: the contact row is kept
      // as it is, so a restore brings their access back unchanged.
      const [found] = await tx
        .select({ trustedContact: trustedContacts })
        .from(trustedContacts)
        .innerJoin(plans, eq(plans.id, trustedContacts.planId))
        .where(
          and(
            eq(trustedContacts.planId, planId),
            eq(trustedContacts.clerkUserId, currentUserId),
            planIsLive(),
          ),
        );
      const trustedContact = found?.trustedContact;

      if (!trustedContact) {
        throw new NotFoundException(
          'You do not have access to this plan or access was already revoked',
        );
      }

      if (trustedContact.accessStatus !== 'accepted') {
        throw new BadRequestException('Can only revoke accepted access');
      }

      // Update status
      await tx
        .update(trustedContacts)
        .set({
          accessStatus: 'revoked_by_contact',
          revokedAt: new Date(),
        })
        .where(eq(trustedContacts.id, trustedContact.id));

      // Delete own DEK copies where I am the recipient for this plan
      await tx
        .delete(encryptedDeks)
        .where(
          and(
            eq(encryptedDeks.recipientId, currentUserId),
            eq(encryptedDeks.dekType, 'contact'),
            eq(encryptedDeks.planId, planId),
          ),
        );

      await this.activityLog.log(tx, {
        planId,
        action: 'updated',
        resourceType: 'trusted_contact',
        resourceId: trustedContact.id,
        details: { statusChange: 'revoked_by_contact', dekCopyDeleted: true },
      });

      this.logger.log(
        `User ${currentUserId} revoked their own access to plan ${planId}`,
      );

      // Notify plan owner if we have their email
      const [owner] = await tx
        .select({
          email: users.email,
          firstName: users.firstName,
          ...OWNER_FACING_PLAN_COLUMNS,
        })
        .from(plans)
        .innerJoin(users, eq(plans.userId, users.id))
        .where(eq(plans.id, planId));

      if (owner?.email) {
        try {
          const contactName =
            `${trustedContact.firstName} ${trustedContact.lastName}`.trim();
          await this.emailService.sendAccessRevokedByContact({
            to: owner.email,
            ownerFirstName: owner.firstName ?? 'there',
            contactName,
            revokedAt: new Date(),
            // Sent to the owner, so their called name for the subject is fine.
            planSubjectName: getPlanDisplay(owner).ownerFacingName ?? undefined,
          });
        } catch (error) {
          this.logger.error('Failed to send owner revoke notification', error);
        }
      }
    });
  }

  /**
   * Look up a trusted contact by token payload and validate it is pending.
   *
   * @throws NotFoundException when the invitation doesn't exist, or its plan
   *   is deleted (it can't be accepted or declined until the plan is back)
   */
  private async findAndValidatePendingContact(
    tx: DrizzleTransaction,
    payload: InvitationTokenPayload,
  ): Promise<TrustedContact> {
    const [found] = await tx
      .select({ trustedContact: trustedContacts })
      .from(trustedContacts)
      .innerJoin(plans, eq(plans.id, trustedContacts.planId))
      .where(
        and(eq(trustedContacts.id, payload.trustedContactId), planIsLive()),
      );
    const trustedContact = found?.trustedContact;

    if (!trustedContact) {
      throw new NotFoundException('Invitation not found');
    }

    if (trustedContact.email !== payload.email) {
      throw new UnauthorizedException('Invalid invitation token');
    }

    if (trustedContact.accessStatus !== 'pending') {
      throw new BadRequestException(
        `Invitation already ${trustedContact.accessStatus}`,
      );
    }

    return trustedContact;
  }
}
