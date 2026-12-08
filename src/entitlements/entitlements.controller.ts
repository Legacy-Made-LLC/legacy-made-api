import {
  BadRequestException,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { ApiClsService } from 'src/lib/api-cls.service';
import { RevenuecatService } from 'src/revenuecat/revenuecat.service';
import { PAYWALL_TIERS, TIER_CONFIG } from './entitlements.config';
import { EntitlementsService } from './entitlements.service';
import { EntitlementInfo, TierSummary } from './entitlements.types';

@Controller('entitlements')
export class EntitlementsController {
  constructor(
    private readonly entitlementsService: EntitlementsService,
    private readonly revenuecatService: RevenuecatService,
    private readonly cls: ApiClsService,
  ) {}

  @Get()
  getEntitlements(): Promise<EntitlementInfo> {
    return this.entitlementsService.getEntitlementInfo();
  }

  /**
   * Limits of the tiers the paywall compares (Free and Individual).
   * GET /entitlements/tiers
   *
   * Lets the app show "3 trusted contacts" or "10 GB" from this config
   * instead of copies that drift. Same for every user; no DB access.
   */
  @Get('tiers')
  getTiers(): TierSummary[] {
    return PAYWALL_TIERS.map((tier) => ({
      tier,
      name: TIER_CONFIG[tier].name,
      pillars: [...TIER_CONFIG[tier].pillars],
      quotas: { ...TIER_CONFIG[tier].quotas },
    }));
  }

  /**
   * Force a server-side reconcile of the caller's subscription against
   * RC's REST API view, then return the freshly recomputed
   * EntitlementInfo. Self-healing path for when our DB has drifted from
   * RC (missed webhook, dev DB tampering). FE calls this on Restore
   * Purchases and from the activating screen's manual refresh.
   *
   * Throttled because each call hits RC's REST API. Limits target the
   * realistic FE flow (one call per Restore tap) with a small burst
   * margin for the activating screen's manual refresh button.
   *
   * Forbidden in trusted-contact context: the caller's own subscription
   * is unrelated to the plan they're acting on, so a sync there would
   * reconcile the wrong RC subscriber and return entitlements that
   * don't match what we just wrote.
   */
  @Post('sync')
  @HttpCode(HttpStatus.OK)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 10_000 },
    medium: { limit: 10, ttl: 60_000 },
  })
  async syncEntitlements(): Promise<EntitlementInfo> {
    if (this.cls.get('planOwnerId')) {
      throw new BadRequestException(
        'Cannot sync entitlements from a trusted-contact context. Switch to your own plan first.',
      );
    }
    const userId = this.cls.requireUserId();
    await this.revenuecatService.reconcileFromRc(userId);
    return this.entitlementsService.getEntitlementInfo();
  }
}
