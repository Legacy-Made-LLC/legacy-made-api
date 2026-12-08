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
import {
  EntitlementsGuard,
  RequiresPillar,
  RequiresQuota,
} from '../entitlements/entitlements.guard';
import { CreateTrustedContactDto } from './dto/create-trusted-contact.dto';
import { UpdateTrustedContactDto } from './dto/update-trusted-contact.dto';
import { TrustedContactsService } from './trusted-contacts.service';

@Controller('plans/:planId/trusted-contacts')
export class TrustedContactsController {
  constructor(
    private readonly trustedContactsService: TrustedContactsService,
  ) {}

  /**
   * Invite a trusted contact.
   * POST /plans/:planId/trusted-contacts
   *
   * Requires: family_access pillar + a free trusted_contacts slot. Pending and
   * accepted contacts use a slot; declined and revoked ones don't.
   */
  @Post()
  @UseGuards(EntitlementsGuard)
  @RequiresPillar('family_access')
  @RequiresQuota('trusted_contacts')
  create(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() createTrustedContactDto: CreateTrustedContactDto,
  ) {
    return this.trustedContactsService.create(planId, createTrustedContactDto);
  }

  @Get()
  findAll(@Param('planId', ParseUUIDPipe) planId: string) {
    return this.trustedContactsService.findAll(planId);
  }

  @Get(':id')
  findOne(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trustedContactsService.findOne(id, planId);
  }

  @Patch(':id')
  update(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() updateTrustedContactDto: UpdateTrustedContactDto,
  ) {
    return this.trustedContactsService.update(
      id,
      planId,
      updateTrustedContactDto,
    );
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trustedContactsService.delete(id, planId);
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  revoke(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trustedContactsService.revoke(id, planId);
  }

  @Post(':id/resend-invitation')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 1, ttl: 10000 },
    medium: { limit: 5, ttl: 60000 },
  })
  resendInvitation(
    @Param('planId', ParseUUIDPipe) planId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.trustedContactsService.resendInvitation(id, planId);
  }
}
