import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Logger,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request } from 'express';
import { firstOf } from 'src/common/utils/helpers';
import { ApiClsService } from '../lib/api-cls.service';
import { AccessLevel } from '../lib/types/cls';
import {
  FileParentRef,
  PlanAccessContext,
  PlanAccessService,
} from './plan-access.service';

export const REQUIRED_ACCESS_LEVEL = 'required_access_level';

/** Any RFC 4122 UUID, the shape ParseUUIDPipe accepts. */
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Decorator to require a minimum access level for trusted contacts.
 * Owners always pass this check. Trusted contacts must have the specified level.
 *
 * Use on write endpoints (POST, PATCH, DELETE) to restrict mutations
 * to trusted contacts with 'full_edit' access.
 *
 * @example
 * ```ts
 * @Post()
 * @RequiresAccessLevel('full_edit')
 * create() { ... }
 * ```
 */
export const RequiresAccessLevel = (level: AccessLevel) =>
  SetMetadata(REQUIRED_ACCESS_LEVEL, level);

/**
 * Store a resolved plan access in CLS and enforce @RequiresAccessLevel.
 *
 * - Owners: planAccessRole='owner'.
 * - Trusted contacts: planAccessRole, planAccessLevel and planOwnerId, so
 *   EntitlementsService checks the owner's tier and quotas, not the contact's.
 *
 * @throws ForbiddenException when a trusted contact lacks the required level
 */
function applyPlanAccess(
  cls: ApiClsService,
  reflector: Reflector,
  context: ExecutionContext,
  access: PlanAccessContext,
): void {
  cls.set('planAccessRole', access.role);
  if (access.accessLevel) {
    cls.set('planAccessLevel', access.accessLevel);
  }

  // Not set for owners: they use normal RLS with their own userId.
  if (access.role !== 'trusted_contact') return;

  cls.set('planOwnerId', access.ownerId);

  const requiredLevel = reflector.getAllAndOverride<AccessLevel | undefined>(
    REQUIRED_ACCESS_LEVEL,
    [context.getHandler(), context.getClass()],
  );
  if (requiredLevel === 'full_edit' && access.accessLevel !== 'full_edit') {
    throw new ForbiddenException('You do not have edit access to this plan');
  }
}

/**
 * Guard that determines the user's access role for a plan and stores it in CLS.
 *
 * Must be used on controllers with :planId in the route path.
 * Runs before EntitlementsGuard so the entitlements check can be skipped
 * for trusted contacts.
 *
 * Behavior:
 * - Owners: sets planAccessRole='owner' in CLS, always passes
 * - Trusted contacts: sets planAccessRole='trusted_contact' + planAccessLevel in CLS,
 *   then checks @RequiresAccessLevel if present
 * - No access: throws ForbiddenException
 */
@Injectable()
export class PlanAccessGuard implements CanActivate {
  private readonly logger = new Logger(PlanAccessGuard.name);

  constructor(
    private readonly planAccessService: PlanAccessService,
    private readonly reflector: Reflector,
    private readonly cls: ApiClsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const planId = firstOf(request.params?.planId ?? request.query?.planId);

    // If no planId in route, skip this guard (let other guards handle it)
    if (!planId) {
      this.logger.warn(
        `PlanAccessGuard applied to route without planId: ${request.method} ${request.path}`,
      );
      return true;
    }

    const access = await this.planAccessService.getPlanAccess(planId);

    if (!access) {
      throw new ForbiddenException('You do not have access to this plan');
    }

    applyPlanAccess(this.cls, this.reflector, context, access);
    return true;
  }
}

/**
 * PlanAccessGuard for file routes, which name an entry, wish, message or file
 * instead of a plan.
 *
 * Resolves the record's plan, then applies the same access rules, so a trusted
 * contact's upload is checked against the plan owner's storage quota.
 *
 * - Unknown record, or a caller with no access to its plan: passes, and RLS in
 *   the service answers 404. A 403 here would reveal that the record exists.
 * - Must run before EntitlementsGuard.
 */
@Injectable()
export class FilePlanAccessGuard implements CanActivate {
  constructor(
    private readonly planAccessService: PlanAccessService,
    private readonly reflector: Reflector,
    private readonly cls: ApiClsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const ref = fileParentFromParams(request.params ?? {});
    // Guards run before ParseUUIDPipe; leave malformed ids for it to reject
    // rather than sending them to Postgres.
    if (!ref || !UUID_PATTERN.test(ref.id)) return true;

    const planId = await this.planAccessService.resolvePlanId(ref);
    if (!planId) return true;

    const access = await this.planAccessService.getPlanAccess(planId);
    if (!access) return true;

    applyPlanAccess(this.cls, this.reflector, context, access);
    return true;
  }
}

/**
 * Read the record a file route names from its params.
 * @param params - Express route params
 * @returns the record, or null when the route names none
 */
export function fileParentFromParams(
  params: Record<string, string | string[] | undefined>,
): FileParentRef | null {
  const entryId = firstOf(params.entryId);
  if (entryId) return { type: 'entry', id: entryId };
  const wishId = firstOf(params.wishId);
  if (wishId) return { type: 'wish', id: wishId };
  const messageId = firstOf(params.messageId);
  if (messageId) return { type: 'message', id: messageId };
  const fileId = firstOf(params.id);
  if (fileId) return { type: 'file', id: fileId };
  return null;
}
