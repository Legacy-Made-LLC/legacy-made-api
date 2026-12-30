import { Test, TestingModule } from '@nestjs/testing';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
import { PlanAccessService } from '../plan-access/plan-access.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { KmsService } from './kms.service';
import { SetupEncryptionDto } from './dto/setup-encryption.dto';
import { EnableEscrowDto } from './dto/enable-escrow.dto';
import { StoreEncryptedDekDto } from './dto/store-encrypted-dek.dto';
import { InitiateRecoveryDto } from './dto/initiate-recovery.dto';
import { RotateDeksDto } from './dto/rotate-deks.dto';

/** Helper: creates a chainable mock that resolves to `result` at the terminal method. */
function mockSelectChain(result: unknown[]) {
  return {
    from: jest.fn().mockReturnValue({
      where: jest.fn().mockResolvedValue(result),
    }),
  };
}

/**
 * Helper: a select that answers `result` however the query is finished
 * (`.where()`, `.where().limit()`, `.where().orderBy().limit()`).
 */
function mockSelectRows(result: unknown[]) {
  const query = {
    from: jest.fn(),
    where: jest.fn(),
    orderBy: jest.fn(),
    limit: jest.fn(),
    then: (resolve: (rows: unknown[]) => unknown) => resolve(result),
  };
  query.from.mockReturnValue(query);
  query.where.mockReturnValue(query);
  query.orderBy.mockReturnValue(query);
  query.limit.mockReturnValue(query);
  return query;
}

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

/**
 * Helper: a select that locks the rows it reads, `.where().for()`.
 *
 * @param result the rows it answers
 * @returns the select chain, with `where` and `lock` (the `.for()` call) to
 *   assert on
 */
