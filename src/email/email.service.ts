import { Injectable, Logger } from '@nestjs/common';
import { render } from '@react-email/components';
import { ContactProperties, LoopsClient } from 'loops';
import { CreateEmailOptions, Resend } from 'resend';
import { ApiConfigService } from '../config/api-config.service';
import { redactText } from '../lib/sentry-redaction';
import { AccessLevel } from '../lib/types/cls';
import { DependentPlanSubject } from '../plans/plan-display';
import { AccessAcceptedEmail } from './templates/access-accepted';
import { AccessDeclinedEmail } from './templates/access-declined';
import { AccessRevokedByContactEmail } from './templates/access-revoked-by-contact';
import { InvitationImmediateEditEmail } from './templates/invitation-immediate-edit';
import { InvitationImmediateViewEmail } from './templates/invitation-immediate-view';
import { InvitationUponPassingEmail } from './templates/invitation-upon-passing';
import { EscrowEnabledEmail } from './templates/escrow-enabled';
import { EscrowRevokedEmail } from './templates/escrow-revoked';
import { KeyRecoveryEmail } from './templates/key-recovery';
import { PlanDeletedContactEmail } from './templates/plan-deleted-contact';
import { PlanDeletedOwnerEmail } from './templates/plan-deleted-owner';
import { PlanRestoredContactEmail } from './templates/plan-restored-contact';
import { planPropertiesFor, PlanProperties, PlanState } from './loops-plan';

export interface SendInvitationEmailData {
  to: string;
  contactFirstName: string;
  ownerName: string;
  accessLevel: AccessLevel;
  accessTiming: 'immediate' | 'upon_passing';
  invitationUrl: string;
  /**
   * Dependent plans only: the person the owner manages the plan for.
   * Omit for a self plan.
   */
  dependentSubject?: DependentPlanSubject;
}

/**
 * Fields shared by emails sent to a plan's owner about one of their plans.
 */
interface OwnerPlanEmailData {
  /**
   * Dependent plans only: what the owner calls the person the plan is about
   * (the called name, else the first name). Omit for a self plan, where the
   * email says "your". Only ever sent to the owner.
   *
   * The security alerts (key recovery, recovery turned on or off) name the
   * plan in the body only. Their subject lines are the same for every plan:
   * the called name is text the owner can edit, and it doesn't belong in a
   * security alert's subject.
   */
  planSubjectName?: string;
}

export interface SendAccessAcceptedEmailData extends OwnerPlanEmailData {
  to: string;
  ownerFirstName: string;
  contactName: string;
  accessLevel: AccessLevel;
  acceptedAt: Date;
}

export interface SendAccessDeclinedEmailData extends OwnerPlanEmailData {
  to: string;
  ownerFirstName: string;
  contactName: string;
  declinedAt: Date;
}

export interface SendAccessRevokedEmailData extends OwnerPlanEmailData {
  to: string;
  ownerFirstName: string;
  contactName: string;
  revokedAt: Date;
}

export interface SendRecoveryNotificationData extends OwnerPlanEmailData {
  to: string;
  firstName: string;
  ipAddress?: string;
  userAgent?: string;
  recoveredAt: Date;
}

export interface SendEscrowEnabledEmailData extends OwnerPlanEmailData {
  to: string;
  firstName: string;
  enabledAt: Date;
}

export interface SendEscrowRevokedEmailData extends OwnerPlanEmailData {
  to: string;
  firstName: string;
  revokedAt: Date;
}

export interface SendPlanDeletedOwnerEmailData extends OwnerPlanEmailData {
  to: string;
  firstName: string;
  /** When the plan stops being restorable and is removed for good. */
  restoreUntil: Date;
  /** IANA time zone to print `restoreUntil` in (the owner's, else 'UTC'). */
  timeZone: string;
}

/**
 * An email to an accepted trusted contact about the plan shared with them
 * being deleted or restored. Never carries the owner's private called name.
 */
