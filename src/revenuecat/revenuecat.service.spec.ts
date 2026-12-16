import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { LoopsClient } from 'loops';
import { ApiConfigService } from 'src/config/api-config.service';
import { DbService } from 'src/db/db.service';
import { EmailService } from 'src/email/email.service';
import { subscriptions } from 'src/schema';
import type { PlanState } from 'src/email/loops-plan';
import { RevenuecatService } from './revenuecat.service';
import type { RcWebhookEvent } from './dto/webhook.dto';

function makeConfigMock(overrides: Record<string, string> = {}): {
  get: jest.Mock;
} {
  const defaults: Record<string, string> = {
    RC_ENTITLEMENT_ID_INDIVIDUAL: 'individual',
    RC_ENTITLEMENT_ID_FAMILY: 'family',
    REVENUECAT_REST_API_KEY: 'sk_test_rest_key',
    REVENUECAT_API_BASE_URL: 'https://api.revenuecat.test/v1',
    RESEND_API_KEY: 're_test_key',
    LOOPS_API_KEY: 'test_loops_key',
  };
  const values = { ...defaults, ...overrides };
  return { get: jest.fn((key: string) => values[key]) };
}

function makeEvent(overrides: Partial<RcWebhookEvent> = {}): RcWebhookEvent {
  return {
    type: 'INITIAL_PURCHASE',
    id: 'evt_1',
    app_user_id: 'user_abc',
    entitlement_ids: ['individual'],
    product_id: 'com.legacymade.individual.monthly',
    original_transaction_id: 'tx_123',
    expiration_at_ms: 1893456000000, // 2030-01-01
    store: 'APP_STORE',
    ...overrides,
  };
}

/**
 * Build a chainable tx mock that records every `.set()` argument so tests can
 * assert what fields were written (notably `tier`) without wiring a real DB.
 * `.returning()` resolves to [{ userId }] by default so the unmatched-user
 * warn log doesn't fire; override via `returningResult` when testing that path.
 */
function makeTxMock(
  opts: {
    returningResult?: unknown[];
    selectResult?: unknown[];
    // What readPlanStates returns before and after the first `.set()`.
    planBefore?: PlanState[];
    planAfter?: PlanState[];
  } = {},
) {
  const setCalls: Record<string, unknown>[] = [];
  const insertValues: Record<string, unknown>[] = [];
  const returning = jest
    .fn()
    .mockResolvedValue(opts.returningResult ?? [{ userId: 'user_abc' }]);
  const chain: Record<string, unknown> = {};
  let planRead = false;
  chain.update = () => chain;
  chain.set = (vals: Record<string, unknown>) => {
    setCalls.push(vals);
    return chain;
  };
  chain.where = () => chain;
  chain.returning = returning;
  chain.insert = () => chain;
  chain.values = (vals: Record<string, unknown>) => {
    insertValues.push(vals);
    return chain;
  };
  chain.onConflictDoNothing = () => Promise.resolve(undefined);
  chain.select = () => chain;
  chain.from = () => chain;
  // Only readPlanStates joins users, so a join marks a plan read.
  chain.innerJoin = () => {
    planRead = true;
    return chain;
  };
  chain.orderBy = () => chain;
  const lockCalls: unknown[][] = [];
  chain.for = (...args: unknown[]) => {
    lockCalls.push(args);
    return chain;
  };
  // Make the chain itself thenable so `await tx.select().from().where()`
  // resolves. Default: empty result (used by isEventProcessed); reconcile
  // tests pass `selectResult` to simulate an existing subscription row.
  chain.then = (
    resolve: (rows: unknown[]) => unknown,
    reject: (err: unknown) => unknown,
  ) => {
    const plan = setCalls.length ? opts.planAfter : opts.planBefore;
    const rows = planRead ? (plan ?? []) : (opts.selectResult ?? []);
    planRead = false;
    return Promise.resolve(rows).then(resolve, reject);
  };
  return { chain, setCalls, insertValues, returning, lockCalls };
}

