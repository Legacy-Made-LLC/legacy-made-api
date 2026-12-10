import { Test, TestingModule } from '@nestjs/testing';
import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DbService } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { FileParentRef, PlanAccessService } from './plan-access.service';

// Against a real database (owner, contact and stranger, live and deleted
// plans): test/plan-delete.integration.e2e-spec.ts. These tests pin the
// filters on each query.
describe('PlanAccessService', () => {
  let service: PlanAccessService;
  let mockTx: ReturnType<typeof createMockTx>;

  const USER_ID = 'user-1';
  const PLAN_ID = 'plan-1';
  const dialect = new PgDialect();

  /**
   * Mock tx whose selects answer from a queue, in the order they are run.
   * An empty queue answers no rows.
   */
  const createMockTx = () => {
    const queuedSelects: unknown[][] = [];
    const selectedTables: string[] = [];
    const wheres: SQL[] = [];
    const joins: { table: string; on: SQL }[] = [];

    const startSelect = (table: Table) => {
      selectedTables.push(getTableName(table));
      const join = (joined: Table, on: SQL) => {
        joins.push({ table: getTableName(joined), on });
        return query;
      };
      const query = Object.assign(
        Promise.resolve(queuedSelects.shift() ?? []),
        {
          innerJoin: jest.fn(join),
          leftJoin: jest.fn(join),
          where: jest.fn((condition: SQL) => {
            wheres.push(condition);
            return query;
          }),
        },
      );
      return query;
    };

    return {
      /** Queue the rows for the next selects, one array per query. */
      queueSelects: (...results: unknown[][]) => queuedSelects.push(...results),
      selectedTables,
      wheres,
      joins,
      select: jest.fn(() => ({ from: startSelect })),
    };
  };

  /** The nth query's where clause as SQL text and parameters (0-based). */
  const whereOf = (queryIndex: number) =>
    dialect.sqlToQuery(mockTx.wheres[queryIndex]);

  const mockDbService = {
    rls: jest.fn(),
    bypassRls: jest.fn(<Result>(callback: (tx: unknown) => Result) =>
      callback(mockTx),
    ),
  };

  const mockClsService = {
    get: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTx = createMockTx();
    mockClsService.get.mockImplementation((key: string) =>
      key === 'userId' ? USER_ID : undefined,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlanAccessService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
        {
          provide: ApiClsService,
          useValue: mockClsService,
        },
      ],
    }).compile();

    service = module.get<PlanAccessService>(PlanAccessService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getPlanAccess', () => {
    it('answers no access, without a query, when nobody is signed in', async () => {
      mockClsService.get.mockReturnValue(undefined);

      await expect(service.getPlanAccess(PLAN_ID)).resolves.toBeNull();

      expect(mockDbService.bypassRls).not.toHaveBeenCalled();
    });

    it('finds the owner of a live plan', async () => {
      mockTx.queueSelects([{ id: PLAN_ID }]);

      await expect(service.getPlanAccess(PLAN_ID)).resolves.toEqual({
        role: 'owner',
        ownerId: USER_ID,
      });

      expect(mockTx.selectedTables).toEqual(['plans']);
    });

    it('looks for an owned plan among live plans only', async () => {
      await service.getPlanAccess(PLAN_ID);

      const ownerCheck = whereOf(0);
      expect(ownerCheck.sql).toBe(
        '("plans"."id" = $1 and "plans"."user_id" = $2 and "plans"."deleted_at" is null)',
      );
      expect(ownerCheck.params).toEqual([PLAN_ID, USER_ID]);
    });

    it('finds an accepted contact with access now', async () => {
      mockTx.queueSelects(
        [],
        [{ accessLevel: 'full_view', planOwnerId: 'owner-1' }],
      );

      await expect(service.getPlanAccess(PLAN_ID)).resolves.toEqual({
        role: 'trusted_contact',
        accessLevel: 'full_view',
        ownerId: 'owner-1',
      });
    });

    it('looks for a contact among live plans only', async () => {
      await service.getPlanAccess(PLAN_ID);

      expect(mockTx.selectedTables).toEqual(['plans', 'trusted_contacts']);
      const contactCheck = whereOf(1);
      expect(contactCheck.sql).toBe(
        '("trusted_contacts"."plan_id" = $1 and ' +
          '"trusted_contacts"."clerk_user_id" = $2 and ' +
          '"trusted_contacts"."access_status" = $3 and ' +
          '"trusted_contacts"."access_timing" = $4 and ' +
          '"plans"."deleted_at" is null)',
      );
      expect(contactCheck.params).toEqual([
        PLAN_ID,
        USER_ID,
        'accepted',
        'immediate',
      ]);
    });

    it('answers no access for a deleted plan, like an unknown one', async () => {
      // Neither query matches a deleted plan.
      await expect(service.getPlanAccess(PLAN_ID)).resolves.toBeNull();
    });
  });

  describe('isPlanDeleted', () => {
    it('is true for a plan that exists and is deleted', async () => {
      mockTx.queueSelects([{ id: PLAN_ID }]);

      await expect(service.isPlanDeleted(PLAN_ID)).resolves.toBe(true);
    });

    it('is false for a live or unknown plan', async () => {
      await expect(service.isPlanDeleted(PLAN_ID)).resolves.toBe(false);
    });

    it('asks only about this plan, whoever owns it', async () => {
      await service.isPlanDeleted(PLAN_ID);

      // RLS is bypassed: a trusted contact can't read the plans table.
      expect(mockDbService.bypassRls).toHaveBeenCalledTimes(1);
      expect(mockDbService.rls).not.toHaveBeenCalled();
      const check = whereOf(0);
      expect(check.sql).toBe(
        '("plans"."id" = $1 and "plans"."deleted_at" is not null)',
      );
      expect(check.params).toEqual([PLAN_ID]);
    });
  });

  describe('isInDeletedPlan', () => {
    const cases: Array<{ ref: FileParentRef; table: string; filter: string }> =
      [
        {
          ref: { type: 'entry', id: 'record-1' },
          table: 'entries',
          filter: '("entries"."id" = $1 and "plans"."deleted_at" is not null)',
        },
        {
          ref: { type: 'wish', id: 'record-1' },
          table: 'wishes',
          filter: '("wishes"."id" = $1 and "plans"."deleted_at" is not null)',
        },
        {
          ref: { type: 'message', id: 'record-1' },
          table: 'messages',
          filter: '("messages"."id" = $1 and "plans"."deleted_at" is not null)',
        },
        {
          ref: { type: 'file', id: 'record-1' },
          table: 'files',
          filter: '("files"."id" = $1 and "plans"."deleted_at" is not null)',
        },
      ];

    it.each(cases)(
      'is true for a $ref.type whose plan is deleted',
      async ({ ref, table, filter }) => {
        mockTx.queueSelects([{ planId: PLAN_ID }]);

        await expect(service.isInDeletedPlan(ref)).resolves.toBe(true);

        expect(mockTx.selectedTables).toEqual([table]);
        const check = whereOf(0);
        expect(check.sql).toBe(filter);
        expect(check.params).toEqual(['record-1']);
      },
    );

    it.each(cases)(
      'is false for a $ref.type that is unknown or in a live plan',
      async ({ ref }) => {
        await expect(service.isInDeletedPlan(ref)).resolves.toBe(false);
      },
    );

    it('reaches a file’s plan through its entry, wish or message', async () => {
      await service.isInDeletedPlan({ type: 'file', id: 'record-1' });

      const plansJoin = mockTx.joins.find((join) => join.table === 'plans');
      expect(dialect.sqlToQuery(plansJoin!.on).sql).toBe(
        '("plans"."id" = "entries"."plan_id" or ' +
          '"plans"."id" = "wishes"."plan_id" or ' +
          '"plans"."id" = "messages"."plan_id")',
      );
    });

    it('bypasses RLS: a trusted contact can’t read the plans table', async () => {
      await service.isInDeletedPlan({ type: 'entry', id: 'record-1' });

      expect(mockDbService.bypassRls).toHaveBeenCalledTimes(1);
      expect(mockDbService.rls).not.toHaveBeenCalled();
    });
  });
});
