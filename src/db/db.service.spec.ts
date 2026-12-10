import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Config } from 'src/config';
import { ApiConfigService } from '../config/api-config.service';
import { ApiClsService } from '../lib/api-cls.service';
import { DbService } from './db.service';

jest.mock('drizzle-orm/node-postgres', () => ({ drizzle: jest.fn() }));
jest.mock('drizzle-orm/node-postgres/migrator', () => ({ migrate: jest.fn() }));

const mockConfig: Partial<Config> = {
  DATABASE_URL_APP: 'postgresql://test:test@localhost:5432/test',
  DATABASE_URL_MIGRATIONS: 'postgresql://owner:test@localhost:5432/test',
};

/** What `pg_get_indexdef` answers once migration 0023 replaced the index. */
const LIVE_SELF_PLAN_INDEX_DEFINITION =
  'CREATE UNIQUE INDEX plans_one_self_per_user_uniq ON public.plans USING ' +
  "btree (user_id) WHERE ((plan_type = 'self'::plan_type) AND (deleted_at IS NULL))";

/** The definition from migration 0022, which also counts deleted plans. */
const OLD_SELF_PLAN_INDEX_DEFINITION =
  'CREATE UNIQUE INDEX plans_one_self_per_user_uniq ON public.plans USING ' +
  "btree (user_id) WHERE (plan_type = 'self'::plan_type)";

describe('DbService', () => {
  let service: DbService;
  /** `execute` on the connection that runs the migrations. */
  let executeOnMigrationsDb: jest.Mock;
  let logError: jest.SpyInstance;
  let logWarning: jest.SpyInstance;

  beforeEach(async () => {
    executeOnMigrationsDb = jest.fn();
    jest.mocked(drizzle).mockReturnValue({
      execute: executeOnMigrationsDb,
    } as unknown as ReturnType<typeof drizzle>);
    jest.mocked(migrate).mockResolvedValue(undefined);
    logError = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    logWarning = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DbService,
        {
          provide: ApiConfigService,
          useValue: {
            get: (key: keyof Config) => {
              return mockConfig[key];
            },
          },
        },
        {
          provide: ApiClsService,
          useValue: {
            get: jest.fn(),
            set: jest.fn(),
          },
        },
      ],
    }).compile();

    service = module.get<DbService>(DbService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('onModuleInit', () => {
    it('runs the migrations on the migrations connection', async () => {
      executeOnMigrationsDb.mockResolvedValue({
        rows: [{ indexDefinition: LIVE_SELF_PLAN_INDEX_DEFINITION }],
      });

      await service.onModuleInit();

      expect(drizzle).toHaveBeenLastCalledWith(
        mockConfig.DATABASE_URL_MIGRATIONS,
      );
      expect(migrate).toHaveBeenCalledWith(expect.anything(), {
        migrationsFolder: 'migrations',
      });
    });

    it('logs nothing when the one-self-plan index exists', async () => {
      executeOnMigrationsDb.mockResolvedValue({
        rows: [{ indexDefinition: LIVE_SELF_PLAN_INDEX_DEFINITION }],
      });

      await service.onModuleInit();

      expect(executeOnMigrationsDb).toHaveBeenCalledTimes(1);
      expect(logError).not.toHaveBeenCalled();
      expect(logWarning).not.toHaveBeenCalled();
    });

    it('logs an error, and still starts, when the index is missing', async () => {
      executeOnMigrationsDb.mockResolvedValue({
        rows: [{ indexDefinition: null }],
      });

      await expect(service.onModuleInit()).resolves.toBeUndefined();

      expect(logError).toHaveBeenCalledTimes(1);
      const [message] = logError.mock.calls[0] as [string];
      expect(message).toContain('plans_one_self_per_user_uniq is missing');
      expect(message).toContain('create the index by hand');
    });

    it('logs an error, and still starts, when the index still counts deleted plans', async () => {
      executeOnMigrationsDb.mockResolvedValue({
        rows: [{ indexDefinition: OLD_SELF_PLAN_INDEX_DEFINITION }],
      });

      await expect(service.onModuleInit()).resolves.toBeUndefined();

      expect(logError).toHaveBeenCalledTimes(1);
      const [message] = logError.mock.calls[0] as [string];
      expect(message).toContain('has its old definition');
      expect(message).toContain('migrations/0023_plan_delete.sql');
    });

    it('still starts when the index check itself fails', async () => {
      executeOnMigrationsDb.mockRejectedValue(new Error('connection lost'));

      await expect(service.onModuleInit()).resolves.toBeUndefined();

      expect(logError).not.toHaveBeenCalled();
      expect(logWarning).toHaveBeenCalledWith(
        expect.stringContaining('connection lost'),
      );
    });

    it('does not check the index when the migrations fail', async () => {
      jest.mocked(migrate).mockRejectedValue(new Error('lock timeout'));

      await expect(service.onModuleInit()).rejects.toThrow('lock timeout');

      expect(executeOnMigrationsDb).not.toHaveBeenCalled();
    });
  });
});
