import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Public } from '../auth/auth.guard';
import { CommunitiesService } from './communities.service';
import { ClaimCoverageDto } from './dto/claim-coverage.dto';

@Controller('communities')
export class CommunitiesController {
  constructor(private readonly communities: CommunitiesService) {}

  /**
   * POST /communities/claims
   * Use an apartment's code for an email address (public: the website's join
   * page, before the person has an account). Says the same thing whether or
   * not that email already has one.
   */
  @Post('claims')
  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle({
    short: { limit: 2, ttl: 1000 },
    medium: { limit: 10, ttl: 60000 },
  })
  @HttpCode(HttpStatus.OK)
  claim(@Body() body: ClaimCoverageDto) {
    return this.communities.claim(body.code, body.email);
  }
}
