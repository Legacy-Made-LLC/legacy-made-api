import { Module } from '@nestjs/common';
import { EncryptionService } from './encryption.service';
import { EncryptionController } from './encryption.controller';
import { KmsService } from './kms.service';
import { LocalKmsService } from './local-kms.service';
import { ApiConfigService } from '../config/api-config.service';
import { CacheService } from '../cache/cache.service';
import { DeviceLinkingService } from './device-linking.service';
import { LostDeviceService } from './lost-device.service';

/** AWS KMS, unless a development environment supplies its own key. */
export function createKmsService(
  config: ApiConfigService,
  cache: CacheService,
): KmsService | LocalKmsService {
  return config.get('KMS_LOCAL_PRIVATE_KEY')
    ? new LocalKmsService(config)
    : new KmsService(config, cache);
}

@Module({
  providers: [
    EncryptionService,
    DeviceLinkingService,
    LostDeviceService,
    {
      provide: KmsService,
      inject: [ApiConfigService, CacheService],
      useFactory: createKmsService,
    },
  ],
  controllers: [EncryptionController],
  exports: [EncryptionService],
})
export class EncryptionModule {}
