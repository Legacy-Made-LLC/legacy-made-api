import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { ApiClsService } from '../lib/api-cls.service';
import { EntriesService } from './entries.service';
import { DbService } from '../db/db.service';
import { EntitlementsService } from '../entitlements';
import { FilesService } from '../files/files.service';

describe('EntriesService', () => {
  let service: EntriesService;

  const mockDbService = {
    drizzle: {
      insert: jest.fn().mockReturnThis(),
      values: jest.fn().mockReturnThis(),
      returning: jest.fn().mockResolvedValue([{ id: 'test-id' }]),
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      where: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      delete: jest.fn().mockReturnThis(),
    },
  };

  const mockEntitlementsService = {
    getQuotaStatusInTx: jest.fn().mockResolvedValue({
      limit: 5,
      current: 0,
      remaining: 5,
      unlimited: false,
    }),
  };

  const mockFilesService = {
    findByEntryIds: jest.fn().mockResolvedValue([]),
    findAllForEntry: jest.fn().mockResolvedValue([]),
    toFileResponses: jest.fn().mockResolvedValue([]),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EntriesService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
        {
          provide: EntitlementsService,
          useValue: mockEntitlementsService,
        },
        {
          provide: FilesService,
          useValue: mockFilesService,
        },
        {
          provide: ApiClsService,
          useValue: { get: jest.fn() },
        },
        {
          provide: ActivityLogService,
          useValue: { log: jest.fn() },
        },
      ],
    }).compile();

    service = module.get<EntriesService>(EntriesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // A deleted plan's records must not be reachable through a live plan's
  // route. Against a real database: test/plan-delete.integration.e2e-spec.ts.
  describe('an entry named in another plan’s route', () => {
    const ROUTE_PLAN_ID = 'plan-in-route';
    const RECORD_ID = 'entry-of-another-plan';
    let lookups: SQL[];
    let tx: { update: jest.Mock; delete: jest.Mock };

    /** Mock tx whose lookup answers `rows`, and records its filter. */
    const setupLookup = (rows: unknown[]) => {
      lookups = [];
      const query = {
        from: jest.fn(() => query),
        where: jest.fn((condition: SQL) => {
          lookups.push(condition);
          return Promise.resolve(rows);
        }),
      };
      tx = { update: jest.fn(), delete: jest.fn() };
      (mockDbService as { rls?: jest.Mock }).rls = jest.fn(
        (callback: (tx: unknown) => unknown) =>
          callback({ select: jest.fn(() => query), ...tx }),
      );
    };

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it.each([
      ['findOne', () => service.findOne(ROUTE_PLAN_ID, RECORD_ID)],
      ['update', () => service.update(ROUTE_PLAN_ID, RECORD_ID, {})],
      ['remove', () => service.remove(ROUTE_PLAN_ID, RECORD_ID)],
    ])('%s answers not-found and changes nothing', async (_name, call) => {
      // RLS would return the row; the plan filter doesn't.
      setupLookup([]);

      await expect(call()).rejects.toThrow(
        new NotFoundException(`Entry with id ${RECORD_ID} not found`),
      );

      const lookup = new PgDialect().sqlToQuery(lookups[0]);
      expect(lookup.sql).toBe(
        '("entries"."id" = $1 and "entries"."plan_id" = $2)',
      );
      expect(lookup.params).toEqual([RECORD_ID, ROUTE_PLAN_ID]);
      expect(tx.update).not.toHaveBeenCalled();
      expect(tx.delete).not.toHaveBeenCalled();
      expect(mockFilesService.findByEntryIds).not.toHaveBeenCalled();
    });

    it('loads the files of an entry it found in the route’s plan', async () => {
      setupLookup([{ id: RECORD_ID, planId: ROUTE_PLAN_ID, metadata: {} }]);

      await expect(
        service.findOne(ROUTE_PLAN_ID, RECORD_ID),
      ).resolves.toMatchObject({ id: RECORD_ID });

      // The batch lookup, not the route method: the plan is already checked.
      expect(mockFilesService.findByEntryIds).toHaveBeenCalledWith([RECORD_ID]);
      expect(mockFilesService.findAllForEntry).not.toHaveBeenCalled();
    });
  });
});
