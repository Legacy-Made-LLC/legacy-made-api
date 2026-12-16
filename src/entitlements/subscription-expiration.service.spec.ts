import { Test, TestingModule } from '@nestjs/testing';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { SUBSCRIPTION_GRACE_PERIOD_MS } from './entitlements.config';
import {
  ExpiredSubscription,
  SubscriptionExpirationService,
} from './subscription-expiration.service';

describe('SubscriptionExpirationService', () => {
  let service: SubscriptionExpirationService;
  let mockDbService: { bypassRls: jest.Mock };
  let mockEmailService: { syncPlanChanges: jest.Mock };

  beforeEach(async () => {
    mockDbService = {
      bypassRls: jest.fn(),
    };
    mockEmailService = { syncPlanChanges: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SubscriptionExpirationService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
        { provide: EmailService, useValue: mockEmailService },
      ],
    }).compile();

    service = module.get<SubscriptionExpirationService>(
      SubscriptionExpirationService,
    );
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findExpiredSubscriptions', () => {
    it('should query for expired subscriptions past grace period', async () => {
      const mockExpired: ExpiredSubscription[] = [
        {
          id: 'sub-1',
          userId: 'user-1',
          tier: 'individual',
          currentPeriodEnd: new Date('2024-01-01'),
        },
      ];

      mockDbService.bypassRls.mockImplementation(async (callback) => {
        // Mock the transaction with select chain
        const mockTx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue(mockExpired),
            }),
          }),
        };
        return callback(mockTx);
      });

      const result = await service.findExpiredSubscriptions();
      expect(result).toEqual(mockExpired);
      expect(mockDbService.bypassRls).toHaveBeenCalled();
    });
  });

  describe('downgradeExpiredSubscriptions', () => {
    it('should return empty array when no subscriptions provided', async () => {
      const result = await service.downgradeExpiredSubscriptions([]);
      expect(result).toEqual([]);
      expect(mockDbService.bypassRls).not.toHaveBeenCalled();
    });

    it('should downgrade provided subscriptions to free tier', async () => {
      const expired: ExpiredSubscription[] = [
        {
          id: 'sub-1',
          userId: 'user-1',
          tier: 'individual',
          currentPeriodEnd: new Date('2024-01-01'),
        },
        {
          id: 'sub-2',
          userId: 'user-2',
          tier: 'family',
          currentPeriodEnd: new Date('2024-01-02'),
        },
      ];

      // readPlanStates runs before and after the update, in the same tx;
      // it sees the downgrade only once the update has run.
      const before = [{ userId: 'user-1', tier: 'individual' }];
      const after = [{ userId: 'user-1', tier: 'free' }];
      jest.useFakeTimers({ now: new Date('2026-12-16T12:00:00Z') });
      // sub-2 renewed since the find, so the re-check skips it.
      const where = jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ id: 'sub-1' }]),
      });
      const set = jest.fn().mockReturnValue({ where });
      const rows = async () => (set.mock.calls.length ? after : before);
      // The before-read locks its rows (.for); the after-read doesn't.
      const orderBy = () => Object.assign(rows(), { for: rows });
      mockDbService.bypassRls.mockImplementation(async (callback) => {
        const mockTx = {
          select: jest.fn().mockReturnValue({
            from: () => ({
              innerJoin: () => ({ where: () => ({ orderBy }) }),
            }),
          }),
          update: jest.fn().mockReturnValue({ set }),
        };
        return callback(mockTx);
      });

      const result = await service.downgradeExpiredSubscriptions(expired);
      jest.useRealTimers();
      expect(result).toEqual([expired[0]]);
      expect(set).toHaveBeenCalledWith({ tier: 'free' });
      // The update re-checks expiry and tier, so a renewal or lifetime grant
      // since the find wins.
      expect(new PgDialect().sqlToQuery(where.mock.calls[0][0])).toMatchObject({
        sql: '("subscriptions"."id" in ($1, $2) and "subscriptions"."current_period_end" < $3 and not "subscriptions"."tier" in ($4, $5))',
        params: [
          'sub-1',
          'sub-2',
          new Date(
            Date.parse('2026-12-16T12:00:00Z') - SUBSCRIPTION_GRACE_PERIOD_MS,
          ).toISOString(),
          'free',
          'lifetime',
        ],
      });
      expect(mockEmailService.syncPlanChanges).toHaveBeenCalledWith(
        before,
        after,
      );
    });
  });

  describe('handleExpiredSubscriptions', () => {
    it('should find and downgrade expired subscriptions', async () => {
      const expired: ExpiredSubscription[] = [
        {
          id: 'sub-1',
          userId: 'user-1',
          tier: 'individual',
          currentPeriodEnd: new Date('2024-01-01'),
        },
      ];

      jest
        .spyOn(service, 'findExpiredSubscriptions')
        .mockResolvedValue(expired);
      jest
        .spyOn(service, 'downgradeExpiredSubscriptions')
        .mockResolvedValue(expired);

      await service.handleExpiredSubscriptions();

      expect(service.findExpiredSubscriptions).toHaveBeenCalled();
      expect(service.downgradeExpiredSubscriptions).toHaveBeenCalledWith(
        expired,
      );
    });

    it('should not call downgrade when no expired subscriptions found', async () => {
      jest.spyOn(service, 'findExpiredSubscriptions').mockResolvedValue([]);
      jest.spyOn(service, 'downgradeExpiredSubscriptions');

      await service.handleExpiredSubscriptions();

      expect(service.findExpiredSubscriptions).toHaveBeenCalled();
      expect(service.downgradeExpiredSubscriptions).not.toHaveBeenCalled();
    });
  });
});
