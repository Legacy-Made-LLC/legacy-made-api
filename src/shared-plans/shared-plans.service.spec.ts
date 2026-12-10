import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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

  // Against a real database: test/plan-delete.integration.e2e-spec.ts.
  describe('deleted plans', () => {
    /**
     * Mock tx: the first select answers the user's email, the second one
     * answers `rows`, however it is joined. Records the second one's filter
     * and columns.
     */
    function setupQuery(rows: unknown[]) {
      const filters: SQL[] = [];
      const selections: Record<string, unknown>[] = [];
      const select = jest
        .fn()
        .mockReturnValueOnce({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([{ email: 'dana@test.com' }]),
          }),
        })
        .mockImplementationOnce((columns: Record<string, unknown>) => {
          selections.push(columns);
          const query = {
            from: jest.fn(() => query),
            innerJoin: jest.fn(() => query),
            where: jest.fn((condition: SQL) => {
              filters.push(condition);
              return Object.assign(Promise.resolve(rows), {
                orderBy: jest.fn().mockResolvedValue(rows),
              });
            }),
          };
          return query;
        });
      mockClsService.requireUserId.mockReturnValue('contact-user');
      mockDbService.bypassRls.mockImplementation(
        async (cb: (tx: unknown) => unknown) => cb({ select }),
      );
      return {
        /** The plan query's filter, as SQL text. */
        filterSql: () => new PgDialect().sqlToQuery(filters[0]).sql,
        columns: () => selections[0],
      };
    }

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('lists live plans only', async () => {
      const query = setupQuery([]);

      await expect(service.findAll()).resolves.toEqual([]);

      expect(query.filterSql()).toContain('"plans"."deleted_at" is null');
    });

    it('answers not-found for a deleted plan, like one that was never shared', async () => {
      // The filter matches no row for a deleted plan.
      const query = setupQuery([]);

      await expect(service.findOne('plan-1')).rejects.toThrow(
        new NotFoundException('Shared plan not found'),
      );

      expect(query.filterSql()).toContain('"plans"."deleted_at" is null');
    });

    it('never loads when a plan was deleted, or whether it is the owner’s original plan', async () => {
      const query = setupQuery([]);

      await service.findAll();

      for (const ownerOnlyField of ['deletedAt', 'purgeAt', 'isOriginalPlan']) {
        expect(query.columns()).not.toHaveProperty(ownerOnlyField);
      }
    });

    it.each([
      ['acceptInvitation', () => service.acceptInvitation('plan-1')],
      ['declineInvitation', () => service.declineInvitation('plan-1')],
    ])(
      '%s finds no invitation to a deleted plan, and changes nothing',
      async (_name, call) => {
        const query = setupQuery([]);

        await expect(call()).rejects.toThrow(
          new NotFoundException('Invitation not found'),
        );

        expect(query.filterSql()).toContain('"plans"."deleted_at" is null');
        expect(
          mockInvitationActionsService.performAccept,
        ).not.toHaveBeenCalled();
        expect(
          mockInvitationActionsService.performDecline,
        ).not.toHaveBeenCalled();
      },
    );
  });
});
