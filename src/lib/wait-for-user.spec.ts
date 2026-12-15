import type { DbService } from '../db/db.service';
import { waitForUserRow } from './wait-for-user';

/**
 * A database whose user lookup answers in order: each entry is the rows one
 * try finds. Every `rls` call stands for one short transaction.
 */
function dbAnswering(lookups: unknown[][]) {
  const rls = jest.fn();
  for (const rows of lookups) {
    rls.mockImplementationOnce((work: (tx: unknown) => unknown) =>
      work({
        select: () => ({
          from: () => ({ where: () => ({ limit: () => rows }) }),
        }),
      }),
    );
  }
  return { db: { rls } as unknown as DbService, rls };
}

describe('waitForUserRow', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('returns the row at once when it exists', async () => {
    const user = { id: 'user-1', email: 'sam@example.com' };
    const { db, rls } = dbAnswering([[user]]);

    await expect(waitForUserRow(db, 'user-1')).resolves.toEqual(user);
    expect(rls).toHaveBeenCalledTimes(1);
  });

  it('tries again in a new short transaction until the row appears', async () => {
    const user = { id: 'user-1', email: null };
    const { db, rls } = dbAnswering([[], [], [user]]);

    const waiting = waitForUserRow(db, 'user-1');
    await jest.runAllTimersAsync();

    await expect(waiting).resolves.toEqual(user);
    // One transaction per try: none stays open between tries.
    expect(rls).toHaveBeenCalledTimes(3);
  });

  it('gives up after the last retry', async () => {
    const { db, rls } = dbAnswering([[], [], [], [], [], []]);

    const waiting = waitForUserRow(db, 'user-1').catch((error: Error) => error);
    await jest.runAllTimersAsync();

    expect(await waiting).toMatchObject({ message: 'User not found' });
    // The first try plus five retries.
    expect(rls).toHaveBeenCalledTimes(6);
  });
});
