import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { EntitlementException } from '../entitlements/entitlements.exception';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { ApiClsService } from '../lib/api-cls.service';
import { sleep } from '../lib/sleep';
import { AppUpdateRequiredException } from './app-update-required.exception';
import { DeletedPlansLimitException } from './deleted-plans-limit.exception';
import { OriginalPlanState, readOriginalPlanStateInTx } from './original-plan';
import {
  MAX_PLANS_IN_RECOVERY_WINDOW,
  PLAN_NOTICE_EMAIL_GAP_MS,
  PLAN_RECOVERY_WINDOW_DAYS,
} from './plans.constants';
import { PlansService } from './plans.service';

// The one-statement lookup of the account's oldest plan has its own spec
// (original-plan.spec.ts). Here it answers whatever each test sets, so the
// select queue below only holds the service's own queries.
jest.mock('./original-plan', () => ({
  ...jest.requireActual<typeof import('./original-plan')>('./original-plan'),
  readOriginalPlanStateInTx: jest.fn(),
}));
const mockReadOriginalPlanState = jest.mocked(readOriginalPlanStateInTx);

// The pause between two notice emails. Mocked so the tests don't wait, and
// can see where the pauses fall.
jest.mock('../lib/sleep', () => ({ sleep: jest.fn() }));
const mockSleep = jest.mocked(sleep);

