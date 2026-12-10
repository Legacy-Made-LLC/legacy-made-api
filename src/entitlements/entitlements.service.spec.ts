import { Test, TestingModule } from '@nestjs/testing';
import { getTableName, SQL, Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import {
  entries,
  plans,
  subscriptions,
  trustedContacts,
  wishes,
} from '../schema';
import {
  SUBSCRIPTION_GRACE_PERIOD_MS,
  TIER_CONFIG,
} from './entitlements.config';
import { EntitlementException } from './entitlements.exception';
import { EntitlementsService } from './entitlements.service';
import { SubscriptionTier } from './entitlements.types';

describe('EntitlementsService', () => {
  let service: EntitlementsService;
  let mockDbService: {
    rls: jest.Mock;
    bypassRls: jest.Mock;
  };
  let mockClsService: {
    get: jest.Mock;
    requireUserId: jest.Mock;
  };

  /** Id the usage mock gives the user's oldest plan. */
  const OLDEST_PLAN_ID = 'oldest-plan';

  /**
   * The result of a mocked `.where()`. Like a Drizzle query it can be awaited
   * as is, or chained on with `.orderBy().limit()`.
   * @param whereRows - rows for a query that ends at `.where()`
   * @param limitRows - rows for a query that ends at `.limit()`
   */
  const createWhereResult = (
    whereRows: unknown[],
    limitRows: unknown[] = whereRows,
  ) =>
    Object.assign(Promise.resolve(whereRows), {
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue(limitRows),
    });

  /**
   * Mock tx where every query answers with the same row, so `entryCount` is
   * the count for whichever usage query the test triggers.
   */
  const createMockTx = (
    tierOverride?: SubscriptionTier,
    entryCount = 0,
    currentPeriodEnd: Date | null = null,
  ) => ({
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn(() =>
      createWhereResult([
        { tier: tierOverride ?? 'free', count: entryCount, currentPeriodEnd },
      ]),
    ),
    update: jest.fn().mockReturnThis(),
    set: jest.fn().mockReturnThis(),
  });

  /**
   * Mock tx that answers each query by the table it selects from, for tests
   * where the tier lookup and the usage counts need different rows.
   * @param options.tier - tier on the subscriptions row
   * @param options.ownedPlans - count for a query on plans that ends at
   *   `.where()`
   * @param options.oldestPlanId - id for a query on plans that ends at
   *   `.limit()` (the user's oldest plan); null for a user with no plans
   * @param options.oldestPlanDeletedAt - when that oldest plan was deleted;
   *   null (the default) for a live plan
   * @param options.contactsOnPlan - count for a trusted_contacts query on any
   *   plan but the oldest
   * @param options.contactsOnOldestPlan - count for a trusted_contacts query
   *   filtered by `oldestPlanId`
   */
  const createUsageTx = ({
    tier = 'free',
    ownedPlans = 0,
    oldestPlanId = OLDEST_PLAN_ID,
    oldestPlanDeletedAt = null,
    contactsOnPlan = 0,
    contactsOnOldestPlan = contactsOnPlan,
  }: {
    tier?: SubscriptionTier;
    ownedPlans?: number;
    oldestPlanId?: string | null;
    oldestPlanDeletedAt?: Date | null;
    contactsOnPlan?: number;
    contactsOnOldestPlan?: number;
  } = {}) => {
    const queriedTables: string[] = [];
    const whereConditions: { table: string; condition: SQL }[] = [];
    const orderBy = jest.fn().mockReturnThis();
    const limit = jest.fn();

    const rowsFor = (table: string, condition: SQL): [unknown[], unknown[]] => {
      if (table === getTableName(subscriptions)) {
        const row = { tier, currentPeriodEnd: null, status: null };
        return [[row], [row]];
      }
      if (table === getTableName(plans)) {
        return [
          [{ count: ownedPlans }],
          oldestPlanId
            ? [{ id: oldestPlanId, deletedAt: oldestPlanDeletedAt }]
            : [],
        ];
      }
      if (table === getTableName(trustedContacts)) {
        const { params } = new PgDialect().sqlToQuery(condition);
        const contacts =
          oldestPlanId && params.includes(oldestPlanId)
            ? contactsOnOldestPlan
            : contactsOnPlan;
        return [[{ count: contacts }], [{ count: contacts }]];
      }
      return [[{ count: 0 }], [{ count: 0 }]];
    };

    return {
      queriedTables,
      whereConditions,
      orderBy,
      limit,
      select: jest.fn().mockReturnThis(),
      from: jest.fn(function (this: unknown, table: Table) {
        queriedTables.push(getTableName(table));
        return this;
      }),
      innerJoin: jest.fn().mockReturnThis(),
      // A query runs from(), where() and any limit() without awaiting in
      // between, so the last table pushed is this query's table.
      where: jest.fn((condition: SQL) => {
        const table = queriedTables[queriedTables.length - 1];
        const [whereRows, limitRows] = rowsFor(table, condition);
        whereConditions.push({ table, condition });
        return Object.assign(Promise.resolve(whereRows), {
          orderBy,
          limit: limit.mockResolvedValue(limitRows),
        });
      }),
    };
  };

  /** Bound parameters of the where clause of the query on `table`. */
  const whereParamsFor = (
    tx: ReturnType<typeof createUsageTx>,
    table: Table,
  ): unknown[] => {
    const match = tx.whereConditions.find(
      (entry) => entry.table === getTableName(table),
    );
    if (!match) throw new Error(`No query on ${getTableName(table)}`);
    return new PgDialect().sqlToQuery(match.condition).params;
  };

  /** SQL text of the where clause of the query on `table`. */
  const whereSqlFor = (
    tx: ReturnType<typeof createUsageTx>,
    table: Table,
  ): string => {
    const match = tx.whereConditions.find(
      (entry) => entry.table === getTableName(table),
    );
    if (!match) throw new Error(`No query on ${getTableName(table)}`);
    return new PgDialect().sqlToQuery(match.condition).sql;
  };

  const asTx = (tx: unknown) => tx as DrizzleTransaction;

  /**
   * No real tier locks a section any more (Free has all four), so tests of the
   * locked-pillar path lock them on Free for the duration of the test.
   */
  const lockFreePillars = () => {
    const free = TIER_CONFIG.free;
    const saved = { pillars: free.pillars, viewOnly: free.viewOnlyPillars };
    beforeEach(() => {
      free.pillars = ['important_info'];
      free.viewOnlyPillars = ['wishes', 'messages', 'family_access'];
    });
    afterEach(() => {
      free.pillars = saved.pillars;
      free.viewOnlyPillars = saved.viewOnly;
    });
  };

  beforeEach(async () => {
    mockDbService = {
      rls: jest.fn((callback) => callback(createMockTx())),
      bypassRls: jest.fn((callback) => callback(createMockTx())),
    };

    mockClsService = {
      get: jest.fn((key: string) => {
        if (key === 'userId') return 'test-user-id';
        return undefined; // planOwnerId etc. are undefined by default
      }),
      requireUserId: jest.fn(() => 'test-user-id'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EntitlementsService,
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

    service = module.get<EntitlementsService>(EntitlementsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getTier', () => {
    it('should return the user tier from database', async () => {
      const tier = await service.getTier();
      expect(tier).toBe('free');
    });

    it('should return free tier when no subscription exists', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback({
          select: jest.fn().mockReturnThis(),
          from: jest.fn().mockReturnThis(),
          where: jest.fn().mockResolvedValue([]), // No subscription found
        }),
      );

      const tier = await service.getTier();
      expect(tier).toBe('free');
    });

    it('should throw error when no user ID in context', async () => {
      mockClsService.get.mockReturnValue(undefined);

      await expect(service.getTier()).rejects.toThrow('No user ID in context');
    });
  });

  describe('tier configuration validation', () => {
    it('should have correct free tier configuration', () => {
      const freeConfig = TIER_CONFIG.free;

      expect(freeConfig.name).toBe('Free');
      expect(freeConfig.description).toBe('Get Oriented');
      expect(freeConfig.pillars).toEqual([
        'important_info',
        'wishes',
        'messages',
        'family_access',
      ]);
      expect(freeConfig.viewOnlyPillars).toEqual([]);
      expect(freeConfig.quotas).toEqual({
        entries: 5,
        wishes: 3,
        trusted_contacts: 1,
        family_profiles: 0,
        legacy_messages: 2,
        storage_mb: 500,
      });
    });

    it('should have correct individual tier configuration', () => {
      const individualConfig = TIER_CONFIG.individual;

      expect(individualConfig.name).toBe('Individual');
      expect(individualConfig.description).toBe('Full individual coverage');
      expect(individualConfig.pillars).toEqual([
        'important_info',
        'wishes',
        'messages',
        'family_access',
      ]);
      expect(individualConfig.viewOnlyPillars).toEqual([]);
      expect(individualConfig.quotas).toEqual({
        entries: -1, // unlimited
        wishes: -1, // unlimited
        trusted_contacts: 3,
        family_profiles: 2, // 3 plans in total
        legacy_messages: -1, // unlimited
        storage_mb: 10240, // 10 GB
      });
    });

    it('should have correct family tier configuration', () => {
      const familyConfig = TIER_CONFIG.family;

      expect(familyConfig.name).toBe('Family');
      expect(familyConfig.description).toBe('Household-level peace of mind');
      expect(familyConfig.pillars).toEqual([
        'important_info',
        'wishes',
        'messages',
        'family_access',
      ]);
      expect(familyConfig.viewOnlyPillars).toEqual([]);
      expect(familyConfig.quotas).toEqual({
        entries: -1, // unlimited
        wishes: -1, // unlimited
        trusted_contacts: -1, // unlimited
        family_profiles: 4, // 5 plans in total
        legacy_messages: -1, // unlimited
        storage_mb: 10240,
      });
    });
  });

  describe('canAccessPillar', () => {
    describe('free tier', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );
      });

      it('should allow access to every pillar', async () => {
        for (const pillar of [
          'important_info',
          'wishes',
          'messages',
          'family_access',
        ] as const) {
          const result = await service.canAccessPillar(pillar);
          expect(result.allowed).toBe(true);
        }
      });
    });

    describe('a tier without the pillar', () => {
      lockFreePillars();

      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );
      });

      it('should deny access to wishes', async () => {
        const result = await service.canAccessPillar('wishes');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('feature_locked');
        expect(result.details?.suggestedTier).toBe('individual');
      });

      it('should deny access to messages', async () => {
        const result = await service.canAccessPillar('messages');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('feature_locked');
      });

      it('should deny access to family_access', async () => {
        const result = await service.canAccessPillar('family_access');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('feature_locked');
      });
    });

    describe('individual tier', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('individual')),
        );
      });

      it('should allow access to all pillars', async () => {
        const pillars = [
          'important_info',
          'wishes',
          'messages',
          'family_access',
        ] as const;

        for (const pillar of pillars) {
          const result = await service.canAccessPillar(pillar);
          expect(result.allowed).toBe(true);
        }
      });
    });

    describe('family tier', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('family')),
        );
      });

      it('should allow access to all pillars', async () => {
        const pillars = [
          'important_info',
          'wishes',
          'messages',
          'family_access',
        ] as const;

        for (const pillar of pillars) {
          const result = await service.canAccessPillar(pillar);
          expect(result.allowed).toBe(true);
        }
      });
    });
  });

  describe('canViewPillar', () => {
    describe('free tier', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );
      });

      it('should allow viewing important_info (editable pillar)', async () => {
        const result = await service.canViewPillar('important_info');
        expect(result.allowed).toBe(true);
      });

      it('should allow viewing wishes', async () => {
        const result = await service.canViewPillar('wishes');
        expect(result.allowed).toBe(true);
      });

      it('should allow viewing messages', async () => {
        const result = await service.canViewPillar('messages');
        expect(result.allowed).toBe(true);
      });

      it('should allow viewing family_access', async () => {
        const result = await service.canViewPillar('family_access');
        expect(result.allowed).toBe(true);
      });
    });

    describe('individual tier', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('individual')),
        );
      });

      it('should allow viewing all pillars', async () => {
        const pillars = [
          'important_info',
          'wishes',
          'messages',
          'family_access',
        ] as const;

        for (const pillar of pillars) {
          const result = await service.canViewPillar(pillar);
          expect(result.allowed).toBe(true);
        }
      });
    });
  });

  describe('canUseQuota', () => {
    describe('free tier - entries quota', () => {
      it('should allow when under quota (0 entries)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 0)),
        );

        const result = await service.canUseQuota('entries');
        expect(result.allowed).toBe(true);
      });

      it('should allow when under quota (4 entries)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 4)),
        );

        const result = await service.canUseQuota('entries');
        expect(result.allowed).toBe(true);
      });

      it('should deny when at quota (5 entries)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 5)),
        );

        const result = await service.canUseQuota('entries');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('quota_exceeded');
        expect(result.details?.limit).toBe(5);
        expect(result.details?.current).toBe(5);
        expect(result.details?.suggestedTier).toBe('individual');
      });

      it('should deny when over quota (6 entries)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 6)),
        );

        const result = await service.canUseQuota('entries');
        expect(result.allowed).toBe(false);
      });
    });

    describe('free tier - other quotas', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 0)),
        );
      });

      it('should allow the first trusted contact', async () => {
        const result = await service.canUseQuota('trusted_contacts');
        expect(result.allowed).toBe(true);
      });

      it('should allow the first wishes and legacy messages', async () => {
        expect((await service.canUseQuota('wishes')).allowed).toBe(true);
        expect((await service.canUseQuota('legacy_messages')).allowed).toBe(
          true,
        );
      });

      it('should deny an additional plan with 1 owned (family_profiles limit is 0)', async () => {
        // The count is the number of owned plans; usage is plans beyond the first.
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 1)),
        );

        const result = await service.canUseQuota('family_profiles');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('quota_exceeded');
        expect(result.details).toMatchObject({
          feature: 'family_profiles',
          limit: 0,
          current: 0,
          suggestedTier: 'individual',
        });
      });
    });

    describe('free tier - at its limits', () => {
      it.each([
        ['wishes', 3],
        ['legacy_messages', 2],
        ['trusted_contacts', 1],
      ] as const)('should deny %s at %i', async (feature, limit) => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', limit)),
        );
        const result = await service.canUseQuota(feature);
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('quota_exceeded');
        expect(result.details).toMatchObject({
          limit,
          current: limit,
          suggestedTier: 'individual',
        });
      });

      it.each([
        ['wishes', 2],
        ['legacy_messages', 1],
      ] as const)('should allow %s at %i', async (feature, count) => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', count)),
        );
        expect((await service.canUseQuota(feature)).allowed).toBe(true);
      });
    });

    describe('individual tier - unlimited quotas', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('individual', 1000)),
        );
      });

      it('should allow unlimited entries', async () => {
        const result = await service.canUseQuota('entries');
        expect(result.allowed).toBe(true);
      });

      it('should allow unlimited legacy_messages', async () => {
        const result = await service.canUseQuota('legacy_messages');
        expect(result.allowed).toBe(true);
      });
    });

    describe('individual tier - limited quotas', () => {
      it('should allow a trusted contact when at 0', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('individual', 0)),
        );

        const result = await service.canUseQuota('trusted_contacts');
        expect(result.allowed).toBe(true);
      });

      it('should have limit of 3 for trusted_contacts', () => {
        expect(TIER_CONFIG.individual.quotas.trusted_contacts).toBe(3);
      });

      it('should have limit of 2 for family_profiles (3 plans in total)', () => {
        expect(TIER_CONFIG.individual.quotas.family_profiles).toBe(2);
      });

      // The count is the number of owned plans; usage is plans beyond the first.
      it.each([
        [1, 0],
        [2, 1],
      ])(
        'should allow family_profiles with %i owned plans (%i additional)',
        async (ownedPlans) => {
          mockDbService.rls.mockImplementation((callback) =>
            callback(createMockTx('individual', ownedPlans)),
          );

          const result = await service.canUseQuota('family_profiles');
          expect(result.allowed).toBe(true);
        },
      );

      it('should deny family_profiles with 3 owned plans (2 additional)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('individual', 3)),
        );

        const result = await service.canUseQuota('family_profiles');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('quota_exceeded');
        expect(result.details).toMatchObject({
          feature: 'family_profiles',
          limit: 2,
          current: 2,
          suggestedTier: 'family',
        });
      });
    });

    describe('family tier', () => {
      beforeEach(() => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('family', 0)),
        );
      });

      it('should allow unlimited entries', async () => {
        const result = await service.canUseQuota('entries');
        expect(result.allowed).toBe(true);
      });

      it('should allow unlimited trusted_contacts', async () => {
        const result = await service.canUseQuota('trusted_contacts');
        expect(result.allowed).toBe(true);
      });

      it('should allow unlimited legacy_messages', async () => {
        const result = await service.canUseQuota('legacy_messages');
        expect(result.allowed).toBe(true);
      });

      it('should allow family_profiles when under quota', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('family', 0)),
        );

        const result = await service.canUseQuota('family_profiles');
        expect(result.allowed).toBe(true);
      });

      it('should deny family_profiles with 5 owned plans (4 additional)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('family', 5)),
        );

        const result = await service.canUseQuota('family_profiles');
        expect(result.allowed).toBe(false);
        expect(result.details).toMatchObject({ limit: 4, current: 4 });
      });

      it('should have limit of 4 for family_profiles', () => {
        expect(TIER_CONFIG.family.quotas.family_profiles).toBe(4);
      });
    });
  });

  describe('requirePillarAccess', () => {
    it('should not throw when access is allowed', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('free')),
      );

      await expect(
        service.requirePillarAccess('important_info'),
      ).resolves.toBeUndefined();
    });

    describe('when the tier lacks the pillar', () => {
      lockFreePillars();

      it('should throw EntitlementException', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );

        await expect(service.requirePillarAccess('messages')).rejects.toThrow(
          EntitlementException,
        );
      });
    });
  });

  describe('requireQuota', () => {
    it('should not throw when within quota', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('free', 0)),
      );

      await expect(service.requireQuota('entries')).resolves.toBeUndefined();
    });

    it('should throw EntitlementException when quota exceeded', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('free', 5)),
      );

      await expect(service.requireQuota('entries')).rejects.toThrow(
        EntitlementException,
      );
    });
  });

  describe('getEntitlementInfo', () => {
    it('should return complete entitlement info for free tier', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('free', 3)),
      );

      const info = await service.getEntitlementInfo();

      expect(info.tier).toBe('free');
      expect(info.tierName).toBe('Free');
      expect(info.tierDescription).toBe('Get Oriented');
      expect(info.pillars).toEqual([
        'important_info',
        'wishes',
        'messages',
        'family_access',
      ]);
      expect(info.viewOnlyPillars).toEqual([]);
      expect(info.quotas).toHaveLength(6);

      const entriesQuota = info.quotas.find((q) => q.feature === 'entries');
      expect(entriesQuota).toMatchObject({
        feature: 'entries',
        displayName: 'important information items',
        limit: 5,
        current: 3,
        unlimited: false,
      });
    });

    it('should return complete entitlement info for individual tier', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('individual', 50)),
      );

      const info = await service.getEntitlementInfo();

      expect(info.tier).toBe('individual');
      expect(info.tierName).toBe('Individual');
      expect(info.pillars).toEqual([
        'important_info',
        'wishes',
        'messages',
        'family_access',
      ]);
      expect(info.viewOnlyPillars).toEqual([]);

      const entriesQuota = info.quotas.find((q) => q.feature === 'entries');
      expect(entriesQuota).toMatchObject({
        limit: -1,
        unlimited: true,
      });
    });

    it('should return complete entitlement info for family tier', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('family', 2)),
      );

      const info = await service.getEntitlementInfo();

      expect(info.tier).toBe('family');
      expect(info.tierName).toBe('Family');
      expect(info.tierDescription).toBe('Household-level peace of mind');

      const familyProfilesQuota = info.quotas.find(
        (q) => q.feature === 'family_profiles',
      );
      // 2 owned plans: 1 beyond the first
      expect(familyProfilesQuota).toMatchObject({
        feature: 'family_profiles',
        displayName: 'additional plans',
        limit: 4,
        current: 1,
        unlimited: false,
      });
    });
  });

  describe('trusted_contacts usage (counted per plan)', () => {
    // Individual allows 3 trusted contacts per plan.
    // 'plan-1' has room; the user's oldest plan is full.
    const roomOnThisPlan = {
      tier: 'individual',
      contactsOnPlan: 1,
      contactsOnOldestPlan: 3,
    } as const;

    it('should count only the given plan when a planId is passed', async () => {
      const tx = createUsageTx(roomOnThisPlan);
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      const result = await service.canUseQuota('trusted_contacts', 'plan-1');

      expect(result.allowed).toBe(true);
      // No lookup of the oldest plan.
      expect(tx.limit).not.toHaveBeenCalled();
    });

    it('should filter the count by the planId and the owner', async () => {
      const tx = createUsageTx(roomOnThisPlan);
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      await service.canUseQuota('trusted_contacts', 'plan-1');

      const params = whereParamsFor(tx, trustedContacts);
      expect(params).toContain('plan-1');
      expect(params).toContain('test-user-id');
    });

    it('should deny when the given plan is full', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createUsageTx({ tier: 'individual', contactsOnPlan: 3 })),
      );

      const result = await service.canUseQuota('trusted_contacts', 'plan-1');

      expect(result.allowed).toBe(false);
      expect(result.details).toMatchObject({
        feature: 'trusted_contacts',
        limit: 3,
        current: 3,
      });
    });

    it("should report the user's oldest plan when no planId is passed", async () => {
      const tx = createUsageTx(roomOnThisPlan);
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      const result = await service.canUseQuota('trusted_contacts');

      expect(result.allowed).toBe(false);
      expect(result.details).toMatchObject({ limit: 3, current: 3 });
      expect(whereParamsFor(tx, plans)).toEqual(['test-user-id']);
      expect(whereParamsFor(tx, trustedContacts)).toContain(OLDEST_PLAN_ID);
    });

    it('should pick the oldest plan by created_at, then id', async () => {
      const tx = createUsageTx(roomOnThisPlan);
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      await service.canUseQuota('trusted_contacts');

      // Same rule as GET /plans/me (PlansService.getOrCreate).
      expect(tx.orderBy).toHaveBeenCalledTimes(1);
      const orderTerms = (tx.orderBy.mock.calls[0] as SQL[]).map(
        (term) => new PgDialect().sqlToQuery(term).sql,
      );
      expect(orderTerms).toEqual([
        '"plans"."created_at" asc',
        '"plans"."id" asc',
      ]);
      expect(tx.limit).toHaveBeenCalledWith(1);
    });

    it('should not report a newer plan that is fuller than the oldest', async () => {
      const tx = createUsageTx({
        tier: 'individual',
        contactsOnPlan: 3,
        contactsOnOldestPlan: 1,
      });
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      const result = await service.canUseQuota('trusted_contacts');

      expect(result.allowed).toBe(true);
    });

    it('should report 0 when the user has no plan', async () => {
      const tx = createUsageTx({ oldestPlanId: null, contactsOnPlan: 2 });
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      const info = await service.getEntitlementInfo();

      const quota = info.quotas.find((q) => q.feature === 'trusted_contacts');
      expect(quota?.current).toBe(0);
      expect(tx.queriedTables).not.toContain(getTableName(trustedContacts));
    });

    it('should pass the planId through requireQuota', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createUsageTx(roomOnThisPlan)),
      );

      await expect(
        service.requireQuota('trusted_contacts', 'plan-1'),
      ).resolves.toBeUndefined();
      await expect(service.requireQuota('trusted_contacts')).rejects.toThrow(
        EntitlementException,
      );
    });

    it('should pass the planId through requireQuotaInTx', async () => {
      const tx = asTx(createUsageTx(roomOnThisPlan));

      await expect(
        service.requireQuotaInTx(tx, 'trusted_contacts', 'plan-1'),
      ).resolves.toBeUndefined();
      await expect(
        service.requireQuotaInTx(tx, 'trusted_contacts'),
      ).rejects.toThrow(EntitlementException);
    });

    it('should check the route plan in checkGuardEntitlements', async () => {
      // Free allows 1 trusted contact per plan.
      mockDbService.rls.mockImplementation((callback) =>
        callback(
          createUsageTx({
            tier: 'free',
            contactsOnPlan: 0,
            contactsOnOldestPlan: 1,
          }),
        ),
      );

      await expect(
        service.checkGuardEntitlements({
          quota: 'trusted_contacts',
          planId: 'plan-1',
        }),
      ).resolves.toBeUndefined();
      await expect(
        service.checkGuardEntitlements({ quota: 'trusted_contacts' }),
      ).rejects.toThrow(EntitlementException);
    });

    it('should report the given plan in getEntitlementInfo', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createUsageTx(roomOnThisPlan)),
      );

      const forPlan = await service.getEntitlementInfo('plan-1');
      const forAccount = await service.getEntitlementInfo();

      const contactsUsed = (info: typeof forPlan) =>
        info.quotas.find((q) => q.feature === 'trusted_contacts')?.current;
      expect(contactsUsed(forPlan)).toBe(1);
      expect(contactsUsed(forAccount)).toBe(3);
    });
  });

  describe('family_profiles usage (plans owned beyond the first)', () => {
    it.each([
      [0, 0],
      [1, 0],
      [3, 2],
    ])(
      'should report %i owned plans as %i used',
      async (ownedPlans, expectedUsage) => {
        const tx = createUsageTx({ tier: 'family', ownedPlans });
        mockDbService.rls.mockImplementation((callback) => callback(tx));

        const info = await service.getEntitlementInfo();

        const quota = info.quotas.find((q) => q.feature === 'family_profiles');
        expect(quota).toMatchObject({ limit: 4, current: expectedUsage });
        expect(whereParamsFor(tx, plans)).toEqual(['test-user-id']);
      },
    );
  });

  describe('plan limit (one rule for every path)', () => {
    /** The three ways the plan limit is asked about. */
    const askEveryPath = async (tx: ReturnType<typeof createUsageTx>) => {
      mockDbService.rls.mockImplementation((callback) => callback(tx));
      const allowed = (attempt: Promise<void>) =>
        attempt.then(
          () => true,
          () => false,
        );
      return {
        canUseQuota: (await service.canUseQuota('family_profiles')).allowed,
        guard: await allowed(
          service.checkGuardEntitlements({ quota: 'family_profiles' }),
        ),
        requirePlanSlot: await allowed(service.requirePlanSlotInTx(asTx(tx))),
      };
    };

    it('should allow a first plan on Free, whichever way it is asked', async () => {
      const answers = await askEveryPath(
        createUsageTx({ tier: 'free', ownedPlans: 0 }),
      );

      expect(answers).toEqual({
        canUseQuota: true,
        guard: true,
        requirePlanSlot: true,
      });
    });

    it('should deny a second plan on Free, whichever way it is asked', async () => {
      const answers = await askEveryPath(
        createUsageTx({ tier: 'free', ownedPlans: 1 }),
      );

      expect(answers).toEqual({
        canUseQuota: false,
        guard: false,
        requirePlanSlot: false,
      });
    });

    it('should word the refusal without calling two things a plan', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createUsageTx({ tier: 'free', ownedPlans: 1 })),
      );

      const result = await service.canUseQuota('family_profiles');

      expect(result.message).toBe(
        "You've reached the number of plans your subscription includes.",
      );
    });

    it('should keep the wording of the other quota refusals', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('free', 5)),
      );

      const result = await service.canUseQuota('entries');

      expect(result.message).toBe(
        'You have reached the maximum number of important information items for your plan',
      );
    });
  });

  describe('family_profiles usage shown to a trusted contact', () => {
    const asTrustedContact = () =>
      mockClsService.get.mockImplementation((key: string) => {
        if (key === 'userId') return 'trusted-contact-id';
        if (key === 'planOwnerId') return 'plan-owner-id';
        return undefined;
      });

    it("should hide how many plans the owner has, keeping the owner's limit", async () => {
      asTrustedContact();
      const tx = createUsageTx({ tier: 'family', ownedPlans: 4 });
      mockDbService.bypassRls.mockImplementation((callback) => callback(tx));

      const info = await service.getEntitlementInfo('plan-1');

      const quota = info.quotas.find((q) => q.feature === 'family_profiles');
      expect(quota).toEqual({
        feature: 'family_profiles',
        displayName: 'additional plans',
        limit: 4,
        current: 0,
        unlimited: false,
      });
      expect(info.quotas).toHaveLength(6);
    });

    it('should hide it in the quota status too', async () => {
      asTrustedContact();
      const tx = createUsageTx({ tier: 'family', ownedPlans: 4 });
      mockDbService.bypassRls.mockImplementation((callback) => callback(tx));

      const status = await service.getQuotaStatusInTx(
        asTx(tx),
        'family_profiles',
      );

      expect(status).toEqual({
        limit: 4,
        current: 0,
        remaining: 4,
        unlimited: false,
      });
    });

    it("should still show the owner's usage of the other quotas", async () => {
      asTrustedContact();
      const tx = createUsageTx({ tier: 'individual', contactsOnPlan: 2 });
      mockDbService.bypassRls.mockImplementation((callback) => callback(tx));

      const info = await service.getEntitlementInfo('plan-1');

      const quota = info.quotas.find((q) => q.feature === 'trusted_contacts');
      expect(quota?.current).toBe(2);
    });

    it('should show the owner their own plan count', async () => {
      const tx = createUsageTx({ tier: 'family', ownedPlans: 4 });
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      const info = await service.getEntitlementInfo('plan-1');

      const quota = info.quotas.find((q) => q.feature === 'family_profiles');
      expect(quota?.current).toBe(3);
    });
  });

  describe('requirePlanSlotInTx', () => {
    it("should read the caller's own tier, even with a plan owner in context", async () => {
      mockClsService.get.mockImplementation((key: string) => {
        if (key === 'userId') return 'test-user-id';
        if (key === 'planOwnerId') return 'plan-owner-id';
        return undefined;
      });
      const tx = createUsageTx({ tier: 'individual', ownedPlans: 1 });

      await service.requirePlanSlotInTx(asTx(tx));

      // Both lookups use the caller's transaction and the caller's id.
      expect(mockDbService.bypassRls).not.toHaveBeenCalled();
      expect(whereParamsFor(tx, plans)).toEqual(['test-user-id']);
      expect(whereParamsFor(tx, subscriptions)).toEqual(['test-user-id']);
    });

    it('should allow the first plan without a tier lookup', async () => {
      const tx = createUsageTx({ tier: 'free', ownedPlans: 0 });

      await expect(
        service.requirePlanSlotInTx(asTx(tx)),
      ).resolves.toBeUndefined();

      expect(tx.queriedTables).toEqual([getTableName(plans)]);
    });

    it('should throw on free with 1 owned plan', async () => {
      const tx = createUsageTx({ tier: 'free', ownedPlans: 1 });

      const error: unknown = await service
        .requirePlanSlotInTx(asTx(tx))
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(EntitlementException);
      expect((error as EntitlementException).getResponse()).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        details: {
          feature: 'family_profiles',
          tier: 'free',
          limit: 0,
          current: 0,
          suggestedTier: 'individual',
        },
      });
    });

    it('should allow a third plan on individual (2 owned)', async () => {
      const tx = createUsageTx({ tier: 'individual', ownedPlans: 2 });

      await expect(
        service.requirePlanSlotInTx(asTx(tx)),
      ).resolves.toBeUndefined();
    });

    it('should throw on individual with 3 owned plans', async () => {
      const tx = createUsageTx({ tier: 'individual', ownedPlans: 3 });

      const error: unknown = await service
        .requirePlanSlotInTx(asTx(tx))
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(EntitlementException);
      expect((error as EntitlementException).getResponse()).toMatchObject({
        code: 'QUOTA_EXCEEDED',
        details: {
          feature: 'family_profiles',
          tier: 'individual',
          limit: 2,
          current: 2,
          suggestedTier: 'family',
        },
      });
    });

    it('should count the plans of the signed-in user', async () => {
      const tx = createUsageTx({ tier: 'individual', ownedPlans: 1 });

      await service.requirePlanSlotInTx(asTx(tx));

      expect(mockClsService.requireUserId).toHaveBeenCalled();
      expect(whereParamsFor(tx, plans)).toEqual(['test-user-id']);
    });
  });

  describe('deleted plans (in their recovery window)', () => {
    const LIVE_PLANS_ONLY = '"plans"."deleted_at" is null';

    it('should not count a deleted plan toward the plan limit', async () => {
      const tx = createUsageTx({ tier: 'family', ownedPlans: 2 });
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      await service.canUseQuota('family_profiles');

      expect(whereSqlFor(tx, plans)).toBe(
        `("plans"."user_id" = $1 and ${LIVE_PLANS_ONLY})`,
      );
    });

    it('should not count a deleted plan when a plan slot is required', async () => {
      const tx = createUsageTx({ tier: 'family', ownedPlans: 2 });

      await service.requirePlanSlotInTx(asTx(tx));

      expect(whereSqlFor(tx, plans)).toContain(LIVE_PLANS_ONLY);
    });

    it.each([
      ['entries', entries],
      ['wishes', wishes],
    ] as const)(
      "should leave a deleted plan's %s out of the pooled count",
      async (feature, table) => {
        const tx = createUsageTx({ tier: 'free' });
        mockDbService.rls.mockImplementation((callback) => callback(tx));

        await service.canUseQuota(feature);

        expect(whereSqlFor(tx, table)).toBe(
          `("plans"."user_id" = $1 and ${LIVE_PLANS_ONLY})`,
        );
      },
    );

    it('should count no trusted contacts for a deleted plan', async () => {
      const tx = createUsageTx({ tier: 'individual', contactsOnPlan: 1 });
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      await service.canUseQuota('trusted_contacts', 'plan-1');

      expect(whereSqlFor(tx, trustedContacts)).toContain(LIVE_PLANS_ONLY);
    });

    it('should report no trusted contacts when the oldest plan is deleted', async () => {
      // An app from before multi-plan asks without a planId. Its one plan is
      // the oldest, deleted or not, so a newer plan's count is never shown.
      const tx = createUsageTx({
        tier: 'individual',
        oldestPlanDeletedAt: new Date('2026-12-01T00:00:00Z'),
        contactsOnOldestPlan: 3,
      });
      mockDbService.rls.mockImplementation((callback) => callback(tx));

      const result = await service.canUseQuota('trusted_contacts');

      expect(result.allowed).toBe(true);
      // The oldest plan is looked up among all plans, deleted ones included.
      expect(whereSqlFor(tx, plans)).toBe('"plans"."user_id" = $1');
      expect(tx.queriedTables).not.toContain(getTableName(trustedContacts));
    });
  });

  describe('updateTier', () => {
    it('should update user tier using bypassRls', async () => {
      const mockUpdate = jest.fn().mockReturnThis();
      const mockSet = jest.fn().mockReturnThis();
      const mockWhere = jest.fn().mockReturnThis();
      const mockReturning = jest
        .fn()
        .mockResolvedValue([{ userId: 'user-123' }]);

      mockDbService.bypassRls.mockImplementation((callback) =>
        callback({
          update: mockUpdate,
          set: mockSet,
          where: mockWhere,
          returning: mockReturning,
        }),
      );

      await service.updateTier('user-123', 'individual');

      expect(mockDbService.bypassRls).toHaveBeenCalled();
      expect(mockSet).toHaveBeenCalledWith({ tier: 'individual' });
    });
  });

  describe('isSubscriptionExpired', () => {
    it('should return false for free tier (non-expiring)', () => {
      const pastDate = new Date(Date.now() - 1000 * 60 * 60 * 48); // 48 hours ago
      expect(service.isSubscriptionExpired('free', pastDate)).toBe(false);
    });

    it('should return false for lifetime tier (non-expiring)', () => {
      const pastDate = new Date(Date.now() - 1000 * 60 * 60 * 48); // 48 hours ago
      expect(service.isSubscriptionExpired('lifetime', pastDate)).toBe(false);
    });

    it('should return false for paid tier with null currentPeriodEnd', () => {
      expect(service.isSubscriptionExpired('individual', null)).toBe(false);
    });

    it('should return false for paid tier within grace period', () => {
      // Expired 12 hours ago (within 24-hour grace period)
      const recentlyExpired = new Date(Date.now() - 1000 * 60 * 60 * 12);
      expect(service.isSubscriptionExpired('individual', recentlyExpired)).toBe(
        false,
      );
    });

    it('should return true for paid tier past grace period', () => {
      // Expired 36 hours ago (past 24-hour grace period)
      const expiredPastGrace = new Date(
        Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS - 1000 * 60 * 60 * 12,
      );
      expect(
        service.isSubscriptionExpired('individual', expiredPastGrace),
      ).toBe(true);
    });

    it('should return true for family tier past grace period', () => {
      const expiredPastGrace = new Date(
        Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS - 1000,
      );
      expect(service.isSubscriptionExpired('family', expiredPastGrace)).toBe(
        true,
      );
    });

    it('should return false for subscription that has not expired yet', () => {
      const futureDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30); // 30 days from now
      expect(service.isSubscriptionExpired('individual', futureDate)).toBe(
        false,
      );
    });

    describe('status-aware behavior', () => {
      it('returns true immediately for status=expired, even with a future period end', () => {
        const future = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30);
        expect(
          service.isSubscriptionExpired('individual', future, 'expired'),
        ).toBe(true);
      });

      it('returns false for status=in_grace_period while within currentPeriodEnd', () => {
        // RC sets currentPeriodEnd to the grace-period expiration; within it,
        // the user still has access with no extra buffer.
        const graceEnd = new Date(Date.now() + 1000 * 60 * 60); // 1h from now
        expect(
          service.isSubscriptionExpired(
            'individual',
            graceEnd,
            'in_grace_period',
          ),
        ).toBe(false);
      });

      it('returns true for status=in_grace_period once past currentPeriodEnd (no extra 24h)', () => {
        // A minute past grace end — our old 24h buffer would have said "still
        // active"; the status-aware path says expired.
        const graceEnd = new Date(Date.now() - 1000 * 60);
        expect(
          service.isSubscriptionExpired(
            'individual',
            graceEnd,
            'in_grace_period',
          ),
        ).toBe(true);
      });

      it('lifetime tier ignores status (never expires)', () => {
        expect(service.isSubscriptionExpired('lifetime', null, 'expired')).toBe(
          false,
        );
      });
    });
  });

  describe('plan owner entitlements (trusted contact context)', () => {
    it('should check plan owner tier when planOwnerId is set', async () => {
      // Trusted contact has free tier, plan owner has family tier
      mockClsService.get.mockImplementation((key: string) => {
        if (key === 'userId') return 'trusted-contact-id';
        if (key === 'planOwnerId') return 'plan-owner-id';
        return undefined;
      });

      // bypassRls should be called (not rls) when planOwnerId is set
      mockDbService.bypassRls.mockImplementation((callback) =>
        callback(createMockTx('family')),
      );

      const result = await service.canAccessPillar('wishes');
      expect(result.allowed).toBe(true);
      expect(mockDbService.bypassRls).toHaveBeenCalled();
    });

    describe('when the plan owner lacks the pillar', () => {
      lockFreePillars();

      it('should deny when plan owner lacks pillar access', async () => {
        mockClsService.get.mockImplementation((key: string) => {
          if (key === 'userId') return 'trusted-contact-id';
          if (key === 'planOwnerId') return 'plan-owner-id';
          return undefined;
        });

        // Plan owner on free tier — no access to wishes
        mockDbService.bypassRls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );

        const result = await service.canAccessPillar('wishes');
        expect(result.allowed).toBe(false);
        expect(result.reason).toBe('feature_locked');
      });
    });

    it('should check plan owner quota when planOwnerId is set', async () => {
      mockClsService.get.mockImplementation((key: string) => {
        if (key === 'userId') return 'trusted-contact-id';
        if (key === 'planOwnerId') return 'plan-owner-id';
        return undefined;
      });

      // Plan owner on free tier with 5 entries (at quota limit)
      mockDbService.bypassRls.mockImplementation((callback) =>
        callback(createMockTx('free', 5)),
      );

      const result = await service.canUseQuota('entries');
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('quota_exceeded');
      expect(result.details?.limit).toBe(5);
      expect(result.details?.current).toBe(5);
    });

    it('should use rls when planOwnerId is not set', async () => {
      mockClsService.get.mockImplementation((key: string) => {
        if (key === 'userId') return 'test-user-id';
        if (key === 'planOwnerId') return undefined;
        return undefined;
      });

      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('individual')),
      );

      const result = await service.canAccessPillar('wishes');
      expect(result.allowed).toBe(true);
      expect(mockDbService.rls).toHaveBeenCalled();
    });
  });

  describe('checkGuardEntitlements', () => {
    it('should return without throwing when all checks pass', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('individual', 3)),
      );

      await expect(
        service.checkGuardEntitlements({
          pillar: 'important_info',
          viewPillar: 'messages',
          quota: 'entries',
        }),
      ).resolves.toBeUndefined();
    });

    it('should return without throwing when no checks specified', async () => {
      await expect(service.checkGuardEntitlements({})).resolves.toBeUndefined();

      // Should not open any transaction
      expect(mockDbService.rls).not.toHaveBeenCalled();
      expect(mockDbService.bypassRls).not.toHaveBeenCalled();
    });

    describe('when the tier lacks the pillar', () => {
      lockFreePillars();

      it('should throw EntitlementException when pillar access denied', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );

        await expect(
          service.checkGuardEntitlements({ pillar: 'messages' }),
        ).rejects.toThrow(EntitlementException);
      });

      it('should throw EntitlementException when view pillar denied', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free')),
        );

        await expect(
          service.checkGuardEntitlements({ pillar: 'wishes' }),
        ).rejects.toThrow(EntitlementException);
      });
    });

    it('should throw EntitlementException when quota exceeded', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('free', 5)),
      );

      await expect(
        service.checkGuardEntitlements({ quota: 'entries' }),
      ).rejects.toThrow(EntitlementException);
    });

    describe('when the tier lacks the pillar and quota is free', () => {
      lockFreePillars();

      it('should check pillar before quota (fail fast on pillar)', async () => {
        mockDbService.rls.mockImplementation((callback) =>
          callback(createMockTx('free', 0)),
        );

        try {
          await service.checkGuardEntitlements({
            pillar: 'messages',
            quota: 'entries',
          });
          fail('Expected EntitlementException');
        } catch (error) {
          expect(error).toBeInstanceOf(EntitlementException);
          const response = (error as EntitlementException).getResponse() as {
            code: string;
          };
          // Should fail on pillar (feature_locked), not quota
          expect(response.code).toBe('FEATURE_LOCKED');
        }
      });
    });

    it('should use a single rls transaction for all checks', async () => {
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('individual', 3)),
      );

      await service.checkGuardEntitlements({
        pillar: 'important_info',
        viewPillar: 'messages',
        quota: 'entries',
      });

      // Only ONE rls call, not three separate ones
      expect(mockDbService.rls).toHaveBeenCalledTimes(1);
    });

    it('should use bypassRls when planOwnerId is set', async () => {
      mockClsService.get.mockImplementation((key: string) => {
        if (key === 'userId') return 'trusted-contact-id';
        if (key === 'planOwnerId') return 'plan-owner-id';
        return undefined;
      });

      mockDbService.bypassRls.mockImplementation((callback) =>
        callback(createMockTx('family', 3)),
      );

      await service.checkGuardEntitlements({
        pillar: 'important_info',
        quota: 'entries',
      });

      expect(mockDbService.bypassRls).toHaveBeenCalledTimes(1);
      expect(mockDbService.rls).not.toHaveBeenCalled();
    });

    it('should allow unlimited quota without counting usage', async () => {
      const mockTx = createMockTx('individual', 0);
      mockDbService.rls.mockImplementation((callback) => callback(mockTx));

      await service.checkGuardEntitlements({ quota: 'entries' });

      // Individual tier has unlimited entries (-1), so no usage count query needed.
      // The tx.select/from/where chain is called once for the subscription tier query.
      // If usage were counted, it would be called a second time.
      expect(mockTx.where).toHaveBeenCalledTimes(1);
    });
  });

  describe('getTier with expiration', () => {
    it('should return free tier when paid subscription has expired', async () => {
      const expiredDate = new Date(
        Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS - 1000 * 60 * 60,
      );
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('individual', 0, expiredDate)),
      );

      const tier = await service.getTier();
      expect(tier).toBe('free');
    });

    it('should return actual tier when subscription is not expired', async () => {
      const validDate = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30);
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('individual', 0, validDate)),
      );

      const tier = await service.getTier();
      expect(tier).toBe('individual');
    });

    it('should return actual tier within grace period', async () => {
      const recentlyExpired = new Date(Date.now() - 1000 * 60 * 60 * 12);
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('family', 0, recentlyExpired)),
      );

      const tier = await service.getTier();
      expect(tier).toBe('family');
    });

    it('should return lifetime tier even with past expiration date', async () => {
      const oldDate = new Date('2020-01-01');
      mockDbService.rls.mockImplementation((callback) =>
        callback(createMockTx('lifetime', 0, oldDate)),
      );

      const tier = await service.getTier();
      expect(tier).toBe('lifetime');
    });
  });
});
