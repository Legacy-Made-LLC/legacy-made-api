import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { UserThrottlerGuard } from '../auth/user-throttler.guard';
import { PushNotificationsService } from './push-notifications.service';
import { RegisterTokenDto } from './dto/register-token.dto';
import { UnregisterTokenDto } from './dto/unregister-token.dto';

@Controller('push-notifications')
export class PushNotificationsController {
  constructor(
    private readonly pushNotificationsService: PushNotificationsService,
  ) {}

  /**
   * The app registers once per session and retries on foreground after a
   * failure, so a few calls a minute is generous for a real device.
   */
  @Post('token')
  @UseGuards(UserThrottlerGuard)
  @Throttle({
    short: { limit: 3, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  registerToken(@Body() dto: RegisterTokenDto) {
    return this.pushNotificationsService.registerToken(dto);
  }

  @Post('token/unregister')
  unregisterToken(@Body() dto: UnregisterTokenDto) {
    return this.pushNotificationsService.unregisterToken(dto.token);
  }
}
