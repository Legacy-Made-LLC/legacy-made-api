import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DbService } from '../db/db.service';
import { EntitlementException } from '../entitlements/entitlements.exception';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { ApiClsService } from '../lib/api-cls.service';
import { PlansService } from './plans.service';

// Real-database behavior (ordering, RLS, DEK copies, the plan limit end to
// end) is covered by test/plans.integration.e2e-spec.ts. These tests pin the
// branches, the order of the lock and the owner filter on each query.
describe('PlansService', () => {
  let service: PlansService;
  let mockTx: ReturnType<typeof createMockTx>;

  const USER_ID = 'test-user-id';
  const userRow = { id: USER_ID, email: 'owner@example.com' };
  const selfPlan = { id: 'self-plan-id', planType: 'self' };
  const dependentPlan = { id: 'dependent-plan-id', planType: 'dependent' };

  /**
   * Mock tx whose selects answer from a queue, in the order they are run.
   *
   * Each `from()` starts a query that resolves to the next queued rows (or to
   * no rows when the queue is empty), however the query is chained after it.
   * An UPDATE's `.where()` shares the mock, so the chain also has `returning`.
   */
  const createMockTx = () => {
    const queuedSelects: unknown[][] = [];
    const selectedTables: string[] = [];
    type Query = Promise<unknown[]> & {
      where: jest.Mock;
      orderBy: jest.Mock;
      limit: jest.Mock;
      returning: jest.Mock;
    };
    let currentQuery: Query;
    const returning = jest.fn().mockResolvedValue([{ id: 'test-plan-id' }]);
    const where = jest.fn((condition: SQL) => {
      void condition;
      return currentQuery;
    });
    const orderBy = jest.fn(() => currentQuery);
    const limit = jest.fn(() => currentQuery);

    return {
      /** Queue the rows for the next selects, one array per query. */
      queueSelects: (...results: unknown[][]) => queuedSelects.push(...results),
      selectedTables,
      where,
      orderBy,
      limit,
      execute: jest.fn().mockResolvedValue(undefined),
      select: jest.fn().mockReturnThis(),
      from: jest.fn((table: Table) => {
        selectedTables.push(getTableName(table));
        currentQuery = Object.assign(
          Promise.resolve(queuedSelects.shift() ?? []),
          { where, orderBy, limit, returning },
        );
        return currentQuery;
      }),
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      returning,
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
    };
  };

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
      mockTx.queueSelects([selfPlan, dependentPlan]);

      const result = await service.findAll();

      expect(result).toEqual([selfPlan, dependentPlan]);
      expect(mockDbService.rls).toHaveBeenCalledTimes(1);
    });

    it('should filter by the owner, not rely on RLS alone', async () => {
      await service.findAll();

      expect(whereParams(0)).toEqual([USER_ID]);
    });
  });

  describe('getOrCreate', () => {
    it('should return the oldest owned plan without locking or creating', async () => {
      mockTx.queueSelects([dependentPlan]);

      const result = await service.getOrCreate();

      expect(result).toBe(dependentPlan);
      expect(whereParams(0)).toEqual([USER_ID]);
      expect(mockTx.limit).toHaveBeenCalledWith(1);
      expect(mockTx.execute).not.toHaveBeenCalled();
      expect(mockTx.insert).not.toHaveBeenCalled();
    });

    it('should break ties on created_at by id', async () => {
      mockTx.queueSelects([dependentPlan]);

      await service.getOrCreate();

      const orderTerms = (mockTx.orderBy.mock.calls[0] as unknown as SQL[]).map(
        (term) => new PgDialect().sqlToQuery(term).sql,
      );
      expect(orderTerms).toEqual([
        '"plans"."created_at" asc',
        '"plans"."id" asc',
      ]);
    });

    it('should return a plan created while it waited for the lock', async () => {
      // No plan on the first read, the user row, then the plan on the re-read.
      mockTx.queueSelects([], [userRow], [selfPlan]);

      const result = await service.getOrCreate();

      expect(result).toBe(selfPlan);
      expect(mockTx.execute).toHaveBeenCalledTimes(1);
      expect(mockTx.insert).not.toHaveBeenCalled();
    });

    it('should create a plan when the re-read under the lock finds none', async () => {
      mockTx.queueSelects([], [userRow], []);

      const result = await service.getOrCreate();

      expect(result).toEqual({ id: 'test-plan-id' });
      expect(mockTx.selectedTables).toEqual(['plans', 'users', 'plans']);
      expect(mockTx.insert).toHaveBeenCalledTimes(1);
    });

    it('should wait for the user row before taking the lock', async () => {
      mockTx.queueSelects([], [userRow], []);

      await service.getOrCreate();

      // from() calls: plans (first read), users (wait), plans (re-read).
      const [, userWait, reRead] = mockTx.from.mock.invocationCallOrder;
      const lock = firstCallOrder(mockTx.execute);
      expect(userWait).toBeLessThan(lock);
      expect(lock).toBeLessThan(reRead);
    });
  });

  describe('create', () => {
    it('should reject a second self plan before checking the plan limit', async () => {
      mockTx.queueSelects([userRow], [{ id: selfPlan.id }]);

      await expect(service.create({ planType: 'self' })).rejects.toThrow(
        ConflictException,
      );

      // The self-plan lookup names the owner as well as the plan type.
      expect(whereParams(1)).toEqual([USER_ID, 'self']);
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
        ).resolves.toEqual({ id: 'test-plan-id' });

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
        ).resolves.toEqual({ id: 'test-plan-id' });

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
      expect(mockTx.update).not.toHaveBeenCalled();
    });

    it('should return the plan unchanged when the dto has nothing to set', async () => {
      mockTx.queueSelects([dependentPlan]);

      const result = await service.update(dependentPlan.id, {});

      expect(result).toBe(dependentPlan);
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

      expect(result).toBe(selfPlan);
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
});
