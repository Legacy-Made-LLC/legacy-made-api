import { type ClerkClient } from '@clerk/express';
import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import * as Sentry from '@sentry/nestjs';
import type { Request as ExpressRequest } from 'express';
import * as jwt from 'jsonwebtoken';
import { ApiClsService } from 'src/lib/api-cls.service';
import { CLERK_CLIENT } from 'src/lib/clerk/client';

export const IS_PUBLIC_KEY = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const BYPASS_JWT_AUTH = 'bypassJwtAuth';
export const BypassJwtAuth = () => SetMetadata(BYPASS_JWT_AUTH, true);

/**
 * Browser origins whose session tokens the API accepts, matched against the
 * token's `azp` (authorized party) claim.
 * - Tokens with no `azp` are always accepted. The native app's tokens have
 *   none, but so do some browser tokens (Clerk omits `azp` on top-level
 *   navigations), so this list alone does not keep browsers out.
 * - Empty because there is no browser client yet; add its origin when one
 *   ships (e.g. a web dashboard).
 * - Checked here, not via Clerk's `authorizedParties` option: since
 *   @clerk/backend 3.x that option also rejects tokens with no `azp`, which
 *   would lock out the native app.
 */
export const AUTHORIZED_BROWSER_ORIGINS: readonly string[] = [];

/**
 * Reasons Clerk gives when it could not load its key list, so the token was
 * never checked. `unexpected-error` is what a network failure becomes, but a
 * junk token header can cause it too; see hasPlainHeader.
 */
const KEY_LIST_FAILURE_REASONS: readonly (string | null)[] = [
  'jwk-remote-failed-to-load',
  'secret-key-invalid',
  'unexpected-error',
];

@Injectable()
export class AuthGuard implements CanActivate {
  private readonly logger = new Logger(AuthGuard.name);

  constructor(
    @Inject(CLERK_CLIENT) private readonly clerkClient: ClerkClient,
    private readonly reflector: Reflector,
    private readonly cls: ApiClsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const bypassJwtAuth = this.reflector.getAllAndOverride<boolean>(
      BYPASS_JWT_AUTH,
      [context.getHandler(), context.getClass()],
    );

    if (bypassJwtAuth) {
      return true;
    }

    const request = context.switchToHttp().getRequest<ExpressRequest>();

    // authenticateRequest takes a Web API Request, not an Express request.
    const webApiRequest = createWebApiRequest(request);

    const { isAuthenticated, reason, toAuth } =
      await this.clerkClient.authenticateRequest(webApiRequest);

    if (
      !isAuthenticated &&
      KEY_LIST_FAILURE_REASONS.includes(reason) &&
      hasPlainHeader(request)
    ) {
      this.logger.error(`Could not load Clerk's key list: ${reason}`);
      // 503, not 401: the user may well be signed in, and the app retries a 503.
      if (!isPublic) throw new ServiceUnavailableException();
    }

    // A pending session (one with an open session task, such as choosing an
    // organization) is authenticated, but toAuth() returns a signed-out object
    // with no userId or sessionClaims, despite the types; treat it as signed out.
    const auth = isAuthenticated ? toAuth() : null;
    const userId = auth?.userId;
    if (!userId || !isAuthorizedParty(auth.sessionClaims?.azp)) {
      if (isPublic) {
        return true;
      } else {
        throw new UnauthorizedException();
      }
    }

    this.cls.set('userId', userId);
    // Which of the user's sign-ins this request came from (see LostDeviceService).
    this.cls.set('sessionId', auth.sessionId ?? undefined);
    // Clerk ID only; no email or name leaves for Sentry.
    Sentry.setUser({ id: userId });

    return true;
  }
}

/**
 * Whether a token's `azp` claim is acceptable.
 * @param azp - The token's authorized party (browser origin), if any.
 * @returns true when there is no `azp`, or it is in AUTHORIZED_BROWSER_ORIGINS.
 */
const isAuthorizedParty = (azp: string | undefined): boolean =>
  azp === undefined || AUTHORIZED_BROWSER_ORIGINS.includes(azp);

/**
 * Whether the bearer token's header fields are all strings, as in every real
 * Clerk token. Objects there crash the SDK's key lookup, which would let anyone
 * raise false key list errors.
 */
const hasPlainHeader = (request: ExpressRequest): boolean => {
  // Case-sensitive, like the SDK.
  const token = request.get('authorization')?.replace(/^Bearer\s+/, '') ?? '';
  try {
    const header = jwt.decode(token, { complete: true })?.header;
    return (
      !!header &&
      Object.values(header).every((value) => typeof value === 'string')
    );
  } catch {
    // The decoder throws on some junk that the SDK tolerates.
    return false;
  }
};

const createWebApiRequest = (req: ExpressRequest): Request => {
  const url = `${req.protocol}://${req.get('host')}${req.originalUrl}`;

  return new Request(url, {
    method: req.method,
    headers: new Headers(req.headers as Record<string, string>),
    body: ['GET', 'HEAD'].includes(req.method)
      ? null
      : JSON.stringify(req.body),
  });
};
