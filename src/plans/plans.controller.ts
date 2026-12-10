import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ZodValidationPipe } from 'nestjs-zod';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { EntitlementInfo } from '../entitlements/entitlements.types';
import { PlanAccessGuard } from '../plan-access/plan-access.guard';
import { type CreatePlanDto, createPlanSchema } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { PlansService } from './plans.service';

@Controller('plans')
export class PlansController {
  constructor(
    private readonly plansService: PlansService,
    private readonly entitlementsService: EntitlementsService,
  ) {}

  /**
   * List the plans the current user owns, their own plan first.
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
   */
  @Get('me')
  getMyPlan() {
    return this.plansService.getOrCreate();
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
