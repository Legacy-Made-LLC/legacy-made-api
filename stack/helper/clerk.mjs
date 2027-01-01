/**
 * The few Clerk Backend API calls the stack needs. Only ever sees development
 * instances, and in those only test users: `+clerk_test` addresses, which get no
 * email and always sign in with the code 424242.
 */

export const TEST_CODE = '424242';
export const DEFAULT_TEST_EMAIL = 'stack-agent+clerk_test@example.com';
/** Kept for `check`, so that what people do as the default user can't fail it. */
export const CHECK_EMAIL = 'stack-check+clerk_test@example.com';

/** A problem the caller can fix by changing the command or the settings. */
export class UsageError extends Error {}

/** Refuses anything but a development key, which can't reach real customers. */
export function requireDevKey(secretKey) {
  if (!secretKey?.startsWith('sk_test_')) {
    throw new UsageError(
      'CLERK_SECRET_KEY must be a development key (sk_test_…)',
    );
  }
}

/** Requires both Clerk keys in the environment, from the development instance. */
export function requireClerkKeys() {
  const { CLERK_PUBLIC_KEY, CLERK_SECRET_KEY } = process.env;
  if (!(CLERK_PUBLIC_KEY && CLERK_SECRET_KEY)) {
    throw new UsageError(
      'Set CLERK_PUBLIC_KEY and CLERK_SECRET_KEY in stack/.env (copy stack/.env.example) or the environment',
    );
  }
  requireDevKey(CLERK_SECRET_KEY);
}

async function clerk(path, body) {
  const secretKey = process.env.CLERK_SECRET_KEY;
  requireDevKey(secretKey);
  const response = await fetch(`https://api.clerk.com/v1${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(
      `Clerk ${path.split('?')[0]} failed: ${response.status} ${await response.text()}`,
    );
  }
  return response.json();
}

const isTestEmail = (email) =>
  Boolean(email?.toLowerCase().includes('+clerk_test@'));

const primaryEmail = (user) =>
  user.email_addresses.find(({ id }) => id === user.primary_email_address_id)
    ?.email_address;

/** Every test user. The instance also holds real people's accounts; skip those. */
export async function listTestUsers() {
  // 500 is the most a page can hold; a development instance is capped at 100.
  const users = await clerk('/users?email_address_query=clerk_test&limit=500');
  return users.filter((user) => isTestEmail(primaryEmail(user)));
}

const findTestUser = async (email) =>
  (await listTestUsers()).find(
    (user) => primaryEmail(user).toLowerCase() === email.toLowerCase(),
  );

/** @param email - must be a `+clerk_test` address */
export async function getOrCreateTestUser(email) {
  if (!isTestEmail(email)) {
    throw new UsageError(`${email} is not a +clerk_test address`);
  }
  const existing = await findTestUser(email);
  if (existing) return existing;
  try {
    return await clerk('/users', {
      email_address: [email],
      first_name: 'Sarah',
      last_name: 'Thompson',
      skip_password_requirement: true,
    });
  } catch (error) {
    // Another stack may have created the same user a moment ago.
    const created = await findTestUser(email);
    if (created) return created;
    throw error;
  }
}

/** @returns a session token for API calls, valid for `seconds` */
export async function createToken(userId, seconds) {
  const [active] = await clerk(
    `/sessions?user_id=${userId}&status=active&limit=1`,
  );
  const session = active ?? (await clerk('/sessions', { user_id: userId }));
  const { jwt } = await clerk(`/sessions/${session.id}/tokens`, {
    expires_in_seconds: seconds,
  });
  return jwt;
}