function mockLockingSelect(result: unknown[]) {
  const lock = jest.fn((strength: string) => {
    void strength;
    return Promise.resolve(result);
  });
  const where = jest.fn((condition: SQL) => {
    void condition;
    return { for: lock };
  });
  return { from: jest.fn().mockReturnValue({ where }), where, lock };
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

  // Default: the plan in the request is not deleted.
  const mockPlanAccessService = {
    isPlanDeleted: jest.fn().mockResolvedValue(false),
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
        { provide: PlanAccessService, useValue: mockPlanAccessService },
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
  // registerPublicKey
  // =========================================================================

  describe('registerPublicKey', () => {
    /**
     * A transaction for one registration.
     * @param newestKeyVersion the user's highest key version; null for none
     * @param keyVersionFloor the highest version of a key the user deleted
     */
    const txForRegistration = (
      newestKeyVersion: number | null,
      keyVersionFloor = 0,
    ) => {
      const values = jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ keyVersion: 0 }]),
      });
      return {
        // The user's key lock
        execute: jest.fn().mockResolvedValue({ rows: [] }),
        values,
        // Select 1: the user row (waitForUserRow, before the transaction)
        // Select 2: the newest key version, read under the lock
        // Select 3: the user's key version floor
        select: jest
          .fn()
          .mockReturnValueOnce(mockSelectRows([{ id: 'user-123' }]))
          .mockReturnValueOnce(
            mockSelectRows(
              newestKeyVersion === null
                ? []
                : [{ keyVersion: newestKeyVersion }],
            ),
          )
          .mockReturnValueOnce(mockSelectRows([{ keyVersionFloor }])),
        insert: jest.fn().mockReturnValue({ values }),
      };
    };

    it('gives an account with keys the next key version', async () => {
      const tx = txForRegistration(2);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await service.registerPublicKey({ publicKey: 'pk', keyType: 'device' });

      expect(tx.values).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 3, keyType: 'device' }),
      );
    });

    it.each([
      ['the newest key was deleted', 2, 3, 4],
      ['an older key was deleted', 5, 3, 6],
      ['every key was deleted', null, 4, 5],
    ])(
      'never gives out a deleted key version again when %s',
      async (_label, newestKeyVersion, keyVersionFloor, expectedVersion) => {
        const tx = txForRegistration(newestKeyVersion, keyVersionFloor);
        mockDbService.rls.mockImplementation(async (cb) => cb(tx));

        await service.registerPublicKey({ publicKey: 'pk', keyType: 'device' });

        expect(tx.values).toHaveBeenCalledWith(
          expect.objectContaining({ keyVersion: expectedVersion }),
        );
      },
    );

    it("takes the user's key lock before reading the key versions", async () => {
      const tx = txForRegistration(2);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await service.registerPublicKey({ publicKey: 'pk', keyType: 'device' });

      expect(tx.execute).toHaveBeenCalledTimes(1);
      expect(isUserKeyLock(tx.execute.mock.calls[0][0])).toBe(true);
      // The key-version read is the second select; the lock comes before it.
      expect(tx.execute.mock.invocationCallOrder[0]).toBeLessThan(
        tx.select.mock.invocationCallOrder[1],
      );
    });

    it('waits for the user row outside the transaction that registers', async () => {
      const tx = txForRegistration(null);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await service.registerPublicKey({ publicKey: 'pk', keyType: 'device' });

      // One short transaction for the user row, then the registration.
      expect(mockDbService.rls).toHaveBeenCalledTimes(2);
      // The user row is read before the lock is taken.
      expect(tx.select.mock.invocationCallOrder[0]).toBeLessThan(
        tx.execute.mock.invocationCallOrder[0],
      );
    });

    it('registers a first device key as version 1', async () => {
      const tx = txForRegistration(null);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await service.registerPublicKey({ publicKey: 'pk', keyType: 'device' });

      expect(tx.values).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 1, keyType: 'device' }),
      );
    });

    it('refuses a recovery key as the first key', async () => {
      const tx = txForRegistration(null);
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(
        service.registerPublicKey({ publicKey: 'pk', keyType: 'recovery' }),
      ).rejects.toThrow(NotFoundException);
      expect(tx.insert).not.toHaveBeenCalled();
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

    /**
     * A transaction for one setup call.
     * @param plan the plan row found, or null when the user doesn't own it
     * @param planHasDek whether the plan already has a DEK copy
     * @param newestKeyVersion the user's highest key version; null for none
     * @param sameKeyVersion the version of this device's key when it is
     *   already registered; null when it isn't
     * @param sameKeyLabel the label stored with that key; null for none
     */
    const txForSetup = ({
      plan = { id: 'plan-123', e2eeEnabled: false },
      planHasDek = false,
      newestKeyVersion = null,
      sameKeyVersion = null,
      sameKeyLabel = 'Phone',
      keyVersionFloor = 0,
    }: {
      plan?: { id: string; e2eeEnabled: boolean } | null;
      planHasDek?: boolean;
      newestKeyVersion?: number | null;
      sameKeyVersion?: number | null;
      sameKeyLabel?: string | null;
      keyVersionFloor?: number;
    }) => {
      const keyValues = jest.fn().mockResolvedValue(undefined);
      // The label written to an already registered key
      const labelSet = jest.fn().mockReturnValue({
        where: jest.fn().mockResolvedValue(undefined),
      });
      const dekValues = jest.fn().mockReturnValue({
        returning: jest.fn().mockResolvedValue([{ id: 'dek-1' }]),
      });
      return {
        // The user's key lock
        execute: jest.fn().mockResolvedValue({ rows: [] }),
        keyValues,
        dekValues,
        labelSet,
        update: jest.fn().mockReturnValue({ set: labelSet }),
        // Select 1: the plan. Select 2: a DEK copy for the plan.
        // Select 3: this device's key, if already registered.
        // Select 4: the newest key version (skipped when select 3 finds one).
        select: jest
          .fn()
          .mockReturnValueOnce(mockSelectRows(plan ? [plan] : []))
          .mockReturnValueOnce(
            mockSelectRows(planHasDek ? [{ id: 'dek-0' }] : []),
          )
          .mockReturnValueOnce(
            mockSelectRows(
              sameKeyVersion === null
                ? []
                : [
                    {
                      id: 'key-row-1',
                      keyVersion: sameKeyVersion,
                      deviceLabel: sameKeyLabel,
                    },
                  ],
            ),
          )
          .mockReturnValueOnce(
            mockSelectRows(
              newestKeyVersion === null
                ? []
                : [{ keyVersion: newestKeyVersion }],
            ),
          )
          .mockReturnValueOnce(mockSelectRows([{ keyVersionFloor }])),
        // Insert 1: the key. Insert 2: the DEK copy.
        insert: jest
          .fn()
          .mockReturnValueOnce({ values: keyValues })
          .mockReturnValueOnce({ values: dekValues }),
      };
    };

    it('never gives a new key the version of a deleted one', async () => {
      const tx = txForSetup({ newestKeyVersion: 1, keyVersionFloor: 2 });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      const result = await service.setupEncryption(dto);

      expect(result).toEqual({ keyVersion: 3, dekId: 'dek-1' });
    });

    it('should register key and store DEK for owned plan', async () => {
      const tx = txForSetup({});
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      const result = await service.setupEncryption(dto);

      expect(result).toEqual({ keyVersion: 1, dekId: 'dek-1' });
      expect(tx.keyValues).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 1, keyType: 'device' }),
      );
      expect(tx.dekValues).toHaveBeenCalledWith(
        expect.objectContaining({ planId: 'plan-123', keyVersion: 1 }),
      );
    });

    it('gives the key the next unused version when every earlier key was deleted', async () => {
      // No key left, and keys up to version 4 were deleted
      const tx = txForSetup({ newestKeyVersion: null, keyVersionFloor: 4 });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      const result = await service.setupEncryption(dto);

      // The key and its DEK copy carry the same new version
      expect(result).toEqual({ keyVersion: 5, dekId: 'dek-1' });
      expect(tx.keyValues).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 5 }),
      );
      expect(tx.dekValues).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 5 }),
      );
    });

    it("takes the user's key lock before reading the plan's copies, the keys and the floor", async () => {
      const tx = txForSetup({ newestKeyVersion: 1, keyVersionFloor: 2 });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await service.setupEncryption(dto);

      expect(tx.execute).toHaveBeenCalledTimes(1);
      expect(isUserKeyLock(tx.execute.mock.calls[0][0])).toBe(true);
      // Select 1 finds the plan; everything after it is read under the lock.
      const lockOrder = tx.execute.mock.invocationCallOrder[0];
      expect(tx.select.mock.invocationCallOrder[0]).toBeLessThan(lockOrder);
      expect(lockOrder).toBeLessThan(tx.select.mock.invocationCallOrder[1]);
    });

    it('should throw NotFoundException if plan not owned', async () => {
      const tx = txForSetup({ plan: null });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(service.setupEncryption(dto)).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw ConflictException if the plan already has a DEK copy', async () => {
      const tx = txForSetup({ planHasDek: true, newestKeyVersion: 1 });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(service.setupEncryption(dto)).rejects.toThrow(
        ConflictException,
      );
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('should throw ConflictException if the plan is marked encrypted', async () => {
      const tx = txForSetup({
        plan: { id: 'plan-123', e2eeEnabled: true },
      });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await expect(service.setupEncryption(dto)).rejects.toThrow(
        ConflictException,
      );
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('sets up a plan with no DEK for an account that already has a key', async () => {
      // The first key was registered without a plan (version 1).
      const tx = txForSetup({ newestKeyVersion: 1 });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      const result = await service.setupEncryption(dto);

      expect(result).toEqual({ keyVersion: 2, dekId: 'dek-1' });
      expect(tx.keyValues).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 2 }),
      );
      expect(tx.dekValues).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 2 }),
      );
    });

    it("keeps the key's version when this device's key is already registered", async () => {
      const tx = txForSetup({ newestKeyVersion: 3, sameKeyVersion: 2 });
      // Only the DEK copy is inserted.
      tx.insert = jest.fn().mockReturnValueOnce({ values: tx.dekValues });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      const result = await service.setupEncryption(dto);

      expect(result).toEqual({ keyVersion: 2, dekId: 'dek-1' });
      expect(tx.keyValues).not.toHaveBeenCalled();
      expect(tx.dekValues).toHaveBeenCalledWith(
        expect.objectContaining({ keyVersion: 2 }),
      );
      // The key already has a label, so it is left alone.
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('labels an already registered key that has no label', async () => {
      const tx = txForSetup({
        newestKeyVersion: 1,
        sameKeyVersion: 1,
        sameKeyLabel: null,
      });
      tx.insert = jest.fn().mockReturnValueOnce({ values: tx.dekValues });
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));

      await service.setupEncryption(dto);

      expect(tx.labelSet).toHaveBeenCalledWith({ deviceLabel: 'My Phone' });
    });
  });

  // =========================================================================
  // deleteKey: the deleted key's version is retired
  // =========================================================================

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
      // 2nd: the same check again, then the DEK insert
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
            select: jest
              .fn()
              .mockReturnValue(mockSelectChain([{ id: 'plan-123' }])),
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

    it('should store nothing and send no email when the plan is deleted during the KMS call', async () => {
      mockKmsService.decryptDek.mockResolvedValue(Buffer.from('plaintext-dek'));
      const insert = jest.fn();
      const secondCheck = jest.fn().mockReturnValue(mockSelectChain([]));
      mockDbService.rls
        // Before the KMS call the plan is live.
        .mockImplementationOnce(async (cb) =>
          cb({
            select: jest
              .fn()
              .mockReturnValue(mockSelectChain([{ id: 'plan-123' }])),
          }),
        )
        // In the transaction that writes, it no longer is.
        .mockImplementationOnce(async (cb) =>
          cb({ select: secondCheck, insert }),
        );

      await expect(service.enableEscrow(dto)).rejects.toThrow(
        new NotFoundException('Plan not found'),
      );

      expect(mockKmsService.decryptDek).toHaveBeenCalledTimes(1);
      expect(secondCheck).toHaveBeenCalledTimes(1);
      expect(insert).not.toHaveBeenCalled();
      expect(
        mockEmailService.sendEscrowEnabledNotification,
      ).not.toHaveBeenCalled();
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
            .mockReturnValueOnce(mockLockingSelect([{ id: 'plan-1' }]))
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

      const planLookup = mockLockingSelect([{ id: 'plan-1' }]);
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Only plan ownership check (no contact check for own device DEK)
          select: jest.fn().mockReturnValue(planLookup),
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
      // The plan's row is held until the copy is written, so the plan
      // can't be deleted in between.
      expect(planLookup.lock).toHaveBeenCalledWith('share');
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
          select: jest.fn().mockReturnValue(mockLockingSelect([])),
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

  // =========================================================================
  // Plan naming in notifications (self vs dependent plans)
  // =========================================================================

  describe('plan naming in notifications', () => {
    const selfPlan = {
      id: 'plan-123',
      planType: 'self',
      forName: null,
      forLastName: null,
      forCalledName: null,
    };

    const dependentPlan = {
      id: 'plan-123',
      planType: 'dependent',
      forName: 'Linda',
      forLastName: 'Rivera',
      forCalledName: 'Mom',
    };

    /**
     * Makes the notification's user lookup return the plan's owner.
     * @param firstName the owner's first name; null for an account with none
     */
    function mockOwnerLookup(firstName: string | null = 'Sam') {
      mockDbService.bypassRls.mockImplementation(async (cb) => {
        const tx = {
          select: jest
            .fn()
            .mockReturnValue(
              mockSelectChain([{ email: 'sam@test.com', firstName }]),
            ),
        };
        return cb(tx);
      });
    }

    describe('enableEscrow', () => {
      const dto: EnableEscrowDto = {
        planId: 'plan-123',
        encryptedDek: 'client-rsa-oaep-ciphertext',
      };

      /** Runs enableEscrow against a plan row; see the two rls calls above. */
      async function enableEscrowFor(plan: Record<string, unknown>) {
        mockKmsService.decryptDek.mockResolvedValue(Buffer.from('dek'));
        mockDbService.rls
          .mockImplementationOnce(async (cb) =>
            cb({ select: jest.fn().mockReturnValue(mockSelectChain([plan])) }),
          )
          .mockImplementationOnce(async (cb) =>
            cb({
              select: jest.fn().mockReturnValue(mockSelectChain([plan])),
              insert: jest.fn().mockReturnValue({
                values: jest.fn().mockReturnValue({
                  onConflictDoUpdate: jest.fn().mockReturnValue({
                    returning: jest.fn().mockResolvedValue([{ id: 'dek-1' }]),
                  }),
                }),
              }),
            }),
          );
        mockOwnerLookup();

        await service.enableEscrow(dto);
        await flushPromises();
      }

      it('does not name the plan for a self plan', async () => {
        await enableEscrowFor(selfPlan);

        expect(
          mockEmailService.sendEscrowEnabledNotification,
        ).toHaveBeenCalledWith({
          to: 'sam@test.com',
          firstName: 'Sam',
          enabledAt: expect.any(Date),
          planSubjectName: undefined,
        });
      });

      it("names a dependent plan by the owner's name for its subject", async () => {
        await enableEscrowFor(dependentPlan);

        expect(
          mockEmailService.sendEscrowEnabledNotification,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            to: 'sam@test.com',
            planSubjectName: 'Mom',
          }),
        );
      });
    });

    describe('revokeEscrow', () => {
      /** Runs revokeEscrow; the plan lookup in the transaction returns `plan`. */
      async function revokeEscrowFor(plan: Record<string, unknown>) {
        mockDbService.rls.mockImplementationOnce(async (cb) =>
          cb({
            delete: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([{ id: 'dek-1' }]),
              }),
            }),
            insert: jest.fn().mockReturnValue({ values: jest.fn() }),
            select: jest.fn().mockReturnValue(mockSelectChain([plan])),
          }),
        );
        mockOwnerLookup();

        const result = await service.revokeEscrow('plan-123');
        await flushPromises();
        return result;
      }

      it('does not name the plan for a self plan', async () => {
        const result = await revokeEscrowFor(selfPlan);

        expect(result).toEqual({ revoked: true });
        expect(
          mockEmailService.sendEscrowRevokedNotification,
        ).toHaveBeenCalledWith({
          to: 'sam@test.com',
          firstName: 'Sam',
          revokedAt: expect.any(Date),
          planSubjectName: undefined,
        });
      });

      it("names a dependent plan by the owner's name for its subject", async () => {
        const result = await revokeEscrowFor(dependentPlan);

        expect(result).toEqual({ revoked: true });
        expect(
          mockEmailService.sendEscrowRevokedNotification,
        ).toHaveBeenCalledWith(
          expect.objectContaining({
            to: 'sam@test.com',
            planSubjectName: 'Mom',
          }),
        );
      });

      it('throws NotFoundException when escrow is not enabled', async () => {
        mockDbService.rls.mockImplementationOnce(async (cb) =>
          cb({
            // The live-plan check finds the plan.
            select: jest
              .fn()
              .mockReturnValue(mockSelectChain([{ id: 'plan-123' }])),
            delete: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([]),
              }),
            }),
          }),
        );

        await expect(service.revokeEscrow('plan-123')).rejects.toThrow(
          NotFoundException,
        );
        expect(
          mockEmailService.sendEscrowRevokedNotification,
        ).not.toHaveBeenCalled();
      });

      it('answers "not enabled" for a deleted plan and keeps its escrow copy', async () => {
        const deleteCopies = jest.fn();
        const insertEvent = jest.fn();
        mockDbService.rls.mockImplementationOnce(async (cb) =>
          cb({
            // The live-plan check finds nothing: the plan is deleted.
            select: jest.fn().mockReturnValue(mockSelectChain([])),
            delete: deleteCopies,
            insert: insertEvent,
          }),
        );

        await expect(service.revokeEscrow('plan-123')).rejects.toThrow(
          'No escrow DEK found for this plan. Escrow not enabled.',
        );
        expect(deleteCopies).not.toHaveBeenCalled();
        expect(insertEvent).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendEscrowRevokedNotification,
        ).not.toHaveBeenCalled();
      });
    });

    describe('initiateRecovery', () => {
      const dto: InitiateRecoveryDto = {
        planId: 'plan-123',
        newPublicKey: 'new-public-key',
      };

      /**
       * Runs initiateRecovery; the plan lookup in the transaction returns `plan`.
       * @param ownerFirstName the owner's first name; null for none
       */
      async function initiateRecoveryFor(
        plan: Record<string, unknown>,
        ownerFirstName: string | null = 'Sam',
      ) {
        mockKmsService.decryptDek.mockResolvedValue(Buffer.from('dek'));
        mockDbService.rls
          // 1st: check the plan is live, log initiation, fetch the escrow
          // DEK, then the plan's name
          .mockImplementationOnce(async (cb) =>
            cb({
              insert: jest.fn().mockReturnValue({ values: jest.fn() }),
              select: jest
                .fn()
                .mockReturnValueOnce(mockSelectChain([{ id: 'plan-123' }]))
                .mockReturnValueOnce(
                  mockSelectChain([{ id: 'dek-1', encryptedDek: 'ZGVr' }]),
                )
                .mockReturnValueOnce(mockSelectChain([plan])),
            }),
          )
          // 2nd: log completion
          .mockImplementationOnce(async (cb) =>
            cb({ insert: jest.fn().mockReturnValue({ values: jest.fn() }) }),
          );
        mockOwnerLookup(ownerFirstName);

        const result = await service.initiateRecovery(dto);
        await flushPromises();
        return result;
      }

      it('does not name the plan for a self plan', async () => {
        const result = await initiateRecoveryFor(selfPlan);

        expect(result).toEqual({
          dekPlaintext: Buffer.from('dek').toString('base64'),
        });
        expect(mockEmailService.sendRecoveryNotification).toHaveBeenCalledWith(
          expect.objectContaining({
            to: 'sam@test.com',
            firstName: 'Sam',
            planSubjectName: undefined,
          }),
        );
      });

      it('still greets an owner with no first name as "there"', async () => {
        await initiateRecoveryFor(selfPlan, null);

        expect(mockEmailService.sendRecoveryNotification).toHaveBeenCalledWith(
          expect.objectContaining({ firstName: 'there' }),
        );
      });

      it("names a dependent plan by the owner's name for its subject", async () => {
        await initiateRecoveryFor(dependentPlan);

        expect(mockEmailService.sendRecoveryNotification).toHaveBeenCalledWith(
          expect.objectContaining({
            to: 'sam@test.com',
            planSubjectName: 'Mom',
          }),
        );
      });

      it('falls back to the first name when the owner set no called name', async () => {
        await initiateRecoveryFor({ ...dependentPlan, forCalledName: null });

        expect(mockEmailService.sendRecoveryNotification).toHaveBeenCalledWith(
          expect.objectContaining({ planSubjectName: 'Linda' }),
        );
      });

      it('answers "not enabled" for a deleted plan without asking KMS', async () => {
        const insertEvent = jest.fn();
        mockKmsService.decryptDek.mockClear();
        mockDbService.rls.mockImplementationOnce(async (cb) =>
          cb({
            // The live-plan check finds nothing: the plan is deleted.
            select: jest.fn().mockReturnValue(mockSelectChain([])),
            insert: insertEvent,
          }),
        );

        await expect(service.initiateRecovery(dto)).rejects.toThrow(
          'No escrow DEK found. Escrow not enabled.',
        );
        expect(insertEvent).not.toHaveBeenCalled();
        expect(mockKmsService.decryptDek).not.toHaveBeenCalled();
        expect(
          mockEmailService.sendRecoveryNotification,
        ).not.toHaveBeenCalled();
      });
    });

    describe('storeEncryptedDek', () => {
      const dto: StoreEncryptedDekDto = {
        planId: 'plan-123',
        recipientId: 'contact-user',
        dekType: 'contact',
        encryptedDek: 'enc',
        keyVersion: 1,
      };

      /**
       * Shares a contact DEK for `plan` and returns the columns the plan
       * lookup selected.
       * @param ownerFirstName the owner's first name; null for none
       */
      async function shareDekFor(
        plan: Record<string, unknown>,
        ownerFirstName: string | null = 'Sam',
      ) {
        const select = jest
          .fn()
          // Call 1: plan ownership check. Call 2: trusted contact check.
          .mockReturnValueOnce(mockLockingSelect([plan]))
          .mockReturnValueOnce({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn().mockResolvedValue([{ id: 'tc-1' }]),
              }),
            }),
          });
        mockDbService.rls.mockImplementationOnce(async (cb) =>
          cb({
            select,
            insert: jest.fn().mockReturnValue({
              values: jest.fn().mockReturnValue({
                onConflictDoUpdate: jest.fn().mockReturnValue({
                  returning: jest.fn().mockResolvedValue([{ id: 'dek-1' }]),
                }),
              }),
            }),
          }),
        );
        mockOwnerLookup(ownerFirstName);

        await service.storeEncryptedDek(dto);
        await flushPromises();

        const [planColumns] = select.mock.calls[0] as [Record<string, unknown>];
        return planColumns;
      }

      it("names the owner's plan for a self plan", async () => {
        await shareDekFor(selfPlan);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'contact-user',
          'Plan Access Granted',
          "You now have access to Sam's plan.",
          { type: 'dek_shared', planId: 'plan-123' },
        );
      });

      it('says who gave access to a dependent plan, and whose plan it is', async () => {
        await shareDekFor(dependentPlan);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'contact-user',
          'Plan Access Granted',
          "Sam gave you access to Linda's plan.",
          { type: 'dek_shared', planId: 'plan-123' },
        );
      });

      it.each([[null], [''], ['  ']])(
        'says "Someone" for a self plan whose owner has the first name %j',
        async (ownerFirstName) => {
          await shareDekFor(selfPlan, ownerFirstName);

          // Never "there's plan": "there" is only for greetings.
          expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
            'contact-user',
            'Plan Access Granted',
            "You now have access to Someone's plan.",
            { type: 'dek_shared', planId: 'plan-123' },
          );
        },
      );

      it('says "Someone" for a dependent plan whose owner has no first name', async () => {
        await shareDekFor(dependentPlan, null);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'contact-user',
          'Plan Access Granted',
          "Someone gave you access to Linda's plan.",
          { type: 'dek_shared', planId: 'plan-123' },
        );
      });

      it("does not load the owner's called name for the contact's push", async () => {
        const planColumns = await shareDekFor(dependentPlan);

        expect(planColumns).not.toHaveProperty('forCalledName');
        expect(planColumns).not.toHaveProperty('forEmail');
      });
    });
  });

  // =========================================================================
  // Key copies of a deleted plan
  // =========================================================================

  // Against a real database, for the owner and a trusted contact:
  // test/plan-delete.integration.e2e-spec.ts.
  describe('key copies of a deleted plan', () => {
    afterEach(() => {
      mockPlanAccessService.isPlanDeleted.mockReset().mockResolvedValue(false);
    });

    it('hands the recipient no copy, without reading any', async () => {
      mockPlanAccessService.isPlanDeleted.mockResolvedValue(true);

      await expect(
        service.getMyEncryptedDeks('owner-1', 'plan-123'),
      ).resolves.toEqual([]);

      expect(mockPlanAccessService.isPlanDeleted).toHaveBeenCalledWith(
        'plan-123',
      );
      expect(mockDbService.rls).not.toHaveBeenCalled();
    });

    it('still hands the recipient their copies of a live plan', async () => {
      const copies = [{ id: 'dek-1' }];
      const where = jest.fn().mockResolvedValue(copies);
      mockDbService.rls.mockImplementation(async (cb) =>
        cb({
          select: jest.fn().mockReturnThis(),
          from: jest.fn().mockReturnThis(),
          where,
        }),
      );

      await expect(
        service.getMyEncryptedDeks('owner-1', 'plan-123'),
      ).resolves.toBe(copies);
    });

    it('lists the owner only the copies of live plans', async () => {
      const where = jest.fn((condition: SQL) => {
        void condition;
        return Promise.resolve([{ dek: { id: 'dek-1' } }]);
      });
      mockDbService.rls.mockImplementation(async (cb) =>
        cb({
          select: jest.fn().mockReturnThis(),
          from: jest.fn().mockReturnThis(),
          innerJoin: jest.fn().mockReturnThis(),
          where,
        }),
      );

      await expect(service.getEncryptedDeksForOwner()).resolves.toEqual([
        { id: 'dek-1' },
      ]);

      expect(new PgDialect().sqlToQuery(where.mock.calls[0][0]).sql).toBe(
        '("encrypted_deks"."owner_id" = $1 and "plans"."deleted_at" is null)',
      );
    });

    it.each([
      ['a device copy', 'device', true],
      ['a contact copy', 'contact', true],
      ['an escrow copy', 'escrow', true],
      [
        'a recovery copy once the plan can no longer be restored',
        'recovery',
        false,
      ],
    ])(
      'refuses to delete %s, so a restore brings the plan back with its keys',
      async (_name, dekType, isRestorable) => {
        const deleteFrom = jest.fn();
        const insert = jest.fn();
        // The user's own deleted plan is found.
        const planLookup = mockLockingSelect([
          { id: 'plan-123', deletedAt: new Date(), isRestorable },
        ]);
        mockDbService.rls.mockImplementation(async (cb) =>
          cb({
            select: jest.fn().mockReturnValue(planLookup),
            delete: deleteFrom,
            insert,
          }),
        );

        await expect(service.deleteDeks('plan-123', dekType)).rejects.toThrow(
          new NotFoundException('Plan not found'),
        );

        expect(deleteFrom).not.toHaveBeenCalled();
        expect(insert).not.toHaveBeenCalled();
      },
    );

    it('deletes the recovery copies of a deleted plan that can still be restored', async () => {
      // The user's own deleted plan, still in its recovery window.
      const planLookup = mockLockingSelect([
        { id: 'plan-123', deletedAt: new Date(), isRestorable: true },
      ]);
      const select = jest.fn().mockReturnValue(planLookup);
      const deleteWhere = jest.fn((condition: SQL) => {
        void condition;
        return Promise.resolve(undefined);
      });
      const eventValues = jest.fn().mockResolvedValue(undefined);
      mockDbService.rls.mockImplementation(async (cb) =>
        cb({
          select,
          delete: jest.fn().mockReturnValue({ where: deleteWhere }),
          insert: jest.fn().mockReturnValue({ values: eventValues }),
        }),
      );

      await expect(service.deleteDeks('plan-123', 'recovery')).resolves.toEqual(
        { deleted: true },
      );

      // The plan row stays locked until the copies are gone, so the purge
      // job can't remove the plan in between.
      expect(planLookup.lock).toHaveBeenCalledWith('share');
      // Whether the plan can be restored is asked of the database clock.
      const selected = select.mock.calls[0][0] as { isRestorable: SQL };
      expect(new PgDialect().sqlToQuery(selected.isRestorable).sql).toContain(
        'clock_timestamp()',
      );
      // Only the owner's recovery copies of that plan go.
      const removed = new PgDialect().sqlToQuery(deleteWhere.mock.calls[0][0]);
      expect(removed.sql).toBe(
        '("encrypted_deks"."owner_id" = $1 and "encrypted_deks"."plan_id" = $2 and "encrypted_deks"."dek_type" = $3)',
      );
      expect(removed.params).toEqual(['user-123', 'plan-123', 'recovery']);
      expect(eventValues).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-123',
          eventType: 'recovery_key_deregistered',
        }),
      );
    });

    it.each([
      [
        'a live plan',
        [{ id: 'plan-123', deletedAt: null, isRestorable: false }],
      ],
      ['a plan that is not the caller’s to see', []],
    ])('still runs the delete for %s', async (_name, planRows) => {
      const planLookup = mockLockingSelect(planRows);
      const deleteWhere = jest.fn().mockResolvedValue(undefined);
      mockDbService.rls.mockImplementation(async (cb) =>
        cb({
          select: jest.fn().mockReturnValue(planLookup),
          delete: jest.fn().mockReturnValue({ where: deleteWhere }),
        }),
      );

      await expect(service.deleteDeks('plan-123', 'device')).resolves.toEqual({
        deleted: true,
      });

      // A live plan's row is held until the copies are gone, so the plan
      // can't be deleted in between.
      expect(planLookup.lock).toHaveBeenCalledWith('share');
      expect(deleteWhere).toHaveBeenCalledTimes(1);
    });

    describe('replacing recovery copies while the plan is deleted', () => {
      const newRecoveryCopy: RotateDeksDto = {
        planId: 'plan-123',
        newDeks: [
          {
            recipientId: 'user-123',
            dekType: 'recovery',
            encryptedDek: 'wrapped-for-the-new-document',
            keyVersion: 2,
          },
        ],
      };

      /**
       * A transaction for rotateDeks on a plan that isn't live.
       *
       * @param deletedPlanRows what the lookup of the caller's own deleted
       *   plan answers
       * @param activeDeviceKeyRows what the lookup of the owner's active
       *   device key at a copy's key version answers
       * @returns the mocks to assert on
       */
      function mockRotateOnDeletedPlan(
        deletedPlanRows: unknown[],
        activeDeviceKeyRows: unknown[] = [{ id: 'key-2' }],
      ) {
        const livePlanLookup = mockLockingSelect([]);
        const deletedPlanLookup = mockLockingSelect(deletedPlanRows);
        const deletedPlanWhere = deletedPlanLookup.where;
        const activeDeviceKeyWhere = jest.fn((condition: SQL) => {
          void condition;
          return Promise.resolve(activeDeviceKeyRows);
        });
        const select = jest
          .fn()
          // Call 1: the live plan lookup finds nothing.
          .mockReturnValueOnce(livePlanLookup)
          // Call 2: the caller's own deleted plan.
          .mockReturnValueOnce(deletedPlanLookup)
          // Call 3: the owner's active device key at that key version.
          .mockReturnValueOnce({
            from: jest.fn().mockReturnValue({ where: activeDeviceKeyWhere }),
          })
          // Call 4: the check every rotation makes, an active key of the
          // recipient's at that version.
          .mockReturnValue(mockSelectRows([{ id: 'key-2' }]));
        const deleteWhere = jest.fn((condition: SQL) => {
          void condition;
          return Promise.resolve(undefined);
        });
        const inserted = [{ id: 'dek-new' }];
        const copyValues = jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue(inserted),
        });
        const eventValues = jest.fn().mockResolvedValue(undefined);
        const insert = jest
          .fn()
          // The copies, then the recovery events.
          .mockReturnValueOnce({ values: copyValues })
          .mockReturnValueOnce({ values: eventValues });
        mockDbService.rls.mockImplementation(async (cb) =>
          cb({
            select,
            delete: jest.fn().mockReturnValue({ where: deleteWhere }),
            insert,
          }),
        );
        return {
          select,
          livePlanLookup,
          deletedPlanLookup,
          deletedPlanWhere,
          activeDeviceKeyWhere,
          deleteWhere,
          insert,
          inserted,
          copyValues,
          eventValues,
        };
      }

      it('replaces the owner’s recovery copies on their plan in its recovery window', async () => {
        const tx = mockRotateOnDeletedPlan([{ id: 'plan-123' }]);

        await expect(service.rotateDeks(newRecoveryCopy)).resolves.toBe(
          tx.inserted,
        );

        // Found as the caller's own plan, deleted and still restorable.
        const lookup = new PgDialect().sqlToQuery(
          tx.deletedPlanWhere.mock.calls[0][0],
        );
        expect(lookup.sql).toContain('"plans"."id" = $1');
        expect(lookup.sql).toContain('"plans"."user_id" = $2');
        expect(lookup.sql).toContain('"plans"."deleted_at" IS NOT NULL');
        expect(lookup.sql).toContain('clock_timestamp()');
        expect(lookup.params.slice(0, 2)).toEqual(['plan-123', 'user-123']);
        // Both lookups hold the plan row until the copies are replaced: a
        // delete or the purge job can't come in between.
        expect(tx.livePlanLookup.lock).toHaveBeenCalledWith('share');
        expect(tx.deletedPlanLookup.lock).toHaveBeenCalledWith('share');
        // Only recovery copies are removed: device, contact and escrow
        // copies stay as they were.
        const removed = new PgDialect().sqlToQuery(
          tx.deleteWhere.mock.calls[0][0],
        );
        expect(removed.sql).toBe(
          '("encrypted_deks"."owner_id" = $1 and "encrypted_deks"."plan_id" = $2 and "encrypted_deks"."dek_type" in ($3) and "encrypted_deks"."dek_type" <> $4)',
        );
        expect(removed.params).toEqual([
          'user-123',
          'plan-123',
          'recovery',
          'escrow',
        ]);
        expect(tx.copyValues).toHaveBeenCalledWith([
          {
            planId: 'plan-123',
            ownerId: 'user-123',
            recipientId: 'user-123',
            dekType: 'recovery',
            encryptedDek: 'wrapped-for-the-new-document',
            keyVersion: 2,
          },
        ]);
        expect(tx.eventValues).toHaveBeenCalledWith([
          expect.objectContaining({ eventType: 'recovery_key_deregistered' }),
          expect.objectContaining({ eventType: 'recovery_key_registered' }),
        ]);
      });

      it('takes a recovery copy only for one of the owner’s active device keys', async () => {
        const tx = mockRotateOnDeletedPlan([{ id: 'plan-123' }], []);

        await expect(service.rotateDeks(newRecoveryCopy)).rejects.toThrow(
          new BadRequestException(
            'No active device key of yours has that key version',
          ),
        );

        const lookup = new PgDialect().sqlToQuery(
          tx.activeDeviceKeyWhere.mock.calls[0][0],
        );
        expect(lookup.sql).toBe(
          '("user_keys"."user_id" = $1 and "user_keys"."key_version" = $2 and "user_keys"."key_type" = $3 and "user_keys"."is_active" = $4)',
        );
        expect(lookup.params).toEqual(['user-123', 2, 'device', true]);
        expect(tx.deleteWhere).not.toHaveBeenCalled();
        expect(tx.insert).not.toHaveBeenCalled();
      });

      it.each([
        ['a device copy', { dekType: 'device' as const }],
        ['a contact copy', { dekType: 'contact' as const }],
        ['a recovery copy for someone else', { recipientId: 'contact-user' }],
      ])(
        'refuses %s like a plan that does not exist, without looking further',
        async (_name, change) => {
          const tx = mockRotateOnDeletedPlan([{ id: 'plan-123' }]);

          await expect(
            service.rotateDeks({
              planId: 'plan-123',
              // A recovery copy alongside doesn't make the rest acceptable.
              newDeks: [
                ...newRecoveryCopy.newDeks,
                { ...newRecoveryCopy.newDeks[0], ...change },
              ],
            }),
          ).rejects.toThrow(new NotFoundException('Plan not found'));

          // Only the live plan lookup ran.
          expect(tx.select).toHaveBeenCalledTimes(1);
          expect(tx.deleteWhere).not.toHaveBeenCalled();
          expect(tx.insert).not.toHaveBeenCalled();
        },
      );

      it('answers not-found when the plan is not the caller’s, is unknown, or is past its window', async () => {
        const tx = mockRotateOnDeletedPlan([]);

        await expect(service.rotateDeks(newRecoveryCopy)).rejects.toThrow(
          new NotFoundException('Plan not found'),
        );

        expect(tx.deleteWhere).not.toHaveBeenCalled();
        expect(tx.insert).not.toHaveBeenCalled();
      });
    });

    describe('adding a copy while the plan is deleted', () => {
      const ownDeviceCopy: StoreEncryptedDekDto = {
        planId: 'plan-123',
        recipientId: 'user-123',
        dekType: 'device',
        encryptedDek: 'wrapped-for-the-new-device',
        keyVersion: 2,
      };

      /**
       * A transaction for storeEncryptedDek on a plan that isn't live.
       *
       * @param deletedPlanRows what the second lookup answers: the caller's own
       *   plan, deleted and restorable or just restored
       * @param insertedRows what the insert returns: empty when a copy for
       *   that key was already stored
       * @param activeDeviceKeyRows what the lookup of the owner's active
       *   device key at the copy's key version answers
       * @returns the mocks to assert on
       */
      function mockStoreOnDeletedPlan(
        deletedPlanRows: unknown[],
        insertedRows: unknown[] = [],
        activeDeviceKeyRows: unknown[] = [{ id: 'key-2' }],
      ) {
        const deletedPlanLock = jest.fn((strength: string) => {
          void strength;
          return Promise.resolve(deletedPlanRows);
        });
        const deletedPlanWhere = jest.fn((condition: SQL) => {
          void condition;
          return { for: deletedPlanLock };
        });
        const livePlanLookup = mockLockingSelect([]);
        const activeDeviceKeyWhere = jest.fn((condition: SQL) => {
          void condition;
          return Promise.resolve(activeDeviceKeyRows);
        });
        const select = jest
          .fn()
          // Call 1: the live plan lookup finds nothing.
          .mockReturnValueOnce(livePlanLookup)
          // Call 2: the caller's own deleted plan.
          .mockReturnValueOnce({
            from: jest.fn().mockReturnValue({ where: deletedPlanWhere }),
          })
          // Call 3: the owner's active device key at that key version.
          .mockReturnValueOnce({
            from: jest.fn().mockReturnValue({ where: activeDeviceKeyWhere }),
          });
        const onConflictDoNothing = jest.fn().mockReturnValue({
          returning: jest.fn().mockResolvedValue(insertedRows),
        });
        const onConflictDoUpdate = jest.fn();
        const values = jest
          .fn()
          .mockReturnValue({ onConflictDoNothing, onConflictDoUpdate });
        const insert = jest.fn().mockReturnValue({ values });
        mockDbService.rls.mockImplementation(async (cb) =>
          cb({ select, insert }),
        );
        return {
          select,
          livePlanLock: livePlanLookup.lock,
          deletedPlanWhere,
          deletedPlanLock,
          activeDeviceKeyWhere,
          insert,
          values,
          onConflictDoNothing,
          onConflictDoUpdate,
        };
      }

      it('adds the owner’s own device copy to their plan in its recovery window', async () => {
        const added = { id: 'dek-new', ...ownDeviceCopy, ownerId: 'user-123' };
        const tx = mockStoreOnDeletedPlan([{ id: 'plan-123' }], [added]);

        await expect(service.storeEncryptedDek(ownDeviceCopy)).resolves.toBe(
          added,
        );

        // Found as the caller's own plan: deleted and still restorable, or
        // live again because a restore finished while the lookup waited.
        const lookup = new PgDialect().sqlToQuery(
          tx.deletedPlanWhere.mock.calls[0][0],
        );
        expect(lookup.sql).toContain('"plans"."id" = $1');
        expect(lookup.sql).toContain('"plans"."user_id" = $2');
        expect(lookup.sql).toMatch(
          /\("plans"\."deleted_at" is null or .*"plans"\."deleted_at" IS NOT NULL/i,
        );
        expect(lookup.sql).toContain('clock_timestamp()');
        expect(lookup.params.slice(0, 2)).toEqual(['plan-123', 'user-123']);
        // Both lookups hold the plan's row until the copy is written: no
        // delete, restore or purge of the plan can land in between.
        expect(tx.livePlanLock).toHaveBeenCalledWith('share');
        expect(tx.deletedPlanLock).toHaveBeenCalledWith('share');
        expect(tx.values).toHaveBeenCalledWith({
          planId: 'plan-123',
          ownerId: 'user-123',
          recipientId: 'user-123',
          dekType: 'device',
          encryptedDek: 'wrapped-for-the-new-device',
          keyVersion: 2,
        });
        // Add only: a stored copy is never overwritten.
        expect(tx.onConflictDoNothing).toHaveBeenCalledTimes(1);
        expect(tx.onConflictDoUpdate).not.toHaveBeenCalled();
      });

      it('adds a recovery copy the same way', async () => {
        const recoveryCopy = { ...ownDeviceCopy, dekType: 'recovery' as const };
        const tx = mockStoreOnDeletedPlan([{ id: 'plan-123' }], [recoveryCopy]);

        await expect(service.storeEncryptedDek(recoveryCopy)).resolves.toBe(
          recoveryCopy,
        );

        expect(tx.values).toHaveBeenCalledWith(
          expect.objectContaining({ dekType: 'recovery' }),
        );
      });

      it.each(['device', 'recovery'] as const)(
        'takes a %s copy only for one of the owner’s active device keys',
        async (dekType) => {
          const tx = mockStoreOnDeletedPlan([{ id: 'plan-123' }], [], []);

          await expect(
            service.storeEncryptedDek({ ...ownDeviceCopy, dekType }),
          ).rejects.toThrow(
            new BadRequestException(
              'No active device key of yours has that key version',
            ),
          );

          // Looked up as the caller's own key, of that version, device type
          // and still active.
          const lookup = new PgDialect().sqlToQuery(
            tx.activeDeviceKeyWhere.mock.calls[0][0],
          );
          expect(lookup.sql).toBe(
            '("user_keys"."user_id" = $1 and "user_keys"."key_version" = $2 and "user_keys"."key_type" = $3 and "user_keys"."is_active" = $4)',
          );
          expect(lookup.params).toEqual(['user-123', 2, 'device', true]);
          expect(tx.insert).not.toHaveBeenCalled();
        },
      );

      it('answers 409 and replaces nothing when a copy for that key is already stored', async () => {
        const tx = mockStoreOnDeletedPlan([{ id: 'plan-123' }], []);

        await expect(service.storeEncryptedDek(ownDeviceCopy)).rejects.toThrow(
          new ConflictException(
            'This plan already has a key copy for that key',
          ),
        );

        expect(tx.onConflictDoUpdate).not.toHaveBeenCalled();
      });

      it.each([
        ['a contact copy', { dekType: 'contact' as const }],
        [
          'a contact copy for someone else',
          { dekType: 'contact' as const, recipientId: 'contact-user' },
        ],
        ['a device copy for someone else', { recipientId: 'contact-user' }],
      ])(
        'refuses %s like a plan that does not exist, without looking further',
        async (_name, change) => {
          const tx = mockStoreOnDeletedPlan([{ id: 'plan-123' }]);

          await expect(
            service.storeEncryptedDek({ ...ownDeviceCopy, ...change }),
          ).rejects.toThrow(new NotFoundException('Plan not found'));

          // Only the live plan lookup ran.
          expect(tx.select).toHaveBeenCalledTimes(1);
          expect(tx.insert).not.toHaveBeenCalled();
          expect(
            mockPushNotificationsService.sendToUser,
          ).not.toHaveBeenCalled();
        },
      );

      it('answers not-found when the plan is not the caller’s, is unknown, or is past its window', async () => {
        const tx = mockStoreOnDeletedPlan([]);

        await expect(service.storeEncryptedDek(ownDeviceCopy)).rejects.toThrow(
          new NotFoundException('Plan not found'),
        );

        expect(tx.insert).not.toHaveBeenCalled();
      });
    });
  });
});
