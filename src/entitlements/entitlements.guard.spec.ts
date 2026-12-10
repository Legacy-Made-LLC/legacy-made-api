import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { EntitlementException } from './entitlements.exception';
import {
  EntitlementsGuard,
  REQUIRED_PILLAR,
  REQUIRED_QUOTA,
  REQUIRED_VIEW_PILLAR,
} from './entitlements.guard';
import { EntitlementsService } from './entitlements.service';
import { EntitlementResult } from './entitlements.types';

describe('EntitlementsGuard', () => {
  let guard: EntitlementsGuard;
  let mockReflector: jest.Mocked<Reflector>;
  let mockEntitlementsService: jest.Mocked<
    Pick<EntitlementsService, 'checkGuardEntitlements'>
  >;

  /**
   * @param params - the request's route params; omit for a route with none
   */
  const createMockExecutionContext = (
    params?: Record<string, string | string[]>,
  ): ExecutionContext =>
    ({
      getHandler: jest.fn(),
      getClass: jest.fn(),
      switchToHttp: () => ({ getRequest: () => ({ params }) }),
    }) as unknown as ExecutionContext;

  /** The argument of the only checkGuardEntitlements call. */
  const checkedParams = () => {
    expect(
      mockEntitlementsService.checkGuardEntitlements,
    ).toHaveBeenCalledTimes(1);
    return mockEntitlementsService.checkGuardEntitlements.mock.calls[0][0];
  };

  beforeEach(async () => {
    mockReflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as jest.Mocked<Reflector>;

    mockEntitlementsService = {
      checkGuardEntitlements: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EntitlementsGuard,
        {
          provide: Reflector,
          useValue: mockReflector,
        },
        {
          provide: EntitlementsService,
          useValue: mockEntitlementsService,
        },
      ],
    }).compile();

    guard = module.get<EntitlementsGuard>(EntitlementsGuard);
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  it('should allow access when no decorators are present', async () => {
    mockReflector.getAllAndOverride.mockReturnValue(undefined);

    const context = createMockExecutionContext();
    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(mockEntitlementsService.checkGuardEntitlements).toHaveBeenCalledWith(
      {
        pillar: undefined,
        viewPillar: undefined,
        quota: undefined,
        planId: undefined,
      },
    );
  });

  it('should pass pillar metadata to checkGuardEntitlements', async () => {
    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_PILLAR) return 'important_info';
      return undefined;
    });

    const context = createMockExecutionContext();
    await guard.canActivate(context);

    expect(mockEntitlementsService.checkGuardEntitlements).toHaveBeenCalledWith(
      {
        pillar: 'important_info',
        viewPillar: undefined,
        quota: undefined,
        planId: undefined,
      },
    );
  });

  it('should pass view pillar metadata to checkGuardEntitlements', async () => {
    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_VIEW_PILLAR) return 'messages';
      return undefined;
    });

    const context = createMockExecutionContext();
    await guard.canActivate(context);

    expect(mockEntitlementsService.checkGuardEntitlements).toHaveBeenCalledWith(
      {
        pillar: undefined,
        viewPillar: 'messages',
        quota: undefined,
        planId: undefined,
      },
    );
  });

  it('should pass quota metadata to checkGuardEntitlements', async () => {
    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_QUOTA) return 'entries';
      return undefined;
    });

    const context = createMockExecutionContext();
    await guard.canActivate(context);

    expect(mockEntitlementsService.checkGuardEntitlements).toHaveBeenCalledWith(
      {
        pillar: undefined,
        viewPillar: undefined,
        quota: 'entries',
        planId: undefined,
      },
    );
  });

  it('should pass combined metadata to checkGuardEntitlements', async () => {
    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_PILLAR) return 'important_info';
      if (key === REQUIRED_VIEW_PILLAR) return 'messages';
      if (key === REQUIRED_QUOTA) return 'entries';
      return undefined;
    });

    const context = createMockExecutionContext();
    await guard.canActivate(context);

    expect(mockEntitlementsService.checkGuardEntitlements).toHaveBeenCalledWith(
      {
        pillar: 'important_info',
        viewPillar: 'messages',
        quota: 'entries',
        planId: undefined,
      },
    );
  });

  describe('planId from the route', () => {
    const PLAN_ID = '0b9d6c1e-4f6a-4c53-9d3e-2a1f5b7c8d90';
    const OTHER_PLAN_ID = '7c1e2d3f-8a9b-4c0d-b1e2-f3a4b5c6d7e8';

    beforeEach(() => {
      mockReflector.getAllAndOverride.mockImplementation((key) => {
        if (key === REQUIRED_QUOTA) return 'trusted_contacts';
        return undefined;
      });
    });

    it('should pass the planId route param to checkGuardEntitlements', async () => {
      const context = createMockExecutionContext({
        planId: PLAN_ID,
        id: 'contact-1',
      });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      expect(checkedParams()).toEqual({
        pillar: undefined,
        viewPillar: undefined,
        quota: 'trusted_contacts',
        planId: PLAN_ID,
      });
    });

    it('should pass an undefined planId when the route has no planId param', async () => {
      const context = createMockExecutionContext({ id: 'contact-1' });

      await expect(guard.canActivate(context)).resolves.toBe(true);

      const params = checkedParams();
      expect(params.quota).toBe('trusted_contacts');
      expect(params.planId).toBeUndefined();
    });

    it('should pass an undefined planId when the request has no route params', async () => {
      const context = createMockExecutionContext();

      await expect(guard.canActivate(context)).resolves.toBe(true);

      expect(checkedParams().planId).toBeUndefined();
    });

    it('should pass the first value when the planId param is repeated', async () => {
      const context = createMockExecutionContext({
        planId: [PLAN_ID, OTHER_PLAN_ID],
      });

      await guard.canActivate(context);

      expect(checkedParams().planId).toBe(PLAN_ID);
    });

    // Guards run before ParseUUIDPipe. A malformed id must not reach Postgres
    // (it fails the uuid cast with a 500); the pipe answers 400 after the guard.
    it.each([
      'not-a-uuid',
      `${PLAN_ID}x`,
      `${PLAN_ID}' OR '1'='1`,
      PLAN_ID.replace(/-/g, ''),
    ])(
      'should pass an undefined planId for the malformed id %s',
      async (malformedPlanId) => {
        const context = createMockExecutionContext({
          planId: malformedPlanId,
        });

        await expect(guard.canActivate(context)).resolves.toBe(true);

        const params = checkedParams();
        expect(params.quota).toBe('trusted_contacts');
        expect(params.planId).toBeUndefined();
      },
    );

    it('should accept an uppercase UUID, as ParseUUIDPipe does', async () => {
      const context = createMockExecutionContext({
        planId: PLAN_ID.toUpperCase(),
      });

      await guard.canActivate(context);

      expect(checkedParams().planId).toBe(PLAN_ID.toUpperCase());
    });
  });

  it('should propagate EntitlementException from service', async () => {
    const deniedResult: EntitlementResult = {
      allowed: false,
      reason: 'feature_locked',
      message: 'Legacy Messages is not available on the Free plan',
      details: {
        feature: 'messages',
        tier: 'free',
        upgradeRequired: true,
        suggestedTier: 'individual',
      },
    };

    mockEntitlementsService.checkGuardEntitlements.mockRejectedValue(
      new EntitlementException(deniedResult),
    );

    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_PILLAR) return 'messages';
      return undefined;
    });

    const context = createMockExecutionContext();

    await expect(guard.canActivate(context)).rejects.toThrow(
      EntitlementException,
    );
  });

  it('should include correct details in propagated exception', async () => {
    const deniedResult: EntitlementResult = {
      allowed: false,
      reason: 'quota_exceeded',
      message: 'You have reached the maximum number of entries for your plan',
      details: {
        feature: 'entries',
        tier: 'free',
        limit: 5,
        current: 5,
        upgradeRequired: true,
        suggestedTier: 'individual',
      },
    };

    mockEntitlementsService.checkGuardEntitlements.mockRejectedValue(
      new EntitlementException(deniedResult),
    );

    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_QUOTA) return 'entries';
      return undefined;
    });

    const context = createMockExecutionContext();

    try {
      await guard.canActivate(context);
      fail('Expected EntitlementException to be thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(EntitlementException);
      const entitlementError = error as EntitlementException;
      const response = entitlementError.getResponse() as {
        code: string;
        details: { limit: number; current: number };
      };
      expect(response.code).toBe('QUOTA_EXCEEDED');
      expect(response.details?.limit).toBe(5);
      expect(response.details?.current).toBe(5);
    }
  });
});
