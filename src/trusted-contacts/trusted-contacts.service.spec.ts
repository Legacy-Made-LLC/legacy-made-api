import { Test, TestingModule } from '@nestjs/testing';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { ApiConfigService } from '../config/api-config.service';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { EncryptionService } from '../encryption/encryption.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { InvitationTokenService } from './invitation-token.service';
import { TrustedContactsService } from './trusted-contacts.service';

describe('TrustedContactsService', () => {
  let service: TrustedContactsService;
  let mockDbService: { rls: jest.Mock; bypassRls: jest.Mock };

  const mockEmailService = {
    sendInvitation: jest.fn(),
    sendAccessAccepted: jest.fn(),
    sendAccessDeclined: jest.fn(),
    sendAccessRevokedByContact: jest.fn(),
  };

  const mockInvitationTokenService = {
    generateToken: jest.fn(() => 'mock-token'),
    verifyToken: jest.fn(),
  };

  const mockEncryptionService = {
    deleteContactDekCopy: jest.fn(),
    storeContactDekCopies: jest.fn(),
  };

  const mockActivityLogService = {
    log: jest.fn(),
  };

  const mockPushNotificationsService = {
    sendToUser: jest.fn(),
  };

  beforeEach(async () => {
    mockDbService = {
      rls: jest.fn(),
      bypassRls: jest.fn().mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn().mockResolvedValue([]),
              }),
            }),
          }),
        };
        return cb(tx);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TrustedContactsService,
        { provide: DbService, useValue: mockDbService },
        { provide: EmailService, useValue: mockEmailService },
        {
          provide: InvitationTokenService,
          useValue: mockInvitationTokenService,
        },
        { provide: EncryptionService, useValue: mockEncryptionService },
        { provide: ActivityLogService, useValue: mockActivityLogService },
        {
          provide: PushNotificationsService,
          useValue: mockPushNotificationsService,
        },
        {
          provide: ApiConfigService,
          useValue: { get: jest.fn(() => 'https://app.test.com') },
        },
      ],
    }).compile();

    service = module.get<TrustedContactsService>(TrustedContactsService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  /** Makes the invitee lookup find an existing account, so a push is sent. */
  function mockInviteeHasAccount() {
    mockDbService.bypassRls.mockImplementation(async (cb) => {
      const tx = {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest.fn().mockResolvedValue([{ id: 'invitee-1' }]),
            }),
          }),
        }),
      };
      return cb(tx);
    });
  }

  describe('create', () => {
    const basePlan = {
      ownerId: 'owner-1',
      ownerFirstName: 'John',
      ownerLastName: 'Doe',
    };

    const baseContact = {
      id: 'tc-1',
      planId: 'plan-1',
      email: 'contact@test.com',
      firstName: 'Jane',
      lastName: 'Smith',
      accessLevel: 'full_view',
      accessTiming: 'immediate',
      accessStatus: 'pending',
    };

    function setupCreateMock(opts?: {
      existing?: boolean;
      plan?: Record<string, unknown>;
      contact?: Record<string, unknown>;
    }) {
      const plan = opts?.plan ?? basePlan;
      const contact = { ...baseContact, ...opts?.contact };

      mockDbService.rls.mockImplementation(async (cb) => {
        const insertWhere = jest
          .fn()
          .mockResolvedValue(
            opts?.existing
              ? [{ ...contact, accessStatus: 'revoked_by_owner' }]
              : [],
          );

        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([]),
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([plan]),
              }),
            }),
          }),
          insert: jest.fn().mockReturnValue({
            values: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([contact]),
              onConflictDoUpdate: jest.fn().mockReturnValue({
                set: jest.fn(),
              }),
            }),
          }),
          update: jest.fn().mockReturnValue({
            set: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([contact]),
              }),
            }),
          }),
        };

        // Override select for the first call (checking existing) vs second (plan info)
        let selectCallCount = 0;
        tx.select = jest.fn().mockImplementation(() => {
          selectCallCount++;
          if (selectCallCount === 1) {
            return {
              from: jest.fn().mockReturnValue({
                where: insertWhere,
              }),
            };
          }
          return {
            from: jest.fn().mockReturnValue({
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([plan]),
              }),
            }),
          };
        });

        return cb(tx);
      });
    }

    it('should create a trusted contact with deks array', async () => {
      setupCreateMock();

      const dto = {
        email: 'contact@test.com',
        firstName: 'Jane',
        lastName: 'Smith',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
        deks: [
          { recipientId: 'user-456', encryptedDek: 'enc1', keyVersion: 1 },
          { recipientId: 'user-456', encryptedDek: 'enc2', keyVersion: 2 },
        ],
      };

      const result = await service.create('plan-1', dto);
      expect(result).toBeDefined();
      expect(result.email).toBe('contact@test.com');
    });

    it('should create a trusted contact with no deks', async () => {
      setupCreateMock();

      const dto = {
        email: 'contact@test.com',
        firstName: 'Jane',
        lastName: 'Smith',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
      };

      const result = await service.create('plan-1', dto);
      expect(result).toBeDefined();
      expect(result.email).toBe('contact@test.com');
    });

    describe('invitation wording', () => {
      const dto = {
        email: 'dana@test.com',
        firstName: 'Dana',
        lastName: 'Okafor',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
      };
      const contact = {
        email: 'dana@test.com',
        firstName: 'Dana',
        lastName: 'Okafor',
      };
      const selfPlan = {
        ownerId: 'owner-1',
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
        planType: 'self',
        forName: null,
        forLastName: null,
      };
      const dependentPlan = {
        ...selfPlan,
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      };

      it('names only the owner in the email for a self plan', async () => {
        setupCreateMock({ plan: selfPlan, contact });

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith({
          to: 'dana@test.com',
          contactFirstName: 'Dana',
          ownerName: 'Sam Rivera',
          accessLevel: 'full_view',
          accessTiming: 'immediate',
          invitationUrl: 'https://app.test.com/invitations/mock-token',
          dependentSubject: undefined,
        });
      });

      it('names the person the plan is for in the email for a dependent plan', async () => {
        setupCreateMock({ plan: dependentPlan, contact });

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({
            ownerName: 'Sam Rivera',
            dependentSubject: { fullName: 'Linda Rivera', firstName: 'Linda' },
          }),
        );
      });

      it('uses only the first name when a dependent plan has no last name', async () => {
        setupCreateMock({
          plan: { ...dependentPlan, forLastName: null },
          contact,
        });

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({
            dependentSubject: { fullName: 'Linda', firstName: 'Linda' },
          }),
        );
      });

      it('keeps the push wording for a self plan', async () => {
        setupCreateMock({ plan: selfPlan, contact });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          'Sam Rivera invited you as a trusted contact.',
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });

      it('names whose plan it is in the push for a dependent plan', async () => {
        setupCreateMock({ plan: dependentPlan, contact });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          "Sam Rivera invited you as a trusted contact for Linda Rivera's plan.",
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });
    });
  });

  describe('resendInvitation', () => {
    const pendingContact = {
      id: 'tc-1',
      planId: 'plan-1',
      email: 'dana@test.com',
      firstName: 'Dana',
      lastName: 'Okafor',
      accessLevel: 'full_edit',
      accessTiming: 'upon_passing',
      accessStatus: 'pending',
    };

    function setupResendMock(plan: Record<string, unknown>) {
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Call 1: the trusted contact. Call 2: the plan with its owner.
          select: jest
            .fn()
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([pendingContact]),
              }),
            })
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                innerJoin: jest.fn().mockReturnValue({
                  where: jest.fn().mockResolvedValue([plan]),
                }),
              }),
            }),
        };
        return cb(tx);
      });
    }

    it('keeps the self plan wording', async () => {
      setupResendMock({
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
        planType: 'self',
        forName: null,
        forLastName: null,
      });
      mockInviteeHasAccount();

      await service.resendInvitation('tc-1', 'plan-1');

      expect(mockEmailService.sendInvitation).toHaveBeenCalledWith({
        to: 'dana@test.com',
        contactFirstName: 'Dana',
        ownerName: 'Sam Rivera',
        accessLevel: 'full_edit',
        accessTiming: 'upon_passing',
        invitationUrl: 'https://app.test.com/invitations/mock-token',
        dependentSubject: undefined,
      });
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'invitee-1',
        "You've Been Invited",
        'Sam Rivera invited you as a trusted contact.',
        { type: 'invitation_received', planId: 'plan-1' },
      );
    });

    it('names the person the plan is for on a dependent plan', async () => {
      setupResendMock({
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      });
      mockInviteeHasAccount();

      await service.resendInvitation('tc-1', 'plan-1');

      expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerName: 'Sam Rivera',
          dependentSubject: { fullName: 'Linda Rivera', firstName: 'Linda' },
        }),
      );
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'invitee-1',
        "You've Been Invited",
        "Sam Rivera invited you as a trusted contact for Linda Rivera's plan.",
        { type: 'invitation_received', planId: 'plan-1' },
      );
    });
  });
});
