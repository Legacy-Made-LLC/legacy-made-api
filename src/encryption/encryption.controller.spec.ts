import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { EncryptionController } from './encryption.controller';
import { EncryptionService } from './encryption.service';
import { DeviceLinkingService } from './device-linking.service';
import { LostDeviceService } from './lost-device.service';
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

  it('sends Report Lost through LostDeviceService, which also ends the other sessions', async () => {
    const deactivatedKey = { keyVersion: 2, isActive: false };
    mockLostDeviceService.reportLost.mockResolvedValue(deactivatedKey);

    await expect(controller.deactivateKey(2)).resolves.toBe(deactivatedKey);

    expect(mockLostDeviceService.reportLost).toHaveBeenCalledWith(2);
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
});
