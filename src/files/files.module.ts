import { Module } from '@nestjs/common';
import { FilesService } from './files.service';
import { FilesController } from './files.controller';
import { OrphanedFilesCheckService } from './orphaned-files-check.service';
import { DeletedFilesPurgeService } from './deleted-files-purge.service';
import { R2Service } from './r2.service';

@Module({
  providers: [
    FilesService,
    R2Service,
    OrphanedFilesCheckService,
    DeletedFilesPurgeService,
  ],
  controllers: [FilesController],
  // R2Service is exported for the plan purge job (src/plans).
  exports: [FilesService, R2Service],
})
export class FilesModule {}
