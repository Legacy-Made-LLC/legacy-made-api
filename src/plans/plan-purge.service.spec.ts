import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ApiConfigService } from '../config/api-config.service';
import { DbService } from '../db/db.service';
import { R2Service } from '../files/r2.service';
import { OriginalPlanState, readOriginalPlanStateInTx } from './original-plan';
import {
  PlanPurgeService,
  STORAGE_DELETE_TIMEOUT_MS,
} from './plan-purge.service';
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
  let logWarning: jest.SpyInstance;
  /**
   * What happened, in order: 'transaction opened', 'transaction closed' and
   * one 'storage call' per object delete.
   */
  let timeline: string[];

  const PLAN_ID = 'plan-to-purge';
  const OWNER_ID = 'owner-user-id';
  const dialect = new PgDialect();

  const mockDb = {
    bypassRls: jest.fn(
      async <Result>(callback: (tx: unknown) => Result | Promise<Result>) => {
        timeline.push('transaction opened');
        try {
          return await callback(mockTx);
        } finally {
          timeline.push('transaction closed');
        }
      },
    ),
  };
  const mockR2 = { deleteObject: jest.fn() };

  /** Storage that answers at once, and notes each call on the timeline. */
  const storageSucceeds = () =>
    mockR2.deleteObject.mockImplementation(() => {
      timeline.push('storage call');
      return Promise.resolve();
    });

  /**
   * Build the service as the app does.
   *
   * @param purgeEnabled - the PLAN_PURGE_ENABLED setting
   */
  const createService = async (purgeEnabled: boolean) => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlanPurgeService,
        { provide: DbService, useValue: mockDb },
        { provide: R2Service, useValue: mockR2 },
        {
          provide: ApiConfigService,
          useValue: {
            get: (key: string) =>
              key === 'PLAN_PURGE_ENABLED' ? purgeEnabled : undefined,
          },
        },
      ],
    }).compile();
    return module.get<PlanPurgeService>(PlanPurgeService);
  };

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
    // First transaction: the plan is due.
    mockTx.queueSelects([{ id: PLAN_ID }]);
    // Then its attached files, and child files level by level until a level
    // adds nothing new.
    mockTx.queueSelects(attachedFiles);
    if (attachedFiles.length > 0) {
      mockTx.queueSelects(childFiles);
      if (childFiles.length > 0) {
        mockTx.queueSelects([]);
      }
    }
    // Second transaction: the owner's row lock, the claim, then the escrow
    // key copy.
    mockTx.queueSelects([{ id: OWNER_ID }]);
    mockTx.queueSelects([{ id: PLAN_ID, userId: OWNER_ID }]);
    mockTx.queueSelects(escrowCopies);
  };

  /** How the "window has ended" condition reads in SQL. */
  const WINDOW_ENDED_SQL = '"plans"."deleted_at" <= clock_timestamp()';

  beforeEach(async () => {
    jest.clearAllMocks();
    timeline = [];
    mockTx = createMockTx();
    storageSucceeds();
    setOldestPlan('some-older-plan');
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    logInfo = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    logWarning = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    service = await createService(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('purgePlan', () => {
    it('checks the window by the database clock before anything is deleted', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      expect(mockTx.selectedTables[0]).toBe('plans');
      const dueCheck = dialect.sqlToQuery(mockTx.selectWheres[0]);
      expect(dueCheck.sql).toContain('"plans"."id" = $1');
      expect(dueCheck.sql).toContain('"plans"."deleted_at" IS NOT NULL');
      expect(dueCheck.sql).toContain(WINDOW_ENDED_SQL);
      expect(dueCheck.params).toEqual([
        PLAN_ID,
        PLAN_RECOVERY_WINDOW_DAYS * 24 * 60 * 60,
      ]);
    });

    it('makes that check with the plan row locked, skipping a row a restore holds', async () => {
      queuePurgeSelects({
        attachedFiles: [{ id: 'file-1', storageKey: 'entries/entry-1/file-1' }],
      });
      let locksBeforeStorage = -1;
      mockR2.deleteObject.mockImplementation(() => {
        locksBeforeStorage = mockTx.forLock.mock.calls.length;
        return Promise.resolve();
      });

      await service.purgePlan(PLAN_ID);

      // One lock for the due check, before any object is deleted.
      expect(locksBeforeStorage).toBe(1);
      expect(mockTx.forLock.mock.calls[0]).toEqual([
        'update',
        { skipLocked: true },
      ]);
    });

    it('never touches a plan that is not past its window', async () => {
      // No row: live, still in its window, or already gone.
      mockTx.queueSelects([]);

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('skipped');

      // One read (which asks for the row lock and finds no row), in one
      // transaction, and nothing else.
      expect(mockDb.bypassRls).toHaveBeenCalledTimes(1);
      expect(mockTx.select).toHaveBeenCalledTimes(1);
      expect(mockTx.forLock).toHaveBeenCalledTimes(1);
      expect(mockR2.deleteObject).not.toHaveBeenCalled();
      expect(mockReadOriginalPlanState).not.toHaveBeenCalled();
      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
      expect(mockTx.delete).not.toHaveBeenCalled();
    });

    it('has no transaction open while storage is called', async () => {
      queuePurgeSelects({
        attachedFiles: [
          { id: 'file-1', storageKey: 'entries/entry-1/file-1' },
          { id: 'file-2', storageKey: 'wishes/wish-1/file-2' },
        ],
      });

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('purged');

      // Read, close; delete the objects; open again for the rows.
      expect(timeline).toEqual([
        'transaction opened',
        'transaction closed',
        'storage call',
        'storage call',
        'transaction opened',
        'transaction closed',
      ]);
    });

    it('reads the plan and its storage keys in one transaction, and changes rows only in the next', async () => {
      queuePurgeSelects({
        attachedFiles: [{ id: 'file-1', storageKey: 'entries/entry-1/file-1' }],
        escrowCopies: [{ id: 'escrow-dek-id' }],
      });
      setOldestPlan(PLAN_ID);
      const writesBeforeStorage: number[] = [];
      mockR2.deleteObject.mockImplementation(() => {
        writesBeforeStorage.push(
          mockTx.update.mock.calls.length +
            mockTx.insert.mock.calls.length +
            mockTx.delete.mock.calls.length,
        );
        return Promise.resolve();
      });

      await service.purgePlan(PLAN_ID);

      expect(mockDb.bypassRls).toHaveBeenCalledTimes(2);
      expect(writesBeforeStorage).toEqual([0]);
      expect(mockTx.update).toHaveBeenCalledTimes(1);
      expect(mockTx.insert).toHaveBeenCalledTimes(1);
      // The file rows and the plan row.
      expect(mockTx.delete).toHaveBeenCalledTimes(2);
    });

    it('claims the row after storage, with a lock that skips locked rows and the window checked again', async () => {
      queuePurgeSelects();

      await service.purgePlan(PLAN_ID);

      // Three locks: the due check, the owner's row, the claim. None waits
      // for a held row.
      expect(mockTx.forLock.mock.calls).toEqual([
        ['update', { skipLocked: true }],
        ['no key update', { skipLocked: true }],
        ['update', { skipLocked: true }],
      ]);
      // Selects: due check, attached files, the owner's row, then the claim.
      expect(mockTx.selectedTables.slice(0, 4)).toEqual([
        'plans',
        'files',
        'users',
        'plans',
      ]);
      const claim = dialect.sqlToQuery(mockTx.selectWheres[3]);
      expect(claim.sql).toContain('"plans"."id" = $1');
      expect(claim.sql).toContain('"plans"."deleted_at" IS NOT NULL');
      expect(claim.sql).toContain(WINDOW_ENDED_SQL);
      expect(claim.params).toEqual([
        PLAN_ID,
        PLAN_RECOVERY_WINDOW_DAYS * 24 * 60 * 60,
      ]);
    });

    it('locks the owner’s row before the plan’s, the order an account delete takes them in', async () => {
      queuePurgeSelects();
      setOldestPlan(PLAN_ID);

      await service.purgePlan(PLAN_ID);

      // The owner is found through the plan, in the same statement.
      const ownerLock = dialect.sqlToQuery(mockTx.selectWheres[2]);
      expect(ownerLock.sql).toBe(
        '"users"."id" = (select "plans"."user_id" from "plans" where "plans"."id" = $1)',
      );
      expect(ownerLock.params).toEqual([PLAN_ID]);
      // The user row was updated only after both locks were asked for.
      expect(mockTx.forLock.mock.invocationCallOrder[2]).toBeLessThan(
        mockTx.updateSet.mock.invocationCallOrder[0],
      );
    });

    it('skips a plan whose owner’s row is held, without asking for the plan’s row', async () => {
      // Due, with one file; then no row for the owner: something else holds
      // it (a key change, an account delete, another instance).
      mockTx.queueSelects(
        [{ id: PLAN_ID }],
        [{ id: 'file-1', storageKey: 'entries/entry-1/file-1' }],
        [],
        [],
      );

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('skipped');

      // The due check and the owner's row; the claim was never tried.
      expect(mockTx.forLock).toHaveBeenCalledTimes(2);
      expect(mockReadOriginalPlanState).not.toHaveBeenCalled();
      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
      expect(mockTx.delete).not.toHaveBeenCalled();
    });

    it('skips a plan whose row it could not claim, and changes no row', async () => {
      // Due, with one file; then the owner's row; then no row at the claim:
      // another instance holds it or already removed it.
      mockTx.queueSelects(
        [{ id: PLAN_ID }],
        [{ id: 'file-1', storageKey: 'entries/entry-1/file-1' }],
        [],
        [{ id: OWNER_ID }],
        [],
      );

      await expect(service.purgePlan(PLAN_ID)).resolves.toBe('skipped');

      // The objects were deleted here too, which is harmless.
      expect(mockR2.deleteObject).toHaveBeenCalledTimes(1);
      expect(mockReadOriginalPlanState).not.toHaveBeenCalled();
      expect(mockTx.update).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
      expect(mockTx.delete).not.toHaveBeenCalled();
    });

    it('gives each storage delete a time limit', async () => {
      queuePurgeSelects({
        attachedFiles: [{ id: 'file-1', storageKey: 'entries/entry-1/file-1' }],
      });

      await service.purgePlan(PLAN_ID);

      expect(mockR2.deleteObject).toHaveBeenCalledWith(
        'entries/entry-1/file-1',
        { timeoutMs: STORAGE_DELETE_TIMEOUT_MS },
      );
      expect(STORAGE_DELETE_TIMEOUT_MS).toBeGreaterThan(0);
    });

    it('deletes the stored objects of every file, children included, then the file rows, then the plan row', async () => {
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
      const rowDeletes = mockTx.deleteWhere.mock.calls.map(([condition]) =>
        dialect.sqlToQuery(condition as SQL),
      );
      expect(rowDeletes).toMatchObject([
        {
          sql: '"files"."id" in ($1, $2, $3)',
          params: ['file-1', 'file-2', 'thumb-1'],
        },
        { sql: '"plans"."id" = $1', params: [PLAN_ID] },
      ]);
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
      // The row was never claimed: no second transaction, and no lock
      // after the due check's.
      expect(mockDb.bypassRls).toHaveBeenCalledTimes(1);
      expect(mockTx.forLock).toHaveBeenCalledTimes(1);
    });

    it('keeps the storage error as the cause of the failure', async () => {
      queuePurgeSelects({
        attachedFiles: [{ id: 'file-1', storageKey: 'entries/entry-1/file-1' }],
      });
      const storageError = new Error('storage is down');
      mockR2.deleteObject.mockRejectedValue(storageError);

      const failure: unknown = await service.purgePlan(PLAN_ID).then(
        () => null,
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).cause).toBe(storageError);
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

    it('logs a failed plan with the error itself, so its cause reaches Sentry', async () => {
      mockTx.queueSelects([{ id: 'plan-1' }]);
      const storageError = new Error('storage is down');
      jest.spyOn(service, 'purgePlan').mockRejectedValueOnce(storageError);

      await service.purgeDuePlans();

      // The Error object, not its stack as a string: SentryLogger reports
      // an Error argument as an exception.
      expect(logError.mock.calls[0][1]).toBe(storageError);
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

    it('logs a run that fails outright, then throws so the cron monitor sees it', async () => {
      const connectionLost = new Error('connection lost');
      jest.spyOn(service, 'purgeDuePlans').mockRejectedValue(connectionLost);

      await expect(service.purgeExpiredPlans()).rejects.toBe(connectionLost);

      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0]).toEqual([
        { msg: 'deleted_plans_purge_failed' },
        connectionLost,
      ]);
    });

    it('does not throw when single plans fail', async () => {
      mockTx.queueSelects([{ id: 'plan-1' }]);
      jest
        .spyOn(service, 'purgePlan')
        .mockRejectedValueOnce(new Error('storage is down'));

      await expect(service.purgeExpiredPlans()).resolves.toBeUndefined();

      expect(logInfo).toHaveBeenCalledWith({
        msg: 'deleted_plans_purged',
        purged: 0,
        skipped: 0,
        failed: 1,
      });
    });

    it('does nothing, and says so, when the purge is turned off', async () => {
      const switchedOff = await createService(false);
      const purgeDuePlans = jest.spyOn(switchedOff, 'purgeDuePlans');

      await expect(switchedOff.purgeExpiredPlans()).resolves.toBeUndefined();

      expect(purgeDuePlans).not.toHaveBeenCalled();
      expect(mockDb.bypassRls).not.toHaveBeenCalled();
      expect(mockR2.deleteObject).not.toHaveBeenCalled();
      expect(logWarning).toHaveBeenCalledWith({
        msg: 'deleted_plans_purge_disabled',
      });
      expect(logInfo).not.toHaveBeenCalledWith(
        expect.objectContaining({ msg: 'deleted_plans_purged' }),
      );
    });

    it('is scheduled daily, and checks in with the Sentry cron monitor on each run', async () => {
      // @Cron stores its options on the method.
      const scheduled = Object.getOwnPropertyDescriptor(
        PlanPurgeService.prototype,
        'purgeExpiredPlans',
      )?.value as object;
      expect(Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', scheduled)).toEqual(
        expect.objectContaining({
          cronTime: '0 04 * * *',
          waitForCompletion: true,
        }),
      );

      // @SentryCron calls withMonitor on the @sentry/node module object.
      const withMonitor = jest.spyOn(
        jest.requireActual<{ withMonitor: (...args: unknown[]) => unknown }>(
          '@sentry/node',
        ),
        'withMonitor',
      );
      jest
        .spyOn(service, 'purgeDuePlans')
        .mockResolvedValue({ purged: 0, skipped: 0, failed: 0 });

      await service.purgeExpiredPlans();

      expect(withMonitor).toHaveBeenCalledTimes(1);
      expect(withMonitor.mock.calls[0][0]).toBe('plan-purge');
      // The schedule Sentry expects comes from @Cron.
      expect(withMonitor.mock.calls[0][2]).toEqual(
        expect.objectContaining({
          schedule: { type: 'crontab', value: '0 04 * * *' },
          checkinMargin: 30,
          maxRuntime: 120,
        }),
      );
    });
  });
});
