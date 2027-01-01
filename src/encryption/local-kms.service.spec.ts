import { generateKeyPairSync, webcrypto } from 'crypto';
import type { CacheService } from '../cache/cache.service';
import type { ApiConfigService } from '../config/api-config.service';
import { createKmsService } from './encryption.module';
import { enableEscrowSchema } from './dto/enable-escrow.dto';
import { KmsService } from './kms.service';
import { LocalKmsService } from './local-kms.service';

/** A new private key in the format KMS_LOCAL_PRIVATE_KEY takes. */
const newKey = (modulusLength: number) =>
  generateKeyPairSync('rsa', { modulusLength })
    .privateKey.export({ format: 'der', type: 'pkcs8' })
    .toString('base64');

const configWith = (values: Record<string, string>) =>
  ({ get: (key: string) => values[key] }) as unknown as ApiConfigService;

/** Encrypts the way the app does: Web Crypto, RSA-OAEP with SHA-256. */
async function encryptAsClient(publicKey: string, plaintext: Buffer) {
  const key = await webcrypto.subtle.importKey(
    'spki',
    Buffer.from(publicKey, 'base64'),
    { name: 'RSA-OAEP', hash: 'SHA-256' },
    false,
    ['encrypt'],
  );
  return Buffer.from(
    await webcrypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, plaintext),
  );
}

describe('LocalKmsService', () => {
  const localKey = newKey(4096);
  const config = configWith({ KMS_LOCAL_PRIVATE_KEY: localKey });

  it('decrypts what a client encrypts with its public key', async () => {
    const service = new LocalKmsService(config);
    const dek = Buffer.from('a 32-byte data encryption key...');

    const ciphertext = await encryptAsClient(await service.getPublicKey(), dek);

    expect(await service.decryptDek(ciphertext)).toEqual(dek);
    // The size limits on this field assume KMS's RSA-4096 key.
    expect(
      enableEscrowSchema.shape.encryptedDek.safeParse(
        ciphertext.toString('base64'),
      ).success,
    ).toBe(true);
  });

  it('rejects a ciphertext made with another key', async () => {
    const other = new LocalKmsService(
      configWith({ KMS_LOCAL_PRIVATE_KEY: newKey(4096) }),
    );
    const ciphertext = await encryptAsClient(
      await other.getPublicKey(),
      Buffer.from('dek'),
    );

    await expect(
      new LocalKmsService(config).decryptDek(ciphertext),
    ).rejects.toThrow();
  });

  it('refuses a key of another size', () => {
    expect(
      () =>
        new LocalKmsService(
          configWith({ KMS_LOCAL_PRIVATE_KEY: newKey(2048) }),
        ),
    ).toThrow('must be an RSA-4096 key');
  });

  it('is used only when a local key is set', () => {
    const cache = {} as CacheService;

    expect(createKmsService(config, cache)).toBeInstanceOf(LocalKmsService);
    expect(createKmsService(configWith({}), cache)).toBeInstanceOf(KmsService);
  });
});
