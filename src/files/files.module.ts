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
  exports: [FilesService],
})
export class FilesModule {}
