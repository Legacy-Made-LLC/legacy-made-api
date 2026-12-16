import { RateLimitExceededError } from 'loops';
import type { DbService } from 'src/db/db.service';
import type { EmailService } from 'src/email/email.service';
import type { PlanState } from 'src/email/loops-plan';
import { backfillLoopsPlan } from './backfill-loops-plan';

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
  ];
  let db: DbService;
  let email: { hasLoopsContact: jest.Mock; updatePlanProperties: jest.Mock };

  beforeEach(() => {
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
      hasLoopsContact: jest.fn(
        async (address: string) => address !== 'not-in-loops@example.com',
      ),
      updatePlanProperties: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('dry run counts the contacts it would update and writes nothing', async () => {
    const summary = await backfillLoopsPlan(
      db,
      email as unknown as EmailService,
      false,
    );

    expect(email.updatePlanProperties).not.toHaveBeenCalled();
    expect(summary).toEqual({
      users: 4,
      byTier: { free: 1, lifetime: 1 },
      noEmail: 1,
      noContact: 1,
      failed: 0,
    });
  });

  it('--apply updates only existing contacts, with planChangedAt from updated_at', async () => {
    await backfillLoopsPlan(db, email as unknown as EmailService, true);

    expect(email.updatePlanProperties).toHaveBeenCalledTimes(2);
    expect(email.updatePlanProperties).toHaveBeenCalledWith('two@example.com', {
      planTier: 'lifetime',
      subscriptionActive: true,
      planChangedAt: updatedAt,
    });
    expect(email.updatePlanProperties).not.toHaveBeenCalledWith(
      'not-in-loops@example.com',
      expect.anything(),
    );
  });

  it('retries a rate-limited request, then counts a hard failure and goes on', async () => {
    email.hasLoopsContact
      .mockRejectedValueOnce(new RateLimitExceededError(10, 0))
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('Loops is down'));

    const summary = await backfillLoopsPlan(
      db,
      email as unknown as EmailService,
      true,
    );

    // user-1: 429 then retried; user-2: failed; user-4: no contact.
    expect(summary.failed).toBe(1);
    expect(summary.byTier).toEqual({ free: 1 });
    expect(email.updatePlanProperties).toHaveBeenCalledWith(
      'one@example.com',
      expect.objectContaining({ planTier: 'free' }),
    );
  });
});
