import { Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';
import { DbService } from 'src/db/db.service';
import { entries } from 'src/schema';

@Injectable()
export class DbHealthIndicator {
  private readonly logger = new Logger(DbHealthIndicator.name);

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly db: DbService,
  ) {}

  async isHealthy(key: string) {
    const indicator = this.healthIndicatorService.check(key);

    try {
      await this.db.drizzle.select().from(entries).limit(1);
    } catch (error) {
      // The response is public, so the cause goes to the log only.
      this.logger.warn('Database check failed', error);
      return indicator.down('Database unavailable');
    }

    return indicator.up();
  }
}
