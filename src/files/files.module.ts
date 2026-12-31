import { Module } from '@nestjs/common';
import { FilesService } from './files.service';
import { FilesController } from './files.controller';
import { OrphanedFilesPurgeService } from './orphaned-files-purge.service';
import { R2Service } from './r2.service';

@Module({
  providers: [FilesService, R2Service, OrphanedFilesPurgeService],
  controllers: [FilesController],
  exports: [FilesService],
})
export class FilesModule {}
