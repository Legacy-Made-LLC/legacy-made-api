import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { ApiClsService } from '../lib/api-cls.service';
import { FilesController } from './files.controller';
import { FilesService } from './files.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { EntitlementsGuard } from '../entitlements/entitlements.guard';
import {
  FilePlanAccessGuard,
  REQUIRED_ACCESS_LEVEL,
} from '../plan-access/plan-access.guard';
import { PlanAccessService } from '../plan-access/plan-access.service';

describe('FilesController', () => {
  let controller: FilesController;

  const mockFilesService = {
    initiateUpload: jest.fn(),
    completeUpload: jest.fn(),
    findAllForEntry: jest.fn(),
    findOne: jest.fn(),
    getDownloadUrl: jest.fn(),
    createShareLink: jest.fn(),
    revokeShareLink: jest.fn(),
    remove: jest.fn(),
    accessSharedFile: jest.fn(),
  };

  const mockEntitlementsService = {
    canUseQuota: jest.fn().mockResolvedValue({ allowed: true }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot([
          { name: 'short', ttl: 1000, limit: 3 },
          { name: 'medium', ttl: 60000, limit: 20 },
        ]),
      ],
      controllers: [FilesController],
      providers: [
        {
          provide: FilesService,
          useValue: mockFilesService,
        },
        {
          provide: EntitlementsService,
          useValue: mockEntitlementsService,
        },
        {
          provide: ApiClsService,
          useValue: { get: jest.fn(), set: jest.fn() },
        },
        {
          provide: PlanAccessService,
          useValue: { resolvePlanId: jest.fn(), getPlanAccess: jest.fn() },
        },
      ],
    }).compile();

    controller = module.get<FilesController>(FilesController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  describe('route guards', () => {
    const reflector = new Reflector();
    const proto = FilesController.prototype;
    const authenticatedRoutes: unknown[] = [
      proto.initiateEntryUpload,
      proto.findAllForEntry,
      proto.initiateWishUpload,
      proto.findAllForWish,
      proto.initiateMessageUpload,
      proto.findAllForMessage,
      proto.completeUpload,
      proto.findOne,
      proto.getDownloadUrl,
      proto.createShareLink,
      proto.revokeShareLink,
      proto.remove,
    ];

    it('resolves plan access before checking entitlements', () => {
      for (const handler of authenticatedRoutes) {
        const guards = reflector.get<unknown[]>(
          GUARDS_METADATA,
          handler as () => unknown,
        );
        const planIndex = guards.indexOf(FilePlanAccessGuard);
        expect(planIndex).toBeGreaterThanOrEqual(0);
        expect(planIndex).toBeLessThan(guards.indexOf(EntitlementsGuard));
      }
    });

    it('requires full_edit for trusted contacts on writes only', () => {
      const writes: unknown[] = [
        proto.initiateEntryUpload,
        proto.initiateWishUpload,
        proto.initiateMessageUpload,
        proto.completeUpload,
        proto.createShareLink,
        proto.revokeShareLink,
        proto.remove,
      ];
      for (const handler of authenticatedRoutes) {
        const level = reflector.get<string | undefined>(
          REQUIRED_ACCESS_LEVEL,
          handler as () => unknown,
        );
        expect(level).toBe(writes.includes(handler) ? 'full_edit' : undefined);
      }
    });
  });
});