export interface SendPlanContactNoticeEmailData {
  to: string;
  contactFirstName: string;
  /**
   * The plan owner's full name. Omit when their account has none: the email
   * then says "the plan's owner".
   */
  ownerName?: string;
  accessTiming: 'immediate' | 'upon_passing';
  /**
   * Dependent plans only: first name of the person the plan is about.
   * Omit for a self plan.
   */
  subjectFirstName?: string;
}

/**
 * How long one send may wait on the email provider before it counts as
 * failed, in milliseconds.
 */
export const EMAIL_SEND_TIMEOUT_MS = 15_000;

export interface UpdateSubscriberPropertiesData {
  email: string;
  userId: string;
  firstName: string | null;
  lastName: string | null;
  signedUpAt?: Date | null;
  /** The user's plan; planChangedAt only when the subscription row is new. */
  plan?: PlanProperties;
}

/**
 * Possessive for a plan in text sent to its owner.
 *
 * @param data email data; `planSubjectName` is set only for dependent plans
 * @returns "your" for a self plan, or e.g. "Mom's" for a dependent plan
 */
function ownerPlanPossessive(data: OwnerPlanEmailData): string {
  return data.planSubjectName ? `${data.planSubjectName}'s` : 'your';
}

@Injectable()
export class EmailService {
  private readonly logger = new Logger(EmailService.name);
  private readonly resend: Resend;
  private readonly loops: LoopsClient;
  private readonly fromInvite: string;
  private readonly fromUpdates: string;
  private readonly supportEmail: string;

  constructor(private readonly config: ApiConfigService) {
    this.resend = new Resend(this.config.get('RESEND_API_KEY'));
    const name = this.config.get('RESEND_FROM_NAME');
    this.fromInvite = `${name} <${this.config.get('RESEND_FROM_EMAIL_INVITE')}>`;
    this.fromUpdates = `${name} <${this.config.get('RESEND_FROM_EMAIL_UPDATES')}>`;
    this.supportEmail = this.config.get('SUPPORT_EMAIL');

    this.loops = new LoopsClient(this.config.get('LOOPS_API_KEY'));
  }

  /**
   * Send invitation email to trusted contact.
   * For a dependent plan the email says who invited them and whose plan it is.
   */
  async sendInvitation(data: SendInvitationEmailData): Promise<void> {
    try {
      let emailHtml: string;
      let subject: string;
      const { ownerName, dependentSubject } = data;

      if (data.accessTiming === 'upon_passing') {
        // Upon passing invitation
        emailHtml = await render(
          InvitationUponPassingEmail({
            contactFirstName: data.contactFirstName,
            ownerName,
            invitationUrl: data.invitationUrl,
            dependentSubject,
          }),
        );
        subject = dependentSubject
          ? `${ownerName} designated you as a trusted contact for ${dependentSubject.fullName}'s legacy plan`
          : `You've been designated as a trusted contact for ${ownerName}'s legacy plan`;
      } else if (data.accessLevel === 'full_edit') {
        // Immediate edit access
        emailHtml = await render(
          InvitationImmediateEditEmail({
            contactFirstName: data.contactFirstName,
            ownerName,
            invitationUrl: data.invitationUrl,
            dependentSubject,
          }),
        );
        subject = dependentSubject
          ? `${ownerName} invited you to help manage ${dependentSubject.fullName}'s Legacy Made plan`
          : `You've been invited to help manage ${ownerName}'s Legacy Made plan`;
      } else {
        // Immediate view access (full_view or limited_view)
        emailHtml = await render(
          InvitationImmediateViewEmail({
            contactFirstName: data.contactFirstName,
            ownerName,
            accessLevel: data.accessLevel,
            invitationUrl: data.invitationUrl,
            dependentSubject,
          }),
        );
        subject = dependentSubject
          ? `${ownerName} invited you to view ${dependentSubject.fullName}'s Legacy Made plan`
          : `You've been invited to view ${ownerName}'s Legacy Made plan`;
      }

      await this.resend.emails.send({
        from: this.fromInvite,
        replyTo: this.supportEmail,
        to: data.to,
        subject,
        html: emailHtml,
      });

      this.logger.log(`Invitation email sent to ${data.to}`);
    } catch (error) {
      this.logger.error(`Failed to send invitation email to ${data.to}`, error);
      throw error;
    }
  }

