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

  it('sends the signed-up event by email', async () => {
    const sendEvent = jest
      .spyOn(LoopsClient.prototype, 'sendEvent')
      .mockResolvedValue({ success: true });

    await service.sendSignedUpEvent('member@example.com');

    expect(sendEvent).toHaveBeenCalledWith({
      email: 'member@example.com',
      eventName: 'appSignedUp',
    });
    sendEvent.mockRestore();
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

    describe('syncContactPlan', () => {
      const paid = makePlanState({
        tier: 'individual',
        status: 'active',
        currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS),
      });
      const changedAt = new Date('2026-12-01T12:00:00Z');

      it('updates a stale contact by email, with planChangedAt as ISO 8601', async () => {
        await expect(service.syncContactPlan(paid, changedAt)).resolves.toBe(
          'updated',
        );

        expect(findContact).toHaveBeenCalledWith({
          email: 'member@example.com',
        });
        expect(updateContact).toHaveBeenCalledWith({
          email: 'member@example.com',
          properties: {
            planTier: 'individual',
            subscriptionActive: true,
            planChangedAt: '2026-12-01T12:00:00.000Z',
          },
        });
      });

      const inSyncContact = {
        id: 'contact-1',
        planTier: 'individual',
        subscriptionActive: true,
        planChangedAt: '2026-11-01T00:00:00.000Z',
      };
      it.each([
        ['no email', { ...paid, email: null }, [inSyncContact], 'noEmail'],
        // Never creates a contact: that could start the welcome series.
        ['no Loops contact', paid, [], 'noContact'],
        ['a contact already in sync', paid, [inSyncContact], 'inSync'],
        [
          'a contact in sync with subscriptionActive as a string',
          paid,
          [{ ...inSyncContact, subscriptionActive: 'true' }],
          'inSync',
        ],
        [
          'a change in subscriptionActive alone',
          paid,
          [{ ...inSyncContact, subscriptionActive: false }],
          'updated',
        ],
        [
          'a contact with the plan but no planChangedAt',
          paid,
          [{ ...inSyncContact, planChangedAt: undefined }],
          'updated',
        ],
      ])('%s', async (_label, state, contacts, outcome) => {
        findContact.mockResolvedValueOnce(contacts);

        await expect(service.syncContactPlan(state, changedAt)).resolves.toBe(
          outcome,
        );
        expect(updateContact).toHaveBeenCalledTimes(
          outcome === 'updated' ? 1 : 0,
        );
      });

      it('a dry run reports the update without writing', async () => {
        await expect(
          service.syncContactPlan(paid, changedAt, false),
        ).resolves.toBe('updated');
        expect(updateContact).not.toHaveBeenCalled();
      });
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
