import { Test, TestingModule } from '@nestjs/testing';
import { InvitationActionsService } from '../access-invitations/invitation-actions.service';
import { DbService } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { SharedPlansService } from './shared-plans.service';

describe('SharedPlansService', () => {
  let service: SharedPlansService;

  const mockDbService = {
    rls: jest.fn(),
    bypassRls: jest.fn(),
  };

  const mockClsService = {
    get: jest.fn(),
    requireUserId: jest.fn(),
  };

  const mockInvitationActionsService = {
    performAccept: jest.fn(),
    performDecline: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SharedPlansService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
        {
          provide: ApiClsService,
          useValue: mockClsService,
        },
        {
          provide: InvitationActionsService,
          useValue: mockInvitationActionsService,
        },
      ],
    }).compile();

    service = module.get<SharedPlansService>(SharedPlansService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('who a shared plan is for', () => {
    const sharedRow = {
      planId: 'plan-1',
      planType: 'dependent',
      forName: 'Linda',
      forLastName: 'Rivera',
      ownerFirstName: 'Sam',
      ownerLastName: 'Rivera',
      accessLevel: 'full_view',
    };

    /**
     * Makes the shared-plan query return `sharedRow`.
     * @returns the `select` mock; call 1 is the user's email, call 2 the plans
     */
    function setupSharedPlanMock() {
      // The plans query can be awaited at `.where()` (findOne) or chained
      // with `.orderBy()` (findAll).
      const plansWhere = Object.assign(Promise.resolve([sharedRow]), {
        orderBy: jest.fn().mockResolvedValue([sharedRow]),
      });
      const select = jest
        .fn()
        .mockReturnValueOnce({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([{ email: 'dana@test.com' }]),
          }),
        })
        .mockReturnValueOnce({
          from: jest.fn().mockReturnValue({
            innerJoin: jest.fn().mockReturnValue({
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue(plansWhere),
              }),
            }),
          }),
        });
      mockClsService.requireUserId.mockReturnValue('contact-user');
      mockDbService.bypassRls.mockImplementation(
        async (cb: (tx: unknown) => unknown) => cb({ select }),
      );
      return select;
    }

    /** Columns the shared-plan query selected. */
    const planColumns = (select: jest.Mock) =>
      (select.mock.calls[1] as [Record<string, unknown>])[0];

    it('returns the first and last name in the list', async () => {
      const select = setupSharedPlanMock();

      const [plan] = await service.findAll();

      expect(plan).toMatchObject({
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      });
      expect(planColumns(select)).toHaveProperty('forLastName');
    });

    it('returns the first and last name for one plan', async () => {
      const select = setupSharedPlanMock();

      const plan = await service.findOne('plan-1');

      expect(plan).toMatchObject({ forName: 'Linda', forLastName: 'Rivera' });
      expect(planColumns(select)).toHaveProperty('forLastName');
    });

    it("never loads the owner's private fields for the subject", async () => {
      const select = setupSharedPlanMock();

      await service.findAll();

      for (const privateField of ['forCalledName', 'forEmail', 'nickname']) {
        expect(planColumns(select)).not.toHaveProperty(privateField);
      }
    });
  });
});
