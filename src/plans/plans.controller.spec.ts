import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import { MAX_PLANS_PER_ACCOUNT } from '../entitlements/entitlements.config';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { PlanAccessGuard } from '../plan-access/plan-access.guard';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import {
  PLAN_DELETE_RESTORE_HOURLY_LIMIT,
  PLAN_DELETE_RESTORE_THROTTLE,
  PlansController,
} from './plans.controller';
import { PlansService } from './plans.service';

describe('PlansController', () => {
  let controller: PlansController;

  const mockPlansService = {
    findAll: jest.fn(),
    getOrCreate: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
    findDeleted: jest.fn(),
    remove: jest.fn(),
    restore: jest.fn(),
  };

  const mockEntitlementsService = {
    getEntitlementInfo: jest.fn(),
  };

  const planId = '0b9f6c1e-4d2a-4c57-9a55-3f1f1c2d7e10';
  const selfPlan = { id: planId, planType: 'self' };
  const dependentPlan = {
    id: '6a1d2f37-8f0b-4a8e-b0c9-52b1f2f3a4d5',
    planType: 'dependent',
    forName: 'Pat',
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      controllers: [PlansController],
      providers: [
        {
          provide: PlansService,
          useValue: mockPlansService,
        },
        {
          provide: EntitlementsService,
          useValue: mockEntitlementsService,
        },
      ],
    })
      .overrideGuard(PlanAccessGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .overrideGuard(ThrottlerGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<PlansController>(PlansController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('findAll', () => {
    it('should delegate to plansService.findAll', async () => {
      const ownedPlans = [selfPlan, dependentPlan];
      mockPlansService.findAll.mockResolvedValue(ownedPlans);

      const result = await controller.findAll();

      expect(result).toBe(ownedPlans);
      expect(mockPlansService.findAll).toHaveBeenCalledWith();
    });
  });

  describe('create', () => {
    it('should delegate to plansService.create with the dto', async () => {
      const dto: CreatePlanDto = { planType: 'dependent', forName: 'Pat' };
      mockPlansService.create.mockResolvedValue(dependentPlan);

      const result = await controller.create(dto);

      expect(result).toBe(dependentPlan);
      expect(mockPlansService.create).toHaveBeenCalledTimes(1);
      expect(mockPlansService.create).toHaveBeenCalledWith(dto);
    });
  });

  describe('getMyPlan', () => {
    it('should delegate to plansService.getOrCreate', async () => {
      mockPlansService.getOrCreate.mockResolvedValue(selfPlan);

      const result = await controller.getMyPlan();

      expect(result).toBe(selfPlan);
      expect(mockPlansService.getOrCreate).toHaveBeenCalledWith();
    });
  });

  describe('update', () => {
    it('should delegate to plansService.update with the planId and dto', async () => {
      const dto: UpdatePlanDto = { nickname: 'Family plan' };
      const updatedPlan = { ...selfPlan, nickname: 'Family plan' };
      mockPlansService.update.mockResolvedValue(updatedPlan);

      const result = await controller.update(planId, dto);

      expect(result).toBe(updatedPlan);
      expect(mockPlansService.update).toHaveBeenCalledTimes(1);
      expect(mockPlansService.update).toHaveBeenCalledWith(planId, dto);
    });
  });

  describe('findDeleted', () => {
    it('should delegate to plansService.findDeleted', async () => {
      const deletedPlans = [
        {
          ...dependentPlan,
          deletedAt: new Date('2026-12-01T00:00:00Z'),
          purgeAt: new Date('2026-12-31T00:00:00Z'),
        },
      ];
      mockPlansService.findDeleted.mockResolvedValue(deletedPlans);

      const result = await controller.findDeleted();

      expect(result).toBe(deletedPlans);
      expect(mockPlansService.findDeleted).toHaveBeenCalledWith();
    });
  });

  describe('remove', () => {
    it('should delegate to plansService.remove with the planId', async () => {
      const deletedPlan = {
        ...selfPlan,
        deletedAt: new Date('2026-12-01T00:00:00Z'),
        purgeAt: new Date('2026-12-31T00:00:00Z'),
      };
      mockPlansService.remove.mockResolvedValue(deletedPlan);

      const result = await controller.remove(planId);

      expect(result).toBe(deletedPlan);
      expect(mockPlansService.remove).toHaveBeenCalledTimes(1);
      expect(mockPlansService.remove).toHaveBeenCalledWith(planId);
    });
  });

  describe('restore', () => {
    it('should delegate to plansService.restore with the planId', async () => {
      mockPlansService.restore.mockResolvedValue(selfPlan);

      const result = await controller.restore(planId);

      expect(result).toBe(selfPlan);
      expect(mockPlansService.restore).toHaveBeenCalledTimes(1);
      expect(mockPlansService.restore).toHaveBeenCalledWith(planId);
    });
  });

  describe('route wiring', () => {
    /** Reads metadata Nest decorators put on a controller method. */
    const routeMetadata = (key: string, method: keyof PlansController) =>
      Reflect.getMetadata(key, PlansController.prototype[method]) as unknown;

    it('rate limits delete and restore, and nothing else', () => {
      expect(routeMetadata('__guards__', 'remove')).toEqual([ThrottlerGuard]);
      expect(routeMetadata('__guards__', 'restore')).toEqual([ThrottlerGuard]);
      expect(routeMetadata('__guards__', 'findDeleted')).toBeUndefined();
    });

    it('lets one pass over every plan through in a burst', () => {
      expect(PLAN_DELETE_RESTORE_THROTTLE.short.limit).toBe(
        MAX_PLANS_PER_ACCOUNT,
      );
    });

    it('lets every plan be deleted and restored within the hour, and no more', () => {
      // The limit in force is checked over HTTP in throttler-wiring.spec.ts.
      expect(PLAN_DELETE_RESTORE_HOURLY_LIMIT).toBe(2 * MAX_PLANS_PER_ACCOUNT);
    });

    it("declares 'deleted' and 'me' before the ':planId' routes", () => {
      const declared = Object.getOwnPropertyNames(PlansController.prototype);

      expect(declared.indexOf('findDeleted')).toBeLessThan(
        declared.indexOf('update'),
      );
      expect(declared.indexOf('getMyPlan')).toBeLessThan(
        declared.indexOf('update'),
      );
    });

    it('answers 200, not 201, for a restore', () => {
      expect(routeMetadata('__httpCode__', 'restore')).toBe(200);
    });
  });

  describe('getPlanEntitlements', () => {
    it('should delegate to entitlementsService.getEntitlementInfo with the planId', async () => {
      const mockInfo = {
        tier: 'individual',
        tierName: 'Individual',
        tierDescription: 'Full individual coverage',
        pillars: ['important_info', 'wishes', 'messages', 'family_access'],
        viewOnlyPillars: [],
        quotas: [],
      };
      mockEntitlementsService.getEntitlementInfo.mockResolvedValue(mockInfo);

      const result = await controller.getPlanEntitlements(planId);

      expect(result).toBe(mockInfo);
      expect(mockEntitlementsService.getEntitlementInfo).toHaveBeenCalledTimes(
        1,
      );
      expect(mockEntitlementsService.getEntitlementInfo).toHaveBeenCalledWith(
        planId,
      );
    });
  });
});
