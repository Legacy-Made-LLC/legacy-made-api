import {
  ExecutionContext,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { ApiConfigService } from '../config/api-config.service';
import { ApiClsService } from '../lib/api-cls.service';
import { CLERK_CLIENT, createClerkClientFactory } from '../lib/clerk/client';
import { AuthGuard } from './auth.guard';

// Real Clerk verification with the production client. Only the HTTP call for
// Clerk's key list is faked: it returns the public halves of two local keys, as
// Clerk's does during a signing key switch.
process.env.CLERK_TELEMETRY_DISABLED = '1';
const currentKey = {
  kid: 'ins_test',
  ...generateKeyPairSync('rsa', { modulusLength: 2048 }),
};
const newKey = {
  kid: 'ins_test:jwk_new',
  ...generateKeyPairSync('rsa', { modulusLength: 3072 }),
};
const keyList = (...keys: { kid: string; publicKey: KeyObject }[]) =>
  Response.json({
    keys: keys.map(({ kid, publicKey }) => ({
      ...publicKey.export({ format: 'jwk' }),
      kid,
      alg: 'RS256',
      use: 'sig',
    })),
  });
const FRONTEND_API = 'clerk.legacy-made.test';

const base64url = (input: string | Buffer) =>
  Buffer.from(input).toString('base64url');

// Header `cat` marks a session token; @clerk/backend 3.x rejects header tokens
// without it. Copied from a real Clerk-issued token.
const SESSION_TOKEN_CATEGORY = 'cl_B7d4PD111AAA';

/**
 * Signs a token shaped like a real Clerk session token (header and claims).
 * @param claims - Claims to add or override (e.g. `azp`).
 * @param headerOverrides - JWT header fields to add or override.
 * @param key - Signing key; its `kid` goes in the header.
 * @returns The compact RS256 JWT.
 */
const signSessionToken = (
  claims: Record<string, unknown> = {},
  headerOverrides: Record<string, unknown> = {},
  key = currentKey,
) => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = base64url(
    JSON.stringify({
      alg: 'RS256',
      typ: 'JWT',
      kid: key.kid,
      cat: SESSION_TOKEN_CATEGORY,
      ...headerOverrides,
    }),
  );
  const payload = base64url(
    JSON.stringify({
      sub: 'user_test',
      sid: 'sess_test',
      iss: `https://${FRONTEND_API}`,
      iat: nowSeconds,
      nbf: nowSeconds - 5,
      exp: nowSeconds + 60,
      v: 2,
      sts: 'active',
      ...claims,
    }),
  );
  const signature = createSign('RSA-SHA256')
    .update(`${header}.${payload}`)
    .sign(key.privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
};

describe('AuthGuard', () => {
  let guard: AuthGuard;
  let fetchKeyList: jest.SpiedFunction<typeof fetch>;
  let testNumber = 0;

  const mockReflector = {
    getAllAndOverride: jest.fn(),
  };

  const mockClsService = {
    set: jest.fn(),
    get: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    fetchKeyList = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(keyList(currentKey, newKey)));
    const env: Record<string, string> = {
      // The SDK caches the key list per secret key; a new one starts empty.
      CLERK_SECRET_KEY: `sk_test_${testNumber++}`,
      // Must be ignored: pinning a key would break the switch to a new one.
      CLERK_JWT_KEY: 'pinned',
      CLERK_PUBLIC_KEY: `pk_test_${base64url(`${FRONTEND_API}$`)}`,
    };
    const clerkClient = createClerkClientFactory({
      get: (name: string) => env[name],
    } as unknown as ApiConfigService);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthGuard,
        { provide: CLERK_CLIENT, useValue: clerkClient },
        { provide: Reflector, useValue: mockReflector },
        { provide: ApiClsService, useValue: mockClsService },
      ],
    }).compile();

    guard = module.get<AuthGuard>(AuthGuard);
  });

  afterEach(() => jest.restoreAllMocks());

  /** Runs the SDK's retry delays at once; they add up to about 3 seconds. */
  const skipRetryDelays = () =>
    jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((callback: () => void) =>
        setImmediate(callback)) as unknown as typeof setTimeout);

  /**
   * Builds an ExecutionContext for a GET request.
   * @param token - Bearer token to send, or undefined for no Authorization header.
   * @param flags - Which route decorators apply.
   */
  const contextFor = (
    token: string | undefined,
    flags: { isPublic?: boolean; bypassJwtAuth?: boolean } = {},
  ): ExecutionContext => {
    mockReflector.getAllAndOverride.mockImplementation((key: string) => {
      if (key === 'isPublic') return flags.isPublic ?? false;
      if (key === 'bypassJwtAuth') return flags.bypassJwtAuth ?? false;
      return false;
    });
    const headers: Record<string, string> = { host: 'api.legacy-made.test' };
    if (token) headers.authorization = `Bearer ${token}`;
    const request = {
      method: 'GET',
      protocol: 'https',
      originalUrl: '/plans',
      headers,
      get: (name: string) => headers[name.toLowerCase()],
    };
    return {
      getHandler: () => undefined,
      getClass: () => undefined,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
  };

  it('accepts a native-app token, which has no azp claim', async () => {
    await expect(
      guard.canActivate(contextFor(signSessionToken())),
    ).resolves.toBe(true);
    expect(mockClsService.set).toHaveBeenCalledWith('userId', 'user_test');
  });

  it("records the token's session, so one sign-in can be told from another", async () => {
    await guard.canActivate(contextFor(signSessionToken({ sid: 'sess_abc' })));

    expect(mockClsService.set).toHaveBeenCalledWith('sessionId', 'sess_abc');
  });

  it('accepts tokens from the current and the new signing key, fetching the key list once', async () => {
    for (const key of [currentKey, newKey]) {
      await expect(
        guard.canActivate(contextFor(signSessionToken({}, {}, key))),
      ).resolves.toBe(true);
    }
    expect(fetchKeyList).toHaveBeenCalledTimes(1);
    expect(fetchKeyList.mock.calls[0][0]).toBe('https://api.clerk.com/v1/jwks');
  });

  it('picks up a key added to the list after it was cached', async () => {
    fetchKeyList.mockResolvedValueOnce(keyList(currentKey));
    await guard.canActivate(contextFor(signSessionToken()));
    await expect(
      guard.canActivate(contextFor(signSessionToken({}, {}, newKey))),
    ).resolves.toBe(true);
    expect(fetchKeyList).toHaveBeenCalledTimes(2);
  });

  it('rejects a token whose key is not in the list', async () => {
    fetchKeyList.mockImplementation(() => Promise.resolve(keyList(newKey)));
    await expect(
      guard.canActivate(contextFor(signSessionToken())),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([
    [
      'Clerk is unreachable',
      () => Promise.reject(new TypeError('fetch failed')),
    ],
    [
      'Clerk is failing',
      () => Promise.resolve(Response.json({}, { status: 500 })),
    ],
    [
      'the secret key is wrong',
      () =>
        Promise.resolve(
          Response.json(
            { errors: [{ code: 'clerk_key_invalid', message: 'Invalid' }] },
            { status: 401 },
          ),
        ),
    ],
  ])('answers 503 and logs an error when %s', async (_case, response) => {
    const logError = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    skipRetryDelays();
    fetchKeyList.mockImplementation(response);
    await expect(
      guard.canActivate(contextFor(signSessionToken())),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('treats the caller as anonymous on a public route when the key list fails', async () => {
    jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    skipRetryDelays();
    fetchKeyList.mockRejectedValue(new TypeError('fetch failed'));
    await expect(
      guard.canActivate(contextFor(signSessionToken(), { isPublic: true })),
    ).resolves.toBe(true);
    expect(mockClsService.set).not.toHaveBeenCalled();
  });

  it('answers 401 and logs nothing for junk that crashes the key lookup', async () => {
    const logError = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    const junkKeyId = signSessionToken({}, { kid: { toString: 1 } });
    const [header, , signature] = junkKeyId.split('.');
    // A byte order mark makes the guard's own header check throw.
    const alsoUndecodable = [header, base64url('\uFEFF{}'), signature].join(
      '.',
    );
    for (const token of [junkKeyId, alsoUndecodable]) {
      await expect(guard.canActivate(contextFor(token))).rejects.toBeInstanceOf(
        UnauthorizedException,
      );
    }
    expect(logError).not.toHaveBeenCalled();
  });

  it('checks the same token as the SDK when a cookie carries the junk', async () => {
    const logError = jest.spyOn(Logger.prototype, 'error').mockReturnValue();
    const junkKeyId = signSessionToken({}, { kid: { toString: 1 } });
    const context = contextFor(signSessionToken());
    const { headers } = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string> }>();
    // The SDK ignores a lowercase "bearer" and reads the cookies instead.
    headers.authorization = headers.authorization.replace('Bearer', 'bearer');
    headers.cookie = `__session=${junkKeyId}; __client_uat=1; __clerk_db_jwt=x`;
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(logError).not.toHaveBeenCalled();
  });

  it('rejects a browser token whose origin is not authorized', async () => {
    const token = signSessionToken({ azp: 'https://evil.example' });
    await expect(guard.canActivate(contextFor(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(mockClsService.set).not.toHaveBeenCalled();
  });

  it('treats an unauthorized browser token as anonymous on a public route', async () => {
    const token = signSessionToken({ azp: 'https://evil.example' });
    await expect(
      guard.canActivate(contextFor(token, { isPublic: true })),
    ).resolves.toBe(true);
    expect(mockClsService.set).not.toHaveBeenCalled();
  });

  it('rejects a token signed by a different key', async () => {
    const { privateKey: otherKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const [header, payload] = signSessionToken().split('.');
    const forged = createSign('RSA-SHA256')
      .update(`${header}.${payload}`)
      .sign(otherKey);
    await expect(
      guard.canActivate(
        contextFor(`${header}.${payload}.${base64url(forged)}`),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects a pending session instead of failing with a 500', async () => {
    const token = signSessionToken({ sts: 'pending' });
    await expect(guard.canActivate(contextFor(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      guard.canActivate(contextFor(token, { isPublic: true })),
    ).resolves.toBe(true);
    expect(mockClsService.set).not.toHaveBeenCalled();
  });

  it('rejects a token without the session category header', async () => {
    const token = signSessionToken({}, { cat: undefined });
    await expect(guard.canActivate(contextFor(token))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('lets BypassJwtAuth routes through without a token', async () => {
    await expect(
      guard.canActivate(contextFor(undefined, { bypassJwtAuth: true })),
    ).resolves.toBe(true);
    expect(mockClsService.set).not.toHaveBeenCalled();
  });

  it('rejects a request with no token', async () => {
    await expect(
      guard.canActivate(contextFor(undefined)),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
