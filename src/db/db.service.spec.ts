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
});
