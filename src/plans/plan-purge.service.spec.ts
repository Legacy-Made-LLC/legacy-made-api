import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DbService } from '../db/db.service';
import { R2Service } from '../files/r2.service';
import { OriginalPlanState, readOriginalPlanStateInTx } from './original-plan';
import { PlanPurgeService } from './plan-purge.service';
import { PLAN_RECOVERY_WINDOW_DAYS } from './plans.constants';

// The oldest-plan lookup has its own spec (original-plan.spec.ts). Here it
// answers whatever each test sets.
jest.mock('./original-plan', () => ({
  ...jest.requireActual<typeof import('./original-plan')>('./original-plan'),
  readOriginalPlanStateInTx: jest.fn(),
}));
const mockReadOriginalPlanState = jest.mocked(readOriginalPlanStateInTx);

// What a purge removes from a real database and from storage, and two runs at
// once, are covered by test/plan-delete.integration.e2e-spec.ts. These tests
// pin the order of the steps and what a failure leaves behind.
describe('PlanPurgeService', () => {
  let service: PlanPurgeService;
  let mockTx: ReturnType<typeof createMockTx>;
  let logError: jest.SpyInstance;
  let logInfo: jest.SpyInstance;

  const PLAN_ID = 'plan-to-purge';
  const OWNER_ID = 'owner-user-id';
  const dialect = new PgDialect();

  const mockDb = {
    bypassRls: jest.fn(<Result>(callback: (tx: unknown) => Result) =>
      callback(mockTx),
    ),
  };
  const mockR2 = { deleteObject: jest.fn() };

  /**
   * Mock tx whose selects answer from a queue, in the order they are run,
   * however each one is chained. An empty queue answers no rows.
   */
  const createMockTx = () => {
    const queuedSelects: unknown[][] = [];
    const selectedTables: string[] = [];
    const selectWheres: SQL[] = [];
    const forLock = jest.fn();
    const updateSet = jest.fn();
    const updateWhere = jest.fn();
    const insertValues = jest.fn();
    const deleteWhere = jest.fn();

    const startSelect = (table: Table) => {
      selectedTables.push(getTableName(table));
      const query = Object.assign(
        Promise.resolve(queuedSelects.shift() ?? []),
        {
          leftJoin: jest.fn(() => query),
          where: jest.fn((condition: SQL) => {
            selectWheres.push(condition);
            return query;
          }),
          orderBy: jest.fn(() => query),
          limit: jest.fn(() => query),
          for: jest.fn((...lockArguments: unknown[]) => {
            forLock(...lockArguments);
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
      selectWheres,
      forLock,
      updateSet,
      updateWhere,
      insertValues,
      deleteWhere,
      select: jest.fn(() => ({ from: startSelect })),
      update: jest.fn((table: Table) => {
        void table;
        return {
          set: (changes: Record<string, unknown>) => {
            updateSet(changes);
            return {
              where: (condition: SQL) => {
                updateWhere(condition);
                return Promise.resolve();
              },
            };
          },
        };
      }),
      insert: jest.fn((table: Table) => {
        void table;
        return {
          values: (row: Record<string, unknown>) => {
            insertValues(row);
            return Promise.resolve();
          },
        };
      }),
      delete: jest.fn((table: Table) => {
        void table;
        return {
          where: (condition: SQL) => {
            deleteWhere(condition);
            return Promise.resolve();
          },
        };
      }),
    };
  };

  /**
   * Set which plan the oldest-plan lookup answers.
   *
   * @param oldestPlanId - id of the owner's oldest plan, or null for none
   */
  const setOldestPlan = (oldestPlanId: string | null) => {
    mockReadOriginalPlanState.mockResolvedValue({
      oldestPlan: oldestPlanId ? { id: oldestPlanId } : null,
      plansMeRetiredAt: null,
      originalPlanId: oldestPlanId,
    } as OriginalPlanState);
  };

  /**
   * Queue the selects of one purge, in the order purgePlan runs them.
   *
   * @param attachedFiles - file rows of the plan's entries, wishes, messages
   * @param childFiles - file rows whose parent is one of `attachedFiles`
   * @param escrowCopies - the plan's escrow key copy, if it has one
   */
  const queuePurgeSelects = ({
    attachedFiles = [],
    childFiles = [],
    escrowCopies = [],
  }: {
    attachedFiles?: { id: string; storageKey: string }[];
    childFiles?: { id: string; storageKey: string }[];
    escrowCopies?: { id: string }[];
  } = {}) => {
    // Step 1: the claim.
    mockTx.queueSelects([{ id: PLAN_ID, userId: OWNER_ID }]);
    // Step 2: attached files, then child files level by level until a level
    // adds nothing new.
    mockTx.queueSelects(attachedFiles);
    if (attachedFiles.length > 0) {
      mockTx.queueSelects(childFiles);
      if (childFiles.length > 0) {
        mockTx.queueSelects([]);
      }
    }
    // Step 4: the escrow key copy.
    mockTx.queueSelects(escrowCopies);
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTx = createMockTx();
    mockR2.deleteObject.mockResolvedValue(undefined);
    setOldestPlan('some-older-plan');
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    logInfo = jest.spyOn(Logger.prototype, 'log').mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlanPurgeService,
        { provide: DbService, useValue: mockDb },
        { provide: R2Service, useValue: mockR2 },
      ],
    }).compile();

    service = module.get<PlanPurgeService>(PlanPurgeService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('purgePlan', () => {
    it('claims the plan with a row lock that skips locked rows', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      expect(mockTx.selectedTables[0]).toBe('plans');
      expect(mockTx.forLock).toHaveBeenCalledTimes(1);
      expect(mockTx.forLock).toHaveBeenCalledWith('update', {
        skipLocked: true,
      });
    });

    it('claims only this plan, and only once its window has ended by the database clock', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      const claim = dialect.sqlToQuery(mockTx.selectWheres[0]);
      expect(claim.sql).toContain('"plans"."id" = $1');
      expect(claim.sql).toContain('"plans"."deleted_at" IS NOT NULL');
      expect(claim.sql).toContain('"plans"."deleted_at" <= clock_timestamp()');
      expect(claim.params).toEqual([
        PLAN_ID,
        PLAN_RECOVERY_WINDOW_DAYS * 24 * 60 * 60,
      ]);
    });

    it('skips a plan it could not claim, and touches nothing', async () => {
      // No row: locked by another instance, restored, or already gone.
      mockTx.queueSelects([]);

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('skipped');

      expect(mockTx.select).toHaveBeenCalledTimes(1);
      expect(mockR2.deleteObject).not.toHaveBeenCalled();
      expect(mockReadOriginalPlanState).not.toHaveBeenCalled();
      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
      expect(mockTx.delete).not.toHaveBeenCalled();
    });

    it('runs every step in one transaction that bypasses RLS', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      expect(mockDb.bypassRls).toHaveBeenCalledTimes(1);
    });

    it('deletes the stored objects of every file, children included, before the plan row', async () => {
      queuePurgeSelects({
        attachedFiles: [
          { id: 'file-1', storageKey: 'entries/entry-1/file-1' },
          { id: 'file-2', storageKey: 'wishes/wish-1/file-2' },
        ],
        childFiles: [
          // Already in the list through its own entry: not deleted twice.
          { id: 'file-2', storageKey: 'wishes/wish-1/file-2' },
          { id: 'thumb-1', storageKey: 'entries/entry-1/thumb-1' },
        ],
      });

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('purged');

      expect(
        mockR2.deleteObject.mock.calls.map(([key]) => key as string),
      ).toEqual([
        'entries/entry-1/file-1',
        'wishes/wish-1/file-2',
        'entries/entry-1/thumb-1',
      ]);
      expect(mockTx.deleteWhere).toHaveBeenCalledTimes(1);
      const lastObjectDeleted = Math.max(
        ...mockR2.deleteObject.mock.invocationCallOrder,
      );
      expect(lastObjectDeleted).toBeLessThan(
        mockTx.deleteWhere.mock.invocationCallOrder[0],
      );
    });

    it('finds files through the entries, wishes and messages of this plan only', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      expect(mockTx.selectedTables[1]).toBe('files');
      const fileFilter = dialect.sqlToQuery(mockTx.selectWheres[1]);
      expect(fileFilter.sql).toBe(
        '("entries"."plan_id" = $1 or "wishes"."plan_id" = $2 or "messages"."plan_id" = $3)',
      );
      expect(fileFilter.params).toEqual([PLAN_ID, PLAN_ID, PLAN_ID]);
    });

    it('deletes only the claimed plan row', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      expect(getTableName(mockTx.delete.mock.calls[0][0])).toBe('plans');
      const deleted = dialect.sqlToQuery(mockTx.deleteWhere.mock.calls[0][0]);
      expect(deleted.sql).toBe('"plans"."id" = $1');
      expect(deleted.params).toEqual([PLAN_ID]);
    });

    it('leaves the plan, and throws, when a stored object cannot be deleted', async () => {
      queuePurgeSelects({
        attachedFiles: [
          { id: 'file-1', storageKey: 'entries/entry-1/file-1' },
          { id: 'file-2', storageKey: 'entries/entry-1/file-2' },
          { id: 'file-3', storageKey: 'entries/entry-1/file-3' },
        ],
      });
      mockR2.deleteObject.mockImplementation((storageKey: string) =>
        storageKey.endsWith('file-2')
          ? Promise.reject(new Error('storage is down'))
          : Promise.resolve(),
      );

      await expect(service.purgePlan(PLAN_ID)).rejects.toThrow(
        `1 of 3 stored objects could not be deleted for plan ${PLAN_ID}: storage is down`,
      );

      // Every object was still tried; nothing in the database was changed.
      expect(mockR2.deleteObject).toHaveBeenCalledTimes(3);
      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
      expect(mockTx.delete).not.toHaveBeenCalled();
    });

    it('deletes stored objects in batches, and tries every batch after a failure', async () => {
      const attachedFiles = Array.from({ length: 25 }, (_, index) => ({
        id: `file-${index}`,
        storageKey: `entries/entry-1/file-${index}`,
      }));
      queuePurgeSelects({ attachedFiles });
      let inFlight = 0;
      let mostInFlight = 0;
      mockR2.deleteObject.mockImplementation(async (storageKey: string) => {
        inFlight += 1;
        mostInFlight = Math.max(mostInFlight, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        if (storageKey.endsWith('file-0')) {
          throw new Error('storage is down');
        }
      });

      await expect(service.purgePlan(PLAN_ID)).rejects.toThrow(
        '1 of 25 stored objects',
      );

      expect(mockR2.deleteObject).toHaveBeenCalledTimes(25);
      expect(mostInFlight).toBe(10);
    });

    it('retires GET /plans/me when the plan is the account’s oldest', async () => {
      queuePurgeSelects();
      setOldestPlan(PLAN_ID);

      await service.purgePlan(PLAN_ID);

      expect(mockReadOriginalPlanState).toHaveBeenCalledWith(mockTx, OWNER_ID);
      expect(getTableName(mockTx.update.mock.calls[0][0])).toBe('users');
      expect(Object.keys(mockTx.updateSet.mock.calls[0][0])).toEqual([
        'plansMeRetiredAt',
      ]);
      // Only the owner's row, and never over a date that is already set.
      const retired = dialect.sqlToQuery(mockTx.updateWhere.mock.calls[0][0]);
      expect(retired.sql).toBe(
        '("users"."id" = $1 and "users"."plans_me_retired_at" is null)',
      );
      expect(retired.params).toEqual([OWNER_ID]);
      // Before the row goes: afterwards the lookup would name a newer plan.
      expect(mockTx.updateWhere.mock.invocationCallOrder[0]).toBeLessThan(
        mockTx.deleteWhere.mock.invocationCallOrder[0],
      );
    });

    it('does not retire GET /plans/me when an older plan exists', async () => {
      queuePurgeSelects();
      setOldestPlan('some-older-plan');

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('purged');

      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('records the escrow key copy going away, like turning recovery off', async () => {
      queuePurgeSelects({ escrowCopies: [{ id: 'escrow-dek-id' }] });

      await service.purgePlan(PLAN_ID);

      expect(getTableName(mockTx.insert.mock.calls[0][0])).toBe(
        'key_recovery_events',
      );
      expect(mockTx.insertValues).toHaveBeenCalledWith({
        userId: OWNER_ID,
        eventType: 'escrow_revoked',
        details: { planId: PLAN_ID, reason: 'plan_purged' },
      });
      const escrowFilter = dialect.sqlToQuery(mockTx.selectWheres.at(-1)!);
      expect(escrowFilter.params).toEqual([PLAN_ID, 'escrow']);
    });

    it('records no escrow event for a plan without an escrow key copy', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      expect(mockTx.insert).not.toHaveBeenCalled();
    });
  });

  describe('purgeDuePlans', () => {
    it('lists the plans whose window has ended, longest-deleted first', async () => {
      await service.purgeDuePlans();

      expect(mockTx.selectedTables).toEqual(['plans']);
      const due = dialect.sqlToQuery(mockTx.selectWheres[0]);
      expect(due.sql).toContain('"plans"."deleted_at" IS NOT NULL');
      expect(due.sql).toContain('"plans"."deleted_at" <= clock_timestamp()');
      expect(due.sql).not.toContain('"plans"."id" =');
    });

    it('answers zero counts when nothing is due', async () => {
      await expect(service.purgeDuePlans()).resolves.toEqual({
        purged: 0,
        skipped: 0,
        failed: 0,
      });
    });

    it('purges each plan in its own transaction and counts the outcomes', async () => {
      mockTx.queueSelects([
        { id: 'plan-1' },
        { id: 'plan-2' },
        { id: 'plan-3' },
      ]);
      const purgePlan = jest
        .spyOn(service, 'purgePlan')
        .mockResolvedValueOnce('purged')
        .mockResolvedValueOnce('skipped')
        .mockResolvedValueOnce('purged');

      await expect(service.purgeDuePlans()).resolves.toEqual({
        purged: 2,
        skipped: 1,
        failed: 0,
      });

      expect(purgePlan.mock.calls).toEqual([
        ['plan-1'],
        ['plan-2'],
        ['plan-3'],
      ]);
    });

    it('goes on to the next plan after one fails, and logs the failure', async () => {
      mockTx.queueSelects([
        { id: 'plan-1' },
        { id: 'plan-2' },
        { id: 'plan-3' },
      ]);
      const purgePlan = jest
        .spyOn(service, 'purgePlan')
        .mockResolvedValueOnce('purged')
        .mockRejectedValueOnce(new Error('storage is down'))
        .mockResolvedValueOnce('purged');

      await expect(service.purgeDuePlans()).resolves.toEqual({
        purged: 2,
        skipped: 0,
        failed: 1,
      });

      expect(purgePlan).toHaveBeenCalledTimes(3);
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0][0]).toEqual({
        msg: 'deleted_plan_purge_failed',
        planId: 'plan-2',
      });
    });
  });

  describe('purgeExpiredPlans', () => {
    it('logs the counts of a run', async () => {
      jest
        .spyOn(service, 'purgeDuePlans')
        .mockResolvedValue({ purged: 2, skipped: 1, failed: 0 });

      await service.purgeExpiredPlans();

      expect(logInfo).toHaveBeenCalledWith({
        msg: 'deleted_plans_purged',
        purged: 2,
        skipped: 1,
        failed: 0,
      });
    });

    it('never throws: a run that fails outright is logged', async () => {
      jest
        .spyOn(service, 'purgeDuePlans')
        .mockRejectedValue(new Error('connection lost'));

      await expect(service.purgeExpiredPlans()).resolves.toBeUndefined();

      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0][0]).toEqual({
        msg: 'deleted_plans_purge_failed',
      });
    });
  });
});
