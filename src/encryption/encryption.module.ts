import { Module } from '@nestjs/common';
import { EncryptionService } from './encryption.service';
import { EncryptionController } from './encryption.controller';
import { KmsService } from './kms.service';
import { DeviceLinkingService } from './device-linking.service';
import { LostDeviceService } from './lost-device.service';

@Module({
  providers: [
    EncryptionService,
    KmsService,
    DeviceLinkingService,
    LostDeviceService,
  ],
  controllers: [EncryptionController],
  exports: [EncryptionService],
})
export class EncryptionModule {}
