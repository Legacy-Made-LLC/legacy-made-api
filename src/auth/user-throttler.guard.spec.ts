import { Reflector } from '@nestjs/core';
import type { ThrottlerStorage } from '@nestjs/throttler';
import { ApiClsService } from '../lib/api-cls.service';
import { UserThrottlerGuard } from './user-throttler.guard';

describe('UserThrottlerGuard', () => {
  const makeGuard = (userId?: string) =>
    new UserThrottlerGuard([], {} as ThrottlerStorage, new Reflector(), {
      get: () => userId,
    } as unknown as ApiClsService);

  // getTracker is protected; reach it through an index for the test
  const tracker = (guard: UserThrottlerGuard, req: Record<string, unknown>) =>
    (
      guard as unknown as {
        getTracker: (r: Record<string, unknown>) => Promise<string>;
      }
    ).getTracker(req);

  it('tracks by the signed-in user, not the shared proxy IP', async () => {
    await expect(
      tracker(makeGuard('user_1'), { ip: '10.0.0.1' }),
    ).resolves.toBe('user:user_1');
  });

  it('falls back to the IP without a user', async () => {
    await expect(tracker(makeGuard(), { ip: '10.0.0.1' })).resolves.toBe(
      'ip:10.0.0.1',
    );
  });
});
