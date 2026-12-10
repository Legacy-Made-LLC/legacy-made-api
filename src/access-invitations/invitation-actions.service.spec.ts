import { Test, TestingModule } from '@nestjs/testing';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { DrizzleTransaction } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { EncryptionService } from '../encryption/encryption.service';
import { OWNER_FACING_PLAN_COLUMNS } from '../plans/plan-display';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { TrustedContact } from '../schema';
import { InvitationActionsService } from './invitation-actions.service';

describe('InvitationActionsService', () => {
  let service: InvitationActionsService;

  const mockEmailService = {
    sendAccessAccepted: jest.fn(),
    sendAccessDeclined: jest.fn(),
  };

  const mockEncryptionService = {
    resolveUserIdByEmail: jest.fn(),
    deleteContactDekCopy: jest.fn(),
  };

  const mockPushNotificationsService = {
    sendToUser: jest.fn(),
  };

  const trustedContact: TrustedContact = {
    id: 'tc-1',
    planId: 'plan-1',
    clerkUserId: null,
    email: 'dana@test.com',
    firstName: 'Dana',
    lastName: 'Okafor',
    relationship: null,
    accessLevel: 'full_view',
    accessTiming: 'immediate',
    accessStatus: 'pending',
    invitedAt: new Date('2026-02-01T00:00:00Z'),
    acceptedAt: null,
    declinedAt: null,
    revokedAt: null,
    notes: null,
    createdAt: new Date('2026-02-01T00:00:00Z'),
    updatedAt: new Date('2026-02-01T00:00:00Z'),
  };

  const selfPlanOwner = {
    id: 'owner-1',
    email: 'sam@test.com',
    firstName: 'Sam',
    planType: 'self',
    forName: null,
    forLastName: null,
    forCalledName: null,
  };

  const dependentPlanOwner = {
    ...selfPlanOwner,
    planType: 'dependent',
    forName: 'Linda',
    forCalledName: 'Mom',
  };

  /** `select` mock of the transaction buildTx made last. */
  let lastSelect: jest.Mock;

  /**
   * Builds a transaction for one accept or decline.
   *
   * @param owner row returned by the plan-owner lookup
   * @param opts.dekAlreadyShared whether the contact already has a DEK copy
   *   (only looked up when accepting)
   * @param opts.accepting true for performAccept, which looks up the DEK copy
   *   before the owner; false for performDecline, which only loads the owner
   */
  function buildTx(
    owner: Record<string, unknown>,
    opts: { accepting: boolean; dekAlreadyShared?: boolean },
  ): DrizzleTransaction {
    const dekLookup = {
      from: jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          limit: jest
            .fn()
            .mockResolvedValue(opts.dekAlreadyShared ? [{ id: 'dek-1' }] : []),
        }),
      }),
    };
    const ownerLookup = {
      from: jest.fn().mockReturnValue({
        innerJoin: jest.fn().mockReturnValue({
          where: jest.fn().mockResolvedValue([owner]),
        }),
      }),
    };

    const select = jest.fn();
    if (opts.accepting) select.mockReturnValueOnce(dekLookup);
    select.mockReturnValueOnce(ownerLookup);
    lastSelect = select;

    const tx = {
      select,
      update: jest.fn().mockReturnValue({
        set: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            returning: jest
              .fn()
              .mockResolvedValue([
                { ...trustedContact, accessStatus: 'accepted' },
              ]),
          }),
        }),
      }),
    };

    return tx as unknown as DrizzleTransaction;
  }

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvitationActionsService,
        { provide: ActivityLogService, useValue: { log: jest.fn() } },
        { provide: EmailService, useValue: mockEmailService },
        { provide: EncryptionService, useValue: mockEncryptionService },
        {
          provide: PushNotificationsService,
          useValue: mockPushNotificationsService,
        },
      ],
    }).compile();

    service = module.get<InvitationActionsService>(InvitationActionsService);
    jest.clearAllMocks();
    mockEncryptionService.resolveUserIdByEmail.mockResolvedValue(null);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('performAccept', () => {
    it('keeps the self plan wording', async () => {
      const tx = buildTx(selfPlanOwner, {
        accepting: true,
        dekAlreadyShared: true,
      });

      await service.performAccept(tx, trustedContact, 'user-1');

      expect(mockEmailService.sendAccessAccepted).toHaveBeenCalledWith({
        to: 'sam@test.com',
        ownerFirstName: 'Sam',
        contactName: 'Dana Okafor',
        accessLevel: 'full_view',
        acceptedAt: expect.any(Date),
        planSubjectName: undefined,
      });
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Accepted',
        'Dana Okafor accepted your invitation and now has access to your plan.',
        { type: 'invitation_accepted', planId: 'plan-1', dekShared: true },
      );
    });

    it('keeps the self plan wording when the key is not shared yet', async () => {
      const tx = buildTx(selfPlanOwner, { accepting: true });

      await service.performAccept(tx, trustedContact, 'user-1');

      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Accepted',
        'Dana Okafor accepted your invitation. Share your encryption key to grant access.',
        { type: 'invitation_accepted', planId: 'plan-1', dekShared: false },
      );
    });

    it("names a dependent plan by the owner's name for its subject", async () => {
      const tx = buildTx(dependentPlanOwner, {
        accepting: true,
        dekAlreadyShared: true,
      });

      await service.performAccept(tx, trustedContact, 'user-1');

      expect(mockEmailService.sendAccessAccepted).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'sam@test.com',
          planSubjectName: 'Mom',
        }),
      );
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Accepted',
        "Dana Okafor accepted your invitation and now has access to Mom's plan.",
        { type: 'invitation_accepted', planId: 'plan-1', dekShared: true },
      );
    });

    it('names a dependent plan when the key is not shared yet', async () => {
      const tx = buildTx(dependentPlanOwner, { accepting: true });

      await service.performAccept(tx, trustedContact, 'user-1');

      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Accepted',
        "Dana Okafor accepted your invitation to access Mom's plan. Share your encryption key to grant access.",
        { type: 'invitation_accepted', planId: 'plan-1', dekShared: false },
      );
    });

    it('falls back to the first name when the owner set no called name', async () => {
      const tx = buildTx(
        { ...dependentPlanOwner, forCalledName: null },
        { accepting: true, dekAlreadyShared: true },
      );

      await service.performAccept(tx, trustedContact, 'user-1');

      expect(mockEmailService.sendAccessAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ planSubjectName: 'Linda' }),
      );
    });
  });

  describe('plan columns loaded for the owner', () => {
    const lastNameOnlyOwner = {
      ...dependentPlanOwner,
      forName: null,
      forLastName: 'Rivera',
      forCalledName: null,
    };

    it('loads the same naming columns as every other owner-facing text', async () => {
      const tx = buildTx(dependentPlanOwner, { accepting: false });

      await service.performDecline(tx, trustedContact);

      const [selectedColumns] = lastSelect.mock.calls.at(-1) as [
        Record<string, unknown>,
      ];
      expect(selectedColumns).toEqual(
        expect.objectContaining(OWNER_FACING_PLAN_COLUMNS),
      );
    });

    it('names a dependent plan that has only a last name when accepting', async () => {
      const tx = buildTx(lastNameOnlyOwner, { accepting: true });

      await service.performAccept(tx, trustedContact, 'user-1');

      expect(mockEmailService.sendAccessAccepted).toHaveBeenCalledWith(
        expect.objectContaining({ planSubjectName: 'Rivera' }),
      );
    });

    it('names a dependent plan that has only a last name when declining', async () => {
      const tx = buildTx(lastNameOnlyOwner, { accepting: false });

      await service.performDecline(tx, trustedContact);

      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Declined',
        "Dana Okafor declined your invitation to access Rivera's plan.",
        { type: 'invitation_declined', planId: 'plan-1' },
      );
    });
  });

  describe('performDecline', () => {
    it('keeps the self plan wording', async () => {
      const tx = buildTx(selfPlanOwner, { accepting: false });

      await service.performDecline(tx, trustedContact);

      expect(mockEmailService.sendAccessDeclined).toHaveBeenCalledWith({
        to: 'sam@test.com',
        ownerFirstName: 'Sam',
        contactName: 'Dana Okafor',
        declinedAt: expect.any(Date),
        planSubjectName: undefined,
      });
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Declined',
        'Dana Okafor declined your invitation.',
        { type: 'invitation_declined', planId: 'plan-1' },
      );
    });

    it("names a dependent plan by the owner's name for its subject", async () => {
      const tx = buildTx(dependentPlanOwner, { accepting: false });

      await service.performDecline(tx, trustedContact);

      expect(mockEmailService.sendAccessDeclined).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'sam@test.com',
          planSubjectName: 'Mom',
        }),
      );
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'owner-1',
        'Invitation Declined',
        "Dana Okafor declined your invitation to access Mom's plan.",
        { type: 'invitation_declined', planId: 'plan-1' },
      );
    });
  });
});
