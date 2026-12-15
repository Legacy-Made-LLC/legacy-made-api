import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { EncryptionController } from './encryption.controller';
import { TIER_CONFIG } from '../entitlements/entitlements.config';
import { EncryptionService } from './encryption.service';
import { DeviceLinkingService } from './device-linking.service';
import { ApiClsService } from '../lib/api-cls.service';

describe('EncryptionController', () => {
  let controller: EncryptionController;

  const mockEncryptionService = {
    setupEncryption: jest.fn(),
    registerPublicKey: jest.fn(),
    deleteKey: jest.fn(),
    getMyKeys: jest.fn(),
    getUserKeys: jest.fn(),
    storeEncryptedDek: jest.fn(),
    getMyEncryptedDeks: jest.fn(),
    getEncryptedDeksForOwner: jest.fn(),
    deleteDeks: jest.fn(),
    enableEscrow: jest.fn(),
    initiateRecovery: jest.fn(),
    getRecoveryEvents: jest.fn(),
    enableE2ee: jest.fn(),
    getE2eeStatus: jest.fn(),
  };

  const mockDeviceLinkingService = {
    createSession: jest.fn(),
    depositPayload: jest.fn(),
    claimSession: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { name: 'short', ttl: 1000, limit: 3 },
          { name: 'medium', ttl: 60000, limit: 20 },
        ]),
      ],
      controllers: [EncryptionController],
      providers: [
        { provide: EncryptionService, useValue: mockEncryptionService },
        { provide: DeviceLinkingService, useValue: mockDeviceLinkingService },
        { provide: ApiClsService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    controller = module.get<EncryptionController>(EncryptionController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  // The app calls these once per owned plan, back to back. A limit below the
  // number of plans a tier allows leaves the later plans without a backup.
  describe('rate limits on routes called once per plan', () => {
    const mostPlans =
      1 +
      Math.max(
        ...Object.values(TIER_CONFIG).map(
          (tier) => tier.quotas.family_profiles,
        ),
      );

    /** The limit `@Throttle` set on a route for one of the named throttlers. */
    function limitOf(
      handler: keyof EncryptionController,
      throttler: 'short' | 'medium',
    ): number {
      return Reflect.getMetadata(
        `THROTTLER:LIMIT${throttler}`,
        EncryptionController.prototype[handler],
      ) as number;
    }

    it.each([
      'enableEscrow',
      'revokeEscrow',
      'initiateRecovery',
      'rotateDeks',
    ] as const)('%s fits one call per plan on the largest tier', (handler) => {
      expect(mostPlans).toBe(5);
      expect(limitOf(handler, 'short')).toBeGreaterThanOrEqual(mostPlans);
      expect(limitOf(handler, 'medium')).toBeGreaterThanOrEqual(mostPlans);
    });
  });
});
