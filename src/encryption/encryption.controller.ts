import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { EncryptionService } from './encryption.service';
import { DeviceLinkingService } from './device-linking.service';
import { LostDeviceService } from './lost-device.service';
import { DeactivateKeyDto } from './dto/deactivate-key.dto';
import {
  RegisterPublicKeyDto,
  StoreEncryptedDekDto,
  RotateDeksDto,
  DeleteDeksQueryDto,
  GetDeksQueryDto,
  EnableEscrowDto,
  InitiateRecoveryDto,
  SetupEncryptionDto,
  DepositPayloadDto,
  ClaimSessionDto,
  GetKeysByEmailQueryDto,
  GetMyKeysQueryDto,
  GetUserKeysQueryDto,
} from './dto';
import { MAX_PLANS_PER_ACCOUNT } from '../entitlements/entitlements.config';

/**
 * Rate limit for the escrow routes that take one plan per call (turn on,
 * revoke, recover). The app calls them once per owned plan, one after another.
 *
 * - short: one pass over every plan an account can own, per 10 seconds.
 * - medium: three passes per minute (e.g. on, off, on again).
 *
 * Counted per signed-in user and per route.
 */
export const PER_PLAN_ESCROW_THROTTLE = {
  short: { limit: MAX_PLANS_PER_ACCOUNT, ttl: 10000 },
  medium: { limit: 3 * MAX_PLANS_PER_ACCOUNT, ttl: 60000 },
};

/**
 * Rate limit for replacing a plan's key copies (`PUT /encryption/deks`).
 * Saving a recovery document calls it once per owned plan with no pause, so
 * one second has to fit a pass over every plan, and a minute three passes.
 */
export const PER_PLAN_KEY_COPY_THROTTLE = {
  short: { limit: MAX_PLANS_PER_ACCOUNT, ttl: 1000 },
  medium: { limit: 3 * MAX_PLANS_PER_ACCOUNT, ttl: 60000 },
};

@Controller('encryption')
export class EncryptionController {
  constructor(
    private readonly encryptionService: EncryptionService,
    private readonly deviceLinkingService: DeviceLinkingService,
    private readonly lostDeviceService: LostDeviceService,
  ) {}

  // =========================================================================
  // User Keys
  // =========================================================================

  @Post('setup')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  setupEncryption(@Body() dto: SetupEncryptionDto) {
    return this.encryptionService.setupEncryption(dto);
  }

  @Post('keys')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  registerPublicKey(@Body() dto: RegisterPublicKeyDto) {
    return this.encryptionService.registerPublicKey(dto);
  }

  @Delete('keys/:keyVersion')
  deleteKey(@Param('keyVersion', ParseIntPipe) keyVersion: number) {
    return this.encryptionService.deleteKey(keyVersion);
  }

  /**
   * The app's "Report Lost": deactivates the key. With
   * `signOutOtherDevices: true` in the body it first signs the user's other
   * devices out. Rate-limited because that calls Clerk.
   */
  @Patch('keys/:keyVersion/deactivate')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  deactivateKey(
    @Param('keyVersion', ParseIntPipe) keyVersion: number,
    @Body() dto: DeactivateKeyDto,
  ) {
    return this.lostDeviceService.reportLost(keyVersion, {
      signOutOtherDevices: dto.signOutOtherDevices === true,
    });
  }

  @Get('keys/me')
  getMyKeys(@Query() query: GetMyKeysQueryDto) {
    return this.encryptionService.getMyKeys(query);
  }

  // Note: this route must be declared before 'keys/:userId' to avoid being swallowed by the param route.
  @Get('keys/by-email')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 5, ttl: 1000 },
    medium: { limit: 15, ttl: 60000 },
  })
  getUserKeysByEmail(@Query() query: GetKeysByEmailQueryDto) {
    return this.encryptionService.getUserKeysByEmail(query.email);
  }

  @Get('keys/:userId')
  getUserKeys(
    @Param('userId') userId: string,
    @Query() query: GetUserKeysQueryDto,
  ) {
    return this.encryptionService.getUserKeys(userId, query);
  }

  // =========================================================================
  // Encrypted DEKs
  // =========================================================================

  @Post('deks')
  storeEncryptedDek(@Body() dto: StoreEncryptedDekDto) {
    return this.encryptionService.storeEncryptedDek(dto);
  }

  @Put('deks')
  @UseGuards(ThrottlerGuard)
  @Throttle(PER_PLAN_KEY_COPY_THROTTLE)
  rotateDeks(@Body() dto: RotateDeksDto) {
    return this.encryptionService.rotateDeks(dto);
  }

  @Delete('deks')
  deleteDeks(@Query() query: DeleteDeksQueryDto) {
    return this.encryptionService.deleteDeks(
      query.planId,
      query.dekType,
      query.recipientId,
      query.keyVersion,
    );
  }

  @Get('deks/mine/:ownerId')
  getMyEncryptedDeks(
    @Param('ownerId') ownerId: string,
    @Query('planId', ParseUUIDPipe) planId: string,
  ) {
    return this.encryptionService.getMyEncryptedDeks(ownerId, planId);
  }

  @Get('deks')
  getEncryptedDeksForOwner(@Query() query: GetDeksQueryDto) {
    return this.encryptionService.getEncryptedDeksForOwner(query.planId);
  }

  // =========================================================================
  // KMS Escrow & Recovery
  // =========================================================================

  @Get('escrow/public-key')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  getEscrowPublicKey() {
    return this.encryptionService.getEscrowPublicKey();
  }

  @Post('escrow')
  @UseGuards(ThrottlerGuard)
  @Throttle(PER_PLAN_ESCROW_THROTTLE)
  enableEscrow(@Body() dto: EnableEscrowDto) {
    return this.encryptionService.enableEscrow(dto);
  }

  @Delete('escrow')
  @UseGuards(ThrottlerGuard)
  @Throttle(PER_PLAN_ESCROW_THROTTLE)
  revokeEscrow(@Query('planId', ParseUUIDPipe) planId: string) {
    return this.encryptionService.revokeEscrow(planId);
  }

  @Post('recovery')
  @UseGuards(ThrottlerGuard)
  @Throttle(PER_PLAN_ESCROW_THROTTLE)
  initiateRecovery(@Body() dto: InitiateRecoveryDto) {
    return this.encryptionService.initiateRecovery(dto);
  }

  @Get('recovery/events')
  getRecoveryEvents() {
    return this.encryptionService.getRecoveryEvents();
  }

  // =========================================================================
  // Device Linking
  // =========================================================================

  @Post('device-link/session')
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  createDeviceLinkSession() {
    return this.deviceLinkingService.createSession();
  }

  @Post('device-link/deposit')
  depositPayload(@Body() dto: DepositPayloadDto) {
    return this.deviceLinkingService.depositPayload(
      dto.sessionCode,
      dto.encryptedPayload,
    );
  }

  @Post('device-link/claim')
  claimSession(@Body() dto: ClaimSessionDto) {
    return this.deviceLinkingService.claimSession(dto.sessionCode);
  }

  // =========================================================================
  // E2EE Plan Status
  // =========================================================================

  @Post('plans/:planId/enable')
  enableE2ee(@Param('planId', ParseUUIDPipe) planId: string) {
    return this.encryptionService.enableE2ee(planId);
  }

  @Get('plans/:planId/status')
  getE2eeStatus(@Param('planId', ParseUUIDPipe) planId: string) {
    return this.encryptionService.getE2eeStatus(planId);
  }
}
