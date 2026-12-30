import { createClerkClient } from '@clerk/express';
import { ApiConfigService } from 'src/config/api-config.service';

export const CLERK_CLIENT = Symbol('CLERK_CLIENT');

/**
 * Clerk client that verifies session tokens with Clerk's published key list.
 * - The SDK fetches the list with the secret key and caches it for 5 minutes.
 * - Don't pass `jwtKey`: it pins one key, so tokens fail once Clerk signs with
 *   a new one.
 */
export const createClerkClientFactory = (config: ApiConfigService) => {
  return createClerkClient({
    secretKey: config.get('CLERK_SECRET_KEY'),
    publishableKey: config.get('CLERK_PUBLIC_KEY'),
  });
};
