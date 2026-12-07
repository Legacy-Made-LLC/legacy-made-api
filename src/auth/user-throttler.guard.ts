import { Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  ThrottlerGuard,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import { ApiClsService } from '../lib/api-cls.service';

/**
 * Rate-limits per signed-in user instead of per IP address.
 *
 * The API runs behind Railway's proxy without `trust proxy`, so `req.ip` is
 * the proxy's address and an IP-keyed limit would be shared by every user.
 * Uses the Clerk user ID that `AuthGuard` puts in CLS (it runs first, as a
 * global guard); falls back to the IP for unauthenticated requests.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  constructor(
    @InjectThrottlerOptions() options: ThrottlerModuleOptions,
    @InjectThrottlerStorage() storageService: ThrottlerStorage,
    reflector: Reflector,
    private readonly cls: ApiClsService,
  ) {
    super(options, storageService, reflector);
  }

  protected getTracker(req: Record<string, unknown>): Promise<string> {
    const userId = this.cls.get('userId');
    return Promise.resolve(userId ? `user:${userId}` : `ip:${String(req.ip)}`);
  }
}