// Real-database behavior (ordering, RLS, DEK copies, the plan limit end to
// end) is covered by test/plans.integration.e2e-spec.ts. These tests pin the
// branches, the order of the lock and the owner filter on each query.
describe('PlansService', () => {
  let service: PlansService;
  let mockTx: ReturnType<typeof createMockTx>;

  const USER_ID = 'test-user-id';
  const userRow = { id: USER_ID, email: 'owner@example.com' };
  const selfPlan = { id: 'self-plan-id', planType: 'self', deletedAt: null };
  const dependentPlan = {
    id: 'dependent-plan-id',
    planType: 'dependent',
    deletedAt: null,
  };

  /**
   * Set what the oldest-plan lookup answers for the rest of the test.
   *
   * @param oldestPlan - the account's oldest plan, deleted ones included
   * @param plansMeRetiredAt - set when a purge removed the oldest plan
   */
  const setOriginalPlan = (
    oldestPlan: { id: string; deletedAt: Date | null } | null,
    plansMeRetiredAt: Date | null = null,
  ) => {
    mockReadOriginalPlanState.mockResolvedValue({
      oldestPlan,
      plansMeRetiredAt,
      originalPlanId: plansMeRetiredAt ? null : (oldestPlan?.id ?? null),
    } as OriginalPlanState);
  };

  /**
   * Mock tx whose selects answer from a queue, in the order they are run.
   *
   * - Each `from()` starts a query that resolves to the next queued rows (or
   *   to no rows when the queue is empty), however the query is chained
   *   after it.
   * - Each `update()` resolves, from `returning()`, to the next queued update
   *   rows (or to one placeholder row when the queue is empty).
   * - Selects and updates share the `where` mock, so `whereParams(n)` counts
   *   them together, in the order they ran.
   */
  const createMockTx = () => {
    const queuedSelects: unknown[][] = [];
    const queuedUpdates: unknown[][] = [];
    const selectedTables: string[] = [];
    type Query = Promise<unknown[]> & {
      where: jest.Mock;
      orderBy: jest.Mock;
      limit: jest.Mock;
      leftJoin: jest.Mock;
      for: jest.Mock;
    };
    let currentQuery: Query;
    let inUpdate = false;
    const returning = jest.fn(() =>
      Promise.resolve(
        inUpdate
          ? (queuedUpdates.shift() ?? [{ id: 'test-plan-id' }])
          : [{ id: 'test-plan-id' }],
      ),
    );
    const where = jest.fn((condition: SQL) => {
      void condition;
      return inUpdate ? { returning } : currentQuery;
    });
    const orderBy = jest.fn(() => currentQuery);
    const limit = jest.fn(() => currentQuery);
    const leftJoin = jest.fn(() => currentQuery);
    const forLock = jest.fn(() => currentQuery);
    const set = jest.fn((changes: Record<string, unknown>) => {
      void changes;
      return { where };
    });

    return {
      /** Queue the rows for the next selects, one array per query. */
      queueSelects: (...results: unknown[][]) => queuedSelects.push(...results),
      /** Queue the rows the next UPDATEs return, one array per statement. */
      queueUpdates: (...results: unknown[][]) => queuedUpdates.push(...results),
      selectedTables,
      where,
      orderBy,
      limit,
      forLock,
      execute: jest.fn().mockResolvedValue(undefined),
      select: jest.fn().mockReturnThis(),
      from: jest.fn((table: Table) => {
        inUpdate = false;
        selectedTables.push(getTableName(table));
        currentQuery = Object.assign(
          Promise.resolve(queuedSelects.shift() ?? []),
          { where, orderBy, limit, leftJoin, for: forLock },
        );
        return currentQuery;
      }),
      insert: jest.fn(function (this: unknown) {
        inUpdate = false;
        return this;
      }),
      values: jest.fn().mockReturnThis(),
      returning,
      update: jest.fn(() => {
        inUpdate = true;
        return { set };
      }),
      set,
    };
  };

  /** A where clause as SQL text and bound parameters (0-based call index). */
  const whereQuery = (callIndex: number) =>
    new PgDialect().sqlToQuery(mockTx.where.mock.calls[callIndex][0]);

  /** Bound parameters of the nth select's where clause (0-based). */
  const whereParams = (selectIndex: number): unknown[] =>
    new PgDialect().sqlToQuery(mockTx.where.mock.calls[selectIndex][0]).params;

  /** The position of a mock's first call among all mock calls. */
  const firstCallOrder = (mock: jest.Mock): number =>
    mock.mock.invocationCallOrder[0];

  const mockDbService = {
    rls: jest.fn((callback: (tx: unknown) => unknown) => callback(mockTx)),
  };

  const mockClsService = {
    get: jest.fn().mockReturnValue(USER_ID),
    requireUserId: jest.fn().mockReturnValue(USER_ID),
  };

  const mockEntitlementsService = {
    requirePlanSlotInTx: jest.fn(),
  };

  const mockEmailService = {
    sendPlanDeletedToOwner: jest.fn(),
    sendPlanDeletedToContact: jest.fn(),
    sendPlanRestoredToContact: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    mockTx = createMockTx();
    mockEntitlementsService.requirePlanSlotInTx.mockResolvedValue(undefined);
    mockEmailService.sendPlanDeletedToOwner.mockResolvedValue(undefined);
    mockEmailService.sendPlanDeletedToContact.mockResolvedValue(undefined);
    mockEmailService.sendPlanRestoredToContact.mockResolvedValue(undefined);
    mockSleep.mockResolvedValue(undefined);
    // Default: an account with no plan yet.
    setOriginalPlan(null);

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
        {
          provide: EmailService,
          useValue: mockEmailService,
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
      mockTx.queueSelects([selfPlan, dependentPlan]);
      setOriginalPlan(selfPlan);

      const result = await service.findAll();

      expect(result).toEqual([
        { ...selfPlan, isOriginalPlan: true },
        { ...dependentPlan, isOriginalPlan: false },
      ]);
      expect(mockDbService.rls).toHaveBeenCalledTimes(1);
    });

    it('should filter by the owner, not rely on RLS alone', async () => {
      await service.findAll();

      expect(whereParams(0)).toEqual([USER_ID]);
    });

    it('should leave out deleted plans', async () => {
      await service.findAll();

      expect(whereQuery(0).sql).toContain('"plans"."deleted_at" is null');
    });

    it('should look up the original plan once for the whole list', async () => {
      mockTx.queueSelects([selfPlan, dependentPlan]);

      await service.findAll();

      expect(mockReadOriginalPlanState).toHaveBeenCalledTimes(1);
      expect(mockReadOriginalPlanState).toHaveBeenCalledWith(mockTx, USER_ID);
    });

    it('should flag no live plan while the original plan is deleted', async () => {
      mockTx.queueSelects([dependentPlan]);
      setOriginalPlan({ id: 'deleted-original-id', deletedAt: new Date() });

      const result = await service.findAll();

      expect(result).toEqual([{ ...dependentPlan, isOriginalPlan: false }]);
    });

    it('should flag no plan once the original plan was purged', async () => {
      mockTx.queueSelects([dependentPlan]);
      // The purge left this plan as the oldest, and retired the account.
      setOriginalPlan(dependentPlan, new Date());

      const result = await service.findAll();

      expect(result).toEqual([{ ...dependentPlan, isOriginalPlan: false }]);
    });
  });

  describe('findDeleted', () => {
    const deletedAt = new Date('2026-12-01T10:00:00.000Z');
    const deletedPlan = { id: 'deleted-plan-id', planType: 'self', deletedAt };

    it('should return plans in their recovery window with purgeAt', async () => {
      mockTx.queueSelects([deletedPlan]);
      setOriginalPlan(deletedPlan);

      const result = await service.findDeleted();

      expect(result).toEqual([
        {
          ...deletedPlan,
          purgeAt: new Date('2026-12-31T10:00:00.000Z'),
          isOriginalPlan: true,
        },
      ]);
      expect(PLAN_RECOVERY_WINDOW_DAYS).toBe(30);
    });

    it('should filter by the owner and the recovery window', async () => {
      await service.findDeleted();

      const { sql, params } = whereQuery(0);
      expect(sql).toContain('"plans"."user_id" = $1');
      expect(sql).toContain(
        '"plans"."deleted_at" > clock_timestamp() - make_interval(secs => $2)',
      );
      expect(params).toEqual([USER_ID, 30 * 24 * 60 * 60]);
    });
  });

  describe('getOrCreate', () => {
    it('should return the oldest owned plan without locking or creating', async () => {
      setOriginalPlan(dependentPlan);

      const result = await service.getOrCreate();

      expect(result).toEqual({ ...dependentPlan, isOriginalPlan: true });
      expect(mockReadOriginalPlanState).toHaveBeenCalledWith(mockTx, USER_ID);
      expect(mockTx.execute).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
    });

    it('should return a plan created while it waited for the lock', async () => {
      // No plan on the first read, then the plan on the re-read.
      mockReadOriginalPlanState
        .mockResolvedValueOnce({
          oldestPlan: null,
          plansMeRetiredAt: null,
          originalPlanId: null,
        })
        .mockResolvedValueOnce({
          oldestPlan: selfPlan,
          plansMeRetiredAt: null,
          originalPlanId: selfPlan.id,
        } as OriginalPlanState);
      mockTx.queueSelects([userRow]);

      const result = await service.getOrCreate();

      expect(result).toEqual({ ...selfPlan, isOriginalPlan: true });
      expect(mockTx.execute).toHaveBeenCalledTimes(1);
      expect(mockTx.insert).not.toHaveBeenCalled();
    });

    it('should create a plan when the re-read under the lock finds none', async () => {
      mockTx.queueSelects([userRow]);

      const result = await service.getOrCreate();

      // The account's first plan is its original plan.
      expect(result).toEqual({ id: 'test-plan-id', isOriginalPlan: true });
      expect(mockReadOriginalPlanState).toHaveBeenCalledTimes(2);
      expect(mockTx.insert).toHaveBeenCalledTimes(1);
    });

    it('should wait for the user row before taking the lock', async () => {
      mockTx.queueSelects([userRow]);

      await service.getOrCreate();

      // Order: first read, the wait for the user row, the lock, the re-read.
      const [firstRead, reRead] =
        mockReadOriginalPlanState.mock.invocationCallOrder;
      const userWait = mockTx.from.mock.invocationCallOrder[0];
      const lock = firstCallOrder(mockTx.execute);
      expect(firstRead).toBeLessThan(userWait);
      expect(userWait).toBeLessThan(lock);
      expect(lock).toBeLessThan(reRead);
    });

    describe('"update the app" (426)', () => {
      it('should refuse while the oldest plan is deleted, and create nothing', async () => {
        setOriginalPlan({ id: 'deleted-original-id', deletedAt: new Date() });

        await expect(service.getOrCreate()).rejects.toBeInstanceOf(
          AppUpdateRequiredException,
        );
        expect(mockTx.execute).not.toHaveBeenCalled();
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it('should refuse for good once a purge removed the oldest plan', async () => {
        // A newer live plan is now the oldest one left; it is not handed out.
        setOriginalPlan(dependentPlan, new Date());

        await expect(service.getOrCreate()).rejects.toBeInstanceOf(
          AppUpdateRequiredException,
        );
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it('should refuse a retired account that has no plan left', async () => {
        setOriginalPlan(null, new Date());

        await expect(service.getOrCreate()).rejects.toBeInstanceOf(
          AppUpdateRequiredException,
        );
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it('should not create a plan when the account is retired while it waits for the lock', async () => {
        mockReadOriginalPlanState
          .mockResolvedValueOnce({
            oldestPlan: null,
            plansMeRetiredAt: null,
            originalPlanId: null,
          })
          .mockResolvedValueOnce({
            oldestPlan: null,
            plansMeRetiredAt: new Date(),
            originalPlanId: null,
          });
        mockTx.queueSelects([userRow]);

        await expect(service.getOrCreate()).rejects.toBeInstanceOf(
          AppUpdateRequiredException,
        );
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it('should answer 426 with the code and message the app reads', () => {
        const error = new AppUpdateRequiredException();

        expect(error.getStatus()).toBe(426);
        expect(error.getResponse()).toEqual({
          message: 'Please update Legacy Made to keep using your plans.',
          code: 'app_update_required',
        });
      });
    });
  });

  describe('create', () => {
    it('should reject a second self plan before checking the plan limit', async () => {
      mockTx.queueSelects([userRow], [{ id: selfPlan.id }]);

      await expect(service.create({ planType: 'self' })).rejects.toThrow(
        ConflictException,
      );

      // The self-plan lookup names the owner as well as the plan type, and
      // ignores a deleted self plan.
      expect(whereParams(1)).toEqual([USER_ID, 'self']);
      expect(whereQuery(1).sql).toContain('"plans"."deleted_at" is null');
      expect(
        mockEntitlementsService.requirePlanSlotInTx,
      ).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
    });

    it('should wait for the user row before taking the lock', async () => {
      mockTx.queueSelects([userRow]);

      await service.create({ planType: 'dependent', forName: 'Pat' });

      expect(mockTx.selectedTables[0]).toBe('users');
      expect(mockTx.from.mock.invocationCallOrder[0]).toBeLessThan(
        firstCallOrder(mockTx.execute),
      );
      expect(firstCallOrder(mockTx.execute)).toBeLessThan(
        firstCallOrder(mockEntitlementsService.requirePlanSlotInTx),
      );
    });

    it('should not insert a plan when the plan limit is reached', async () => {
      mockTx.queueSelects([userRow]);
      const limitReached = new EntitlementException({
        allowed: false,
        reason: 'quota_exceeded',
        message:
          "You've reached the number of plans your subscription includes.",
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

    describe('deks sent with no active device key', () => {
      const deks = [{ encryptedDek: 'wrapped', keyVersion: 1 }];
      const createWithDeks = () =>
        service.create({ planType: 'dependent', forName: 'Pat', deks });

      it('should point an account with no keys at POST /encryption/setup', async () => {
        mockTx.queueSelects([userRow], []);

        await expect(createWithDeks()).rejects.toThrow(
          "deks: encryption isn't set up on this account yet. Create the plan without deks, then call POST /encryption/setup for it.",
        );
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it.each([
        [
          'only a recovery key',
          [{ keyVersion: 1, keyType: 'recovery', isActive: true }],
        ],
        [
          'only a deactivated device key',
          [{ keyVersion: 1, keyType: 'device', isActive: false }],
        ],
      ])(
        'should not point an account with %s at /encryption/setup',
        async (_label, accountKeys) => {
          mockTx.queueSelects([userRow], accountKeys);

          const error: unknown = await createWithDeks().catch(
            (caught: unknown) => caught,
          );

          // POST /encryption/setup answers 409 once the account has any key.
          expect(error).toBeInstanceOf(BadRequestException);
          const { message } = error as BadRequestException;
          expect(message).toBe(
            "deks: this account has no active device key. Register this device's key with POST /encryption/keys first, or create the plan without deks.",
          );
          expect(message).not.toContain('/encryption/setup');
          expect(mockTx.insert).not.toHaveBeenCalled();
        },
      );

      it('should treat an empty deks array like no deks', async () => {
        mockTx.queueSelects([userRow], []);

        await expect(
          service.create({ planType: 'dependent', forName: 'Pat', deks: [] }),
        ).resolves.toEqual({ id: 'test-plan-id', isOriginalPlan: false });

        // Only the plan is inserted, and it isn't marked encrypted.
        expect(mockTx.insert).toHaveBeenCalledTimes(1);
        expect(mockTx.values).toHaveBeenCalledWith({
          planType: 'dependent',
          forName: 'Pat',
          e2eeEnabled: false,
        });
      });
    });

    describe('deks sent with an active device key', () => {
      const accountKeys = [
        { keyVersion: 1, keyType: 'device', isActive: true },
        { keyVersion: 2, keyType: 'device', isActive: true },
        { keyVersion: 3, keyType: 'device', isActive: false },
        { keyVersion: 4, keyType: 'recovery', isActive: true },
      ];
      const createWithDeks = (
        deks?: { encryptedDek: string; keyVersion: number }[],
      ) => {
        mockTx.queueSelects([userRow], accountKeys);
        return service.create({ planType: 'dependent', forName: 'Pat', deks });
      };

      it.each([
        ['no deks', undefined],
        ['an empty deks array', []],
      ])('should refuse %s', async (_label, deks) => {
        await expect(createWithDeks(deks)).rejects.toThrow(
          "deks must include a copy of the new plan key wrapped for this device's key",
        );
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it('should accept one copy, for one of several active device keys', async () => {
        await expect(
          createWithDeks([{ encryptedDek: 'wrapped', keyVersion: 2 }]),
        ).resolves.toEqual({ id: 'test-plan-id', isOriginalPlan: false });

        // The plan is marked encrypted and gets exactly the copy sent.
        expect(mockTx.values).toHaveBeenCalledWith({
          planType: 'dependent',
          forName: 'Pat',
          e2eeEnabled: true,
        });
        expect(mockTx.values).toHaveBeenCalledWith([
          expect.objectContaining({
            planId: 'test-plan-id',
            ownerId: USER_ID,
            recipientId: USER_ID,
            dekType: 'device',
            encryptedDek: 'wrapped',
            keyVersion: 2,
          }),
        ]);
      });

      it.each([
        ['a deactivated device key', 3],
        ['a recovery key', 4],
        ['a key version the account does not have', 9],
      ])('should refuse a copy for %s', async (_label, keyVersion) => {
        await expect(
          createWithDeks([
            { encryptedDek: 'wrapped', keyVersion: 1 },
            { encryptedDek: 'wrapped', keyVersion },
          ]),
        ).rejects.toThrow(
          `deks: key version ${keyVersion} is not one of your active device keys`,
        );
        expect(mockTx.insert).not.toHaveBeenCalled();
      });

      it('should refuse two copies for the same key', async () => {
        await expect(
          createWithDeks([
            { encryptedDek: 'wrapped', keyVersion: 1 },
            { encryptedDek: 'wrapped again', keyVersion: 1 },
          ]),
        ).rejects.toThrow('deks: key version 1 appears more than once');
        expect(mockTx.insert).not.toHaveBeenCalled();
      });
    });
  });

  describe('update', () => {
    it('should throw NotFoundException when the user does not own the plan', async () => {
      await expect(
        service.update('missing-plan-id', { nickname: 'Family plan' }),
      ).rejects.toThrow(NotFoundException);

      expect(whereParams(0)).toEqual(['missing-plan-id', USER_ID]);
      // A deleted plan reads as missing too.
      expect(whereQuery(0).sql).toContain('"plans"."deleted_at" is null');
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should return the plan unchanged when the dto has nothing to set', async () => {
      mockTx.queueSelects([dependentPlan]);

      const result = await service.update(dependentPlan.id, {});

      expect(result).toEqual({ ...dependentPlan, isOriginalPlan: false });
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should reject a subject value on a self plan', async () => {
      mockTx.queueSelects([selfPlan]);

      await expect(
        service.update(selfPlan.id, { forName: 'Pat' }),
      ).rejects.toThrow(BadRequestException);

      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should ignore null subject fields on a self plan', async () => {
      mockTx.queueSelects([selfPlan]);

      const result = await service.update(selfPlan.id, {
        forLastName: null,
        forEmail: null,
      });

      expect(result).toEqual({ ...selfPlan, isOriginalPlan: false });
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should write only the other fields when a self plan update carries subject nulls', async () => {
      mockTx.queueSelects([selfPlan]);

      await service.update(selfPlan.id, {
        nickname: 'My plan',
        forLastName: null,
      });

      expect(mockTx.set).toHaveBeenCalledWith({ nickname: 'My plan' });
    });

    it('should still reject a subject value sent alongside subject nulls', async () => {
      mockTx.queueSelects([selfPlan]);

      await expect(
        service.update(selfPlan.id, {
          forLastName: null,
          forCalledName: 'Mom',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('should clear subject fields on a dependent plan and filter the write by owner', async () => {
      mockTx.queueSelects([dependentPlan]);

      await service.update(dependentPlan.id, { forLastName: null });

      expect(mockTx.set).toHaveBeenCalledWith({ forLastName: null });
      // where() calls: the plan lookup, then the UPDATE.
      expect(whereParams(1)).toEqual([dependentPlan.id, USER_ID]);
    });
  });
  describe('remove and restore', () => {
    const deletedAt = new Date('2026-12-01T10:00:00.000Z');
    const purgeAt = new Date('2026-12-31T10:00:00.000Z');
    const deletedDependentPlan = {
      id: 'dependent-plan-id',
      userId: USER_ID,
      planType: 'dependent',
      forName: 'Linda',
      forLastName: 'Rivera',
      forCalledName: 'Mom',
      deletedAt,
    };
    const ownerRow = {
      email: 'owner@example.com',
      firstName: 'Sam',
      lastName: 'Rivera',
      timeZone: 'America/Denver',
    };
    const acceptedContacts = [
      {
        id: 'contact-dana-id',
        email: 'dana@example.com',
        firstName: 'Dana',
        accessTiming: 'immediate',
      },
      {
        id: 'contact-lee-id',
        email: 'lee@example.com',
        firstName: 'Lee',
        accessTiming: 'upon_passing',
      },
    ];

    /**
     * Make `db.rls` report when its transaction has ended.
     *
     * @returns a function that says whether the transaction has ended
     */
    const trackTransactionEnd = (): (() => boolean) => {
      let transactionEnded = false;
      mockDbService.rls.mockImplementationOnce(
        async (callback: (tx: unknown) => unknown) => {
          const result = await callback(mockTx);
          transactionEnded = true;
          return result;
        },
      );
      return () => transactionEnded;
    };

    /** A promise to settle by hand, standing in for a send that is underway. */
    const pendingSend = () => {
      let finish: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { promise, finish };
    };

    /** Everything the service logged at error level, as one string. */
    const loggedErrorText = (errorLog: jest.SpyInstance): string =>
      errorLog.mock.calls
        .flat()
        .map((logged: unknown) =>
          logged instanceof Error
            ? `${logged.message} ${logged.stack}`
            : JSON.stringify(logged),
        )
        .join(' ');

    describe('remove', () => {
      // The first select of every delete counts the account's deleted plans
      // that can still be restored. Here: none, unless a test says otherwise.
      // So in these tests the where() calls are, in order: that count (0),
      // the UPDATE (1), then the lookups that follow (2 and up).
      beforeEach(() => {
        mockTx.queueSelects([{ recentlyDeleted: 0 }]);
      });

      it('should mark the plan deleted and answer it with purgeAt', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        setOriginalPlan(selfPlan);

        const result = await service.remove(deletedDependentPlan.id);

        expect(result).toEqual({
          ...deletedDependentPlan,
          purgeAt,
          isOriginalPlan: false,
        });
        // Only a live plan the user owns is marked.
        const { sql, params } = whereQuery(1);
        expect(params).toEqual([deletedDependentPlan.id, USER_ID]);
        expect(sql).toContain('"plans"."deleted_at" is null');
      });

      it('should flag the deleted plan as the original plan when it is the oldest', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], []);
        setOriginalPlan(deletedDependentPlan);

        const result = await service.remove(deletedDependentPlan.id);

        expect(result.isOriginalPlan).toBe(true);
      });

      it('should email the owner and each accepted contact, after the transaction', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        const transactionEnded = trackTransactionEnd();
        const endedWhenSent: boolean[] = [];
        const noteTransactionState = () => {
          endedWhenSent.push(transactionEnded());
          return Promise.resolve();
        };
        mockEmailService.sendPlanDeletedToOwner.mockImplementation(
          noteTransactionState,
        );
        mockEmailService.sendPlanDeletedToContact.mockImplementation(
          noteTransactionState,
        );

        await service.remove(deletedDependentPlan.id);
        await service.whenNoticesSent();

        // All three were sent with the transaction over.
        expect(endedWhenSent).toEqual([true, true, true]);

        // The owner's email uses their own name for the subject ("Mom").
        expect(mockEmailService.sendPlanDeletedToOwner).toHaveBeenCalledTimes(
          1,
        );
        expect(mockEmailService.sendPlanDeletedToOwner).toHaveBeenCalledWith({
          to: 'owner@example.com',
          firstName: 'Sam',
          restoreUntil: purgeAt,
          timeZone: 'America/Denver',
          planSubjectName: 'Mom',
        });
        // Contacts get the subject's first name, never the called name.
        expect(mockEmailService.sendPlanDeletedToContact.mock.calls).toEqual([
          [
            {
              to: 'dana@example.com',
              contactFirstName: 'Dana',
              ownerName: 'Sam Rivera',
              accessTiming: 'immediate',
              subjectFirstName: 'Linda',
            },
          ],
          [
            {
              to: 'lee@example.com',
              contactFirstName: 'Lee',
              ownerName: 'Sam Rivera',
              accessTiming: 'upon_passing',
              subjectFirstName: 'Linda',
            },
          ],
        ]);
      });

      it('should email only accepted contacts of this plan who still have an account', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], []);

        await service.remove(deletedDependentPlan.id);

        // where() calls: the count, the UPDATE, the owner lookup, the
        // contact lookup.
        expect(mockTx.selectedTables).toEqual([
          'plans',
          'users',
          'trusted_contacts',
        ]);
        const { sql, params } = whereQuery(3);
        expect(params).toEqual([deletedDependentPlan.id, 'accepted']);
        expect(sql).toContain('"trusted_contacts"."plan_id" = $1');
        expect(sql).toContain('"trusted_contacts"."access_status" = $2');
        // A contact who deleted their account keeps an 'accepted' row with
        // no user on it.
        expect(sql).toContain('"trusted_contacts"."clerk_user_id" is not null');
      });

      it('should answer without waiting for the emails', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        const ownerEmail = pendingSend();
        mockEmailService.sendPlanDeletedToOwner.mockReturnValue(
          ownerEmail.promise,
        );

        // Resolves while the first email is still being sent.
        await expect(
          service.remove(deletedDependentPlan.id),
        ).resolves.toMatchObject({ id: deletedDependentPlan.id });
        expect(mockEmailService.sendPlanDeletedToOwner).toHaveBeenCalledTimes(
          1,
        );
        expect(
          mockEmailService.sendPlanDeletedToContact,
        ).not.toHaveBeenCalled();

        ownerEmail.finish();
        await service.whenNoticesSent();
        expect(mockEmailService.sendPlanDeletedToContact).toHaveBeenCalledTimes(
          2,
        );
      });

      it('should send one email at a time, with a pause between two', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        let sendsUnderway = 0;
        let mostSendsAtOnce = 0;
        const slowSend = async () => {
          sendsUnderway += 1;
          mostSendsAtOnce = Math.max(mostSendsAtOnce, sendsUnderway);
          await new Promise((resolve) => setImmediate(resolve));
          sendsUnderway -= 1;
        };
        mockEmailService.sendPlanDeletedToOwner.mockImplementation(slowSend);
        mockEmailService.sendPlanDeletedToContact.mockImplementation(slowSend);

        await service.remove(deletedDependentPlan.id);
        await service.whenNoticesSent();

        expect(mostSendsAtOnce).toBe(1);
        // Owner, pause, first contact, pause, second contact.
        expect(mockSleep.mock.calls).toEqual([
          [PLAN_NOTICE_EMAIL_GAP_MS],
          [PLAN_NOTICE_EMAIL_GAP_MS],
        ]);
        const [firstPause, secondPause] = mockSleep.mock.invocationCallOrder;
        const [firstContact, secondContact] =
          mockEmailService.sendPlanDeletedToContact.mock.invocationCallOrder;
        expect(
          firstCallOrder(mockEmailService.sendPlanDeletedToOwner),
        ).toBeLessThan(firstPause);
        expect(firstPause).toBeLessThan(firstContact);
        expect(firstContact).toBeLessThan(secondPause);
        expect(secondPause).toBeLessThan(secondContact);
      });

      it('should say "the owner has no name" by leaving the name out', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects(
          [{ ...ownerRow, firstName: null, lastName: ' ' }],
          [acceptedContacts[0]],
        );

        await service.remove(deletedDependentPlan.id);
        await service.whenNoticesSent();

        // The template words it as "the plan's owner". No stand-in name.
        expect(mockEmailService.sendPlanDeletedToContact).toHaveBeenCalledWith(
          expect.objectContaining({ ownerName: undefined }),
        );
      });

      it('should log a round that went out, by plan id', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        const infoLog = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation();

        await service.remove(deletedDependentPlan.id);
        await service.whenNoticesSent();

        expect(infoLog).toHaveBeenCalledWith({
          msg: 'plan_notice_emails_sent',
          planId: deletedDependentPlan.id,
          event: 'deleted',
          sent: 3,
        });
        infoLog.mockRestore();
      });

      it('should log failed emails by plan and contact id, never by address', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        const providerError = new Error(
          'The email provider did not accept the email: rate_limit_exceeded (status 429): Too many requests',
        );
        mockEmailService.sendPlanDeletedToOwner.mockRejectedValue(
          providerError,
        );
        mockEmailService.sendPlanDeletedToContact
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(providerError);
        const errorLog = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        const infoLog = jest
          .spyOn(Logger.prototype, 'log')
          .mockImplementation();

        await service.remove(deletedDependentPlan.id);
        await service.whenNoticesSent();

        expect(errorLog).toHaveBeenCalledTimes(1);
        expect(errorLog).toHaveBeenCalledWith(
          {
            msg: 'plan_notice_emails_failed',
            planId: deletedDependentPlan.id,
            event: 'deleted',
            failed: 2,
            attempted: 3,
            failedRecipients: ['owner', 'contact:contact-lee-id'],
          },
          providerError,
        );
        expect(loggedErrorText(errorLog)).not.toMatch(/@|example\.com/);
        // A round with a failure is never also logged as sent.
        expect(infoLog).not.toHaveBeenCalledWith(
          expect.objectContaining({ msg: 'plan_notice_emails_sent' }),
        );
        errorLog.mockRestore();
        infoLog.mockRestore();
      });

      it('should not name a subject for a self plan', async () => {
        const deletedSelfPlan = {
          id: 'self-plan-id',
          userId: USER_ID,
          planType: 'self',
          deletedAt,
        };
        mockTx.queueUpdates([deletedSelfPlan]);
        mockTx.queueSelects([ownerRow], [acceptedContacts[0]]);

        await service.remove(deletedSelfPlan.id);
        await service.whenNoticesSent();

        expect(mockEmailService.sendPlanDeletedToOwner).toHaveBeenCalledWith(
          expect.objectContaining({ planSubjectName: undefined }),
        );
        expect(mockEmailService.sendPlanDeletedToContact).toHaveBeenCalledWith(
          expect.objectContaining({ subjectFirstName: undefined }),
        );
      });

      it('should answer the same body and send nothing when the plan is already deleted', async () => {
        // The UPDATE matches no live plan; the plan is found in its window.
        mockTx.queueUpdates([]);
        mockTx.queueSelects([deletedDependentPlan]);

        const result = await service.remove(deletedDependentPlan.id);

        expect(result).toEqual({
          ...deletedDependentPlan,
          purgeAt,
          isOriginalPlan: false,
        });
        const { sql, params } = whereQuery(2);
        expect(sql).toContain('clock_timestamp()');
        expect(params.slice(0, 2)).toEqual([deletedDependentPlan.id, USER_ID]);
        await service.whenNoticesSent();
        expect(mockEmailService.sendPlanDeletedToOwner).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendPlanDeletedToContact,
        ).not.toHaveBeenCalled();
      });

      it('should throw NotFoundException for a plan the user does not own', async () => {
        mockTx.queueUpdates([]);

        await expect(service.remove('someone-elses-plan')).rejects.toThrow(
          NotFoundException,
        );
        expect(mockEmailService.sendPlanDeletedToOwner).not.toHaveBeenCalled();
      });

      it('should still answer when an email fails, and send the others', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        mockEmailService.sendPlanDeletedToOwner.mockRejectedValue(
          new Error('email provider down'),
        );
        const errorLog = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();

        await expect(
          service.remove(deletedDependentPlan.id),
        ).resolves.toMatchObject({ id: deletedDependentPlan.id });
        await service.whenNoticesSent();

        expect(mockEmailService.sendPlanDeletedToContact).toHaveBeenCalledTimes(
          2,
        );
        errorLog.mockRestore();
      });

      describe('the limit on deleted plans', () => {
        /** Replace the default count with an account at this many. */
        const queueRecentlyDeleted = (recentlyDeleted: number) => {
          mockTx = createMockTx();
          mockTx.queueSelects([{ recentlyDeleted }]);
        };

        it('should count the user’s plans in their recovery window, under the per-user lock', async () => {
          mockTx.queueUpdates([deletedDependentPlan]);
          mockTx.queueSelects([ownerRow], []);

          await service.remove(deletedDependentPlan.id);

          const lock = new PgDialect().sqlToQuery(
            mockTx.execute.mock.calls[0][0] as SQL,
          );
          expect(lock.sql).toBe('SELECT pg_advisory_xact_lock(hashtext($1))');
          expect(lock.params).toEqual([`plans:${USER_ID}`]);
          expect(firstCallOrder(mockTx.execute)).toBeLessThan(
            firstCallOrder(mockTx.from),
          );
          const { sql, params } = whereQuery(0);
          expect(sql).toContain('"plans"."user_id" = $1');
          expect(sql).toContain('"plans"."deleted_at" IS NOT NULL');
          expect(sql).toContain('clock_timestamp()');
          expect(params[0]).toBe(USER_ID);
        });

        it('should delete while the account is one under the limit', async () => {
          queueRecentlyDeleted(MAX_PLANS_IN_RECOVERY_WINDOW - 1);
          mockTx.queueUpdates([deletedDependentPlan]);
          mockTx.queueSelects([ownerRow], []);

          await expect(
            service.remove(deletedDependentPlan.id),
          ).resolves.toMatchObject({ id: deletedDependentPlan.id });
          expect(mockTx.update).toHaveBeenCalledTimes(1);
        });

        it('should refuse to delete a live plan at the limit, and change nothing', async () => {
          queueRecentlyDeleted(MAX_PLANS_IN_RECOVERY_WINDOW);
          // The plan is a live one of the user's.
          mockTx.queueSelects([{ id: dependentPlan.id }]);

          const refusal: unknown = await service
            .remove(dependentPlan.id)
            .catch((error: unknown) => error);

          expect(refusal).toBeInstanceOf(DeletedPlansLimitException);
          const { sql, params } = whereQuery(1);
          expect(params).toEqual([dependentPlan.id, USER_ID]);
          expect(sql).toContain('"plans"."deleted_at" is null');
          expect(mockTx.update).not.toHaveBeenCalled();
          await service.whenNoticesSent();
          expect(
            mockEmailService.sendPlanDeletedToOwner,
          ).not.toHaveBeenCalled();
        });

        it('should answer 409 with the code and a message that fits the user', () => {
          const refusal = new DeletedPlansLimitException();

          expect(refusal.getStatus()).toBe(409);
          expect(refusal.getResponse()).toEqual({
            message:
              'You have 10 recently deleted plans, the most an account can have at one time. Each one is removed for good 30 days after it was deleted, and then you can delete another.',
            code: 'deleted_plans_limit_reached',
          });
          // The numbers in the message are the ones in force.
          expect(MAX_PLANS_IN_RECOVERY_WINDOW).toBe(10);
          expect(PLAN_RECOVERY_WINDOW_DAYS).toBe(30);
        });

        it('should still answer a repeated delete at the limit with the same body', async () => {
          queueRecentlyDeleted(MAX_PLANS_IN_RECOVERY_WINDOW);
          // Not a live plan; the UPDATE matches nothing; found in its window.
          mockTx.queueSelects([], [deletedDependentPlan]);
          mockTx.queueUpdates([]);

          await expect(
            service.remove(deletedDependentPlan.id),
          ).resolves.toEqual({
            ...deletedDependentPlan,
            purgeAt,
            isOriginalPlan: false,
          });
        });

        it('should still answer not-found at the limit for a plan the user does not own', async () => {
          queueRecentlyDeleted(MAX_PLANS_IN_RECOVERY_WINDOW);
          mockTx.queueUpdates([]);

          await expect(service.remove('someone-elses-plan')).rejects.toThrow(
            NotFoundException,
          );
        });
      });

      it('should skip the owner email when the owner has no address', async () => {
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects(
          [{ ...ownerRow, email: null }],
          [acceptedContacts[0]],
        );

        await service.remove(deletedDependentPlan.id);
        await service.whenNoticesSent();

        expect(mockEmailService.sendPlanDeletedToOwner).not.toHaveBeenCalled();
        expect(mockEmailService.sendPlanDeletedToContact).toHaveBeenCalledTimes(
          1,
        );
      });
    });

    describe('restore', () => {
      const restoredPlan = { ...deletedDependentPlan, deletedAt: null };

      /** Queue a restore of the deleted dependent plan that succeeds. */
      const queueSuccessfulRestore = () => {
        // Selects: the locked plan row, the window check, then (after the
        // UPDATE) the owner and the accepted contacts.
        mockTx.queueSelects(
          [deletedDependentPlan],
          [{ id: deletedDependentPlan.id }],
          [ownerRow],
          acceptedContacts,
        );
        mockTx.queueUpdates([restoredPlan]);
      };

      it('should bring the plan back and answer it', async () => {
        queueSuccessfulRestore();
        setOriginalPlan(restoredPlan);

        const result = await service.restore(deletedDependentPlan.id);

        expect(result).toEqual({ ...restoredPlan, isOriginalPlan: true });
        expect(mockTx.set).toHaveBeenCalledWith({ deletedAt: null });
      });

      it('should take the per-user lock, then lock the plan row, before checking anything', async () => {
        queueSuccessfulRestore();

        await service.restore(deletedDependentPlan.id);

        const userLock = firstCallOrder(mockTx.execute);
        const rowLock = firstCallOrder(mockTx.forLock);
        const slotCheck = firstCallOrder(
          mockEntitlementsService.requirePlanSlotInTx,
        );
        expect(mockTx.forLock).toHaveBeenCalledWith('update');
        expect(userLock).toBeLessThan(rowLock);
        expect(rowLock).toBeLessThan(slotCheck);
        expect(slotCheck).toBeLessThan(firstCallOrder(mockTx.update));
        // The row is looked up by id and owner.
        expect(whereParams(0)).toEqual([deletedDependentPlan.id, USER_ID]);
      });

      it('should send its emails after the emails of a delete that are still going out', async () => {
        // The delete: its email to the owner is underway.
        mockTx.queueSelects([{ recentlyDeleted: 0 }]);
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        const ownerEmail = pendingSend();
        mockEmailService.sendPlanDeletedToOwner.mockReturnValue(
          ownerEmail.promise,
        );
        await service.remove(deletedDependentPlan.id);

        // The restore answers while that email is still out.
        queueSuccessfulRestore();
        await service.restore(deletedDependentPlan.id);
        await Promise.resolve();
        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).not.toHaveBeenCalled();

        ownerEmail.finish();
        await service.whenNoticesSent();

        // Each contact hears of the delete before the restore.
        const lastDeleteEmail = Math.max(
          ...mockEmailService.sendPlanDeletedToContact.mock.invocationCallOrder,
        );
        expect(mockEmailService.sendPlanDeletedToContact).toHaveBeenCalledTimes(
          2,
        );
        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).toHaveBeenCalledTimes(2);
        expect(lastDeleteEmail).toBeLessThan(
          firstCallOrder(mockEmailService.sendPlanRestoredToContact),
        );
      });

      it("should not make another plan wait for this plan's emails", async () => {
        // A delete of one plan, its email to the owner underway.
        mockTx.queueSelects([{ recentlyDeleted: 0 }]);
        mockTx.queueUpdates([deletedDependentPlan]);
        mockTx.queueSelects([ownerRow], acceptedContacts);
        const ownerEmail = pendingSend();
        mockEmailService.sendPlanDeletedToOwner.mockReturnValue(
          ownerEmail.promise,
        );
        await service.remove(deletedDependentPlan.id);

        // A restore of another plan.
        const otherPlan = { ...deletedDependentPlan, id: 'other-plan-id' };
        mockTx.queueSelects(
          [otherPlan],
          [{ id: otherPlan.id }],
          [ownerRow],
          [acceptedContacts[0]],
        );
        mockTx.queueUpdates([{ ...otherPlan, deletedAt: null }]);
        await service.restore(otherPlan.id);
        await new Promise((resolve) => setImmediate(resolve));

        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).toHaveBeenCalledTimes(1);
        ownerEmail.finish();
        await service.whenNoticesSent();
      });

      it('should log a round that fails as a whole, and still answer', async () => {
        queueSuccessfulRestore();
        const errorLog = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();
        // Not a failed email (those are caught one by one): the pause
        // between two emails throws.
        const roundError = new Error('timer failed');
        mockSleep.mockRejectedValueOnce(roundError);

        await expect(
          service.restore(deletedDependentPlan.id),
        ).resolves.toMatchObject({ id: deletedDependentPlan.id });
        await service.whenNoticesSent();

        expect(errorLog).toHaveBeenCalledWith(
          { msg: 'plan_notice_round_failed', planId: deletedDependentPlan.id },
          roundError,
        );
        errorLog.mockRestore();
      });

      it('should start a plan’s next round even when the one before it rejected', async () => {
        const earlierRound = Promise.reject(new Error('earlier round'));
        // Handled here, so Node doesn't report it as unhandled.
        earlierRound.catch(() => undefined);
        service['lastNoticeRoundByPlan'].set(
          deletedDependentPlan.id,
          earlierRound,
        );
        const sendRound = jest.fn().mockResolvedValue(undefined);

        service['sendInBackground'](deletedDependentPlan.id, sendRound);
        await service.whenNoticesSent();

        expect(sendRound).toHaveBeenCalledTimes(1);
      });

      it('should keep no record of a plan’s rounds once they are sent', async () => {
        queueSuccessfulRestore();

        await service.restore(deletedDependentPlan.id);
        // While the round is going out, the next one for the plan would
        // wait for it.
        expect(service['lastNoticeRoundByPlan'].size).toBe(1);
        await service.whenNoticesSent();

        expect(service['lastNoticeRoundByPlan'].size).toBe(0);
        expect(service['noticeRounds'].size).toBe(0);
      });

      it('should check the plan limit in the same transaction', async () => {
        queueSuccessfulRestore();

        await service.restore(deletedDependentPlan.id);

        expect(
          mockEntitlementsService.requirePlanSlotInTx,
        ).toHaveBeenCalledWith(mockTx);
      });

      it('should email each accepted contact after the transaction, and not the owner', async () => {
        queueSuccessfulRestore();
        const transactionEnded = trackTransactionEnd();
        const endedWhenSent: boolean[] = [];
        mockEmailService.sendPlanRestoredToContact.mockImplementation(() => {
          endedWhenSent.push(transactionEnded());
          return Promise.resolve();
        });

        await service.restore(deletedDependentPlan.id);
        await service.whenNoticesSent();

        // Both were sent with the transaction over.
        expect(endedWhenSent).toEqual([true, true]);
        expect(mockSleep.mock.calls).toEqual([[PLAN_NOTICE_EMAIL_GAP_MS]]);
        expect(mockEmailService.sendPlanRestoredToContact.mock.calls).toEqual([
          [
            {
              to: 'dana@example.com',
              contactFirstName: 'Dana',
              ownerName: 'Sam Rivera',
              accessTiming: 'immediate',
              subjectFirstName: 'Linda',
            },
          ],
          [
            {
              to: 'lee@example.com',
              contactFirstName: 'Lee',
              ownerName: 'Sam Rivera',
              accessTiming: 'upon_passing',
              subjectFirstName: 'Linda',
            },
          ],
        ]);
        expect(mockEmailService.sendPlanDeletedToOwner).not.toHaveBeenCalled();
      });

      it('should throw NotFoundException for a plan the user does not own or that was purged', async () => {
        await expect(service.restore('missing-plan-id')).rejects.toThrow(
          NotFoundException,
        );

        expect(
          mockEntitlementsService.requirePlanSlotInTx,
        ).not.toHaveBeenCalled();
        expect(mockTx.update).not.toHaveBeenCalled();
      });

      it('should throw NotFoundException once the recovery window has ended', async () => {
        // The row is still there (not purged yet), but the window check
        // finds nothing.
        mockTx.queueSelects([deletedDependentPlan], []);

        await expect(service.restore(deletedDependentPlan.id)).rejects.toThrow(
          NotFoundException,
        );

        expect(whereQuery(1).sql).toContain('clock_timestamp()');
        expect(
          mockEntitlementsService.requirePlanSlotInTx,
        ).not.toHaveBeenCalled();
        expect(mockTx.update).not.toHaveBeenCalled();
      });

      it('should answer a plan that is not deleted, without checks or emails', async () => {
        mockTx.queueSelects([dependentPlan]);

        const result = await service.restore(dependentPlan.id);

        expect(result).toEqual({ ...dependentPlan, isOriginalPlan: false });
        expect(
          mockEntitlementsService.requirePlanSlotInTx,
        ).not.toHaveBeenCalled();
        expect(mockTx.update).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).not.toHaveBeenCalled();
      });

      it('should refuse a self plan while the account has another live one', async () => {
        const deletedSelfPlan = {
          id: 'old-self-plan-id',
          userId: USER_ID,
          planType: 'self',
          deletedAt,
        };
        // Selects: the locked row, the window check, the other self plan.
        mockTx.queueSelects(
          [deletedSelfPlan],
          [{ id: deletedSelfPlan.id }],
          [{ id: 'new-self-plan-id' }],
        );

        await expect(service.restore(deletedSelfPlan.id)).rejects.toThrow(
          ConflictException,
        );

        const { sql, params } = whereQuery(2);
        expect(params).toEqual([USER_ID, 'self', deletedSelfPlan.id]);
        expect(sql).toContain('"plans"."deleted_at" is null');
        expect(
          mockEntitlementsService.requirePlanSlotInTx,
        ).not.toHaveBeenCalled();
        expect(mockTx.update).not.toHaveBeenCalled();
      });

      it('should not restore when the plan limit is reached', async () => {
        mockTx.queueSelects(
          [deletedDependentPlan],
          [{ id: deletedDependentPlan.id }],
        );
        const limitReached = new EntitlementException({
          allowed: false,
          reason: 'quota_exceeded',
          message:
            "You've reached the number of plans your subscription includes.",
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

        await expect(service.restore(deletedDependentPlan.id)).rejects.toBe(
          limitReached,
        );

        expect(mockTx.update).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).not.toHaveBeenCalled();
      });

      it('should still answer when an email fails, and log it by contact id', async () => {
        queueSuccessfulRestore();
        const providerError = new Error('email provider down');
        mockEmailService.sendPlanRestoredToContact.mockRejectedValue(
          providerError,
        );
        const errorLog = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation();

        await expect(
          service.restore(deletedDependentPlan.id),
        ).resolves.toMatchObject({ id: deletedDependentPlan.id });
        await service.whenNoticesSent();

        expect(errorLog).toHaveBeenCalledWith(
          {
            msg: 'plan_notice_emails_failed',
            planId: deletedDependentPlan.id,
            event: 'restored',
            failed: 2,
            attempted: 2,
            failedRecipients: [
              'contact:contact-dana-id',
              'contact:contact-lee-id',
            ],
          },
          providerError,
        );
        expect(loggedErrorText(errorLog)).not.toMatch(/@|example\.com/);
        errorLog.mockRestore();
      });

      it('should answer without waiting for the emails', async () => {
        queueSuccessfulRestore();
        const firstEmail = pendingSend();
        mockEmailService.sendPlanRestoredToContact.mockReturnValueOnce(
          firstEmail.promise,
        );

        await expect(
          service.restore(deletedDependentPlan.id),
        ).resolves.toMatchObject({ id: deletedDependentPlan.id });
        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).toHaveBeenCalledTimes(1);

        firstEmail.finish();
        await service.whenNoticesSent();
        expect(
          mockEmailService.sendPlanRestoredToContact,
        ).toHaveBeenCalledTimes(2);
      });
    });
  });
});
