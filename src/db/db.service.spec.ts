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

  it('survives a dropped idle connection', () => {
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);

    // An 'error' event without a listener throws.
    expect(() =>
      service.drizzle.$client.emit('error', new Error('connection lost')),
    ).not.toThrow();
  });
});
