import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import { ApiClsService } from '../lib/api-cls.service';
import {
  FilePlanAccessGuard,
  fileParentFromParams,
  PlanAccessGuard,
  REQUIRED_ACCESS_LEVEL,
} from './plan-access.guard';
import { PlanAccessService } from './plan-access.service';

describe('PlanAccessGuard', () => {
  let guard: PlanAccessGuard;
  let mockPlanAccessService: jest.Mocked<
    Pick<PlanAccessService, 'getPlanAccess'>
  >;
  let mockReflector: jest.Mocked<Reflector>;
  let mockClsService: { get: jest.Mock; set: jest.Mock };

  const createMockExecutionContext = (planId?: string): ExecutionContext =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          params: planId ? { planId } : {},
          query: {},
        }),
      }),
      getHandler: jest.fn(),
      getClass: jest.fn(),
    }) as unknown as ExecutionContext;

  beforeEach(async () => {
    mockPlanAccessService = {
      getPlanAccess: jest.fn(),
    };

    mockReflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as jest.Mocked<Reflector>;

    mockClsService = {
      get: jest.fn(),
      set: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PlanAccessGuard,
        {
          provide: PlanAccessService,
          useValue: mockPlanAccessService,
        },
        {
          provide: Reflector,
          useValue: mockReflector,
        },
        {
          provide: ApiClsService,
          useValue: mockClsService,
        },
      ],
    }).compile();

    guard = module.get<PlanAccessGuard>(PlanAccessGuard);
  });

  it('should be defined', () => {
    expect(guard).toBeDefined();
  });

  it('should pass through when no planId in route', async () => {
    const context = createMockExecutionContext();
    const result = await guard.canActivate(context);
    expect(result).toBe(true);
  });

  it('should allow access for plan owners', async () => {
    mockPlanAccessService.getPlanAccess.mockResolvedValue({
      role: 'owner',
      ownerId: 'owner-user-id',
    });

    const context = createMockExecutionContext('some-plan-id');
    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(mockClsService.set).toHaveBeenCalledWith('planAccessRole', 'owner');
    // planOwnerId should NOT be set for owners — they use normal RLS
    expect(mockClsService.set).not.toHaveBeenCalledWith(
      'planOwnerId',
      expect.anything(),
    );
  });

  it('should allow read access for trusted contacts', async () => {
    mockPlanAccessService.getPlanAccess.mockResolvedValue({
      role: 'trusted_contact',
      accessLevel: 'full_view',
      ownerId: 'owner-user-id',
    });
    mockReflector.getAllAndOverride.mockReturnValue(undefined);

    const context = createMockExecutionContext('some-plan-id');
    const result = await guard.canActivate(context);

    expect(result).toBe(true);
    expect(mockClsService.set).toHaveBeenCalledWith(
      'planAccessRole',
      'trusted_contact',
    );
    expect(mockClsService.set).toHaveBeenCalledWith(
      'planAccessLevel',
      'full_view',
    );
    expect(mockClsService.set).toHaveBeenCalledWith(
      'planOwnerId',
      'owner-user-id',
    );
  });

  it('should block trusted contacts without full_edit on write endpoints', async () => {
    mockPlanAccessService.getPlanAccess.mockResolvedValue({
      role: 'trusted_contact',
      accessLevel: 'full_view',
      ownerId: 'owner-user-id',
    });
    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_ACCESS_LEVEL) return 'full_edit';
      return undefined;
    });

    const context = createMockExecutionContext('some-plan-id');
    await expect(guard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
  });

  it('should allow full_edit trusted contacts on write endpoints', async () => {
    mockPlanAccessService.getPlanAccess.mockResolvedValue({
      role: 'trusted_contact',
      accessLevel: 'full_edit',
      ownerId: 'owner-user-id',
    });
    mockReflector.getAllAndOverride.mockImplementation((key) => {
      if (key === REQUIRED_ACCESS_LEVEL) return 'full_edit';
      return undefined;
    });

    const context = createMockExecutionContext('some-plan-id');
    const result = await guard.canActivate(context);
    expect(result).toBe(true);
  });

  it('should throw ForbiddenException when user has no access', async () => {
    mockPlanAccessService.getPlanAccess.mockResolvedValue(null);

    const context = createMockExecutionContext('some-plan-id');
    await expect(guard.canActivate(context)).rejects.toThrow(
      ForbiddenException,
    );
  });
});

