/**
 * Rate limits in the real app: boots AppModule as production does, with only
 * external dependencies replaced (Clerk, the database, and the two services
 * behind the endpoints called). Catches wiring regressions such as AppModule
 * configuring the throttler without the per-user/per-client tracker.
 */
import type { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';

// Config is validated when AppModule is first loaded, so set placeholders
// for the required variables before requiring it.
const REQUIRED_ENV: Record<string, string> = {
  NODE_ENV: 'test',
  DATABASE_URL_APP: 'postgres://unused@localhost/unused',
  DATABASE_URL_MIGRATIONS: 'postgres://unused@localhost/unused',
  CLERK_PUBLIC_KEY: 'pk_test_unused',
  CLERK_SECRET_KEY: 'sk_test_unused',
  CLERK_JWT_KEY: 'unused',
  SIGNING_SECRET: 'unused',
  AWS_KMS_ASYMMETRIC_KEY_ARN: 'arn:aws:kms:us-east-1:000000000000:key/unused',
  AWS_ACCESS_KEY_ID_KMS: 'unused',
  AWS_SECRET_ACCESS_KEY_KMS: 'unused',
  RESEND_API_KEY: 're_unused',
  LOOPS_API_KEY: 'unused',
  INVITATION_TOKEN_SECRET: 'unused',
  REVENUECAT_WEBHOOK_AUTH_HEADER: 'unused',
  REVENUECAT_REST_API_KEY: 'unused',
  R2_ENDPOINT: 'https://unused.r2.cloudflarestorage.com',
  R2_ACCESS_KEY_ID: 'unused',
  R2_SECRET_ACCESS_KEY: 'unused',
  R2_BUCKET_NAME: 'unused',
};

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

describe('rate limits in the real AppModule', () => {
  let app: INestApplication;
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    Object.assign(process.env, REQUIRED_ENV);
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { AppModule } = require('../app.module') as { AppModule: Type };
    const { CLERK_CLIENT } = require('../lib/clerk/client') as {
      CLERK_CLIENT: symbol;
    };
    const { DbService } = require('../db/db.service') as { DbService: Type };
    const { PushNotificationsService } =
      require('../push-notifications/push-notifications.service') as {
        PushNotificationsService: Type;
      };
    const { AccessInvitationsService } =
      require('../access-invitations/access-invitations.service') as {
        AccessInvitationsService: Type;
      };
    /* eslint-enable @typescript-eslint/no-require-imports */

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(CLERK_CLIENT)
      .useValue(fakeClerk)
      .overrideProvider(DbService)
      .useValue({ onModuleInit: () => undefined })
      .overrideProvider(PushNotificationsService)
      .useValue({ registerToken: jest.fn().mockResolvedValue({}) })
      .overrideProvider(AccessInvitationsService)
      .useValue({ getInvitationDetails: jest.fn().mockResolvedValue({}) })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    process.env = savedEnv;
  });

  it('gives each signed-in user their own limit', async () => {
    const register = (userId: string) =>
      request(app.getHttpServer())
        .post('/push-notifications/token')
        .set('x-test-user', userId)
        .send({ token: 'ExponentPushToken[abc]' });

    for (let i = 0; i < 3; i++) {
      expect((await register('user_a')).status).toBe(201);
    }
    expect((await register('user_a')).status).toBe(429);
    expect((await register('user_b')).status).toBe(201);
  });

  it('limits anonymous callers by their client IP', async () => {
    const view = (realIp: string) =>
      request(app.getHttpServer())
        .get('/access-invitations/some-token')
        .set('X-Real-IP', realIp);

    for (let i = 0; i < 3; i++) {
      expect((await view('203.0.113.7')).status).toBe(200);
    }
    expect((await view('203.0.113.7')).status).toBe(429);
    expect((await view('198.51.100.9')).status).toBe(200);
  });
});
