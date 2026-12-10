import { Test, TestingModule } from '@nestjs/testing';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { PlanAccessGuard } from '../plan-access/plan-access.guard';
import { CreatePlanDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { PlansController } from './plans.controller';
import { PlansService } from './plans.service';

describe('PlansController', () => {
  let controller: PlansController;

  const mockPlansService = {
    findAll: jest.fn(),
    getOrCreate: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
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
