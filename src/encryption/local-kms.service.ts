import { Injectable, Logger } from '@nestjs/common';
import {
  constants,
  createPrivateKey,
  createPublicKey,
  privateDecrypt,
  type KeyObject,
} from 'crypto';
import { ApiConfigService } from '../config/api-config.service';
import type { KmsService } from './kms.service';

/**
 * Stands in for AWS KMS in development, using the RSA key in
 * KMS_LOCAL_PRIVATE_KEY. Same key size, algorithm and formats as KmsService, so
 * clients can't tell the two apart.
 */
@Injectable()
export class LocalKmsService implements Pick<
  KmsService,
  'getPublicKey' | 'decryptDek'
> {
  private readonly logger = new Logger(LocalKmsService.name);
  private readonly privateKey: KeyObject;

  constructor(config: ApiConfigService) {
    this.privateKey = createPrivateKey({
      key: Buffer.from(config.get('KMS_LOCAL_PRIVATE_KEY') ?? '', 'base64'),
      format: 'der',
      type: 'pkcs8',
    });

    // The API only accepts wrapped keys of RSA-4096 size.
    if (this.privateKey.asymmetricKeyDetails?.modulusLength !== 4096) {
      throw new Error('KMS_LOCAL_PRIVATE_KEY must be an RSA-4096 key');
    }

    this.logger.warn(
      'Using a local recovery key instead of AWS KMS. For development only.',
    );
  }

  /** @returns the public key as base64 SubjectPublicKeyInfo (DER) */
  getPublicKey(): Promise<string> {
    const der = createPublicKey(this.privateKey).export({
      format: 'der',
      type: 'spki',
    });
    return Promise.resolve(der.toString('base64'));
  }

  /**
   * Async, so a bad ciphertext rejects as it does with KMS instead of throwing.
   * @param dekCiphertext - a DEK encrypted with RSA-OAEP-SHA256
   */
  async decryptDek(dekCiphertext: Buffer): Promise<Buffer> {
    return privateDecrypt(
      {
        key: this.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      dekCiphertext,
    );
  }
}
