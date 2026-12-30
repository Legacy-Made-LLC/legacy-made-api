import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { toPlainText } from '@react-email/components';
import { LoopsClient } from 'loops';
import { ApiConfigService } from '../config/api-config.service';
import { SUBSCRIPTION_GRACE_PERIOD_MS } from '../entitlements/entitlements.config';
import { EMAIL_SEND_TIMEOUT_MS, EmailService } from './email.service';
import { planPropertiesFor, PlanState } from './loops-plan';

const DAY_MS = 24 * 60 * 60 * 1000;

function makePlanState(overrides: Partial<PlanState> = {}): PlanState {
  return {
    userId: 'user-1',
    email: 'member@example.com',
    tier: 'free',
    status: null,
    currentPeriodEnd: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

interface SentEmail {
  from: string;
  replyTo: string;
  to: string;
  subject: string;
  html: string;
}

/**
 * What the Resend SDK's `emails.send` resolves with. It never rejects: a
 * refused send, a rate limit and a network failure all resolve with `error`.
 */
type SendResult =
  | { data: { id: string }; error: null }
  | {
      data: null;
      error: { name: string; statusCode: number | null; message: string };
    };

const mockSend = jest.fn<Promise<SendResult>, [SentEmail]>();

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: { send: mockSend },
  })),
}));

// The real `render` loads react-dom/server with a dynamic import(), which
// Jest's CommonJS runtime can't do. Render the same element tree to static
// HTML instead; the text is identical.
jest.mock('@react-email/components', () => {
  const actual = jest.requireActual<typeof import('@react-email/components')>(
    '@react-email/components',
  );
  const { renderToStaticMarkup } =
    jest.requireActual<typeof import('react-dom/server')>('react-dom/server');

  return {
    ...actual,
    render: jest.fn((node: React.ReactNode) =>
      Promise.resolve(renderToStaticMarkup(node)),
    ),
  };
});

/**
 * The subject and readable text of the only email sent in the current test.
 *
 * @returns
 * - subject: the subject line
 * - preview: the inbox preview text (hidden in the body)
 * - text: the body as plain text, with every run of whitespace (including
 *   line wraps) collapsed to one space
 */
function sentEmail(): { subject: string; preview: string; text: string } {
  expect(mockSend).toHaveBeenCalledTimes(1);
  const [email] = mockSend.mock.calls[0];
  const [, preview = ''] =
    /data-skip-in-text="true">([^<]*)</.exec(email.html) ?? [];

  return {
    subject: email.subject,
    preview: preview.replaceAll('&#x27;', "'"),
    text: toPlainText(email.html).replace(/\s+/g, ' '),
  };
}

/**
 * A template heading as it appears in the plain-text body.
 *
 * @param heading the heading as written in the template
 * @returns the heading in upper case, which is how plain text prints an h1
 */
function asPlainTextHeading(heading: string): string {
  return heading.toUpperCase();
}

