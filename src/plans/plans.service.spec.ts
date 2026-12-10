import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { DbService } from '../db/db.service';
import { EntitlementException } from '../entitlements/entitlements.exception';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { ApiClsService } from '../lib/api-cls.service';
import { PlansService } from './plans.service';

// Real-database behavior (ordering, RLS, DEK copies, the plan limit end to
// end) is covered by test/plans.integration.e2e-spec.ts. These tests only pin
// the branches that return or throw before anything is written.
describe('PlansService', () => {
  let service: PlansService;
  let mockTx: ReturnType<typeof createMockTx>;

  const selfPlan = { id: 'self-plan-id', planType: 'self' };
  const dependentPlan = { id: 'dependent-plan-id', planType: 'dependent' };

  /**
   * Chainable mock tx. Each terminal call resolves to the rows named here:
   * - `.where()`: selects filtered by a condition (one plan, the self plan)
   * - `.orderBy()`: the owned-plans list
   * - `.limit()`: the current user's row
   */
  const createMockTx = () => ({
    execute: jest.fn().mockResolvedValue(undefined),
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockResolvedValue([]),
    orderBy: jest.fn().mockResolvedValue([]),
    limit: jest
      .fn()
      .mockResolvedValue([{ id: 'test-user-id', email: 'owner@example.com' }]),
    insert: jest.fn().mockReturnThis(),
    values: jest.fn().mockReturnThis(),
    returning: jest.fn().mockResolvedValue([{ id: 'test-plan-id' }]),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
  });

  const mockDbService = {
    rls: jest.fn((callback: (tx: unknown) => unknown) => callback(mockTx)),
  };

  const mockClsService = {
    get: jest.fn().mockReturnValue('test-user-id'),
    requireUserId: jest.fn().mockReturnValue('test-user-id'),
  };

  const mockEntitlementsService = {
    requirePlanSlotInTx: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTx = createMockTx();
    mockEntitlementsService.requirePlanSlotInTx.mockResolvedValue(undefined);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlansService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
        {
          provide: ApiClsService,
          useValue: mockClsService,
        },
        {
          provide: EntitlementsService,
          useValue: mockEntitlementsService,
        },
      ],
    }).compile();

    service = module.get<PlansService>(PlansService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('findAll', () => {
    it('should return the owned plans from an RLS transaction', async () => {
      mockTx.orderBy.mockResolvedValue([selfPlan, dependentPlan]);

      const result = await service.findAll();

      expect(result).toEqual([selfPlan, dependentPlan]);
      expect(mockDbService.rls).toHaveBeenCalledTimes(1);
    });
  });

  describe('getOrCreate', () => {
    it('should return the oldest owned plan without creating one', async () => {
      mockTx.orderBy.mockReturnThis();
      mockTx.limit.mockResolvedValue([dependentPlan]);

      const result = await service.getOrCreate();

      expect(result).toBe(dependentPlan);
      expect(mockTx.limit).toHaveBeenCalledWith(1);
      expect(mockTx.insert).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('should reject a second self plan before checking the plan limit', async () => {
      mockTx.where.mockResolvedValue([{ id: selfPlan.id }]);

      await expect(service.create({ planType: 'self' })).rejects.toThrow(
        ConflictException,
      );

      expect(
        mockEntitlementsService.requirePlanSlotInTx,
      ).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
    });

    it('should not insert a plan when the plan limit is reached', async () => {
      const limitReached = new EntitlementException({
        allowed: false,
        reason: 'quota_exceeded',
        message: 'You have reached the maximum number of additional plans',
        details: {
          feature: 'family_profiles',
          tier: 'free',
          limit: 0,
          current: 0,
          upgradeRequired: true,
        },
      });
      mockEntitlementsService.requirePlanSlotInTx.mockRejectedValue(
        limitReached,
      );

      await expect(
        service.create({ planType: 'dependent', forName: 'Pat' }),
      ).rejects.toBe(limitReached);

      // The check runs in the same transaction as the insert would.
      expect(mockEntitlementsService.requirePlanSlotInTx).toHaveBeenCalledWith(
        mockTx,
      );
      expect(mockTx.insert).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should throw NotFoundException when the user does not own the plan', async () => {
      mockTx.where.mockResolvedValue([]);

      await expect(
        service.update('missing-plan-id', { nickname: 'Family plan' }),
      ).rejects.toThrow(NotFoundException);

      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should return the plan unchanged when the dto has nothing to set', async () => {
      mockTx.where.mockResolvedValue([dependentPlan]);

      const result = await service.update(dependentPlan.id, {});

      expect(result).toBe(dependentPlan);
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should reject subject fields on a self plan', async () => {
      mockTx.where.mockResolvedValue([selfPlan]);

      await expect(
        service.update(selfPlan.id, { forName: 'Pat' }),
      ).rejects.toThrow(BadRequestException);

      expect(mockTx.update).not.toHaveBeenCalled();
    });
  });
});
