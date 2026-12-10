import { Module } from '@nestjs/common';
import { FilesService } from './files.service';
import { FilesController } from './files.controller';
import { R2Service } from './r2.service';

@Module({
  providers: [FilesService, R2Service],
  controllers: [FilesController],
  // R2Service is exported for the plan purge job (src/plans).
  exports: [FilesService, R2Service],
})
export class FilesModule {}
