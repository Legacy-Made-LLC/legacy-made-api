import { Test, TestingModule } from '@nestjs/testing';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { ApiClsService } from '../lib/api-cls.service';
import { InvitationTokenService } from '../trusted-contacts/invitation-token.service';
import { AccessInvitationsService } from './access-invitations.service';
import { InvitationActionsService } from './invitation-actions.service';

describe('AccessInvitationsService', () => {
  let service: AccessInvitationsService;

  const mockDbService = {
    rls: jest.fn(),
    bypassRls: jest.fn(),
  };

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

  const mockInvitationActionsService = {
    performAccept: jest.fn(),
    performDecline: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AccessInvitationsService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
        {
          provide: ApiClsService,
          useValue: { requireUserId: jest.fn(() => 'user_123') },
        },
        {
          provide: EmailService,
          useValue: mockEmailService,
        },
        {
          provide: InvitationTokenService,
          useValue: mockInvitationTokenService,
        },
        {
          provide: ActivityLogService,
          useValue: { log: jest.fn() },
        },
        {
          provide: InvitationActionsService,
          useValue: mockInvitationActionsService,
        },
      ],
    }).compile();

    service = module.get<AccessInvitationsService>(AccessInvitationsService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getInvitationDetails', () => {
    const baseRow = {
      id: 'tc-1',
      planId: 'plan-1',
      ownerFirstName: 'Sam',
      ownerLastName: 'Rivera',
      planType: 'self',
      forName: null,
      forLastName: null,
      accessLevel: 'full_view',
      accessTiming: 'immediate',
      accessStatus: 'pending',
      contactEmail: 'dana@test.com',
      contactFirstName: 'Dana',
      contactLastName: 'Okafor',
    };

    /** Makes the invitation lookup return `row`, and captures the columns selected. */
    function setupDetailsMock(row: Record<string, unknown>) {
      const select = jest.fn().mockReturnValue({
        from: jest.fn().mockReturnValue({
          innerJoin: jest.fn().mockReturnValue({
            innerJoin: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([row]),
            }),
          }),
        }),
      });
      mockDbService.bypassRls.mockImplementation(async (cb) => cb({ select }));
      mockInvitationTokenService.verifyToken.mockReturnValue({
        trustedContactId: 'tc-1',
        planId: 'plan-1',
        email: 'dana@test.com',
      });
      return select;
    }

    it('returns the owner and a self plan type', async () => {
      setupDetailsMock(baseRow);

      await expect(service.getInvitationDetails('token')).resolves.toEqual({
        id: 'tc-1',
        planId: 'plan-1',
        ownerName: 'Sam Rivera',
        planType: 'self',
        forName: null,
        forLastName: null,
        accessLevel: 'full_view',
        accessTiming: 'immediate',
        accessStatus: 'pending',
        contactEmail: 'dana@test.com',
        contactFirstName: 'Dana',
        contactLastName: 'Okafor',
      });
    });

    it('returns who a dependent plan is for', async () => {
      setupDetailsMock({
        ...baseRow,
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      });

      await expect(service.getInvitationDetails('token')).resolves.toEqual(
        expect.objectContaining({
          ownerName: 'Sam Rivera',
          planType: 'dependent',
          forName: 'Linda',
          forLastName: 'Rivera',
        }),
      );
    });

    it("never loads or returns the owner's private fields for the subject", async () => {
      const select = setupDetailsMock({
        ...baseRow,
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      });

      const details = await service.getInvitationDetails('token');

      const [selectedColumns] = select.mock.calls[0] as [
        Record<string, unknown>,
      ];
      for (const privateField of ['forCalledName', 'forEmail', 'nickname']) {
        expect(selectedColumns).not.toHaveProperty(privateField);
        expect(details).not.toHaveProperty(privateField);
      }
    });
  });

  describe('revokeOwnAccess', () => {
    const acceptedContact = {
      id: 'tc-1',
      planId: 'plan-1',
      firstName: 'Dana',
      lastName: 'Okafor',
      accessStatus: 'accepted',
    };

    /** Runs the revoke against a plan whose owner lookup returns `owner`. */
    function setupRevokeMock(owner: Record<string, unknown>) {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          // Call 1: the caller's trusted contact. Call 2: the plan's owner.
          select: jest
            .fn()
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([acceptedContact]),
              }),
            })
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                innerJoin: jest.fn().mockReturnValue({
                  where: jest.fn().mockResolvedValue([owner]),
                }),
              }),
            }),
          update: jest.fn().mockReturnValue({
            set: jest.fn().mockReturnValue({ where: jest.fn() }),
          }),
          delete: jest.fn().mockReturnValue({ where: jest.fn() }),
        };
        return cb(tx);
      });
    }

    const selfPlanOwner = {
      email: 'sam@test.com',
      firstName: 'Sam',
      planType: 'self',
      forName: null,
      forCalledName: null,
    };

    it('tells the owner about "your" plan for a self plan', async () => {
      setupRevokeMock(selfPlanOwner);

      await service.revokeOwnAccess('plan-1');

      expect(mockEmailService.sendAccessRevokedByContact).toHaveBeenCalledWith({
        to: 'sam@test.com',
        ownerFirstName: 'Sam',
        contactName: 'Dana Okafor',
        revokedAt: expect.any(Date),
        planSubjectName: undefined,
      });
    });

    it("names a dependent plan by the owner's name for its subject", async () => {
      setupRevokeMock({
        ...selfPlanOwner,
        planType: 'dependent',
        forName: 'Linda',
        forCalledName: 'Mom',
      });

      await service.revokeOwnAccess('plan-1');

      expect(mockEmailService.sendAccessRevokedByContact).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'sam@test.com',
          planSubjectName: 'Mom',
        }),
      );
    });

    it('falls back to the first name when the owner set no called name', async () => {
      setupRevokeMock({
        ...selfPlanOwner,
        planType: 'dependent',
        forName: 'Linda',
        forCalledName: null,
      });

      await service.revokeOwnAccess('plan-1');

      expect(mockEmailService.sendAccessRevokedByContact).toHaveBeenCalledWith(
        expect.objectContaining({ planSubjectName: 'Linda' }),
      );
    });
  });
});
