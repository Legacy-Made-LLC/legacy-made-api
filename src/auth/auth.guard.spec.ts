import { createClerkClient } from '@clerk/express';
import { ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { ApiClsService } from '../lib/api-cls.service';
import { CLERK_CLIENT } from '../lib/clerk/client';
import { AuthGuard } from './auth.guard';

// Real Clerk verification, networkless: tokens are signed with a local RSA key
// and the client verifies them with the matching public key as `jwtKey`, the
// same way production uses CLERK_JWT_KEY.
process.env.CLERK_TELEMETRY_DISABLED = '1';
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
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
 * @returns The compact RS256 JWT.
 */
const signSessionToken = (
  claims: Record<string, unknown> = {},
  headerOverrides: Record<string, unknown> = {},
) => {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = base64url(
    JSON.stringify({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'ins_test',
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
    .sign(privateKey);
  return `${header}.${payload}.${base64url(signature)}`;
};

describe('AuthGuard', () => {
  let guard: AuthGuard;

  const mockReflector = {
    getAllAndOverride: jest.fn(),
  };

  const mockClsService = {
    set: jest.fn(),
    get: jest.fn(),
  };

  beforeEach(async () => {
    jest.resetAllMocks();
    const clerkClient = createClerkClient({
      secretKey: 'sk_test_unused',
      publishableKey: `pk_test_${base64url(`${FRONTEND_API}$`)}`,
      jwtKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    });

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
