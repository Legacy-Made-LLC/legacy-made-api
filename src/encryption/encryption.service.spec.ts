import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { EncryptionService } from './encryption.service';
import { DbService } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { EmailService } from '../email/email.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { KmsService } from './kms.service';
import { SetupEncryptionDto } from './dto/setup-encryption.dto';
import { EnableEscrowDto } from './dto/enable-escrow.dto';
import { StoreEncryptedDekDto } from './dto/store-encrypted-dek.dto';

/** Helper: creates a chainable mock that resolves to `result` at the terminal method. */
function mockSelectChain(result: unknown[]) {
  return {
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(result),
    }),
  };
}

/** Helper: flushes pending microtasks (fire-and-forget promises). */
function flushPromises() {
  return new Promise((resolve) => process.nextTick(resolve));
}

describe('EncryptionService', () => {
  let service: EncryptionService;

  const mockDbService = {
    rls: jest.fn(),
    bypassRls: jest.fn(),
  };

  const mockClsService = {
    requireUserId: jest.fn().mockReturnValue('user-123'),
    get: jest.fn(),
    getIpAddress: jest.fn(),
    getUserAgent: jest.fn(),
  };

  const mockKmsService = {
    getPublicKey: jest.fn(),
    decryptDek: jest.fn(),
  };

  const mockEmailService = {
    sendRecoveryNotification: jest.fn(),
    sendEscrowEnabledNotification: jest.fn(),
    sendEscrowRevokedNotification: jest.fn(),
  };

  const mockPushNotificationsService = {
    sendToUser: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EncryptionService,
        { provide: DbService, useValue: mockDbService },
        { provide: ApiClsService, useValue: mockClsService },
        { provide: KmsService, useValue: mockKmsService },
        { provide: EmailService, useValue: mockEmailService },
        {
          provide: PushNotificationsService,
          useValue: mockPushNotificationsService,
        },
      ],
    }).compile();

    service = module.get<EncryptionService>(EncryptionService);
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // =========================================================================
  // deactivateKey
  // =========================================================================

  describe('deactivateKey', () => {
    it('should deactivate a device key and delete associated DEKs', async () => {
      const mockKey = {
        id: 'key-1',
        userId: 'user-123',
        keyVersion: 2,
        keyType: 'device',
        isActive: true,
      };
      const updatedKey = {
        ...mockKey,
        isActive: false,
        deactivatedAt: new Date(),
      };

      let deactivateTx: { delete: jest.Mock; execute: jest.Mock } | undefined;
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([mockKey]),
            }),
          }),
          update: jest.fn().mockReturnValue({
            set: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([updatedKey]),
              }),
            }),
          }),
          delete: jest.fn().mockReturnValue({
            where: jest.fn().mockResolvedValue([]),
          }),
          // RLS bypass switched on, then off, around the shared-copy delete
          execute: jest.fn().mockResolvedValue({ rows: [] }),
        };
        deactivateTx = tx;
        return cb(tx);
      });

      const result = await service.deactivateKey(2);
      expect(result).toEqual(updatedKey);
      // Own device copies, then the copies other owners shared with the key
      expect(deactivateTx?.delete).toHaveBeenCalledTimes(2);
      // The bypass is on for that one delete only, then off again
      const bypassSettings = (deactivateTx?.execute.mock.calls ?? []).map(
        ([statement]: [{ queryChunks: unknown[] }]) =>
          JSON.stringify(statement.queryChunks),
      );
      expect(bypassSettings).toHaveLength(2);
      expect(bypassSettings[0]).toContain("'on'");
      expect(bypassSettings[1]).toContain("'off'");
    });

    it('should throw NotFoundException if key not found', async () => {
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([]),
            }),
          }),
        };
        return cb(tx);
      });

      await expect(service.deactivateKey(99)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException for non-device key', async () => {
      const recoveryKey = {
        id: 'key-1',
        userId: 'user-123',
        keyVersion: 1,
        keyType: 'recovery',
        isActive: true,
      };

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([recoveryKey]),
            }),
          }),
        };
        return cb(tx);
      });

      await expect(service.deactivateKey(1)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('should throw ConflictException if already deactivated', async () => {
      const inactiveKey = {
        id: 'key-1',
        userId: 'user-123',
        keyVersion: 2,
        keyType: 'device',
        isActive: false,
      };

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([inactiveKey]),
            }),
          }),
        };
        return cb(tx);
      });

      await expect(service.deactivateKey(2)).rejects.toThrow(ConflictException);
    });
  });

  // =========================================================================
  // assertKeyCanBeDeactivated
  // =========================================================================

  describe('assertKeyCanBeDeactivated', () => {
    /** A transaction that finds `keys` and fails the test on any write. */
    const readOnlyTxFinding = (keys: unknown[]) => {
      const tx = {
        select: jest.fn().mockReturnValue(mockSelectChain(keys)),
        update: jest.fn(),
        delete: jest.fn(),
        execute: jest.fn(),
      };
      mockDbService.rls.mockImplementation(
        async (cb: (tx: unknown) => unknown) => cb(tx),
      );
      return tx;
    };
    const deviceKey = {
      id: 'key-1',
      userId: 'user-123',
      keyVersion: 2,
      keyType: 'device',
      isActive: true,
    };

    it('accepts an active device key and changes nothing', async () => {
      const tx = readOnlyTxFinding([deviceKey]);

      await expect(
        service.assertKeyCanBeDeactivated(2),
      ).resolves.toBeUndefined();

      expect(tx.update).not.toHaveBeenCalled();
      expect(tx.delete).not.toHaveBeenCalled();
      expect(tx.execute).not.toHaveBeenCalled();
    });

    it.each([
      ['a key the user does not have', [], NotFoundException],
      [
        'a key that is not a device key',
        [{ ...deviceKey, keyType: 'recovery' }],
        BadRequestException,
      ],
      [
        'a key that is already deactivated',
        [{ ...deviceKey, isActive: false }],
        ConflictException,
      ],
    ])('refuses %s, as deactivateKey does', async (_case, keys, refusal) => {
      readOnlyTxFinding(keys);

      await expect(service.assertKeyCanBeDeactivated(2)).rejects.toThrow(
        refusal,
      );
      await expect(service.deactivateKey(2)).rejects.toThrow(refusal);
    });
  });

  // =========================================================================
  // getMyKeys with active filter
  // =========================================================================

  describe('getMyKeys', () => {
    it('should return all keys when no filter', async () => {
      const allKeys = [
        { keyVersion: 1, isActive: true },
        { keyVersion: 2, isActive: false },
      ];

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                orderBy: jest.fn().mockResolvedValue(allKeys),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.getMyKeys();
      expect(result).toEqual(allKeys);
    });

    it('should filter by active when specified', async () => {
      const activeKeys = [{ keyVersion: 1, isActive: true }];

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                orderBy: jest.fn().mockResolvedValue(activeKeys),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.getMyKeys({ active: true });
      expect(result).toEqual(activeKeys);
    });
  });

  // =========================================================================
  // getUserKeys with includeInactive
  // =========================================================================

  describe('getUserKeys', () => {
    it('should return only active keys by default', async () => {
      const activeKeys = [{ keyVersion: 1, isActive: true }];

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                orderBy: jest.fn().mockResolvedValue(activeKeys),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.getUserKeys('other-user');
      expect(result).toEqual(activeKeys);
    });

    it('should return all keys when includeInactive is true', async () => {
      const allKeys = [
        { keyVersion: 1, isActive: true },
        { keyVersion: 2, isActive: false },
      ];

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                orderBy: jest.fn().mockResolvedValue(allKeys),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.getUserKeys('other-user', {
        includeInactive: true,
      });
      expect(result).toEqual(allKeys);
    });
  });

  // =========================================================================
  // getUserKeysByEmail
  // =========================================================================

  describe('getUserKeysByEmail', () => {
    it('should return found: false when no keys exist', async () => {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                  orderBy: jest.fn().mockResolvedValue([]),
                }),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.getUserKeysByEmail('nobody@test.com');
      expect(result).toEqual({ found: false });
    });

    it('should return userId and keys without PII when user found', async () => {
      const rows = [
        {
          publicKey: 'pk1',
          keyVersion: 2,
          keyType: 'device',
          isActive: true,
          userId: 'user-456',
        },
        {
          publicKey: 'pk2',
          keyVersion: 1,
          keyType: 'recovery',
          isActive: true,
          userId: 'user-456',
        },
      ];

      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                  orderBy: jest.fn().mockResolvedValue(rows),
                }),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.getUserKeysByEmail('jane@test.com');
      expect(result).toEqual({
        found: true,
        userId: 'user-456',
        keys: [
          {
            publicKey: 'pk1',
            keyVersion: 2,
            keyType: 'device',
            isActive: true,
          },
          {
            publicKey: 'pk2',
            keyVersion: 1,
            keyType: 'recovery',
            isActive: true,
          },
        ],
      });

      // Should not contain firstName, lastName, or deviceLabel
      expect(result).not.toHaveProperty('firstName');
      expect(result).not.toHaveProperty('lastName');
      if ('keys' in result && result.keys) {
        for (const key of result.keys) {
          expect(key).not.toHaveProperty('deviceLabel');
        }
      }
    });
  });

  // =========================================================================
  // getEscrowPublicKey
  // =========================================================================

  describe('getEscrowPublicKey', () => {
    it('should return the KMS public key', async () => {
      mockKmsService.getPublicKey.mockResolvedValue('base64-public-key');

      const result = await service.getEscrowPublicKey();

      expect(result).toEqual({ publicKey: 'base64-public-key' });
      expect(mockKmsService.getPublicKey).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // setupEncryption
  // =========================================================================

  describe('setupEncryption', () => {
    const dto: SetupEncryptionDto = {
      publicKey: 'test-public-key',
      planId: 'plan-123',
      encryptedDek: 'encrypted-dek-data',
      deviceLabel: 'My Phone',
    };

    it('should register key and store DEK for owned plan', async () => {
      const mockKey = { keyVersion: 1 };
      const mockDek = { id: 'dek-1' };

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Call 1: plan ownership check → found
          // Call 2: existing key check → not found
          // Call 3: the user's key version floor → no key was ever deleted
          select: jest
            .fn()
            .mockReturnValueOnce(mockSelectChain([{ id: 'plan-123' }]))
            .mockReturnValueOnce(mockSelectChain([]))
            .mockReturnValueOnce(mockSelectChain([{ keyVersionFloor: 0 }])),
          // The user's key lock
          execute: jest.fn().mockResolvedValue({ rows: [] }),
          insert: jest.fn().mockReturnValue({
            values: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([mockKey]),
            }),
          }),
        };
        // insert is called twice (userKeys then encryptedDeks) but both
        // use the same mock chain since returning() resolves differently
        // per call — we handle this by mocking insert to return once for
        // key and once for dek
        tx.insert = jest
          .fn()
          .mockReturnValueOnce({
            values: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([mockKey]),
            }),
          })
          .mockReturnValueOnce({
            values: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([mockDek]),
            }),
          });
        return cb(tx);
      });

      const result = await service.setupEncryption(dto);
      expect(result).toEqual({ keyVersion: 1, dekId: 'dek-1' });
    });

    it('gives the key the next unused version when every earlier key was deleted', async () => {
      const insertedValues: { keyVersion: number }[] = [];
      const steps: string[] = [];
      mockDbService.rls.mockImplementation(async (cb) => {
        const insertChain = (returned: unknown) => ({
          values: jest.fn((values: { keyVersion: number }) => {
            insertedValues.push(values);
            return { returning: jest.fn().mockResolvedValue([returned]) };
          }),
        });
        const tx = {
          // Plan found, no key left, and keys up to version 4 were deleted
          select: jest
            .fn()
            .mockReturnValueOnce(mockSelectChain([{ id: 'plan-123' }]))
            .mockReturnValueOnce(mockSelectChain([]))
            .mockReturnValueOnce(mockSelectChain([{ keyVersionFloor: 4 }])),
          execute: jest.fn((query: unknown) => {
            if (isUserKeyLock(query)) steps.push('lock');
            return Promise.resolve({ rows: [] });
          }),
          insert: jest
            .fn()
            .mockReturnValueOnce(insertChain({ keyVersion: 5 }))
            .mockReturnValueOnce(insertChain({ id: 'dek-1' })),
        };
        const select = tx.select;
        tx.select = jest.fn((...args: unknown[]) => {
          steps.push('select');
          return select(...args) as unknown;
        });
        return cb(tx);
      });

      await service.setupEncryption(dto);

      // The key and its DEK copy carry the same new version
      expect(insertedValues.map((values) => values.keyVersion)).toEqual([5, 5]);
      // The lock is held before the account's keys and floor are read
      expect(steps).toEqual(['select', 'lock', 'select', 'select']);
    });

    it('should throw NotFoundException if plan not owned', async () => {
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue(mockSelectChain([])),
        };
        return cb(tx);
      });

      await expect(service.setupEncryption(dto)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ConflictException if keys already exist', async () => {
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Call 1: plan ownership → found
          // Call 2: existing key check → already exists
          select: jest
            .fn()
            .mockReturnValueOnce(mockSelectChain([{ id: 'plan-123' }]))
            .mockReturnValueOnce(mockSelectChain([{ id: 'existing-key' }])),
          execute: jest.fn().mockResolvedValue({ rows: [] }),
        };
        return cb(tx);
      });

      await expect(service.setupEncryption(dto)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  // =========================================================================
  // registerPublicKey and deleteKey: key versions are never reused
  // =========================================================================

  /** The literal SQL text of a `sql` template, without its parameters. */
  const sqlText = (query: unknown): string =>
    (query as { queryChunks: { value?: unknown }[] }).queryChunks
      .flatMap((chunk) => (Array.isArray(chunk?.value) ? chunk.value : []))
      .join('');

  /** The string parameters of a `sql` template, in order. */
  const sqlStringParams = (query: unknown): string[] =>
    (query as { queryChunks: unknown[] }).queryChunks.filter(
      (chunk): chunk is string => typeof chunk === 'string',
    );

  /**
   * True for the statement that takes the key lock on the signed-in user's
   * row (`user-123`, from the mocked request context) and on no other row.
   */
  const isUserKeyLock = (query: unknown): boolean =>
    /FROM users WHERE id = .*FOR NO KEY UPDATE/.test(sqlText(query)) &&
    sqlStringParams(query).join() === 'user-123';

  describe('registerPublicKey', () => {
    it.each([
      { case: 'no key was deleted', newest: 2, floor: 0, expected: 3 },
      { case: 'the newest key was deleted', newest: 2, floor: 3, expected: 4 },
      { case: 'an older key was deleted', newest: 5, floor: 3, expected: 6 },
    ])(
      'gives the next unused version when $case',
      async ({ newest, floor, expected }) => {
        let insertedKeyVersion: number | undefined;
        const statements: unknown[] = [];
        mockDbService.rls.mockImplementation(async (cb) => {
          const tx = {
            // The user's key lock, then the user's keys, newest first
            execute: jest.fn((query: unknown) => {
              statements.push(query);
              return Promise.resolve({ rows: [{ key_version: newest }] });
            }),
            select: jest
              .fn()
              .mockReturnValue(mockSelectChain([{ keyVersionFloor: floor }])),
            insert: jest.fn().mockReturnValue({
              values: jest.fn((values: { keyVersion: number }) => {
                insertedKeyVersion = values.keyVersion;
                return { returning: jest.fn().mockResolvedValue([values]) };
              }),
            }),
          };
          return cb(tx);
        });

        await service.registerPublicKey({
          publicKey: 'another-device',
          keyType: 'device',
        });

        expect(insertedKeyVersion).toBe(expected);
        // The lock comes before anything is read
        expect(statements.map(isUserKeyLock)).toEqual([true, false]);
      },
    );
  });

  describe('deleteKey', () => {
    /**
     * A transaction for deleteKey.
     * @param deletedKeys the rows the key delete returns
     * @param retiredUsers the rows the floor update on `users` returns
     */
    const txForDeleteKey = (
      deletedKeys: unknown[],
      retiredUsers: unknown[] = [{ id: 'user-123' }],
    ) => {
      const steps: string[] = [];
      const setFloor = jest.fn().mockReturnValue({
        where: jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue(retiredUsers),
        }),
      });
      const tx = {
        delete: jest.fn(() => {
          steps.push('delete');
          return {
            // The key delete reads its rows back; the copy deletes don't.
            where: jest.fn().mockReturnValue(
              Object.assign(Promise.resolve([]), {
                returning: jest.fn().mockResolvedValue(deletedKeys),
              }),
            ),
          };
        }),
        update: jest.fn(() => {
          steps.push('update');
          return { set: setFloor };
        }),
        execute: jest.fn((query: unknown) => {
          if (isUserKeyLock(query)) steps.push('lock');
          return Promise.resolve({ rows: [] });
        }),
      };
      return { tx, steps, setFloor };
    };

    it('retires the version of the key it deletes, then removes its copies', async () => {
      const { tx, steps, setFloor } = txForDeleteKey([{ keyVersion: 2 }]);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      const result = await service.deleteKey(2);

      expect(result).toEqual({ deleted: true, keyVersion: 2 });
      // The user's key lock, the key, the floor on the user row, the user's
      // own device copies, then the copies other owners shared with the key
      expect(steps).toEqual(['lock', 'delete', 'update', 'delete', 'delete']);
      // The floor only ever goes up: deleting an older key after a newer
      // one must not bring the newer version back. It is raised to the
      // deleted version itself.
      const [{ keyVersionFloor }] = setFloor.mock.calls[0] as [
        { keyVersionFloor: { queryChunks: unknown[] } },
      ];
      expect(sqlText(keyVersionFloor)).toBe('GREATEST(, )');
      expect(
        keyVersionFloor.queryChunks.filter(
          (chunk) => typeof chunk === 'number',
        ),
      ).toEqual([2]);
    });

    it('fails, so the delete is rolled back, when the version could not be retired', async () => {
      const { tx } = txForDeleteKey([{ keyVersion: 2 }], []);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(service.deleteKey(2)).rejects.toThrow(
        InternalServerErrorException,
      );
      // Only the key delete ran; no copies were touched
      expect(tx.delete).toHaveBeenCalledTimes(1);
    });

    it('retires nothing when there is no such device key', async () => {
      const { tx } = txForDeleteKey([]);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(service.deleteKey(9)).rejects.toThrow(NotFoundException);
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('takes the lock before it looks for the key', async () => {
      const { tx, steps } = txForDeleteKey([]);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(service.deleteKey(9)).rejects.toThrow(NotFoundException);
      expect(steps).toEqual(['lock', 'delete']);
    });
  });

  // =========================================================================
  // enableEscrow
  // =========================================================================

  describe('enableEscrow', () => {
    const dto: EnableEscrowDto = {
      planId: 'plan-123',
      encryptedDek: 'client-rsa-oaep-ciphertext',
    };

    it('should verify ciphertext via KMS and store client-encrypted DEK', async () => {
      const mockDek = {
        id: 'dek-1',
        planId: 'plan-123',
        ownerId: 'user-123',
        recipientId: 'user-123',
        dekType: 'escrow',
        encryptedDek: 'client-rsa-oaep-ciphertext',
        keyVersion: 0,
      };

      // Mock KMS trial decryption (verification step)
      mockKmsService.decryptDek.mockResolvedValue(Buffer.from('plaintext-dek'));

      // enableEscrow makes two db.rls calls:
      // 1st: plan ownership check
      // 2nd: DEK insert
      mockDbService.rls
        .mockImplementationOnce(async (cb) => {
          const tx = {
            select: jest
              .fn()
              .mockReturnValue(mockSelectChain([{ id: 'plan-123' }])),
          };
          return cb(tx);
        })
        .mockImplementationOnce(async (cb) => {
          const tx = {
            insert: jest.fn().mockReturnValue({
              values: jest.fn().mockReturnValue({
                onConflictDoUpdate: jest.fn().mockReturnValue({
                  returning: jest.fn().mockResolvedValue([mockDek]),
                }),
              }),
            }),
          };
          return cb(tx);
        });

      // Mock bypassRls for the email notification
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest
                .fn()
                .mockResolvedValue([
                  { email: 'test@test.com', firstName: 'Test' },
                ]),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.enableEscrow(dto);

      expect(result).toEqual({ id: 'dek-1', enabled: true });
      expect(mockKmsService.decryptDek).toHaveBeenCalledTimes(1);
    });

    it('should throw NotFoundException if plan not owned', async () => {
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue(mockSelectChain([])),
        };
        return cb(tx);
      });

      await expect(service.enableEscrow(dto)).rejects.toThrow(
        NotFoundException,
      );
      // KMS should NOT be called when plan ownership fails
      expect(mockKmsService.decryptDek).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // storeEncryptedDek
  // =========================================================================

  describe('storeEncryptedDek', () => {
    it('should send push notification when storing a contact DEK for another user', async () => {
      const dto: StoreEncryptedDekDto = {
        planId: 'plan-1',
        recipientId: 'other-user',
        dekType: 'contact',
        encryptedDek: 'enc',
        keyVersion: 1,
      };

      const mockDek = {
        id: 'dek-1',
        planId: 'plan-1',
        ownerId: 'user-123',
        recipientId: 'other-user',
        dekType: 'contact',
        encryptedDek: 'enc',
        keyVersion: 1,
      };

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Call 1: plan ownership check → found
          // Call 2: trusted contact check → found
          select: jest
            .fn()
            .mockReturnValueOnce(mockSelectChain([{ id: 'plan-1' }]))
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                where: jest.fn().mockReturnValue({
                  limit: jest.fn().mockResolvedValue([{ id: 'tc-1' }]),
                }),
              }),
            }),
          insert: jest.fn().mockReturnValue({
            values: jest.fn().mockReturnValue({
              onConflictDoUpdate: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([mockDek]),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      // bypassRls for the notification owner lookup
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest
                .fn()
                .mockResolvedValue([{ firstName: 'Test', lastName: 'User' }]),
            }),
          }),
        };
        return cb(tx);
      });

      await service.storeEncryptedDek(dto);

      await flushPromises();

      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'other-user',
        'Plan Access Granted',
        expect.stringContaining('plan'),
        expect.objectContaining({ type: 'dek_shared', planId: 'plan-1' }),
      );
    });

    it('should not send push notification for own device DEK', async () => {
      const dto: StoreEncryptedDekDto = {
        planId: 'plan-1',
        recipientId: 'user-123',
        dekType: 'device',
        encryptedDek: 'enc',
        keyVersion: 1,
      };

      const mockDek = {
        id: 'dek-1',
        planId: 'plan-1',
        ownerId: 'user-123',
        recipientId: 'user-123',
        dekType: 'device',
        encryptedDek: 'enc',
        keyVersion: 1,
      };

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Only plan ownership check (no contact check for own device DEK)
          select: jest
            .fn()
            .mockReturnValue(mockSelectChain([{ id: 'plan-1' }])),
          insert: jest.fn().mockReturnValue({
            values: jest.fn().mockReturnValue({
              onConflictDoUpdate: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([mockDek]),
              }),
            }),
          }),
        };
        return cb(tx);
      });

      await service.storeEncryptedDek(dto);

      expect(mockPushNotificationsService.sendToUser).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException if plan not owned', async () => {
      const dto: StoreEncryptedDekDto = {
        planId: 'plan-1',
        recipientId: 'user-123',
        dekType: 'device',
        encryptedDek: 'enc',
        keyVersion: 1,
      };

      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue(mockSelectChain([])),
        };
        return cb(tx);
      });

      await expect(service.storeEncryptedDek(dto)).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  // =========================================================================
  // deleteContactDekCopy
  // =========================================================================

  describe('deleteContactDekCopy', () => {
    it('should return true when DEK copies are deleted', async () => {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([{ userId: 'owner-1' }]),
            }),
          }),
          delete: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([{ id: 'dek-1' }]),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.deleteContactDekCopy(
        'plan-1',
        'recipient-1',
      );
      expect(result).toBe(true);
    });

    it('should return false when plan not found', async () => {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([]),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.deleteContactDekCopy(
        'plan-1',
        'recipient-1',
      );
      expect(result).toBe(false);
    });

    it('should return false when no DEK copies exist', async () => {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([{ userId: 'owner-1' }]),
            }),
          }),
          delete: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([]),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.deleteContactDekCopy(
        'plan-1',
        'recipient-1',
      );
      expect(result).toBe(false);
    });
  });

  // =========================================================================
  // resolveUserIdByEmail
  // =========================================================================

  describe('resolveUserIdByEmail', () => {
    it('should return userId when user found', async () => {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([{ id: 'user-456' }]),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.resolveUserIdByEmail('jane@test.com');
      expect(result).toBe('user-456');
    });

    it('should return null when user not found', async () => {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([]),
            }),
          }),
        };
        return cb(tx);
      });

      const result = await service.resolveUserIdByEmail('nobody@test.com');
      expect(result).toBeNull();
    });
  });
});
