import pRetry from '@n8n/p-retry';
import { eq } from 'drizzle-orm';
import type { DbService } from '../db/db.service';
import { users } from '../schema';

/**
 * Wait for a user's row. A just-created user may not be synced yet, because
 * the Clerk webhook that inserts the row can lag the user's first request.
 *
 * - Retries for up to about 25 seconds.
 * - Each try is its own short query, so no database connection is held
 *   between tries. Call it before opening the transaction that needs the
 *   row, never inside one.
 *
 * @param db database service; reads as the current user (RLS)
 * @param userId Clerk user id
 * @returns the user's id and email
 * @throws when the row still doesn't exist after the last retry
 */
export function waitForUserRow(
  db: DbService,
  userId: string,
): Promise<{ id: string; email: string | null }> {
  const findUser = async () => {
    const [user] = await db.rls((tx) =>
      tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1),
    );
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
