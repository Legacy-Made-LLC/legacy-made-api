import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ZodValidationPipe } from 'nestjs-zod';
import { MAX_PLANS_PER_ACCOUNT } from '../entitlements/entitlements.config';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { EntitlementInfo } from '../entitlements/entitlements.types';
import { PlanAccessGuard } from '../plan-access/plan-access.guard';
import { type CreatePlanDto, createPlanSchema } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { PlansService } from './plans.service';

/**
 * Rate limit for deleting and restoring a plan. Each call can email the
 * plan's trusted contacts, so a loop of delete and restore must not be fast.
 *
 * - short: one pass over every plan an account can own, per 10 seconds.
 * - medium: three passes per minute.
 *
 * Counted per signed-in user and per route.
 */
export const PLAN_DELETE_RESTORE_THROTTLE = {
  short: { limit: MAX_PLANS_PER_ACCOUNT, ttl: 10000 },
  medium: { limit: 3 * MAX_PLANS_PER_ACCOUNT, ttl: 60000 },
};

@Controller('plans')
export class PlansController {
  constructor(
    private readonly plansService: PlansService,
    private readonly entitlementsService: EntitlementsService,
  ) {}

  /**
   * List the live plans the current user owns, their own plan first.
   * GET /plans
   *
   * Plans shared with the user as a trusted contact are at GET /shared-plans.
   */
  @Get()
  findAll() {
    return this.plansService.findAll();
  }

  /**
   * Create a plan for the current user ('self') or for someone they help
   * ('dependent').
   * POST /plans
   *
   * Answers 403 quota_exceeded (feature 'family_profiles') at the plan limit
   * and 409 for a second self plan.
   */
  @Post()
  create(@Body(new ZodValidationPipe(createPlanSchema)) dto: CreatePlanDto) {
    return this.plansService.create(dto);
  }

  /**
   * Get the plan a single-plan client should open, creating one if the user
   * has none. Kept for app versions before multi-plan.
   * GET /plans/me
   *
   * Answers 426 app_update_required when that plan is deleted or was removed
   * for good: those app versions can't open any other plan.
   */
  @Get('me')
  getMyPlan() {
    return this.plansService.getOrCreate();
  }

  /**
   * List the current user's deleted plans that can still be restored, most
   * recently deleted first. Each has `deletedAt` and `purgeAt`.
   * GET /plans/deleted
   *
   * Declared before the ':planId' routes so 'deleted' is never read as an id.
   */
  @Get('deleted')
  findDeleted() {
    return this.plansService.findDeleted();
  }

  /**
   * Update a plan's nickname or the details of who it's for. Owner only.
   * PATCH /plans/:planId
   */
  @Patch(':planId')
  update(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: UpdatePlanDto,
  ) {
    return this.plansService.update(planId, dto);
  }

  /**
   * Delete a plan. Owner only. The plan can be restored for
   * PLAN_RECOVERY_WINDOW_DAYS; until then nothing in it is removed, and
   * every other route answers as if the plan didn't exist.
   * DELETE /plans/:planId
   *
   * Answers the plan with `deletedAt` and `purgeAt`. Repeating the call
   * answers the same body. 404 for a plan the user doesn't own.
   */
  @Delete(':planId')
  @UseGuards(ThrottlerGuard)
  @Throttle(PLAN_DELETE_RESTORE_THROTTLE)
  remove(@Param('planId', ParseUUIDPipe) planId: string) {
    return this.plansService.remove(planId);
  }

  /**
   * Restore a deleted plan while its recovery window is open. Owner only.
   * POST /plans/:planId/restore
   *
   * Answers the live plan. 403 quota_exceeded (feature 'family_profiles')
   * when there is no free plan slot, 409 when it is a self plan and the
   * account has another one, and 404 once the plan is gone for good.
   */
  @Post(':planId/restore')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle(PLAN_DELETE_RESTORE_THROTTLE)
  restore(@Param('planId', ParseUUIDPipe) planId: string) {
    return this.plansService.restore(planId);
  }

  /**
   * Get the entitlements that apply to this plan.
   *
   * For the plan owner, returns their own entitlements.
   * For a trusted contact, returns the plan owner's entitlements
   * (since the owner's tier determines what's available on the plan).
   * Per-plan quotas (trusted_contacts) report this plan's usage.
   */
  @Get(':planId/entitlements')
  @UseGuards(PlanAccessGuard)
  getPlanEntitlements(
    @Param('planId', ParseUUIDPipe) planId: string,
  ): Promise<EntitlementInfo> {
    return this.entitlementsService.getEntitlementInfo(planId);
  }
}
