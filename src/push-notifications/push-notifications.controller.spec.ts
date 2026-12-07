import { Global, INestApplication, Module } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { ThrottlerModule } from '@nestjs/throttler';
import { throttlerOptionsFactory } from '../auth/throttler-options';
import { ApiClsService } from '../lib/api-cls.service';
import { PushNotificationsController } from './push-notifications.controller';
import { PushNotificationsService } from './push-notifications.service';

describe('PushNotificationsController', () => {
  let controller: PushNotificationsController;

  const mockPushNotificationsService = {
    registerToken: jest.fn(),
    removeToken: jest.fn(),
    sendToUser: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { name: 'short', ttl: 1000, limit: 3 },
          { name: 'medium', ttl: 60000, limit: 20 },
        ]),
      ],
      controllers: [PushNotificationsController],
      providers: [
        { provide: ApiClsService, useValue: { get: jest.fn() } },
        {
          provide: PushNotificationsService,
          useValue: mockPushNotificationsService,
        },
      ],
    }).compile();

    controller = module.get<PushNotificationsController>(
      PushNotificationsController,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('POST /push-notifications/token rate limit', () => {
    let app: INestApplication;
    let currentUser: string | undefined;

    // The throttler is built the way app.module.ts builds it: the real
    // options factory, with ApiClsService from a global module.
    @Global()
    @Module({
      providers: [
        { provide: ApiClsService, useValue: { get: () => currentUser } },
      ],
      exports: [ApiClsService],
    })
    class TestClsModule {}

    beforeEach(async () => {
      currentUser = 'user_a';
      const module = await Test.createTestingModule({
        imports: [
          TestClsModule,
          ThrottlerModule.forRootAsync({
            inject: [ApiClsService],
            useFactory: throttlerOptionsFactory,
          }),
        ],
        controllers: [PushNotificationsController],
        providers: [
          {
            provide: PushNotificationsService,
            useValue: { registerToken: jest.fn().mockResolvedValue({}) },
          },
        ],
      }).compile();
      app = module.createNestApplication();
      await app.init();
    });

    afterEach(async () => {
      await app.close();
    });

    const register = (realIp?: string) => {
      const req = request(app.getHttpServer()).post(
        '/push-notifications/token',
      );
      if (realIp) req.set('X-Real-IP', realIp);
      return req.send({ token: 'ExponentPushToken[abc]' });
    };

    it('limits each user separately, not everyone behind one proxy IP', async () => {
      // 3 per second per user; every request arrives from the same socket IP
      for (let i = 0; i < 3; i++) {
        expect((await register()).status).toBe(201);
      }
      expect((await register()).status).toBe(429);

      currentUser = 'user_b';
      expect((await register()).status).toBe(201);
    });

    it('limits unauthenticated callers by their X-Real-IP', async () => {
      currentUser = undefined;
      for (let i = 0; i < 3; i++) {
        expect((await register('203.0.113.7')).status).toBe(201);
      }
      expect((await register('203.0.113.7')).status).toBe(429);
      expect((await register('198.51.100.9')).status).toBe(201);
    });
  });
});