describe('FilePlanAccessGuard', () => {
  const ENTRY_ID = '11111111-1111-4111-8111-111111111111';
  const FILE_ID = '22222222-2222-4222-8222-222222222222';
  const PLAN_ID = '33333333-3333-4333-8333-333333333333';

  let guard: FilePlanAccessGuard;
  let planAccess: {
    resolvePlanId: jest.Mock;
    getPlanAccess: jest.Mock;
  };
  let reflector: { getAllAndOverride: jest.Mock };
  let cls: { get: jest.Mock; set: jest.Mock };

  const contextFor = (params: Record<string, string>): ExecutionContext =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ params, query: {} }) }),
      getHandler: jest.fn(),
      getClass: jest.fn(),
    }) as unknown as ExecutionContext;

  beforeEach(() => {
    planAccess = { resolvePlanId: jest.fn(), getPlanAccess: jest.fn() };
    reflector = { getAllAndOverride: jest.fn() };
    cls = { get: jest.fn(), set: jest.fn() };
    guard = new FilePlanAccessGuard(
      planAccess as unknown as PlanAccessService,
      reflector as unknown as Reflector,
      cls as unknown as ApiClsService,
    );
  });

  it("sets the plan owner for a trusted contact so the owner's quota applies", async () => {
    planAccess.resolvePlanId.mockResolvedValue(PLAN_ID);
    planAccess.getPlanAccess.mockResolvedValue({
      role: 'trusted_contact',
      accessLevel: 'full_edit',
      ownerId: 'owner-user-id',
    });

    await expect(
      guard.canActivate(contextFor({ entryId: ENTRY_ID })),
    ).resolves.toBe(true);

    expect(planAccess.resolvePlanId).toHaveBeenCalledWith({
      type: 'entry',
      id: ENTRY_ID,
    });
    expect(planAccess.getPlanAccess).toHaveBeenCalledWith(PLAN_ID);
    expect(cls.set).toHaveBeenCalledWith('planOwnerId', 'owner-user-id');
    expect(cls.set).toHaveBeenCalledWith('planAccessRole', 'trusted_contact');
  });

  it('does not set a plan owner for the owner', async () => {
    planAccess.resolvePlanId.mockResolvedValue(PLAN_ID);
    planAccess.getPlanAccess.mockResolvedValue({
      role: 'owner',
      ownerId: 'me',
    });

    await guard.canActivate(contextFor({ id: FILE_ID }));

    expect(planAccess.resolvePlanId).toHaveBeenCalledWith({
      type: 'file',
      id: FILE_ID,
    });
    expect(cls.set).toHaveBeenCalledWith('planAccessRole', 'owner');
    expect(cls.set).not.toHaveBeenCalledWith('planOwnerId', expect.anything());
  });

  it('rejects a view-only trusted contact on a write route', async () => {
    planAccess.resolvePlanId.mockResolvedValue(PLAN_ID);
    planAccess.getPlanAccess.mockResolvedValue({
      role: 'trusted_contact',
      accessLevel: 'full_view',
      ownerId: 'owner-user-id',
    });
    reflector.getAllAndOverride.mockImplementation((key) =>
      key === REQUIRED_ACCESS_LEVEL ? 'full_edit' : undefined,
    );

    await expect(
      guard.canActivate(contextFor({ id: FILE_ID })),
    ).rejects.toThrow(ForbiddenException);
  });

  it('passes unknown records through so RLS answers 404, not 403', async () => {
    planAccess.resolvePlanId.mockResolvedValue(null);
    await expect(guard.canActivate(contextFor({ id: FILE_ID }))).resolves.toBe(
      true,
    );
    expect(planAccess.getPlanAccess).not.toHaveBeenCalled();
    expect(cls.set).not.toHaveBeenCalled();
  });

  it('passes callers with no access to the plan through to RLS', async () => {
    planAccess.resolvePlanId.mockResolvedValue(PLAN_ID);
    planAccess.getPlanAccess.mockResolvedValue(null);
    await expect(guard.canActivate(contextFor({ id: FILE_ID }))).resolves.toBe(
      true,
    );
    expect(cls.set).not.toHaveBeenCalled();
  });

  it('leaves malformed ids to ParseUUIDPipe without querying', async () => {
    await expect(
      guard.canActivate(contextFor({ id: 'not-a-uuid' })),
    ).resolves.toBe(true);
    expect(planAccess.resolvePlanId).not.toHaveBeenCalled();
  });
});

describe('fileParentFromParams', () => {
  it.each([
    [{ entryId: 'a' }, { type: 'entry', id: 'a' }],
    [{ wishId: 'b' }, { type: 'wish', id: 'b' }],
    [{ messageId: 'c' }, { type: 'message', id: 'c' }],
    [{ id: 'd' }, { type: 'file', id: 'd' }],
    [{ token: 'e' }, null],
  ])('maps %j to %j', (params, expected) => {
    expect(fileParentFromParams(params)).toEqual(expected);
  });
});