describe('EmailService', () => {
  let service: EmailService;

  const mockConfigService = {
    get: jest.fn((key: string) => {
      const config = {
        RESEND_API_KEY: 're_test_key',
        RESEND_FROM_EMAIL_INVITE: 'invite@notify.example.com',
        RESEND_FROM_EMAIL_UPDATES: 'updates@notify.example.com',
        RESEND_FROM_NAME: 'Test App',
        LOOPS_API_KEY: 'test_loops_key',
        SUPPORT_EMAIL: 'support@example.com',
      };
      return config[key];
    }),
  };

  beforeEach(async () => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailService,
        {
          provide: ApiConfigService,
          useValue: mockConfigService,
        },
      ],
    }).compile();

    service = module.get<EmailService>(EmailService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('sendInvitation', () => {
    const invitation = {
      to: 'dana@example.com',
      contactFirstName: 'Dana',
      ownerName: 'Sam Rivera',
      invitationUrl: 'https://app.example.com/invitations/token',
    };
    const dependentSubject = { fullName: 'Linda Rivera', firstName: 'Linda' };

    describe('edit access', () => {
      const editInvitation = {
        ...invitation,
        accessLevel: 'full_edit' as const,
        accessTiming: 'immediate' as const,
      };

      it('keeps the self plan wording', async () => {
        await service.sendInvitation(editInvitation);

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "You've been invited to help manage Sam Rivera's Legacy Made plan",
        );
        expect(preview).toBe(
          'Sam Rivera would like your help with their Legacy Made plan',
        );
        expect(text).toContain(
          asPlainTextHeading('Sam Rivera would like your help with their plan'),
        );
        expect(text).toContain(
          "Sam Rivera has invited you to help manage their Legacy Made plan. You'll be able to add, update, and organize their important information, wishes, and messages alongside them.",
        );
      });

      it('says who invited them and whose plan it is for a dependent plan', async () => {
        await service.sendInvitation({ ...editInvitation, dependentSubject });

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "Sam Rivera invited you to help manage Linda Rivera's Legacy Made plan",
        );
        expect(preview).toBe(
          "Sam Rivera would like your help with Linda Rivera's Legacy Made plan",
        );
        expect(text).toContain(
          asPlainTextHeading(
            "Sam Rivera would like your help with Linda Rivera's plan",
          ),
        );
        expect(text).toContain(
          "Sam Rivera manages a Legacy Made plan for Linda and has invited you to help manage it. You'll be able to add, update, and organize Linda's important information, wishes, and messages alongside Sam Rivera.",
        );
        expect(text).not.toContain('their Legacy Made plan');
      });
    });

    describe('view access', () => {
      const viewInvitation = {
        ...invitation,
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
      };

      it('keeps the self plan wording', async () => {
        await service.sendInvitation(viewInvitation);

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "You've been invited to view Sam Rivera's Legacy Made plan",
        );
        expect(preview).toBe(
          'Sam Rivera has shared their Legacy Made plan with you',
        );
        expect(text).toContain(
          asPlainTextHeading('Sam Rivera has shared their plan with you'),
        );
        expect(text).toContain(
          'Sam Rivera has invited you to view all information in their legacy plan, including important entries, wishes, and messages. This is their way of keeping you connected to what matters most to them.',
        );
      });

      it('keeps the self plan wording for limited view', async () => {
        await service.sendInvitation({
          ...viewInvitation,
          accessLevel: 'limited_view',
        });

        const { subject, text } = sentEmail();
        expect(subject).toBe(
          "You've been invited to view Sam Rivera's Legacy Made plan",
        );
        expect(text).toContain(
          'Sam Rivera has invited you to view wishes and personal messages. This is their way of keeping you connected to what matters most to them.',
        );
      });

      it('says who invited them and whose plan it is for a dependent plan', async () => {
        await service.sendInvitation({ ...viewInvitation, dependentSubject });

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "Sam Rivera invited you to view Linda Rivera's Legacy Made plan",
        );
        expect(preview).toBe(
          "Sam Rivera has shared Linda Rivera's Legacy Made plan with you",
        );
        expect(text).toContain(
          asPlainTextHeading(
            "Sam Rivera has shared Linda Rivera's plan with you",
          ),
        );
        expect(text).toContain(
          'Sam Rivera manages a Legacy Made plan for Linda and has invited you to view everything in it, including important entries, wishes, and messages. This is a way of keeping you connected to what matters most to Linda.',
        );
        // One name for the product's plan, not "Legacy Made plan" and "legacy plan".
        expect(text).not.toContain('legacy plan');
      });

      it('names the subject for limited view of a dependent plan', async () => {
        await service.sendInvitation({
          ...viewInvitation,
          accessLevel: 'limited_view',
          dependentSubject,
        });

        expect(sentEmail().text).toContain(
          "Sam Rivera manages a Legacy Made plan for Linda and has invited you to view Linda's wishes and personal messages.",
        );
      });
    });

    describe('access upon passing', () => {
      const uponPassingInvitation = {
        ...invitation,
        accessLevel: 'full_view' as const,
        accessTiming: 'upon_passing' as const,
      };

      it('keeps the self plan wording', async () => {
        await service.sendInvitation(uponPassingInvitation);

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "You've been designated as a trusted contact for Sam Rivera's legacy plan",
        );
        expect(preview).toBe('Sam Rivera has chosen you as a trusted contact');
        expect(text).toContain(
          asPlainTextHeading('Sam Rivera has chosen you as a trusted contact'),
        );
        expect(text).toContain(
          "Sam Rivera has designated you as a trusted contact for their Legacy Made plan. When the time comes, you'll be given access to the information they've prepared for you.",
        );
        expect(text).toContain(
          'Thank you for being someone Sam Rivera trusts.',
        );
        expect(text).not.toContain('passing');
      });

      it("says access begins after the subject's passing for a dependent plan", async () => {
        await service.sendInvitation({
          ...uponPassingInvitation,
          dependentSubject,
        });

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "Sam Rivera designated you as a trusted contact for Linda Rivera's legacy plan",
        );
        expect(preview).toBe(
          "Sam Rivera has chosen you as a trusted contact for Linda Rivera's plan",
        );
        expect(text).toContain(
          asPlainTextHeading(
            "Sam Rivera has chosen you as a trusted contact for Linda Rivera's plan",
          ),
        );
        expect(text).toContain(
          "Sam Rivera manages a Legacy Made plan for Linda and has designated you as a trusted contact for it. When the time comes, after Linda's passing, you'll be given access to the information prepared for you.",
        );
        expect(text).toContain(
          'Thank you for being someone Sam Rivera trusts.',
        );
        expect(text).not.toContain("Sam Rivera's passing");
      });
    });

    it("uses 's after a name that ends in s", async () => {
      await service.sendInvitation({
        ...invitation,
        accessLevel: 'full_view',
        accessTiming: 'immediate',
        dependentSubject: { fullName: 'Lois Hays', firstName: 'Lois' },
      });

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        "Sam Rivera invited you to view Lois Hays's Legacy Made plan",
      );
      expect(text).toContain(
        'Sam Rivera manages a Legacy Made plan for Lois and has invited you to view everything in it',
      );
      expect(text).toContain('what matters most to Lois.');
    });
  });

  describe('sendAccessAccepted', () => {
    const accepted = {
      to: 'sam@example.com',
      ownerFirstName: 'Sam',
      contactName: 'Dana Okafor',
      accessLevel: 'full_view' as const,
      acceptedAt: new Date('2026-02-25T14:30:00Z'),
    };

    it('keeps the self plan wording', async () => {
      await service.sendAccessAccepted(accepted);

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        'Dana Okafor accepted your invitation to access your Legacy Made plan',
      );
      expect(text).toContain(
        'Dana Okafor has accepted your invitation and can now view all information in your plan.',
      );
    });

    it("names the plan by the owner's name for its subject on a dependent plan", async () => {
      await service.sendAccessAccepted({
        ...accepted,
        planSubjectName: 'Mom',
      });

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        "Dana Okafor accepted your invitation to access Mom's Legacy Made plan",
      );
      expect(text).toContain(
        "Dana Okafor has accepted your invitation and can now view all information in Mom's plan.",
      );
      expect(text).not.toContain('your plan');
    });

    it.each([
      ['full_edit', "can now view and edit Mom's plan."],
      ['limited_view', "can now view Mom's wishes and messages."],
    ] as const)(
      'describes %s access to a dependent plan',
      async (accessLevel, sentence) => {
        await service.sendAccessAccepted({
          ...accepted,
          accessLevel,
          planSubjectName: 'Mom',
        });

        expect(sentEmail().text).toContain(sentence);
      },
    );
  });

  describe('sendAccessDeclined', () => {
    const declined = {
      to: 'sam@example.com',
      ownerFirstName: 'Sam',
      contactName: 'Dana Okafor',
      declinedAt: new Date('2026-02-25T14:30:00Z'),
    };

    it('keeps the self plan wording', async () => {
      await service.sendAccessDeclined(declined);

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        'Dana Okafor declined your invitation to access your Legacy Made plan',
      );
      expect(text).toContain(
        'Dana Okafor has declined your invitation to access your Legacy Made plan.',
      );
    });

    it("names the plan by the owner's name for its subject on a dependent plan", async () => {
      await service.sendAccessDeclined({
        ...declined,
        planSubjectName: 'Mom',
      });

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        "Dana Okafor declined your invitation to access Mom's Legacy Made plan",
      );
      expect(text).toContain(
        "Dana Okafor has declined your invitation to access Mom's Legacy Made plan.",
      );
    });
  });

  describe('sendAccessRevokedByContact', () => {
    const revoked = {
      to: 'sam@example.com',
      ownerFirstName: 'Sam',
      contactName: 'Dana Okafor',
      revokedAt: new Date('2026-02-25T14:30:00Z'),
    };

    it('keeps the self plan wording', async () => {
      await service.sendAccessRevokedByContact(revoked);

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        'Dana Okafor has removed their access to your Legacy Made plan',
      );
      expect(text).toContain(
        'Dana Okafor has chosen to remove their access to your Legacy Made plan. They will no longer be able to view or edit your plan information.',
      );
    });

    it("names the plan by the owner's name for its subject on a dependent plan", async () => {
      await service.sendAccessRevokedByContact({
        ...revoked,
        planSubjectName: 'Mom',
      });

      const { subject, text } = sentEmail();
      expect(subject).toBe(
        "Dana Okafor has removed their access to Mom's Legacy Made plan",
      );
      expect(text).toContain(
        "Dana Okafor has chosen to remove their access to Mom's Legacy Made plan. They will no longer be able to view or edit Mom's plan information.",
      );
    });
  });

  describe('sendRecoveryNotification', () => {
    const recovery = {
      to: 'sam@example.com',
      firstName: 'Sam',
      ipAddress: '203.0.113.7',
      userAgent: 'TestAgent/1.0',
      recoveredAt: new Date('2026-03-04T14:30:00Z'),
    };

    it('keeps the self plan wording', async () => {
      await service.sendRecoveryNotification(recovery);

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe(
        'Key recovery performed on your Legacy Made account',
      );
      expect(preview).toBe('A key recovery was performed on your account');
      expect(text).toContain(
        'A key recovery was performed on your Legacy Made account. If you initiated this recovery, no action is needed.',
      );
    });

    it('names a dependent plan in the body, never in the subject', async () => {
      await service.sendRecoveryNotification({
        ...recovery,
        planSubjectName: 'Mom',
      });

      const { subject, preview, text } = sentEmail();
      // Same subject as a self plan: the called name is owner-editable text.
      expect(subject).toBe(
        'Key recovery performed on your Legacy Made account',
      );
      expect(preview).toBe(
        "A key recovery was performed for Mom's Legacy Made plan",
      );
      expect(text).toContain(
        "A key recovery was performed for Mom's Legacy Made plan. If you initiated this recovery, no action is needed.",
      );
    });
  });

  describe('sendEscrowEnabledNotification', () => {
    const enabled = {
      to: 'sam@example.com',
      firstName: 'Sam',
      enabledAt: new Date('2026-03-11T14:30:00Z'),
    };

    it('keeps the self plan wording', async () => {
      await service.sendEscrowEnabledNotification(enabled);

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe('Legacy Made recovery has been turned on');
      expect(preview).toBe(
        'Legacy Made recovery has been turned on for your account',
      );
      expect(text).toContain(
        'Legacy Made recovery has been turned on for your account. This means that if you ever lose access to all of your devices, Legacy Made can help you recover your encrypted data.',
      );
    });

    it('names a dependent plan in the body, never in the subject', async () => {
      await service.sendEscrowEnabledNotification({
        ...enabled,
        planSubjectName: 'Mom',
      });

      const { subject, preview, text } = sentEmail();
      // Same subject as a self plan: the called name is owner-editable text.
      expect(subject).toBe('Legacy Made recovery has been turned on');
      expect(preview).toBe(
        "Legacy Made recovery has been turned on for Mom's plan",
      );
      expect(text).toContain(
        "Legacy Made recovery has been turned on for Mom's plan. This means that if you ever lose access to all of your devices, Legacy Made can help you recover your encrypted data.",
      );
    });
  });

  describe('sendEscrowRevokedNotification', () => {
    const revoked = {
      to: 'sam@example.com',
      firstName: 'Sam',
      revokedAt: new Date('2026-03-11T14:30:00Z'),
    };

    it('keeps the self plan wording', async () => {
      await service.sendEscrowRevokedNotification(revoked);

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe('Legacy Made recovery has been turned off');
      expect(preview).toBe(
        'Legacy Made recovery has been turned off for your account',
      );
      expect(text).toContain(
        'Legacy Made recovery has been turned off for your account. This means your plan data is now fully private to you — Legacy Made has no way to access or read it.',
      );
    });

    it('names a dependent plan in the body, never in the subject', async () => {
      await service.sendEscrowRevokedNotification({
        ...revoked,
        planSubjectName: 'Mom',
      });

      const { subject, preview, text } = sentEmail();
      // Same subject as a self plan: the called name is owner-editable text.
      expect(subject).toBe('Legacy Made recovery has been turned off');
      expect(preview).toBe(
        "Legacy Made recovery has been turned off for Mom's plan",
      );
      expect(text).toContain(
        "Legacy Made recovery has been turned off for Mom's plan. This means Mom's plan data is now fully private to you — Legacy Made has no way to access or read it.",
      );
    });
  });

  describe('sendPlanDeletedToOwner', () => {
    const deleted = {
      to: 'sam@example.com',
      firstName: 'Sam',
      restoreUntil: new Date('2027-01-08T21:30:00Z'),
      timeZone: 'America/Denver',
    };

    it('tells the owner their own plan was deleted and until when it can be restored', async () => {
      await service.sendPlanDeletedToOwner(deleted);

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe('A plan was deleted from your Legacy Made account');
      expect(preview).toBe(
        'You can restore it until January 8, 2027 at 2:30 PM MST',
      );
      expect(text).toContain(asPlainTextHeading('A plan was deleted'));
      expect(text).toContain('Hi Sam,');
      expect(text).toContain(
        'Your own plan was deleted from your Legacy Made account.',
      );
      expect(text).toContain(
        'Nothing has been removed yet. You can restore the plan, with everything in it, from the Legacy Made app until January 8, 2027 at 2:30 PM MST. After that, the plan and everything in it will be removed for good.',
      );
      expect(text).toContain(
        "While the plan is deleted, the people you shared it with can't open it. If you restore it, their access comes back as it was.",
      );
      expect(text).toContain('support@example.com');
    });

    it('names a dependent plan in the body, never in the subject', async () => {
      await service.sendPlanDeletedToOwner({
        ...deleted,
        planSubjectName: 'Mom',
      });

      const { subject, preview, text } = sentEmail();
      // Same subject as a self plan: the called name is owner-editable text.
      expect(subject).toBe('A plan was deleted from your Legacy Made account');
      expect(preview).not.toContain('Mom');
      expect(text).toContain(
        "Mom's plan was deleted from your Legacy Made account.",
      );
    });

    it('prints the deadline in the owner’s time zone', async () => {
      await service.sendPlanDeletedToOwner({
        ...deleted,
        timeZone: 'America/New_York',
      });

      expect(sentEmail().text).toContain(
        'until January 8, 2027 at 4:30 PM EST.',
      );
    });

    it('prints the deadline in UTC when the stored time zone is not a real one', async () => {
      await service.sendPlanDeletedToOwner({
        ...deleted,
        timeZone: 'Not/A_Zone',
      });

      expect(sentEmail().text).toContain(
        'until January 8, 2027 at 9:30 PM UTC.',
      );
    });

    it('goes to the owner from the updates address, with replies to support', async () => {
      await service.sendPlanDeletedToOwner(deleted);

      expect(mockSend.mock.calls[0][0]).toMatchObject({
        from: 'Test App <updates@notify.example.com>',
        replyTo: 'support@example.com',
        to: 'sam@example.com',
      });
    });

    it('throws when the provider answers with an error, for the caller to log', async () => {
      mockSend.mockResolvedValue({
        data: null,
        error: {
          name: 'rate_limit_exceeded',
          statusCode: 429,
          message: 'Too many requests',
        },
      });

      await expect(service.sendPlanDeletedToOwner(deleted)).rejects.toThrow(
        'The email provider did not accept the email: rate_limit_exceeded (status 429): Too many requests',
      );
    });

    it('throws when the request never reached the provider', async () => {
      // What the SDK resolves with when fetch itself fails.
      mockSend.mockResolvedValue({
        data: null,
        error: {
          name: 'application_error',
          statusCode: null,
          message: 'Unable to fetch data. The request could not be resolved.',
        },
      });

      await expect(service.sendPlanDeletedToOwner(deleted)).rejects.toThrow(
        'application_error (status none)',
      );
    });

    it('keeps the address out of the error it throws', async () => {
      mockSend.mockResolvedValue({
        data: null,
        error: {
          name: 'validation_error',
          statusCode: 422,
          message: 'Invalid `to` field: sam@example.com is not allowed',
        },
      });

      const failure = await service
        .sendPlanDeletedToOwner(deleted)
        .catch((error: Error) => error);

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('[email] is not allowed');
      expect((failure as Error).message).not.toContain('sam@example.com');
    });

    it('logs nothing itself, sent or failed', async () => {
      const logged = [
        jest.spyOn(Logger.prototype, 'log').mockImplementation(),
        jest.spyOn(Logger.prototype, 'error').mockImplementation(),
      ];

      await service.sendPlanDeletedToOwner(deleted);
      mockSend.mockResolvedValue({
        data: null,
        error: { name: 'internal_server_error', statusCode: 500, message: '' },
      });
      await service.sendPlanDeletedToOwner(deleted).catch(() => undefined);

      for (const spy of logged) {
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      }
    });

    describe('when the provider does not answer', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      it('gives up after the time limit', async () => {
        mockSend.mockReturnValue(new Promise<SendResult>(() => undefined));

        const outcome = service
          .sendPlanDeletedToOwner(deleted)
          .catch((error: Error) => error);
        await jest.advanceTimersByTimeAsync(EMAIL_SEND_TIMEOUT_MS);

        expect(await outcome).toEqual(
          new Error(
            `The email provider did not answer within ${EMAIL_SEND_TIMEOUT_MS} ms`,
          ),
        );
      });

      it('leaves no timer running after a send that answered', async () => {
        await service.sendPlanDeletedToOwner(deleted);

        expect(jest.getTimerCount()).toBe(0);
      });
    });
  });

  describe('sendPlanDeletedToContact', () => {
    const removed = {
      to: 'dana@example.com',
      contactFirstName: 'Dana',
      ownerName: 'Sam Rivers',
      accessTiming: 'immediate' as const,
    };

    it('tells a contact with access now that the owner’s own plan was removed', async () => {
      await service.sendPlanDeletedToContact(removed);

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe(
        "Sam Rivers removed a Legacy Made plan you're a trusted contact for",
      );
      expect(preview).toBe(
        "Sam Rivers removed a Legacy Made plan you're a trusted contact for",
      );
      expect(text).toContain(
        asPlainTextHeading("A plan you're a trusted contact for was removed"),
      );
      expect(text).toContain('Hi Dana,');
      expect(text).toContain('Sam Rivers has removed their Legacy Made plan.');
      expect(text).toContain(
        'The whole plan was removed, so it no longer appears in Legacy Made for you. If Sam Rivers restores it, your access will return as it was.',
      );
      expect(text).toContain('There is nothing you need to do.');
    });

    it('names who a dependent plan is for in the body, never in the subject', async () => {
      await service.sendPlanDeletedToContact({
        ...removed,
        subjectFirstName: 'Linda',
      });

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe(
        "Sam Rivers removed a Legacy Made plan you're a trusted contact for",
      );
      expect(preview).not.toContain('Linda');
      expect(text).toContain(
        'Sam Rivers has removed the Legacy Made plan they manage for Linda.',
      );
    });

    it('words it for a contact who was to get access later', async () => {
      await service.sendPlanDeletedToContact({
        ...removed,
        accessTiming: 'upon_passing',
      });

      const { subject, text } = sentEmail();
      // They could not open the plan yet, so nothing says it was shared
      // with them or that they lost access.
      expect(`${subject} ${text}`).not.toMatch(/shared with you|your access/i);
      expect(text).toContain('Sam Rivers has removed their Legacy Made plan.');
      expect(text).toContain(
        'The whole plan was removed, so your role as a trusted contact for it has ended for now. If Sam Rivers restores the plan, your role will return as it was.',
      );
      expect(text).not.toContain('no longer appears');
    });

    it.each(['immediate', 'upon_passing'] as const)(
      'says "the plan\'s owner" when the owner has no name (%s)',
      async (accessTiming) => {
        await service.sendPlanDeletedToContact({
          to: 'dana@example.com',
          contactFirstName: 'Dana',
          accessTiming,
        });

        const { subject, preview, text } = sentEmail();
        expect(subject).toBe(
          "A Legacy Made plan you're a trusted contact for was removed",
        );
        expect(preview).toBe(subject);
        expect(text).toContain(
          "The plan's owner has removed their Legacy Made plan.",
        );
        expect(text).toContain("If the plan's owner restores");
        expect(`${subject} ${text}`).not.toMatch(/someone|undefined/i);
      },
    );

    it('says nothing about when the plan is removed for good', async () => {
      await service.sendPlanDeletedToContact(removed);

      // The recovery window is the owner's business.
      const { text } = sentEmail();
      expect(text).not.toMatch(/\b(30|days|deadline|until)\b/i);
    });

    it('throws when the provider answers with an error', async () => {
      mockSend.mockResolvedValue({
        data: null,
        error: {
          name: 'internal_server_error',
          statusCode: 500,
          message: 'Something went wrong',
        },
      });

      await expect(service.sendPlanDeletedToContact(removed)).rejects.toThrow(
        'internal_server_error (status 500)',
      );
    });

    it('goes to the contact from the updates address', async () => {
      await service.sendPlanDeletedToContact(removed);

      expect(mockSend.mock.calls[0][0]).toMatchObject({
        from: 'Test App <updates@notify.example.com>',
        replyTo: 'support@example.com',
        to: 'dana@example.com',
      });
    });
  });

  describe('sendPlanRestoredToContact', () => {
    const restored = {
      to: 'dana@example.com',
      contactFirstName: 'Dana',
      ownerName: 'Sam Rivers',
      accessTiming: 'immediate' as const,
    };

    it('tells a contact with access now that the owner’s own plan is back', async () => {
      await service.sendPlanRestoredToContact(restored);

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe(
        "Sam Rivers restored a Legacy Made plan you're a trusted contact for",
      );
      expect(preview).toBe(
        "Sam Rivers restored a Legacy Made plan you're a trusted contact for",
      );
      expect(text).toContain(
        asPlainTextHeading("A plan you're a trusted contact for is back"),
      );
      expect(text).toContain('Hi Dana,');
      expect(text).toContain('Sam Rivers has restored their Legacy Made plan.');
      expect(text).toContain(
        'The plan is back in Legacy Made for you, and your access is the same as before.',
      );
      expect(text).toContain('There is nothing you need to do.');
    });

    it('names who a dependent plan is for in the body, never in the subject', async () => {
      await service.sendPlanRestoredToContact({
        ...restored,
        subjectFirstName: 'Linda',
      });

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe(
        "Sam Rivers restored a Legacy Made plan you're a trusted contact for",
      );
      expect(preview).not.toContain('Linda');
      expect(text).toContain(
        'Sam Rivers has restored the Legacy Made plan they manage for Linda.',
      );
    });

    it('words it for a contact who is to get access later', async () => {
      await service.sendPlanRestoredToContact({
        ...restored,
        accessTiming: 'upon_passing',
      });

      const { subject, text } = sentEmail();
      expect(`${subject} ${text}`).not.toMatch(/shared with you|your access/i);
      expect(text).toContain(
        'You are a trusted contact for this plan again, the same as before.',
      );
      expect(text).not.toContain('is back in Legacy Made for you');
    });

    it('says "the plan\'s owner" when the owner has no name', async () => {
      await service.sendPlanRestoredToContact({
        to: 'dana@example.com',
        contactFirstName: 'Dana',
        accessTiming: 'immediate',
      });

      const { subject, preview, text } = sentEmail();
      expect(subject).toBe(
        "A Legacy Made plan you're a trusted contact for was restored",
      );
      expect(preview).toBe(subject);
      expect(text).toContain(
        "The plan's owner has restored their Legacy Made plan.",
      );
      expect(`${subject} ${text}`).not.toMatch(/someone|undefined/i);
    });

    it('throws when the provider answers with an error', async () => {
      mockSend.mockResolvedValue({
        data: null,
        error: {
          name: 'internal_server_error',
          statusCode: 500,
          message: 'Something went wrong',
        },
      });

      await expect(service.sendPlanRestoredToContact(restored)).rejects.toThrow(
        'internal_server_error (status 500)',
      );
    });
  });

  it('sends the signed-up event by email', async () => {
    const sendEvent = jest
      .spyOn(LoopsClient.prototype, 'sendEvent')
      .mockResolvedValue({ success: true });

    await service.sendSignedUpEvent('member@example.com');

    expect(sendEvent).toHaveBeenCalledWith({
      email: 'member@example.com',
      eventName: 'appSignedUp',
    });
    sendEvent.mockRestore();
  });

  describe('Loops plan properties', () => {
    let updateContact: jest.SpyInstance;
    let findContact: jest.SpyInstance;

    beforeEach(() => {
      updateContact = jest
        .spyOn(LoopsClient.prototype, 'updateContact')
        .mockResolvedValue({ success: true, id: 'contact-1' });
      findContact = jest
        .spyOn(LoopsClient.prototype, 'findContact')
        .mockResolvedValue([{ id: 'contact-1' } as never]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('adds the plan to the sign-up contact update', async () => {
      await service.updateSubscriberProperties({
        email: 'member@example.com',
        userId: 'user-1',
        firstName: null,
        lastName: null,
        plan: {
          planTier: 'free',
          subscriptionActive: false,
          planChangedAt: new Date('2026-12-01T12:00:00Z'),
        },
      });

      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          appUserId: 'user-1',
          planTier: 'free',
          subscriptionActive: false,
          planChangedAt: '2026-12-01T12:00:00.000Z',
        },
      });
    });

    describe('syncContactPlan', () => {
      const paid = makePlanState({
        tier: 'individual',
        status: 'active',
        currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS),
      });
      const changedAt = new Date('2026-12-01T12:00:00Z');

      it('updates a stale contact by email, with planChangedAt as ISO 8601', async () => {
        await expect(service.syncContactPlan(paid, changedAt)).resolves.toBe(
          'updated',
        );

        expect(findContact).toHaveBeenCalledWith({
          email: 'member@example.com',
        });
        expect(updateContact).toHaveBeenCalledWith({
          email: 'member@example.com',
          properties: {
            planTier: 'individual',
            subscriptionActive: true,
            planChangedAt: '2026-12-01T12:00:00.000Z',
          },
        });
      });

      const inSyncContact = {
        id: 'contact-1',
        planTier: 'individual',
        subscriptionActive: true,
        planChangedAt: '2026-11-01T00:00:00.000Z',
      };
      it.each([
        ['no email', { ...paid, email: null }, [inSyncContact], 'noEmail'],
        // Never creates a contact: that could start the welcome series.
        ['no Loops contact', paid, [], 'noContact'],
        ['a contact already in sync', paid, [inSyncContact], 'inSync'],
        [
          'a contact in sync with subscriptionActive as a string',
          paid,
          [{ ...inSyncContact, subscriptionActive: 'true' }],
          'inSync',
        ],
        [
          'a change in subscriptionActive alone',
          paid,
          [{ ...inSyncContact, subscriptionActive: false }],
          'updated',
        ],
        [
          'a contact with the plan but no planChangedAt',
          paid,
          [{ ...inSyncContact, planChangedAt: undefined }],
          'updated',
        ],
      ])('%s', async (_label, state, contacts, outcome) => {
        findContact.mockResolvedValueOnce(contacts);

        await expect(service.syncContactPlan(state, changedAt)).resolves.toBe(
          outcome,
        );
        expect(updateContact).toHaveBeenCalledTimes(
          outcome === 'updated' ? 1 : 0,
        );
      });

      it('a dry run reports the update without writing', async () => {
        await expect(
          service.syncContactPlan(paid, changedAt, false),
        ).resolves.toBe('updated');
        expect(updateContact).not.toHaveBeenCalled();
      });
    });
  });
});

describe('planPropertiesFor', () => {
  const future = () => new Date(Date.now() + 30 * DAY_MS);

  it.each([
    ['free', { tier: 'free' }, false],
    ['lifetime', { tier: 'lifetime' }, true],
    [
      // A cancellation leaves status and period end as they were, so a
      // canceled plan stays active until its paid period ends.
      'an active or canceled-but-paid-up individual plan',
      { tier: 'individual', status: 'active', currentPeriodEnd: future() },
      true,
    ],
    [
      'a family plan in a billing grace period',
      { tier: 'family', status: 'in_grace_period', currentPeriodEnd: future() },
      true,
    ],
    [
      'a plan marked expired',
      { tier: 'individual', status: 'expired', currentPeriodEnd: future() },
      false,
    ],
    [
      'a plan past its period end and our grace period',
      {
        tier: 'individual',
        status: 'active',
        currentPeriodEnd: new Date(
          Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS - 1000,
        ),
      },
      false,
    ],
  ])('%s', (_label, state, active) => {
    const plan = planPropertiesFor(makePlanState(state));
    expect(plan).toEqual({ planTier: state.tier, subscriptionActive: active });
  });
});