/** A stored plan row as readPlanStates returns it. */
function makePlanState(overrides: Partial<PlanState> = {}): PlanState {
  return {
    userId: 'user_abc',
    email: 'member@example.com',
    tier: 'free',
    status: null,
    currentPeriodEnd: null,
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

const activeIndividual = makePlanState({
  tier: 'individual',
  status: 'active',
  currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
});

describe('RevenuecatService', () => {
  let service: RevenuecatService;
  let bypassRls: jest.Mock;
  let tx: ReturnType<typeof makeTxMock>;
  let updateContact: jest.SpyInstance;
  let findContact: jest.SpyInstance;

  beforeEach(async () => {
    tx = makeTxMock();
    bypassRls = jest.fn(async (fn: (t: unknown) => unknown) => fn(tx.chain));
    updateContact = jest
      .spyOn(LoopsClient.prototype, 'updateContact')
      .mockResolvedValue({ success: true, id: 'contact_1' });
    findContact = jest
      .spyOn(LoopsClient.prototype, 'findContact')
      .mockResolvedValue([{ id: 'contact_1' } as never]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RevenuecatService,
        EmailService,
        { provide: DbService, useValue: { bypassRls } },
        { provide: ApiConfigService, useValue: makeConfigMock() },
      ],
    }).compile();

    service = module.get<RevenuecatService>(RevenuecatService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('processEvent dispatch', () => {
    it('INITIAL_PURCHASE with individual entitlement writes tier=individual', async () => {
      const outcome = await service.processEvent(makeEvent());
      expect(outcome).toBe('handled');
      expect(tx.setCalls).toEqual([
        expect.objectContaining({ tier: 'individual', status: 'active' }),
      ]);
    });

    it('INITIAL_PURCHASE with family entitlement writes tier=family', async () => {
      await service.processEvent(makeEvent({ entitlement_ids: ['family'] }));
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'family' }),
      );
    });

    it('falls back to single entitlement_id when entitlement_ids missing', async () => {
      await service.processEvent(
        makeEvent({ entitlement_ids: null, entitlement_id: 'individual' }),
      );
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'individual' }),
      );
    });

    it('INITIAL_PURCHASE with unmapped entitlement skips subscription write but counts as handled', async () => {
      const outcome = await service.processEvent(
        makeEvent({ entitlement_ids: ['premium_plus_unknown'] }),
      );
      expect(outcome).toBe('handled');
      expect(tx.setCalls).toEqual([]);
    });

    it('CANCELLATION sets unsubscribeDetectedAt and does not change tier', async () => {
      const outcome = await service.processEvent(
        makeEvent({ type: 'CANCELLATION' }),
      );
      expect(outcome).toBe('handled');
      expect(tx.setCalls).toHaveLength(1);
      expect(tx.setCalls[0]).toHaveProperty('unsubscribeDetectedAt');
      expect(tx.setCalls[0]).not.toHaveProperty('tier');
    });

    it('EXPIRATION clears RC fields and writes tier=free in a single update', async () => {
      await service.processEvent(makeEvent({ type: 'EXPIRATION' }));
      expect(tx.setCalls).toHaveLength(1);
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({
          tier: 'free',
          status: 'expired',
          rcOriginalTransactionId: null,
          rcProductId: null,
          rcStore: null,
          currentPeriodEnd: null,
        }),
      );
    });

    it('EXPIRATION explicitly skips lifetime users and logs a warn', async () => {
      const lifetimeTx = makeTxMock({ selectResult: [{ tier: 'lifetime' }] });
      const lifetimeBypassRls = jest.fn(async (fn: (t: unknown) => unknown) =>
        fn(lifetimeTx.chain),
      );
      const module = await Test.createTestingModule({
        providers: [
          RevenuecatService,
          EmailService,
          { provide: DbService, useValue: { bypassRls: lifetimeBypassRls } },
          { provide: ApiConfigService, useValue: makeConfigMock() },
        ],
      }).compile();
      const lifetimeService = module.get<RevenuecatService>(RevenuecatService);
      const warnSpy = jest
        .spyOn(lifetimeService['logger'], 'warn')
        .mockImplementation(() => {});

      await lifetimeService.processEvent(makeEvent({ type: 'EXPIRATION' }));

      // No UPDATE — only the dedupe insert's values call should record.
      expect(lifetimeTx.setCalls).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          msg: 'revenuecat_expiration_skipped_lifetime',
        }),
      );
      warnSpy.mockRestore();
    });

    it('SUBSCRIPTION_PAUSED is treated as expiration', async () => {
      await service.processEvent(makeEvent({ type: 'SUBSCRIPTION_PAUSED' }));
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'free', status: 'expired' }),
      );
    });

    it('RENEWAL re-applies active state', async () => {
      const outcome = await service.processEvent(
        makeEvent({ type: 'RENEWAL' }),
      );
      expect(outcome).toBe('handled');
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'individual', status: 'active' }),
      );
    });

    it('UNCANCELLATION re-applies active state', async () => {
      await service.processEvent(makeEvent({ type: 'UNCANCELLATION' }));
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'individual', status: 'active' }),
      );
    });

    it('PRODUCT_CHANGE updates tier and product id', async () => {
      await service.processEvent(
        makeEvent({
          type: 'PRODUCT_CHANGE',
          entitlement_ids: ['family'],
          new_product_id: 'com.legacymade.family.yearly',
        }),
      );
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({
          tier: 'family',
          rcProductId: 'com.legacymade.family.yearly',
        }),
      );
    });

    it('BILLING_ISSUE sets grace period status without touching tier', async () => {
      const outcome = await service.processEvent(
        makeEvent({
          type: 'BILLING_ISSUE',
          grace_period_expiration_at_ms: 1893456000000,
        }),
      );
      expect(outcome).toBe('handled');
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ status: 'in_grace_period' }),
      );
      expect(tx.setCalls[0]).not.toHaveProperty('tier');
    });

    it.each(['TEST', 'NON_RENEWING_PURCHASE'])(
      '%s returns skipped without touching subscriptions',
      async (type) => {
        const outcome = await service.processEvent(
          makeEvent({ type: type as RcWebhookEvent['type'] }),
        );
        expect(outcome).toBe('skipped');
        expect(tx.setCalls).toEqual([]);
      },
    );

    it('REFUND_REVERSED re-applies active state', async () => {
      const outcome = await service.processEvent(
        makeEvent({ type: 'REFUND_REVERSED' }),
      );
      expect(outcome).toBe('handled');
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'individual', status: 'active' }),
      );
    });

    it.each(['SUBSCRIBER_ALIAS', 'TRANSFER'])(
      '%s returns handled, does not mutate in the tx, and triggers a post-tx reconcile',
      async (type) => {
        const reconcileSpy = jest
          .spyOn(service, 'reconcileFromRc')
          .mockResolvedValue({
            tier: 'individual',
            status: 'active',
            currentPeriodEnd: null,
            cancellationPending: false,
          });

        const outcome = await service.processEvent(
          makeEvent({ type: type as RcWebhookEvent['type'] }),
        );

        expect(outcome).toBe('handled');
        // The inline tx must not mutate subscriptions — the reconcile is
        // what fixes any divergence.
        expect(tx.setCalls).toEqual([]);
        expect(reconcileSpy).toHaveBeenCalledWith('user_abc');

        reconcileSpy.mockRestore();
      },
    );

    it('swallows reconcile failures for SUBSCRIBER_ALIAS so dedupe still commits', async () => {
      const reconcileSpy = jest
        .spyOn(service, 'reconcileFromRc')
        .mockRejectedValue(new Error('RC upstream 502'));

      const outcome = await service.processEvent(
        makeEvent({ type: 'SUBSCRIBER_ALIAS' }),
      );

      expect(outcome).toBe('handled');
      reconcileSpy.mockRestore();
    });

    it('records the event in the same transaction as the dispatch', async () => {
      await service.processEvent(makeEvent());
      // Exactly one bypassRls call wraps both the subscription write and the
      // processed_revenuecat_events insert — if they ran in separate
      // transactions, bypassRls would be called multiple times.
      expect(bypassRls).toHaveBeenCalledTimes(1);
      expect(tx.insertValues).toEqual([
        expect.objectContaining({
          eventId: 'evt_1',
          eventType: 'INITIAL_PURCHASE',
          outcome: 'handled',
        }),
      ]);
    });
  });

  describe('Loops plan sync', () => {
    function useTx(planBefore: PlanState[], planAfter: PlanState[]) {
      tx = makeTxMock({ planBefore, planAfter });
    }

    it('pushes the new plan with planChangedAt after a purchase', async () => {
      useTx([makePlanState()], [activeIndividual]);

      await service.processEvent(makeEvent());

      expect(findContact).toHaveBeenCalledWith({ email: 'member@example.com' });
      // Only the before-read locks the subscription row.
      expect(tx.lockCalls).toEqual([['update', { of: subscriptions }]]);
      expect(updateContact).toHaveBeenCalledTimes(1);
      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          planTier: 'individual',
          subscriptionActive: true,
          planChangedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
        },
      });
    });

    it('pushes free and inactive after an expiration', async () => {
      useTx([activeIndividual], [makePlanState({ status: 'expired' })]);

      await service.processEvent(makeEvent({ type: 'EXPIRATION' }));

      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          planTier: 'free',
          subscriptionActive: false,
          planChangedAt: expect.any(String),
        },
      });
    });

    it('sends nothing when a cancellation leaves the plan active', async () => {
      useTx([activeIndividual], [activeIndividual]);

      await service.processEvent(makeEvent({ type: 'CANCELLATION' }));

      expect(tx.setCalls).toHaveLength(1);
      expect(updateContact).not.toHaveBeenCalled();
    });

    it('still handles the event when Loops fails, after the tx commits', async () => {
      useTx([makePlanState()], [activeIndividual]);
      let committed = false;
      bypassRls.mockImplementationOnce(async (fn) => {
        const result = await fn(tx.chain);
        committed = true;
        return result;
      });
      findContact.mockImplementationOnce(async () => {
        expect(committed).toBe(true);
        return [{ id: 'contact_1' }];
      });
      updateContact.mockRejectedValueOnce(new Error('Loops is down'));
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);

      await expect(service.processEvent(makeEvent())).resolves.toBe('handled');
      expect(errorSpy).toHaveBeenCalled();
      expect(updateContact).toHaveBeenCalledTimes(1);
    });

    it("does not create a contact Loops doesn't have", async () => {
      useTx([makePlanState()], [activeIndividual]);
      findContact.mockResolvedValueOnce([]);

      await service.processEvent(makeEvent());

      expect(updateContact).not.toHaveBeenCalled();
    });

    it('skips users with no email', async () => {
      useTx([makePlanState()], [{ ...activeIndividual, email: null }]);

      await service.processEvent(makeEvent());

      expect(findContact).not.toHaveBeenCalled();
    });
  });

  describe('configurable entitlement identifiers', () => {
    it('honors a custom entitlement identifier from config', async () => {
      const customTx = makeTxMock();
      const customBypassRls = jest.fn(async (fn: (t: unknown) => unknown) =>
        fn(customTx.chain),
      );
      const module = await Test.createTestingModule({
        providers: [
          RevenuecatService,
          EmailService,
          { provide: DbService, useValue: { bypassRls: customBypassRls } },
          {
            provide: ApiConfigService,
            useValue: makeConfigMock({
              RC_ENTITLEMENT_ID_INDIVIDUAL: 'legacy_made_individual',
            }),
          },
        ],
      }).compile();
      const customService = module.get<RevenuecatService>(RevenuecatService);

      await customService.processEvent(
        makeEvent({ entitlement_ids: ['legacy_made_individual'] }),
      );
      expect(customTx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'individual' }),
      );

      // The default identifier is no longer recognized.
      customTx.setCalls.length = 0;
      await customService.processEvent(
        makeEvent({ entitlement_ids: ['individual'] }),
      );
      expect(customTx.setCalls).toEqual([]);
    });
  });

  describe('idempotency wrapper', () => {
    it('isEventProcessed calls bypassRls', async () => {
      await service.isEventProcessed('evt_1');
      expect(bypassRls).toHaveBeenCalled();
    });
  });

  describe('reconcileFromRc', () => {
    function buildSubscriberPayload(opts: {
      tierEntitlement?: 'individual' | 'family';
      expired?: boolean;
      productId?: string;
      store?: string | null;
      unsubscribeDetectedAt?: string | null;
      billingIssue?: boolean;
      omitSubscriptionsBlock?: boolean;
    }) {
      const productId = opts.productId ?? 'product_a';
      const expires = opts.expired
        ? new Date(Date.now() - 60_000).toISOString()
        : new Date(Date.now() + 60_000).toISOString();
      const entitlements: Record<string, unknown> = {};
      if (opts.tierEntitlement) {
        entitlements[opts.tierEntitlement] = {
          expires_date: expires,
          product_identifier: productId,
        };
      }
      const subscriber: Record<string, unknown> = {
        original_app_user_id: 'user_abc',
        entitlements,
      };
      if (!opts.omitSubscriptionsBlock) {
        const subscriptionsBlob: Record<string, unknown> = {};
        subscriptionsBlob[productId] = {
          expires_date: expires,
          store: opts.store ?? 'app_store',
          unsubscribe_detected_at: opts.unsubscribeDetectedAt ?? null,
          billing_issues_detected_at: opts.billingIssue
            ? new Date().toISOString()
            : null,
        };
        subscriber.subscriptions = subscriptionsBlob;
      }
      return { subscriber };
    }

    let fetchSpy: jest.SpyInstance;

    function mockFetchOnce(payload: unknown, status = 200): jest.SpyInstance {
      fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: status >= 200 && status < 300,
        status,
        json: async () => payload,
        text: async () => JSON.stringify(payload),
      } as unknown as Response);
      return fetchSpy;
    }

    function mockFetchRejectOnce(err: Error): jest.SpyInstance {
      fetchSpy = jest.spyOn(globalThis, 'fetch').mockRejectedValue(err);
      return fetchSpy;
    }

    afterEach(() => {
      fetchSpy?.mockRestore();
    });

    it('pushes the reconciled plan to Loops', async () => {
      tx = makeTxMock({
        selectResult: [{ tier: 'free', status: null }],
        planBefore: [makePlanState()],
        planAfter: [activeIndividual],
      });
      mockFetchOnce(buildSubscriberPayload({ tierEntitlement: 'individual' }));

      await service.reconcileFromRc('user_abc');

      expect(updateContact).toHaveBeenCalledWith({
        email: 'member@example.com',
        properties: {
          planTier: 'individual',
          subscriptionActive: true,
          planChangedAt: expect.any(String),
        },
      });
    });

    it('writes individual tier when RC reports an active individual entitlement', async () => {
      mockFetchOnce(buildSubscriberPayload({ tierEntitlement: 'individual' }));

      const result = await service.reconcileFromRc('user_abc');

      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({
          tier: 'individual',
          status: 'active',
          rcProductId: 'product_a',
          rcStore: 'app_store',
          unsubscribeDetectedAt: null,
        }),
      );
      // The subscriber endpoint doesn't return original_transaction_id;
      // we must NOT clobber the webhook-set value.
      expect(tx.setCalls[0]).not.toHaveProperty('rcOriginalTransactionId');
      expect(result.tier).toBe('individual');
      expect(result.status).toBe('active');
      expect(result.cancellationPending).toBe(false);
    });

    it('omits store/cancellation fields when RC has no subscriptions block for the product (e.g. promo grant)', async () => {
      mockFetchOnce(
        buildSubscriberPayload({
          tierEntitlement: 'individual',
          omitSubscriptionsBlock: true,
        }),
      );
      const result = await service.reconcileFromRc('user_abc');

      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({
          tier: 'individual',
          status: 'active',
          rcProductId: 'product_a',
        }),
      );
      // No subscriptions block → preserve whatever the row already has.
      expect(tx.setCalls[0]).not.toHaveProperty('rcStore');
      expect(tx.setCalls[0]).not.toHaveProperty('unsubscribeDetectedAt');
      expect(tx.setCalls[0]).not.toHaveProperty('rcOriginalTransactionId');
      // cancellationPending should reflect the existing row (none in default mock).
      expect(result.cancellationPending).toBe(false);
    });

    it('writes family tier when only family entitlement is active', async () => {
      mockFetchOnce(buildSubscriberPayload({ tierEntitlement: 'family' }));
      const result = await service.reconcileFromRc('user_abc');
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'family' }),
      );
      expect(result.tier).toBe('family');
    });

    it('reverts to free/expired when RC has no active entitlements', async () => {
      mockFetchOnce(buildSubscriberPayload({}));
      const result = await service.reconcileFromRc('user_abc');
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({
          tier: 'free',
          status: 'expired',
          rcProductId: null,
          currentPeriodEnd: null,
        }),
      );
      expect(result.tier).toBe('free');
    });

    it('treats an expired entitlement (date in the past) as no entitlement', async () => {
      mockFetchOnce(
        buildSubscriberPayload({
          tierEntitlement: 'individual',
          expired: true,
        }),
      );
      const result = await service.reconcileFromRc('user_abc');
      expect(result.tier).toBe('free');
    });

    it('records cancellationPending when RC reports unsubscribe_detected_at', async () => {
      mockFetchOnce(
        buildSubscriberPayload({
          tierEntitlement: 'individual',
          unsubscribeDetectedAt: new Date().toISOString(),
        }),
      );
      const result = await service.reconcileFromRc('user_abc');
      expect(result.cancellationPending).toBe(true);
      expect(tx.setCalls[0]).toEqual(
        expect.objectContaining({ tier: 'individual' }),
      );
    });

    it('reports in_grace_period when billing_issues_detected_at is set', async () => {
      mockFetchOnce(
        buildSubscriberPayload({
          tierEntitlement: 'individual',
          billingIssue: true,
        }),
      );
      const result = await service.reconcileFromRc('user_abc');
      expect(result.status).toBe('in_grace_period');
    });

    it('leaves lifetime users untouched and reports their existing state', async () => {
      mockFetchOnce(buildSubscriberPayload({ tierEntitlement: 'individual' }));
      const lifetimeTx = makeTxMock({
        selectResult: [
          {
            tier: 'lifetime',
            status: 'active',
            currentPeriodEnd: null,
            unsubscribeDetectedAt: null,
          },
        ],
      });
      const lifetimeBypass = jest.fn(async (fn: (t: unknown) => unknown) =>
        fn(lifetimeTx.chain),
      );
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          RevenuecatService,
          EmailService,
          { provide: DbService, useValue: { bypassRls: lifetimeBypass } },
          { provide: ApiConfigService, useValue: makeConfigMock() },
        ],
      }).compile();
      const lifetimeService = module.get<RevenuecatService>(RevenuecatService);

      const result = await lifetimeService.reconcileFromRc('user_abc');

      expect(result.tier).toBe('lifetime');
      // No update calls were issued for the lifetime row.
      expect(lifetimeTx.setCalls).toEqual([]);
    });

    it('throws BadGatewayException on a non-2xx RC response (treated as upstream)', async () => {
      mockFetchOnce({ message: 'forbidden' }, 403);
      await expect(service.reconcileFromRc('user_abc')).rejects.toMatchObject({
        status: 502,
      });
    });

    it('throws BadGatewayException on a network failure', async () => {
      mockFetchRejectOnce(new Error('ECONNRESET'));
      await expect(service.reconcileFromRc('user_abc')).rejects.toMatchObject({
        status: 502,
      });
    });

    it('warns when no subscription row exists for the user yet', async () => {
      const warnSpy = jest
        .spyOn(service['logger'], 'warn')
        .mockImplementation(() => {});
      mockFetchOnce(buildSubscriberPayload({ tierEntitlement: 'individual' }));
      // No-row scenario: returning() returns []. Tx mock starts a fresh
      // module so we can override returningResult without disturbing the
      // shared `tx` used by other tests.
      const noRowTx = makeTxMock({ returningResult: [] });
      const noRowBypass = jest.fn(async (fn: (t: unknown) => unknown) =>
        fn(noRowTx.chain),
      );
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          RevenuecatService,
          EmailService,
          { provide: DbService, useValue: { bypassRls: noRowBypass } },
          { provide: ApiConfigService, useValue: makeConfigMock() },
        ],
      }).compile();
      const noRowService = module.get<RevenuecatService>(RevenuecatService);
      const noRowWarn = jest
        .spyOn(noRowService['logger'], 'warn')
        .mockImplementation(() => {});

      await noRowService.reconcileFromRc('user_abc');

      expect(noRowWarn).toHaveBeenCalledWith(
        expect.objectContaining({
          msg: 'revenuecat_reconcile_no_row',
          userId: 'user_abc',
          desiredTier: 'individual',
        }),
      );
      warnSpy.mockRestore();
      noRowWarn.mockRestore();
    });

    it('uses the configured base URL and bearer token', async () => {
      const fetchMock = mockFetchOnce(
        buildSubscriberPayload({ tierEntitlement: 'individual' }),
      );
      await service.reconcileFromRc('user_abc');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.revenuecat.test/v1/subscribers/user_abc',
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Bearer sk_test_rest_key',
          }),
        }),
      );
    });
  });
});
