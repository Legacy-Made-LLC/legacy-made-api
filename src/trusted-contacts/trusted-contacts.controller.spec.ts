import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { Reflector } from '@nestjs/core';
import {
  REQUIRED_PILLAR,
  REQUIRED_QUOTA,
} from '../entitlements/entitlements.guard';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { TrustedContactsController } from './trusted-contacts.controller';
import { TrustedContactsService } from './trusted-contacts.service';

describe('TrustedContactsController', () => {
  let controller: TrustedContactsController;

  const mockTrustedContactsService = {
    create: jest.fn(),
    findAll: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
    resendInvitation: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { name: 'short', ttl: 1000, limit: 3 },
          { name: 'medium', ttl: 60000, limit: 20 },
        ]),
      ],
      controllers: [TrustedContactsController],
      providers: [
        {
          provide: TrustedContactsService,
          useValue: mockTrustedContactsService,
        },
        {
          provide: EntitlementsService,
          useValue: { checkGuardEntitlements: jest.fn() },
        },
      ],
    }).compile();

    controller = module.get<TrustedContactsController>(
      TrustedContactsController,
    );
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('create', () => {
    const reflector = new Reflector();
    const handler = TrustedContactsController.prototype.create;

    it('requires the family_access pillar', () => {
      expect(reflector.get(REQUIRED_PILLAR, handler)).toBe('family_access');
    });

    it('requires a free trusted_contacts slot', () => {
      expect(reflector.get(REQUIRED_QUOTA, handler)).toBe('trusted_contacts');
    });
  });
});
