/**
 * Wiring check for rate limits: the real AuthModule (CLS middleware + global
 * AuthGuard) and the throttler configured exactly as in app.module.ts.
 * Only Clerk is faked: the `x-test-user` header stands in for a valid token.
 */
import { Global, INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { ApiConfigService } from '../config/api-config.service';
import { ApiClsService } from '../lib/api-cls.service';
import { CLERK_CLIENT } from '../lib/clerk/client';
import { PushNotificationsController } from '../push-notifications/push-notifications.controller';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { AuthModule } from './auth.module';
import { throttlerOptionsFactory } from './throttler-options';

@Global()
@Module({
  providers: [
    { provide: ApiConfigService, useValue: { get: () => undefined } },
  ],
  exports: [ApiConfigService],
})
class FakeConfigModule {}

/** Authenticates whoever sends `x-test-user`; everyone else is anonymous. */
const fakeClerk = {
  authenticateRequest: (req: Request) => {
    const userId = req.headers.get('x-test-user');
    return Promise.resolve({
      isAuthenticated: Boolean(userId),
      toAuth: () => ({ userId }),
    });
  },
};

describe('rate limit wiring (real AuthModule + throttler config)', () => {
  let app: INestApplication;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [
        FakeConfigModule,
        AuthModule,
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
    })
      .overrideProvider(CLERK_CLIENT)
      .useValue(fakeClerk)
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const register = (userId: string) =>
    request(app.getHttpServer())
      .post('/push-notifications/token')
      .set('x-test-user', userId)
      .send({ token: 'ExponentPushToken[abc]' });

  it('rejects unauthenticated requests before rate limiting', async () => {
    const res = await request(app.getHttpServer())
      .post('/push-notifications/token')
      .send({ token: 'ExponentPushToken[abc]' });
    expect(res.status).toBe(401);
  });

  it('gives each signed-in user their own limit', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await register('user_a')).status).toBe(201);
    }
    expect((await register('user_a')).status).toBe(429);
    expect((await register('user_b')).status).toBe(201);
  });
});
