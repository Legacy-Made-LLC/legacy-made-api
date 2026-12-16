import { RateLimitExceededError } from 'loops';
import type { DbService } from 'src/db/db.service';
import type { PlanSyncOutcome } from 'src/email/email.service';
import type { PlanState } from 'src/email/loops-plan';
import { backfillLoopsPlan, REQUEST_SPACING_MS } from './backfill-loops-plan';

const updatedAt = new Date('2026-03-01T10:00:00Z');

function makePlanState(userId: string, tier = 'free'): PlanState {
  return {
    userId,
    email: `${userId}@example.com`,
    tier,
    status: null,
    currentPeriodEnd: null,
    updatedAt,
  };
}

describe('backfillLoopsPlan', () => {
  const states = [
    makePlanState('user-1'),
    makePlanState('user-2', 'lifetime'),
    makePlanState('user-3'),
    makePlanState('user-4'),
    makePlanState('user-5'),
  ];
  /** What syncContactPlan returns for each user (its own spec covers how). */
  const outcomes: Record<string, PlanSyncOutcome> = {
    'user-1': 'updated',
    'user-2': 'updated',
    'user-3': 'noEmail',
    'user-4': 'noContact',
    'user-5': 'inSync',
  };
  let db: DbService;
  let syncContactPlan: jest.Mock;
  /** Fake-clock time of each sync, in ms. */
  let syncTimes: number[];

  /** Run the backfill to the end on the fake clock. */
  async function run(apply: boolean) {
    const result = backfillLoopsPlan(db, { syncContactPlan }, apply);
    await jest.runAllTimersAsync();
    return result;
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
    syncTimes = [];
    // readPlanStates ends in orderBy; the tx mock resolves it to the states.
    const tx = {
      select: () => tx,
      from: () => tx,
      innerJoin: () => tx,
      where: () => tx,
      orderBy: () => Promise.resolve(states),
    };
    db = {
      bypassRls: (fn: (t: unknown) => unknown) => fn(tx),
    } as unknown as DbService;
    syncContactPlan = jest.fn(async (state: PlanState) => {
      syncTimes.push(Date.now());
      return outcomes[state.userId];
    });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('passes apply through, with planChangedAt from updated_at, and counts each outcome', async () => {
    const summary = await run(false);

    expect(syncContactPlan).toHaveBeenCalledTimes(5);
    expect(syncContactPlan).toHaveBeenCalledWith(states[0], updatedAt, false);
    expect(summary).toEqual({
      users: 5,
      byTier: { free: 1, lifetime: 1 },
      noEmail: 1,
      noContact: 1,
      inSync: 1,
      failed: 0,
    });
  });

  it('spaces syncs at least REQUEST_SPACING_MS apart', async () => {
    await run(true);

    syncTimes.forEach((time, index) => {
      const previous = index === 0 ? 0 : syncTimes[index - 1];
      expect(time - previous).toBeGreaterThanOrEqual(REQUEST_SPACING_MS);
    });
  });

  it('retries a rate-limited sync after backoff, then counts a hard failure and goes on', async () => {
    syncContactPlan
      .mockImplementationOnce(async () => {
        syncTimes.push(Date.now());
        throw new RateLimitExceededError(10, 0);
      })
      .mockImplementationOnce(async () => {
        syncTimes.push(Date.now());
        return 'updated';
      })
      .mockRejectedValueOnce(new Error('Loops is down'));

    const summary = await run(true);

    // user-1: 429, then retried after the 1 s backoff; user-2: failed.
    expect(syncTimes[1] - syncTimes[0]).toBeGreaterThanOrEqual(1000);
    expect(summary.failed).toBe(1);
    expect(summary.byTier).toEqual({ free: 1 });
    expect(summary.inSync).toBe(1);
  });
});
