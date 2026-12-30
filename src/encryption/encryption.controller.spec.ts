import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { EncryptionController } from './encryption.controller';
import { TIER_CONFIG } from '../entitlements/entitlements.config';
import { EncryptionService } from './encryption.service';
import { DeviceLinkingService } from './device-linking.service';
import { LostDeviceService } from './lost-device.service';
import { DeactivateKeyDto } from './dto/deactivate-key.dto';
import { BadRequestException } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { ZodValidationPipe } from 'nestjs-zod';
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

  const mockLostDeviceService = {
    reportLost: jest.fn(),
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
        { provide: LostDeviceService, useValue: mockLostDeviceService },
        { provide: ApiClsService, useValue: { get: jest.fn() } },
      ],
    }).compile();

    controller = module.get<EncryptionController>(EncryptionController);
  });

  describe('Report Lost', () => {
    const deactivatedKey = { keyVersion: 2, isActive: false };
    /** The request body as the app's validation pipe hands it over. */
    const validated = (body: unknown) =>
      new ZodValidationPipe().transform(body, {
        type: 'body',
        metatype: DeactivateKeyDto,
      }) as DeactivateKeyDto;

    beforeEach(() => {
      mockLostDeviceService.reportLost.mockReset();
      mockLostDeviceService.reportLost.mockResolvedValue(deactivatedKey);
    });

    it('signs the other devices out when the body says the user was told', async () => {
      await expect(
        controller.deactivateKey(2, validated({ signOutOtherDevices: true })),
      ).resolves.toBe(deactivatedKey);

      expect(mockLostDeviceService.reportLost).toHaveBeenCalledWith(2, {
        signOutOtherDevices: true,
      });
    });

    it.each([
      ['an empty body, as app versions before 1.5.0 send', {}],
      ['no body at all', undefined],
      ['the flag set to false', { signOutOtherDevices: false }],
      ['a field it does not know', { signOutEveryone: true }],
    ])('only deactivates the key for %s', async (_name, body) => {
      await controller.deactivateKey(2, validated(body));

      expect(mockLostDeviceService.reportLost).toHaveBeenCalledWith(2, {
        signOutOtherDevices: false,
      });
    });

    it('reads the flag from the request body', () => {
      // Nest records each handler argument as `<kind>:<position>`.
      const handlerArguments = Object.keys(
        Reflect.getMetadata(
          ROUTE_ARGS_METADATA,
          EncryptionController,
          'deactivateKey',
        ) as Record<string, unknown>,
      );

      expect(handlerArguments).toContain(`${RouteParamtypes.BODY}:1`);
    });

    it.each([
      ['the text "true"', { signOutOtherDevices: 'true' }],
      ['the number 1', { signOutOtherDevices: 1 }],
      ['a body that is not an object', 'signOutOtherDevices'],
    ])('refuses %s instead of guessing', (_name, body) => {
      expect(() => validated(body)).toThrow(BadRequestException);
    });
  });

  it('rate-limits Report Lost, since each call reaches Clerk', () => {
    const limitOf = (throttler: 'short' | 'medium') =>
      Reflect.getMetadata(
        `THROTTLER:LIMIT${throttler}`,
        EncryptionController.prototype.deactivateKey,
      ) as number;

    expect(limitOf('short')).toBe(3);
    expect(limitOf('medium')).toBe(10);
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
