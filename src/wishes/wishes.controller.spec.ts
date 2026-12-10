import { Test, TestingModule } from '@nestjs/testing';
import { EntitlementsGuard, EntitlementsService } from '../entitlements';
import { PlanAccessGuard } from '../plan-access/plan-access.guard';
import { WishesController } from './wishes.controller';
import { WishesService } from './wishes.service';

describe('WishesController', () => {
  let controller: WishesController;

  const mockWishesService = {
    create: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };

  const mockEntitlementsService = {
    canAccessPillar: jest.fn().mockResolvedValue({ allowed: true }),
    canViewPillar: jest.fn().mockResolvedValue({ allowed: true }),
    canUseQuota: jest.fn().mockResolvedValue({ allowed: true }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [WishesController],
      providers: [
        {
          provide: WishesService,
          useValue: mockWishesService,
        },
        {
          provide: EntitlementsService,
          useValue: mockEntitlementsService,
        },
      ],
    })
      .overrideGuard(PlanAccessGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .overrideGuard(EntitlementsGuard)
      .useValue({ canActivate: jest.fn().mockReturnValue(true) })
      .compile();

    controller = module.get<WishesController>(WishesController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('routes for one wish', () => {
    const planId = '0b9f6c1e-4d2a-4c57-9a55-3f1f1c2d7e10';
    const id = '6a1d2f37-8f0b-4a8e-b0c9-52b1f2f3a4d5';

    // The service matches the record against the route's plan, so every
    // route must hand it the planId.
    it('passes the route’s plan to findOne', async () => {
      mockWishesService.findOne.mockResolvedValue({ id });

      await expect(controller.findOne(planId, id)).resolves.toEqual({ id });

      expect(mockWishesService.findOne).toHaveBeenCalledWith(planId, id);
    });

    it('passes the route’s plan to update', async () => {
      const dto = { title: 'Changed' };
      mockWishesService.update.mockResolvedValue({ id });

      await controller.update(planId, id, dto);

      expect(mockWishesService.update).toHaveBeenCalledWith(planId, id, dto);
    });

    it('passes the route’s plan to remove', async () => {
      mockWishesService.remove.mockResolvedValue({ deleted: true });

      await controller.remove(planId, id);

      expect(mockWishesService.remove).toHaveBeenCalledWith(planId, id);
    });
  });
});
