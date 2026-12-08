import { Global, Module } from '@nestjs/common';
import { FilePlanAccessGuard, PlanAccessGuard } from './plan-access.guard';
import { PlanAccessService } from './plan-access.service';

@Global()
@Module({
  providers: [PlanAccessService, PlanAccessGuard, FilePlanAccessGuard],
  exports: [PlanAccessService, PlanAccessGuard, FilePlanAccessGuard],
})
export class PlanAccessModule {}
