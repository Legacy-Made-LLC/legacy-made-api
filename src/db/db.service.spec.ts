import { EventEmitter } from 'node:events';
import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import type { Config } from 'src/config';
import { ApiConfigService } from '../config/api-config.service';
import { ApiClsService } from '../lib/api-cls.service';
import { DbService } from './db.service';

const mockConfig: Partial<Config> = {
  DATABASE_URL_APP: 'postgresql://test:test@localhost:5432/test',
};

/** What `pg_get_indexdef` answers once migration 0024 replaced the index. */
const LIVE_SELF_PLAN_INDEX_DEFINITION =
  'CREATE UNIQUE INDEX plans_one_self_per_user_uniq ON public.plans USING ' +
  "btree (user_id) WHERE ((plan_type = 'self'::plan_type) AND (deleted_at IS NULL))";

/** The definition from migration 0023, which also counts deleted plans. */
const OLD_SELF_PLAN_INDEX_DEFINITION =
  'CREATE UNIQUE INDEX plans_one_self_per_user_uniq ON public.plans USING ' +
  "btree (user_id) WHERE (plan_type = 'self'::plan_type)";

describe('DbService', () => {
  let service: DbService;

  beforeEach(async () => {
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
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('when a connection drops', () => {
    /** A connection that fails every query, as a dropped one does. */
    function droppedClient() {
      const client = new EventEmitter();
      return Object.assign(client, {
        query: jest.fn().mockRejectedValue(new Error('connection lost')),
        release: jest.fn(),
      });
    }

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
    });

    // An 'error' event without a listener throws.
    it('survives on an idle connection', () => {
      const pool = service.drizzle.$client;
      expect(() => pool.emit('error', new Error('lost'))).not.toThrow();
    });

    it('survives on a connection in use', () => {
      const client = droppedClient();
      service.drizzle.$client.emit('connect', client);
      expect(() => client.emit('error', new Error('lost'))).not.toThrow();
    });

    it('returns the connection when the transaction cannot start', async () => {
      const client = droppedClient();
      jest
        .spyOn(service.drizzle.$client, 'connect')
        .mockImplementation(() => Promise.resolve(client));

      await expect(service.bypassRls(jest.fn())).rejects.toThrow();
      expect(client.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('the one-self-plan index check at startup', () => {
    let execute: jest.SpyInstance;
    let logError: jest.SpyInstance;
    let logWarning: jest.SpyInstance;

    beforeEach(() => {
      execute = jest.spyOn(service.drizzle, 'execute');
      logError = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
      logWarning = jest.spyOn(Logger.prototype, 'warn').mockReturnValue();
    });

    /** Starts the service, then lets the check that it didn't wait for finish. */
    async function start(indexDefinition: string | null) {
      execute.mockResolvedValue({ rows: [{ indexDefinition }] });
      service.onModuleInit();
      await new Promise(setImmediate);
    }

    it('logs nothing when the index exists', async () => {
      await start(LIVE_SELF_PLAN_INDEX_DEFINITION);

      expect(execute).toHaveBeenCalledTimes(1);
      expect(logError).not.toHaveBeenCalled();
      expect(logWarning).not.toHaveBeenCalled();
    });

    it('logs an error when the index is missing', async () => {
      await start(null);

      expect(logError).toHaveBeenCalledTimes(1);
      const [message] = logError.mock.calls[0] as [string];
      expect(message).toContain('plans_one_self_per_user_uniq is missing');
      expect(message).toContain('create the index by hand');
    });

    it('logs an error when the index still counts deleted plans', async () => {
      await start(OLD_SELF_PLAN_INDEX_DEFINITION);

      expect(logError).toHaveBeenCalledTimes(1);
      const [message] = logError.mock.calls[0] as [string];
      expect(message).toContain('has its old definition');
      expect(message).toContain('migrations/0024_plan_delete.sql');
    });

    it('only warns when the check itself fails', async () => {
      execute.mockRejectedValue(new Error('connection lost'));

      service.onModuleInit();
      await new Promise(setImmediate);

      expect(logError).not.toHaveBeenCalled();
      expect(logWarning).toHaveBeenCalledWith(
        expect.stringContaining('connection lost'),
      );
    });

    it('does not hold up startup when the database never answers', () => {
      execute.mockReturnValue(new Promise(() => {}));

      // Nest waits for a promise returned here, so there must not be one.
      expect(service.onModuleInit()).toBeUndefined();
    });
  });
});
