import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { HealthIndicatorService } from '@nestjs/terminus';
import { DbHealthIndicator } from './db.health';
import { DbService } from 'src/db/db.service';

describe('DbHealthIndicator', () => {
  let provider: DbHealthIndicator;

  const mockDbService = {
    drizzle: {
      select: jest.fn().mockReturnThis(),
      from: jest.fn().mockReturnThis(),
      limit: jest.fn().mockResolvedValue([]),
    },
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DbHealthIndicator,
        HealthIndicatorService,
        {
          provide: DbService,
          useValue: mockDbService,
        },
      ],
    }).compile();

    provider = module.get<DbHealthIndicator>(DbHealthIndicator);
  });

  it('should be defined', () => {
    expect(provider).toBeDefined();
  });

  it('keeps the database error out of the public response', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockReturnValue(undefined);
    mockDbService.drizzle.limit.mockRejectedValueOnce(
      new Error('Failed query: select ...'),
    );

    await expect(provider.isHealthy('db')).resolves.toEqual({
      db: { status: 'down', message: 'Database unavailable' },
    });
  });
});
