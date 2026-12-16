import { RateLimitExceededError } from 'loops';
import type { DbService } from 'src/db/db.service';
import type { EmailService } from 'src/email/email.service';
import type { PlanState } from 'src/email/loops-plan';
import { backfillLoopsPlan, REQUEST_SPACING_MS } from './backfill-loops-plan';

const updatedAt = new Date('2026-03-01T10:00:00Z');

function makePlanState(overrides: Partial<PlanState>): PlanState {
  return {
    userId: 'user-1',
    email: 'one@example.com',
    tier: 'free',
    status: null,
    currentPeriodEnd: null,
    updatedAt,
    ...overrides,
  };
}

describe('backfillLoopsPlan', () => {
  const states = [
    makePlanState({}),
    makePlanState({
      userId: 'user-2',
      email: 'two@example.com',
      tier: 'lifetime',
    }),
    makePlanState({ userId: 'user-3', email: null }),
    makePlanState({ userId: 'user-4', email: 'not-in-loops@example.com' }),
    makePlanState({ userId: 'user-5', email: 'synced@example.com' }),
    makePlanState({
      userId: 'user-6',
      email: 'stale@example.com',
      tier: 'lifetime',
    }),
    makePlanState({ userId: 'user-7', email: 'no-date@example.com' }),
    makePlanState({
      userId: 'user-8',
      email: 'inactive@example.com',
      tier: 'individual',
      status: 'active',
      currentPeriodEnd: new Date('2027-12-01T00:00:00Z'),
    }),
  ];
  const changedAt = '2026-12-01T00:00:00.000Z';
  const freeContact = { planTier: 'free', subscriptionActive: false };
  /** Loops contacts by email; not-in-loops has none. */
  const contacts: Record<string, Record<string, unknown>> = {
    'one@example.com': { id: 'c' },
    'two@example.com': { id: 'c' },
    // Matches its free plan: skipped.
    'synced@example.com': { id: 'c', ...freeContact, planChangedAt: changedAt },
    // Missed a change from individual to lifetime (still active).
    'stale@example.com': {
      id: 'c',
      planTier: 'individual',
      subscriptionActive: true,
      planChangedAt: changedAt,
    },
    // Got the plan from a profile update, but never planChangedAt.
    'no-date@example.com': { id: 'c', ...freeContact },
    // Right tier, but missed that the plan is active.
    'inactive@example.com': {
      id: 'c',
      planTier: 'individual',
      subscriptionActive: false,
      planChangedAt: changedAt,
    },
  };
  let db: DbService;
  let email: { findLoopsContact: jest.Mock; updatePlanProperties: jest.Mock };
  /** Fake-clock time of each Loops request, in ms. */
  let requestTimes: number[];

  /** Run the backfill to the end on the fake clock. */
  async function run(apply: boolean) {
    const result = backfillLoopsPlan(
      db,
      email as unknown as EmailService,
      apply,
    );
    await jest.runAllTimersAsync();
    return result;
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
    requestTimes = [];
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
    email = {
      findLoopsContact: jest.fn(async (address: string) => {
        requestTimes.push(Date.now());
        return contacts[address];
      }),
      updatePlanProperties: jest.fn(async () => {
        requestTimes.push(Date.now());
      }),
    };
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('dry run counts the contacts it would update and writes nothing', async () => {
    const summary = await run(false);

    expect(email.updatePlanProperties).not.toHaveBeenCalled();
    expect(summary).toEqual({
      users: 8,
      byTier: { free: 2, lifetime: 2, individual: 1 },
      noEmail: 1,
      noContact: 1,
      alreadySynced: 1,
      failed: 0,
    });
  });

  it('--apply updates only contacts without the plan, with planChangedAt from updated_at', async () => {
    await run(true);

    expect(email.updatePlanProperties).toHaveBeenCalledTimes(5);
    for (const repaired of ['no-date@example.com', 'inactive@example.com']) {
      expect(email.updatePlanProperties).toHaveBeenCalledWith(
        repaired,
        expect.objectContaining({ planChangedAt: updatedAt }),
      );
    }
    expect(email.updatePlanProperties).toHaveBeenCalledWith(
      'stale@example.com',
      {
        planTier: 'lifetime',
        subscriptionActive: true,
        planChangedAt: updatedAt,
      },
    );
    expect(email.updatePlanProperties).toHaveBeenCalledWith('two@example.com', {
      planTier: 'lifetime',
      subscriptionActive: true,
      planChangedAt: updatedAt,
    });
    for (const skipped of ['not-in-loops@example.com', 'synced@example.com']) {
      expect(email.updatePlanProperties).not.toHaveBeenCalledWith(
        skipped,
        expect.anything(),
      );
    }
  });

  it('spaces Loops requests at least REQUEST_SPACING_MS apart', async () => {
    await run(true);

    // 7 lookups + 5 updates.
    expect(requestTimes).toHaveLength(12);
    requestTimes.forEach((time, index) => {
      const previous = index === 0 ? 0 : requestTimes[index - 1];
      expect(time - previous).toBeGreaterThanOrEqual(REQUEST_SPACING_MS);
    });
  });

  it('retries a rate-limited request, then counts a hard failure and goes on', async () => {
    email.findLoopsContact
      .mockImplementationOnce(async () => {
        requestTimes.push(Date.now());
        throw new RateLimitExceededError(10, 0);
      })
      .mockImplementationOnce(async () => {
        requestTimes.push(Date.now());
        return contacts['one@example.com'];
      })
      .mockRejectedValueOnce(new Error('Loops is down'));

    const summary = await run(true);

    // The retry waits out the 1 s backoff after the 429.
    expect(requestTimes[1] - requestTimes[0]).toBeGreaterThanOrEqual(1000);
    // user-1: 429 then retried; user-2: failed; user-4: no contact;
    // user-5: already synced; user-6 to user-8: repaired.
    expect(summary.failed).toBe(1);
    expect(summary.alreadySynced).toBe(1);
    expect(summary.byTier).toEqual({ free: 2, lifetime: 1, individual: 1 });
    expect(email.updatePlanProperties).toHaveBeenCalledWith(
      'one@example.com',
      expect.objectContaining({ planTier: 'free' }),
    );
  });
});
