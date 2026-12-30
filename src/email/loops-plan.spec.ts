import { Logger } from '@nestjs/common';
import type { DbService } from 'src/db/db.service';
import { PlanState, syncStoredPlans } from './loops-plan';

function makePlanState(userId: string): PlanState {
  return {
    userId,
    email: `${userId}@example.com`,
    tier: 'free',
    status: null,
    currentPeriodEnd: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

describe('syncStoredPlans', () => {
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('logs a failed plan read and never throws', async () => {
    const db = {
      bypassRls: jest.fn().mockRejectedValue(new Error('DB is down')),
    } as unknown as DbService;
    const syncContactPlan = jest.fn();

    await expect(
      syncStoredPlans(db, { syncContactPlan }, ['user-1']),
    ).resolves.toBeUndefined();
    expect(syncContactPlan).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps syncing the rest after one user's Loops error", async () => {
    const states = [makePlanState('user-1'), makePlanState('user-2')];
    const db = {
      bypassRls: jest.fn().mockResolvedValue(states),
    } as unknown as DbService;
    const syncContactPlan = jest
      .fn()
      .mockRejectedValueOnce(new Error('Loops is down'))
      .mockResolvedValueOnce('updated');

    await syncStoredPlans(db, { syncContactPlan }, ['user-1', 'user-2']);

    expect(syncContactPlan).toHaveBeenCalledWith(states[1], expect.any(Date));
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });
});
