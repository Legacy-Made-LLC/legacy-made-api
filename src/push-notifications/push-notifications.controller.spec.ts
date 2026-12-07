import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { ThrottlerModule } from '@nestjs/throttler';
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
    let currentUser: string;

    beforeEach(async () => {
      currentUser = 'user_a';
      const module = await Test.createTestingModule({
        imports: [
          ThrottlerModule.forRoot([
            { name: 'short', ttl: 1000, limit: 3 },
            { name: 'medium', ttl: 60000, limit: 20 },
          ]),
        ],
        controllers: [PushNotificationsController],
        providers: [
          {
            provide: ApiClsService,
            useValue: { get: () => currentUser },
          },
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

    const register = () =>
      request(app.getHttpServer())
        .post('/push-notifications/token')
        .send({ token: 'ExponentPushToken[abc]' });

    it('limits each user separately, not everyone behind one IP', async () => {
      // 3 per second per user
      for (let i = 0; i < 3; i++) {
        expect((await register()).status).toBe(201);
      }
      expect((await register()).status).toBe(429);

      // Same IP, different user: unaffected
      currentUser = 'user_b';
      expect((await register()).status).toBe(201);
    });
  });
});
