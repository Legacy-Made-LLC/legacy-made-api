import pRetry from '@n8n/p-retry';
import { eq } from 'drizzle-orm';
import type { DrizzleTransaction } from '../db/db.service';
import { users } from '../schema';

/**
 * Wait for a user's row. A just-created user may not be synced yet, because
 * the Clerk webhook that inserts the row can lag the user's first request.
 *
 * Retries for up to about 30 seconds. Call it before taking any lock, so the
 * wait doesn't hold up the user's other requests.
 *
 * @param tx transaction that can read the user's row
 * @param userId Clerk user id
 * @returns the user's id and email
 * @throws when the row still doesn't exist after the last retry
 */
export function waitForUserRow(
  tx: DrizzleTransaction,
  userId: string,
): Promise<{ id: string; email: string | null }> {
  const findUser = async () => {
    const [user] = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) {
      throw new Error('User not found');
    }
    return user;
  };

  return pRetry(findUser, {
    retries: 5,
    factor: 2,
    minTimeout: 1000,
    maxTimeout: 10000,
  });
}
