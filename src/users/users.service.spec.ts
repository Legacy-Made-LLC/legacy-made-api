import { Test, TestingModule } from '@nestjs/testing';
import { UsersService } from './users.service';
import { DbService } from 'src/db/db.service';
import { ApiConfigService } from 'src/config/api-config.service';
import { EmailService } from 'src/email/email.service';

describe('UsersService', () => {
  let service: UsersService;
  let mockConfigService: { get: jest.Mock };
  let bypassRls: jest.Mock;
  let updateSubscriberProperties: jest.Mock;
  let sendSignedUpEvent: jest.Mock;

  beforeEach(async () => {
    mockConfigService = {
      get: jest.fn().mockReturnValue(false),
    };
    bypassRls = jest.fn();
    updateSubscriberProperties = jest.fn();
    sendSignedUpEvent = jest.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        UsersService,
        {
          provide: DbService,
          useValue: { bypassRls },
        },
        {
          provide: ApiConfigService,
          useValue: mockConfigService,
        },
        {
          provide: EmailService,
          useValue: { updateSubscriberProperties, sendSignedUpEvent },
        },
      ],
    }).compile();

    service = module.get<UsersService>(UsersService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getDefaultSubscription', () => {
    it('should return free when GRANT_LIFETIME_TO_NEW_USERS is false', () => {
      mockConfigService.get.mockReturnValue(false);
      expect(service.getDefaultSubscription()).toBe('free');
    });

    it('should return lifetime when GRANT_LIFETIME_TO_NEW_USERS is true', () => {
      mockConfigService.get.mockReturnValue(true);
      expect(service.getDefaultSubscription()).toBe('lifetime');
    });
  });

  describe('upsertUser', () => {
    const user = {
      id: 'user-1',
      email: 'member@example.com',
      firstName: 'Pat',
      lastName: null,
      createdAt: new Date('2026-12-01T12:00:00Z'),
    };

    const freePlan = {
      userId: user.id,
      email: user.email,
      tier: 'free',
      status: null,
      currentPeriodEnd: null,
      updatedAt: user.createdAt,
    };

    /**
     * A tx whose subscription insert returns `insertedSubscriptions` and
     * whose plan read returns `storedPlans`.
     */
    function mockTx(insertedSubscriptions: unknown[], storedPlans: unknown[]) {
      const returning = jest
        .fn()
        .mockResolvedValueOnce([user])
        .mockResolvedValueOnce(insertedSubscriptions);
      const chain = {
        insert: () => chain,
        values: () => chain,
        onConflictDoUpdate: () => chain,
        onConflictDoNothing: () => chain,
        returning,
        select: () => chain,
        from: () => chain,
        innerJoin: () => chain,
        where: () => chain,
        orderBy: () => Promise.resolve(storedPlans),
      };
      bypassRls.mockImplementation((fn: (tx: unknown) => unknown) => fn(chain));
    }

    it('sends the new free plan with planChangedAt at sign-up', async () => {
      mockTx([{ createdAt: user.createdAt }], [freePlan]);

      await service.upsertUser(user);

      expect(updateSubscriberProperties).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'member@example.com',
          plan: {
            planTier: 'free',
            subscriptionActive: false,
            planChangedAt: user.createdAt,
          },
        }),
      );
    });

    it('sends the stored plan without planChangedAt on a later profile update', async () => {
      mockTx(
        [],
        [{ ...freePlan, tier: 'lifetime', updatedAt: new Date('2026-12-05') }],
      );

      await service.upsertUser(user);

      expect(updateSubscriberProperties).toHaveBeenCalledWith(
        expect.objectContaining({
          plan: { planTier: 'lifetime', subscriptionActive: true },
        }),
      );
    });

    it('sends the signed-up event once the new contact is up to date', async () => {
      mockTx([{ createdAt: user.createdAt }], [freePlan]);

      await service.upsertUser(user);

      expect(sendSignedUpEvent).toHaveBeenCalledTimes(1);
      expect(sendSignedUpEvent).toHaveBeenCalledWith('member@example.com');
      expect(
        updateSubscriberProperties.mock.invocationCallOrder[0],
      ).toBeLessThan(sendSignedUpEvent.mock.invocationCallOrder[0]);
    });

    it('does not send the signed-up event on a later profile update', async () => {
      mockTx([], [freePlan]);

      await service.upsertUser(user);

      expect(sendSignedUpEvent).not.toHaveBeenCalled();
    });

    it('still creates the user when the signed-up event fails', async () => {
      mockTx([{ createdAt: user.createdAt }], [freePlan]);
      sendSignedUpEvent.mockRejectedValue(new Error('Loops is down'));

      await expect(service.upsertUser(user)).resolves.toEqual(user);
    });
  });
});
