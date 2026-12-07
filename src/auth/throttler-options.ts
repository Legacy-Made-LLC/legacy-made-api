import type {
  ThrottlerModuleOptions,
  ThrottlerOptions,
} from '@nestjs/throttler';
import { ApiClsService } from '../lib/api-cls.service';

/**
 * Default throttlers. Endpoints opt in with `@UseGuards(ThrottlerGuard)` and
 * usually override the numbers with `@Throttle`.
 */
export const THROTTLERS: ThrottlerOptions[] = [
  { name: 'short', ttl: 1000, limit: 3 }, // 3 requests per second
  { name: 'medium', ttl: 60000, limit: 20 }, // 20 requests per minute
];

/**
 * Who a rate limit counts against.
 *
 * 1. The signed-in user (Clerk ID), when there is one.
 * 2. Otherwise the client IP from `X-Real-IP`, which Railway's public edge
 *    sets on every request (overwriting any client-sent copy).
 * 3. Otherwise `req.ip`.
 *
 * Not `req.ip` first: without `trust proxy` it is the address of Railway's
 * edge proxy, shared by many users, so limits would be shared too. Railway
 * advises reading `X-Real-IP` rather than picking from `X-Forwarded-For`.
 *
 * @param req the Express request.
 * @param userId the signed-in user's Clerk ID, if any.
 * @returns a key such as `user:user_abc` or `ip:203.0.113.7`.
 */
export function throttleTracker(
  req: Record<string, unknown>,
  userId: string | undefined,
): string {
  if (userId) return `user:${userId}`;

  const headers = (req.headers ?? {}) as Record<
    string,
    string | string[] | undefined
  >;
  const realIp = headers['x-real-ip'];
  const clientIp = Array.isArray(realIp) ? realIp[0] : realIp;
  if (clientIp) return `ip:${clientIp}`;

  return `ip:${String(req.ip)}`;
}

/**
 * Throttler module options: the default throttlers plus `throttleTracker`.
 * `AuthGuard` runs first (global guard), so the user ID is already in CLS.
 *
 * @param cls request-scoped store holding the signed-in user's ID.
 */
export function throttlerOptionsFactory(
  cls: ApiClsService,
): ThrottlerModuleOptions {
  return {
    throttlers: THROTTLERS,
    getTracker: (req) => throttleTracker(req, cls.get('userId')),
  };
}