  /**
   * Notify plan owner that their invitation was accepted
   */
  async sendAccessAccepted(data: SendAccessAcceptedEmailData): Promise<void> {
    try {
      const emailHtml = await render(
        AccessAcceptedEmail({
          ownerFirstName: data.ownerFirstName,
          contactName: data.contactName,
          accessLevel: data.accessLevel,
          acceptedAt: data.acceptedAt,
          planSubjectName: data.planSubjectName,
        }),
      );

      await this.resend.emails.send({
        from: this.fromUpdates,
        replyTo: this.supportEmail,
        to: data.to,
        subject: `${data.contactName} accepted your invitation to access ${ownerPlanPossessive(data)} Legacy Made plan`,
        html: emailHtml,
      });

      this.logger.log(`Access accepted notification sent to ${data.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send access accepted email to ${data.to}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Notify plan owner that their invitation was declined
   */
  async sendAccessDeclined(data: SendAccessDeclinedEmailData): Promise<void> {
    try {
      const emailHtml = await render(
        AccessDeclinedEmail({
          ownerFirstName: data.ownerFirstName,
          contactName: data.contactName,
          declinedAt: data.declinedAt,
          planSubjectName: data.planSubjectName,
        }),
      );

      await this.resend.emails.send({
        from: this.fromUpdates,
        replyTo: this.supportEmail,
        to: data.to,
        subject: `${data.contactName} declined your invitation to access ${ownerPlanPossessive(data)} Legacy Made plan`,
        html: emailHtml,
      });

      this.logger.log(`Access declined notification sent to ${data.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send access declined email to ${data.to}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Notify plan owner that a contact revoked their own access
   */
  async sendAccessRevokedByContact(
    data: SendAccessRevokedEmailData,
  ): Promise<void> {
    try {
      const emailHtml = await render(
        AccessRevokedByContactEmail({
          ownerFirstName: data.ownerFirstName,
          contactName: data.contactName,
          revokedAt: data.revokedAt,
          planSubjectName: data.planSubjectName,
        }),
      );

      await this.resend.emails.send({
        from: this.fromUpdates,
        replyTo: this.supportEmail,
        to: data.to,
        subject: `${data.contactName} has removed their access to ${ownerPlanPossessive(data)} Legacy Made plan`,
        html: emailHtml,
      });

      this.logger.log(`Access revoked notification sent to ${data.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send access revoked email to ${data.to}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Notify user that a key recovery was performed on their account
   */
  async sendRecoveryNotification(
    data: SendRecoveryNotificationData,
  ): Promise<void> {
    try {
      const emailHtml = await render(
        KeyRecoveryEmail({
          firstName: data.firstName,
          ipAddress: data.ipAddress,
          userAgent: data.userAgent,
          recoveredAt: data.recoveredAt,
          supportEmail: this.supportEmail,
          planSubjectName: data.planSubjectName,
        }),
      );

      await this.resend.emails.send({
        from: this.fromUpdates,
        replyTo: this.supportEmail,
        to: data.to,
        // Static for every plan; see OwnerPlanEmailData.planSubjectName.
        subject: 'Key recovery performed on your Legacy Made account',
        html: emailHtml,
      });

      this.logger.log(`Recovery notification sent to ${data.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send recovery notification to ${data.to}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Notify user that KMS escrow recovery was enabled on their account
   */
  async sendEscrowEnabledNotification(
    data: SendEscrowEnabledEmailData,
  ): Promise<void> {
    try {
      const emailHtml = await render(
        EscrowEnabledEmail({
          firstName: data.firstName,
          enabledAt: data.enabledAt,
          supportEmail: this.supportEmail,
          planSubjectName: data.planSubjectName,
        }),
      );

      await this.resend.emails.send({
        from: this.fromUpdates,
        replyTo: this.supportEmail,
        to: data.to,
        // Static for every plan; see OwnerPlanEmailData.planSubjectName.
        subject: 'Legacy Made recovery has been turned on',
        html: emailHtml,
      });

      this.logger.log(`Escrow enabled notification sent to ${data.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send escrow enabled notification to ${data.to}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Notify user that KMS escrow recovery was disabled on their account
   */
  async sendEscrowRevokedNotification(
    data: SendEscrowRevokedEmailData,
  ): Promise<void> {
    try {
      const emailHtml = await render(
        EscrowRevokedEmail({
          firstName: data.firstName,
          revokedAt: data.revokedAt,
          supportEmail: this.supportEmail,
          planSubjectName: data.planSubjectName,
        }),
      );

      await this.resend.emails.send({
        from: this.fromUpdates,
        replyTo: this.supportEmail,
        to: data.to,
        // Static for every plan; see OwnerPlanEmailData.planSubjectName.
        subject: 'Legacy Made recovery has been turned off',
        html: emailHtml,
      });

      this.logger.log(`Escrow revoked notification sent to ${data.to}`);
    } catch (error) {
      this.logger.error(
        `Failed to send escrow revoked notification to ${data.to}`,
        error,
      );
      throw error;
    }
  }

  /**
   * Tell a plan's owner that one of their plans was deleted, and until when
   * it can be restored.
   *
   * Logs nothing, because all it knows about the recipient is the address.
   * The caller logs the outcome by plan id.
   *
   * @throws when the email wasn't accepted (see `sendOrThrow`)
   */
  async sendPlanDeletedToOwner(
    data: SendPlanDeletedOwnerEmailData,
  ): Promise<void> {
    const emailHtml = await render(
      PlanDeletedOwnerEmail({
        firstName: data.firstName,
        restoreUntil: data.restoreUntil,
        timeZone: data.timeZone,
        supportEmail: this.supportEmail,
        planSubjectName: data.planSubjectName,
      }),
    );

    await this.sendOrThrow({
      from: this.fromUpdates,
      replyTo: this.supportEmail,
      to: data.to,
      // Static for every plan; see OwnerPlanEmailData.planSubjectName.
      subject: 'A plan was deleted from your Legacy Made account',
      html: emailHtml,
    });
  }

  /**
   * Tell an accepted trusted contact that a plan they are a trusted contact
   * for was removed by its owner.
   *
   * Logs nothing, because all it knows about the recipient is the address.
   * The caller logs the outcome by plan and contact id.
   *
   * @throws when the email wasn't accepted (see `sendOrThrow`)
   */
  async sendPlanDeletedToContact(
    data: SendPlanContactNoticeEmailData,
  ): Promise<void> {
    const emailHtml = await render(
      PlanDeletedContactEmail({
        contactFirstName: data.contactFirstName,
        ownerName: data.ownerName,
        accessTiming: data.accessTiming,
        subjectFirstName: data.subjectFirstName,
      }),
    );

    await this.sendOrThrow({
      from: this.fromUpdates,
      replyTo: this.supportEmail,
      to: data.to,
      // The owner's name only, like the invitation subjects. The plan's
      // subject is named in the body.
      subject: data.ownerName
        ? `${data.ownerName} removed a Legacy Made plan you're a trusted contact for`
        : "A Legacy Made plan you're a trusted contact for was removed",
      html: emailHtml,
    });
  }

  /**
   * Tell an accepted trusted contact that a plan they are a trusted contact
   * for was restored by its owner.
   *
   * Logs nothing, because all it knows about the recipient is the address.
   * The caller logs the outcome by plan and contact id.
   *
   * @throws when the email wasn't accepted (see `sendOrThrow`)
   */
  async sendPlanRestoredToContact(
    data: SendPlanContactNoticeEmailData,
  ): Promise<void> {
    const emailHtml = await render(
      PlanRestoredContactEmail({
        contactFirstName: data.contactFirstName,
        ownerName: data.ownerName,
        accessTiming: data.accessTiming,
        subjectFirstName: data.subjectFirstName,
      }),
    );

    await this.sendOrThrow({
      from: this.fromUpdates,
      replyTo: this.supportEmail,
      to: data.to,
      // The owner's name only, like the invitation subjects. The plan's
      // subject is named in the body.
      subject: data.ownerName
        ? `${data.ownerName} restored a Legacy Made plan you're a trusted contact for`
        : "A Legacy Made plan you're a trusted contact for was restored",
      html: emailHtml,
    });
  }

  /**
   * Send one email through Resend, and throw when it wasn't accepted.
   *
   * - The Resend SDK never rejects. A refused send, a rate limit and a
   *   network failure all resolve with `error` set, so the result is checked.
   * - The SDK's request has no time limit, so one is applied here. A send
   *   that runs out of time is reported as failed, though the provider may
   *   still deliver it.
   * - The thrown message never holds an email address.
   *
   * @param email the message to send
   * @throws when Resend answers with an error, or doesn't answer within
   *   EMAIL_SEND_TIMEOUT_MS
   */
  private async sendOrThrow(email: CreateEmailOptions): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const outOfTime = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `The email provider did not answer within ${EMAIL_SEND_TIMEOUT_MS} ms`,
            ),
          ),
        EMAIL_SEND_TIMEOUT_MS,
      );
    });

    try {
      const { error } = await Promise.race([
        this.resend.emails.send(email),
        outOfTime,
      ]);
      if (error) {
        throw new Error(
          `The email provider did not accept the email: ${error.name} ` +
            `(status ${error.statusCode ?? 'none'}): ${redactText(error.message)}`,
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async updateSubscriberProperties(data: UpdateSubscriberPropertiesData) {
    const properties: ContactProperties = {
      appUserId: data.userId,
    };

    if (data.signedUpAt) {
      properties.appSignedUpAt = data.signedUpAt.toISOString();
    }

    if (data.firstName) {
      properties.firstName = data.firstName;
    }

    if (data.lastName) {
      properties.lastName = data.lastName;
    }

    await this.loops.updateContact({
      email: data.email,
      properties: { ...properties, ...toLoopsPlan(data.plan) },
    });
  }

  /**
   * Send the Loops event that starts the app's welcome series.
   * - Call once per person, at sign-up. An event also reaches someone who was
   *   already a contact (e.g. from the website), whom Loops' "Contact added"
   *   trigger misses.
   * - Call after updateSubscriberProperties, so the workflow sees appUserId.
   * @param email - the new user's email
   */
  async sendSignedUpEvent(email: string) {
    await this.loops.sendEvent({ email, eventName: 'appSignedUp' });
  }

  /**
   * Bring a user's Loops contact in line with their stored plan.
   * - Updates only when planTier or subscriptionActive differs, or the
   *   contact has no planChangedAt yet.
   * - Only updates an existing contact: Loops' update call would otherwise
   *   create one, which could start the welcome series for an old user.
   * - Throws on a Loops error; callers decide whether to catch.
   * @param state - the user's stored plan and email
   * @param planChangedAt - sent with an update
   * @param apply - false to report the outcome without writing
   */
  async syncContactPlan(
    state: PlanState,
    planChangedAt: Date,
    apply = true,
  ): Promise<PlanSyncOutcome> {
    if (!state.email) return 'noEmail';
    const [contact] = await this.loops.findContact({ email: state.email });
    if (!contact) return 'noContact';
    const plan = planPropertiesFor(state);
    if (
      contact.planTier === plan.planTier &&
      // String() in case Loops returns a boolean property as a string.
      String(contact.subscriptionActive) === String(plan.subscriptionActive) &&
      contact.planChangedAt
    ) {
      return 'inSync';
    }
    if (apply) {
      await this.loops.updateContact({
        email: state.email,
        properties: toLoopsPlan({ ...plan, planChangedAt }),
      });
    }
    return 'updated';
  }
}

/** What syncContactPlan found or did for one user. */
export type PlanSyncOutcome = 'noEmail' | 'noContact' | 'inSync' | 'updated';

/** Loops contact properties for a plan; dates go as ISO 8601 strings. */
function toLoopsPlan(plan: PlanProperties | undefined): ContactProperties {
  if (!plan) return {};
  const { planChangedAt, ...rest } = plan;
  return planChangedAt
    ? { ...rest, planChangedAt: planChangedAt.toISOString() }
    : rest;
}
