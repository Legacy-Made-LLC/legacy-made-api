/**
 * Rate limits in the real app: boots AppModule as production does, with only
 * external dependencies replaced (Clerk, the database, and the services
 * behind the endpoints called). Catches wiring regressions such as AppModule
 * configuring the throttler without the per-user/per-client tracker.
 *
 * Also the plan routes over HTTP, where route order, status codes and error
 * bodies are decided.
 */
import type { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { MAX_PLANS_PER_ACCOUNT } from '../entitlements/entitlements.config';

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

/** Stands in for PlansService. Each test sets what the calls answer. */
const fakePlans = {
  findAll: jest.fn(),
  findDeleted: jest.fn(),
  getOrCreate: jest.fn(),
  update: jest.fn(),
  remove: jest.fn(),
  restore: jest.fn(),
};

const PLAN_ID = '0b9f2f52-6b0a-4c57-9d0e-3f1f5a8f7c11';

/** Deletes and restores one user may make in an hour, counted together. */
const HOURLY_LIMIT = 2 * MAX_PLANS_PER_ACCOUNT;

describe('rate limits in the real AppModule', () => {
  let app: INestApplication;
  let AppUpdateRequired: new () => Error;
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
    const { PlansService } = require('../plans/plans.service') as {
      PlansService: Type;
    };
    ({ AppUpdateRequiredException: AppUpdateRequired } =
      require('../plans/app-update-required.exception') as {
        AppUpdateRequiredException: new () => Error;
      });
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
      .overrideProvider(PlansService)
      .useValue(fakePlans)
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

  it('keeps no hourly count for a route that did not ask for one', async () => {
    const response = await request(app.getHttpServer())
      .post('/push-notifications/token')
      .set('x-test-user', 'user_no_hourly')
      .send({ token: 'ExponentPushToken[abc]' });

    expect(response.status).toBe(201);
    expect(response.headers).toHaveProperty('x-ratelimit-limit-short');
    expect(response.headers).not.toHaveProperty('x-ratelimit-limit-hourly');
  });

  describe('the plan routes', () => {
    const deletedPlan = { id: PLAN_ID, deletedAt: '2026-12-01T10:00:00.000Z' };
    const livePlan = { id: PLAN_ID, deletedAt: null };

    const deletePlan = (userId: string) =>
      request(app.getHttpServer())
        .delete(`/plans/${PLAN_ID}`)
        .set('x-test-user', userId);
    const restorePlan = (userId: string) =>
      request(app.getHttpServer())
        .post(`/plans/${PLAN_ID}/restore`)
        .set('x-test-user', userId);

    beforeEach(() => {
      Object.values(fakePlans).forEach((call) => call.mockReset());
      fakePlans.remove.mockResolvedValue(deletedPlan);
      fakePlans.restore.mockResolvedValue(livePlan);
    });

    it("reaches the list of deleted plans, not a plan with the id 'deleted'", async () => {
      fakePlans.findDeleted.mockResolvedValue([deletedPlan]);

      const response = await request(app.getHttpServer())
        .get('/plans/deleted')
        .set('x-test-user', 'user_list');

      expect(response.status).toBe(200);
      expect(response.body).toEqual([deletedPlan]);
      expect(fakePlans.findDeleted).toHaveBeenCalledTimes(1);
    });

    it('answers 200, not 201, for a restore', async () => {
      const response = await restorePlan('user_restore');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(livePlan);
      expect(fakePlans.restore).toHaveBeenCalledWith(PLAN_ID);
    });

    it('answers 426 with the code and message the app reads', async () => {
      fakePlans.getOrCreate.mockRejectedValue(new AppUpdateRequired());

      const response = await request(app.getHttpServer())
        .get('/plans/me')
        .set('x-test-user', 'user_old_app');

      expect(response.status).toBe(426);
      expect(response.body).toEqual({
        message: 'Please update Legacy Made to keep using your plans.',
        code: 'app_update_required',
      });
    });

    it('lets one user delete every plan they can own in a burst, then answers 429 to that user only', async () => {
      for (let pass = 0; pass < MAX_PLANS_PER_ACCOUNT; pass++) {
        expect((await deletePlan('user_burst')).status).toBe(200);
      }

      const refused = await deletePlan('user_burst');
      expect(refused.status).toBe(429);
      expect(refused.headers).toHaveProperty('retry-after-short');
      // The refused call never reached the service.
      expect(fakePlans.remove).toHaveBeenCalledTimes(MAX_PLANS_PER_ACCOUNT);

      expect((await deletePlan('user_other')).status).toBe(200);
    });

    it('counts delete and restore together for the hour', async () => {
      const first = await deletePlan('user_shared');
      const second = await restorePlan('user_shared');
      const otherUser = await restorePlan('user_shared_other');

      const hourlyLimit = String(HOURLY_LIMIT);
      expect(first.headers['x-ratelimit-limit-hourly']).toBe(hourlyLimit);
      expect(second.headers['x-ratelimit-limit-hourly']).toBe(hourlyLimit);
      expect(first.headers['x-ratelimit-remaining-hourly']).toBe(
        String(HOURLY_LIMIT - 1),
      );
      // The restore used the same count as the delete before it.
      expect(second.headers['x-ratelimit-remaining-hourly']).toBe(
        String(HOURLY_LIMIT - 2),
      );
      expect(otherUser.headers['x-ratelimit-remaining-hourly']).toBe(
        String(HOURLY_LIMIT - 1),
      );
    });

    it('lets every plan be deleted and restored in one hour, then answers 429 for the rest of it', async () => {
      // The throttler counts with timers. Fake ones, set before the first
      // call, let the test move past the burst limit's 10 seconds.
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
        now: Date.now(),
      });
      try {
        // Deleting every plan, then restoring every plan: all let through.
        for (let pass = 0; pass < MAX_PLANS_PER_ACCOUNT; pass++) {
          expect((await deletePlan('user_loop')).status).toBe(200);
        }
        for (let pass = 0; pass < MAX_PLANS_PER_ACCOUNT; pass++) {
          expect((await restorePlan('user_loop')).status).toBe(200);
        }

        // A minute on, the burst limit has let go, so only the hourly limit
        // can refuse the next call.
        jest.advanceTimersByTime(60 * 1000);
        const refused = await deletePlan('user_loop');
        expect(refused.status).toBe(429);
        expect(refused.headers).toHaveProperty('retry-after-hourly');
        expect(refused.headers).not.toHaveProperty('retry-after-short');
        expect((await restorePlan('user_loop')).status).toBe(429);

        // Another user is not affected.
        expect((await deletePlan('user_loop_other')).status).toBe(200);

        // Still refused most of an hour later.
        jest.advanceTimersByTime(50 * 60 * 1000);
        expect((await restorePlan('user_loop')).status).toBe(429);
        expect(fakePlans.remove).toHaveBeenCalledTimes(
          MAX_PLANS_PER_ACCOUNT + 1,
        );
        expect(fakePlans.restore).toHaveBeenCalledTimes(MAX_PLANS_PER_ACCOUNT);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
