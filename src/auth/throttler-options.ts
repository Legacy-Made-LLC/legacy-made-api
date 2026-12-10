import {
  applyDecorators,
  SetMetadata,
  type ExecutionContext,
} from '@nestjs/common';
import {
  Throttle,
  ThrottlerModule,
  type ThrottlerModuleOptions,
  type ThrottlerOptions,
} from '@nestjs/throttler';
import { ApiClsService } from '../lib/api-cls.service';
import { clientIp } from '../lib/client-ip';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Name of the hourly throttler. Unlike the other two, it counts only the
 * routes that opt in with `@HourlyThrottle`.
 */
export const HOURLY_THROTTLER = 'hourly';

/** Metadata key `@HourlyThrottle` sets on a route handler. */
const COUNTED_HOURLY = 'throttle:counted-hourly';

/**
 * Default throttlers. Endpoints opt in with `@UseGuards(ThrottlerGuard)` and
 * usually override the numbers with `@Throttle`.
 */
export const THROTTLERS: ThrottlerOptions[] = [
  { name: 'short', ttl: 1000, limit: 3 }, // 3 requests per second
  { name: 'medium', ttl: 60000, limit: 20 }, // 20 requests per minute
  {
    // Per hour, for routes marked with `@HourlyThrottle` only. Every other
    // route skips it, so it keeps no hour-long count for them. The limit
    // here is never used: the decorator always sets the route's own.
    name: HOURLY_THROTTLER,
    ttl: HOUR_MS,
    limit: 60,
    skipIf: (context: ExecutionContext) =>
      Reflect.getMetadata(COUNTED_HOURLY, context.getHandler()) !== true,
  },
];

/**
 * Bound a route to a number of requests per hour, per signed-in user (or per
 * client IP when signed out). Needs `@UseGuards(ThrottlerGuard)` on the route.
 *
 * - Routes given the same `group` share one count: a request to any of them
 *   counts against all of them.
 * - Over the limit, the routes of the group answer 429 for the next hour.
 * - Goes on a route handler. On a controller class it does nothing.
 *
 * @param group names the shared count, e.g. 'plan-delete-restore'
 * @param limit most requests per hour, across the group
 */
export function HourlyThrottle(group: string, limit: number): MethodDecorator {
  return applyDecorators(
    SetMetadata(COUNTED_HOURLY, true),
    Throttle({
      [HOURLY_THROTTLER]: {
        limit,
        ttl: HOUR_MS,
        // The default key is per route. This one leaves the route out, so
        // the group shares a count. It keeps the throttler's name, because
        // the storage holds one count per key.
        generateKey: (_context, tracker, throttlerName) =>
          `${throttlerName}:${group}:${tracker}`,
      },
    }),
  );
}

/**
 * Who a rate limit counts against.
 *
 * 1. The signed-in user (Clerk ID), when there is one.
 * 2. Otherwise the client IP (`clientIp`: Railway's edge-set `X-Real-IP`,
 *    else `req.ip`).
 *
 * Not `req.ip` alone: without `trust proxy` it is the address of Railway's
 * edge proxy, shared by many users, so limits would be shared too.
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
  return `ip:${clientIp(req as Parameters<typeof clientIp>[0]) ?? 'unknown'}`;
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

/**
 * The throttler module as the app configures it. Imported by AppModule and by
 * tests, so tests exercise the real configuration.
 */
export const ThrottlerConfigModule = ThrottlerModule.forRootAsync({
  inject: [ApiClsService],
  useFactory: throttlerOptionsFactory,
});
