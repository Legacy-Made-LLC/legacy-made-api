import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { LoopsClient } from 'loops';
import { ApiConfigService } from '../config/api-config.service';
import { SUBSCRIPTION_GRACE_PERIOD_MS } from '../entitlements/entitlements.config';
import { EmailService } from './email.service';
import { planPropertiesFor, PlanState } from './loops-plan';

const DAY_MS = 24 * 60 * 60 * 1000;

function makePlanState(overrides: Partial<PlanState> = {}): PlanState {
  return {
    userId: 'user-1',
    email: 'member@example.com',
    tier: 'free',
    status: null,
    currentPeriodEnd: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

describe('EmailService', () => {
  let service: EmailService;

  const mockConfigService = {
    get: jest.fn((key: string) => {
      const config = {
        RESEND_API_KEY: 're_test_key',
        RESEND_FROM_EMAIL_INVITE: 'invite@notify.example.com',
        RESEND_FROM_EMAIL_UPDATES: 'updates@notify.example.com',
        RESEND_FROM_NAME: 'Test App',
        LOOPS_API_KEY: 'test_loops_key',
      };
      return config[key];
    }),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailService,
        {
          provide: ApiConfigService,
          useValue: mockConfigService,
        },
      ],
    }).compile();

    service = module.get<EmailService>(EmailService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('Loops plan properties', () => {
    let updateContact: jest.SpyInstance;
    let findContact: jest.SpyInstance;

    beforeEach(() => {
      updateContact = jest
        .spyOn(LoopsClient.prototype, 'updateContact')
        .mockResolvedValue({ success: true, id: 'contact-1' });
      findContact = jest
        .spyOn(LoopsClient.prototype, 'findContact')
        .mockResolvedValue([{ id: 'contact-1' } as never]);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('sends planChangedAt as an ISO 8601 string, identified by email', async () => {
      await service.updatePlanProperties('member@example.com', {
        planTier: 'lifetime',
        subscriptionActive: true,
        planChangedAt: new Date('2026-12-01T12:00:00Z'),
      });

      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          planTier: 'lifetime',
          subscriptionActive: true,
          planChangedAt: '2026-12-01T12:00:00.000Z',
        },
      });
    });

    it('adds the plan to the sign-up contact update', async () => {
      await service.updateSubscriberProperties({
        email: 'member@example.com',
        userId: 'user-1',
        firstName: null,
        lastName: null,
        plan: {
          planTier: 'free',
          subscriptionActive: false,
          planChangedAt: new Date('2026-12-01T12:00:00Z'),
        },
      });

      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          appUserId: 'user-1',
          planTier: 'free',
          subscriptionActive: false,
          planChangedAt: '2026-12-01T12:00:00.000Z',
        },
      });
    });

    const paid = {
      tier: 'individual',
      status: 'active',
      currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS),
    };

    it('syncPlanChanges pushes only the users whose plan changed', async () => {
      await service.syncPlanChanges(
        [makePlanState(), makePlanState({ userId: 'user-2', ...paid })],
        [
          makePlanState(paid),
          makePlanState({
            userId: 'user-2',
            email: 'two@example.com',
            ...paid,
          }),
        ],
      );

      expect(updateContact).toHaveBeenCalledTimes(1);
      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          planTier: 'individual',
          subscriptionActive: true,
          planChangedAt: expect.any(String),
        },
      });
    });

    it('syncPlanChanges treats a change in subscriptionActive alone as a change', async () => {
      await service.syncPlanChanges(
        [makePlanState(paid)],
        [makePlanState({ ...paid, status: 'expired' })],
      );

      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          planTier: 'individual',
          subscriptionActive: false,
          planChangedAt: expect.any(String),
        },
      });
    });

    it('syncPlanChanges never creates a contact Loops does not have', async () => {
      findContact.mockResolvedValueOnce([]);

      await service.syncPlanChanges([], [makePlanState(paid)]);

      expect(findContact).toHaveBeenCalledWith({ email: 'member@example.com' });
      expect(updateContact).not.toHaveBeenCalled();
    });

    it('syncPlanChanges logs a Loops failure, keeps going, and never throws', async () => {
      updateContact.mockRejectedValueOnce(new Error('Loops is down'));
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      await expect(
        service.syncPlanChanges(
          [],
          [makePlanState(), makePlanState({ userId: 'user-2' })],
        ),
      ).resolves.toBeUndefined();

      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(updateContact).toHaveBeenCalledTimes(2);
    });
  });
});

describe('planPropertiesFor', () => {
  const future = () => new Date(Date.now() + 30 * DAY_MS);

  it.each([
    ['free', { tier: 'free' }, false],
    ['lifetime', { tier: 'lifetime' }, true],
    [
      // A cancellation leaves status and period end as they were, so a
      // canceled plan stays active until its paid period ends.
      'an active or canceled-but-paid-up individual plan',
      { tier: 'individual', status: 'active', currentPeriodEnd: future() },
      true,
    ],
    [
      'a family plan in a billing grace period',
      { tier: 'family', status: 'in_grace_period', currentPeriodEnd: future() },
      true,
    ],
    [
      'a plan marked expired',
      { tier: 'individual', status: 'expired', currentPeriodEnd: future() },
      false,
    ],
    [
      'a plan past its period end and our grace period',
      {
        tier: 'individual',
        status: 'active',
        currentPeriodEnd: new Date(
          Date.now() - SUBSCRIPTION_GRACE_PERIOD_MS - 1000,
        ),
      },
      false,
    ],
  ])('%s', (_label, state, active) => {
    const plan = planPropertiesFor(makePlanState(state));
    expect(plan).toEqual({ planTier: state.tier, subscriptionActive: active });
  });
});
