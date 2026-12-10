import { Module } from '@nestjs/common';
import { FilesModule } from '../files/files.module';
import { PlanPurgeService } from './plan-purge.service';
import { PlansController } from './plans.controller';
import { PlansService } from './plans.service';

@Module({
  // FilesModule for R2Service: the purge job deletes a plan's stored objects.
  imports: [FilesModule],
  providers: [PlansService, PlanPurgeService],
  controllers: [PlansController],
})
export class PlansModule {}
