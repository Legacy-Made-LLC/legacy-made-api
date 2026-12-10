import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { ActivityLogService } from '../activity-log/activity-log.service';
import { ApiConfigService } from '../config/api-config.service';
import { DbService } from '../db/db.service';
import { EmailService } from '../email/email.service';
import { EncryptionService } from '../encryption/encryption.service';
import { EntitlementException } from '../entitlements/entitlements.exception';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { PlanAccessService } from '../plan-access/plan-access.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { InvitationTokenService } from './invitation-token.service';
import { TrustedContactsService } from './trusted-contacts.service';

describe('TrustedContactsService', () => {
  let service: TrustedContactsService;
  let mockDbService: { rls: jest.Mock; bypassRls: jest.Mock };

  const mockEmailService = {
    sendInvitation: jest.fn(),
    sendAccessAccepted: jest.fn(),
    sendAccessDeclined: jest.fn(),
    sendAccessRevokedByContact: jest.fn(),
  };

  const mockInvitationTokenService = {
    generateToken: jest.fn(() => 'mock-token'),
    verifyToken: jest.fn(),
  };

  const mockEncryptionService = {
    deleteDekCopyForContact: jest.fn(),
    storeContactDekCopies: jest.fn(),
  };

  const mockActivityLogService = {
    log: jest.fn(),
  };

  const mockPushNotificationsService = {
    sendToUser: jest.fn(),
  };

  const mockEntitlementsService = {
    requireQuotaInTx: jest.fn(),
  };

  // Default: the plan in the route is not deleted.
  const mockPlanAccessService = {
    isPlanDeleted: jest.fn().mockResolvedValue(false),
  };

  beforeEach(async () => {
    mockDbService = {
      rls: jest.fn(),
      bypassRls: jest.fn().mockImplementation(async (cb) => {
        const tx = {
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                limit: jest.fn().mockResolvedValue([]),
              }),
            }),
          }),
        };
        return cb(tx);
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TrustedContactsService,
        { provide: DbService, useValue: mockDbService },
        { provide: EmailService, useValue: mockEmailService },
        {
          provide: InvitationTokenService,
          useValue: mockInvitationTokenService,
        },
        { provide: EncryptionService, useValue: mockEncryptionService },
        { provide: ActivityLogService, useValue: mockActivityLogService },
        {
          provide: PushNotificationsService,
          useValue: mockPushNotificationsService,
        },
        {
          provide: ApiConfigService,
          useValue: { get: jest.fn(() => 'https://app.test.com') },
        },
        { provide: EntitlementsService, useValue: mockEntitlementsService },
        { provide: PlanAccessService, useValue: mockPlanAccessService },
      ],
    }).compile();

    service = module.get<TrustedContactsService>(TrustedContactsService);
    jest.clearAllMocks();
    // clearAllMocks keeps implementations; a test may have made this reject.
    mockEntitlementsService.requireQuotaInTx
      .mockReset()
      .mockResolvedValue(undefined);
    mockPlanAccessService.isPlanDeleted.mockReset().mockResolvedValue(false);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  /** Makes the invitee lookup find an existing account, so a push is sent. */
  function mockInviteeHasAccount() {
    mockDbService.bypassRls.mockImplementation(async (cb) => {
      const tx = {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockReturnValue({
            where: jest.fn().mockReturnValue({
              limit: jest.fn().mockResolvedValue([{ id: 'invitee-1' }]),
            }),
          }),
        }),
      };
      return cb(tx);
    });
  }

  describe('create', () => {
    const basePlan = {
      ownerId: 'owner-1',
      ownerFirstName: 'John',
      ownerLastName: 'Doe',
    };

    const baseContact = {
      id: 'tc-1',
      planId: 'plan-1',
      email: 'contact@test.com',
      firstName: 'Jane',
      lastName: 'Smith',
      accessLevel: 'full_view',
      accessTiming: 'immediate',
      accessStatus: 'pending',
    };

    /**
     * The transaction mock of the last create() call, for assertions on what
     * ran and in which order.
     */
    let createTx: {
      execute: jest.Mock;
      select: jest.Mock;
      insert: jest.Mock;
      update: jest.Mock;
    };

    /**
     * @param opts.existing - a contact with this email is already on the plan
     * @param opts.existingStatus - that contact's status (default: revoked)
     */
    function setupCreateMock(opts?: {
      existing?: boolean;
      existingStatus?: string;
      plan?: Record<string, unknown>;
      contact?: Record<string, unknown>;
    }) {
      const plan = opts?.plan ?? basePlan;
      const contact = { ...baseContact, ...opts?.contact };

      mockDbService.rls.mockImplementation(async (cb) => {
        const insertWhere = jest.fn().mockResolvedValue(
          opts?.existing
            ? [
                {
                  ...contact,
                  accessStatus: opts.existingStatus ?? 'revoked_by_owner',
                },
              ]
            : [],
        );

        const tx = {
          execute: jest.fn().mockResolvedValue(undefined),
          select: jest.fn().mockReturnValue({
            from: jest.fn().mockReturnValue({
              where: jest.fn().mockResolvedValue([]),
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([plan]),
              }),
            }),
          }),
          insert: jest.fn().mockReturnValue({
            values: jest.fn().mockReturnValue({
              returning: jest.fn().mockResolvedValue([contact]),
              onConflictDoUpdate: jest.fn().mockReturnValue({
                set: jest.fn(),
              }),
            }),
          }),
          update: jest.fn().mockReturnValue({
            set: jest.fn().mockReturnValue({
              where: jest.fn().mockReturnValue({
                returning: jest.fn().mockResolvedValue([contact]),
              }),
            }),
          }),
        };

        // Selects, in order: the caller's own live plan, the existing
        // contact with this email, then the plan's owner for the email.
        let selectCallCount = 0;
        tx.select = jest.fn().mockImplementation(() => {
          selectCallCount++;
          if (selectCallCount === 1) {
            return {
              from: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([{ id: 'plan-1' }]),
              }),
            };
          }
          if (selectCallCount === 2) {
            return {
              from: jest.fn().mockReturnValue({
                where: insertWhere,
              }),
            };
          }
          return {
            from: jest.fn().mockReturnValue({
              innerJoin: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([plan]),
              }),
            }),
          };
        });

        createTx = tx;
        return cb(tx);
      });
    }

    describe('trusted-contact limit', () => {
      const dto = {
        email: 'contact@test.com',
        firstName: 'Jane',
        lastName: 'Smith',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
      };
      const limitReached = new EntitlementException({
        allowed: false,
        reason: 'quota_exceeded',
        message: 'You have reached the maximum number of trusted contacts',
      });
      const firstCallOrder = (mock: jest.Mock) =>
        mock.mock.invocationCallOrder[0];

      it('should take a per-plan lock before looking for an existing contact', async () => {
        setupCreateMock();

        await service.create('plan-1', dto);

        expect(createTx.execute).toHaveBeenCalledTimes(1);
        const lock = new PgDialect().sqlToQuery(
          createTx.execute.mock.calls[0][0] as SQL,
        );
        expect(lock.sql).toBe('SELECT pg_advisory_xact_lock(hashtext($1))');
        expect(lock.params).toEqual(['trusted-contacts:plan-1']);
        // After the own-plan check (the first select), before the lookup of
        // an existing contact (the second).
        const [ownPlanCheck, existingContactLookup] =
          createTx.select.mock.invocationCallOrder;
        expect(ownPlanCheck).toBeLessThan(firstCallOrder(createTx.execute));
        expect(firstCallOrder(createTx.execute)).toBeLessThan(
          existingContactLookup,
        );
      });

      it('should re-check the limit in the transaction before inserting', async () => {
        setupCreateMock();

        await service.create('plan-1', dto);

        expect(mockEntitlementsService.requireQuotaInTx).toHaveBeenCalledWith(
          createTx,
          'trusted_contacts',
          'plan-1',
        );
        expect(
          firstCallOrder(mockEntitlementsService.requireQuotaInTx),
        ).toBeLessThan(firstCallOrder(createTx.insert));
      });

      it('should not insert when the plan is full', async () => {
        setupCreateMock();
        mockEntitlementsService.requireQuotaInTx.mockRejectedValueOnce(
          limitReached,
        );

        await expect(service.create('plan-1', dto)).rejects.toBe(limitReached);

        expect(createTx.insert).not.toHaveBeenCalled();
        expect(mockEmailService.sendInvitation).not.toHaveBeenCalled();
      });

      it('should send the invitation only after the transaction has ended', async () => {
        setupCreateMock();
        let transactionEnded = false;
        const runTransaction = mockDbService.rls.getMockImplementation();
        mockDbService.rls.mockImplementation(async (work: unknown) => {
          const result: unknown = await runTransaction?.(work);
          transactionEnded = true;
          return result;
        });
        let endedBeforeEmail: boolean | undefined;
        mockEmailService.sendInvitation.mockImplementationOnce(() => {
          endedBeforeEmail = transactionEnded;
          return Promise.resolve();
        });

        await service.create('plan-1', dto);

        expect(endedBeforeEmail).toBe(true);
      });

      it('should send nothing when the transaction fails to commit', async () => {
        setupCreateMock();
        const rolledBack = new Error('commit failed');
        // The work runs to its end, then the transaction is rolled back.
        const runTransaction = mockDbService.rls.getMockImplementation();
        mockDbService.rls.mockImplementationOnce(async (work: unknown) => {
          await runTransaction?.(work);
          throw rolledBack;
        });

        await expect(service.create('plan-1', dto)).rejects.toBe(rolledBack);

        expect(createTx.insert).toHaveBeenCalled();
        expect(mockEmailService.sendInvitation).not.toHaveBeenCalled();
      });

      it('should keep the invitation when its link cannot be made', async () => {
        setupCreateMock();
        mockInvitationTokenService.generateToken.mockImplementationOnce(() => {
          throw new Error('signing failed');
        });

        await expect(service.create('plan-1', dto)).resolves.toBeDefined();

        expect(mockEmailService.sendInvitation).not.toHaveBeenCalled();
      });

      it.each(['declined', 'revoked_by_owner', 'revoked_by_contact'])(
        'should re-check the limit before re-inviting a %s contact',
        async (existingStatus) => {
          setupCreateMock({ existing: true, existingStatus });
          mockEntitlementsService.requireQuotaInTx.mockRejectedValueOnce(
            limitReached,
          );

          await expect(service.create('plan-1', dto)).rejects.toBe(
            limitReached,
          );

          expect(createTx.update).not.toHaveBeenCalled();
        },
      );

      it.each(['pending', 'accepted'])(
        'should answer "already exists" for a %s contact, even on a full plan',
        async (existingStatus) => {
          setupCreateMock({ existing: true, existingStatus });
          mockEntitlementsService.requireQuotaInTx.mockRejectedValue(
            limitReached,
          );

          await expect(service.create('plan-1', dto)).rejects.toThrow(
            new BadRequestException(
              `A trusted contact with this email already exists (status: ${existingStatus})`,
            ),
          );

          // They already hold their slot, so the limit isn't asked about.
          expect(
            mockEntitlementsService.requireQuotaInTx,
          ).not.toHaveBeenCalled();
        },
      );
    });

    it('should create a trusted contact with deks array', async () => {
      setupCreateMock();

      const dto = {
        email: 'contact@test.com',
        firstName: 'Jane',
        lastName: 'Smith',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
        deks: [
          { recipientId: 'user-456', encryptedDek: 'enc1', keyVersion: 1 },
          { recipientId: 'user-456', encryptedDek: 'enc2', keyVersion: 2 },
        ],
      };

      const result = await service.create('plan-1', dto);
      expect(result).toBeDefined();
      expect(result.email).toBe('contact@test.com');
    });

    it('should create a trusted contact with no deks', async () => {
      setupCreateMock();

      const dto = {
        email: 'contact@test.com',
        firstName: 'Jane',
        lastName: 'Smith',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
      };

      const result = await service.create('plan-1', dto);
      expect(result).toBeDefined();
      expect(result.email).toBe('contact@test.com');
    });

    describe('invitation wording', () => {
      const dto = {
        email: 'dana@test.com',
        firstName: 'Dana',
        lastName: 'Okafor',
        accessLevel: 'full_view' as const,
        accessTiming: 'immediate' as const,
      };
      const contact = {
        email: 'dana@test.com',
        firstName: 'Dana',
        lastName: 'Okafor',
      };
      const selfPlan = {
        ownerId: 'owner-1',
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
        planType: 'self',
        forName: null,
        forLastName: null,
      };
      const dependentPlan = {
        ...selfPlan,
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      };

      it('names only the owner in the email for a self plan', async () => {
        setupCreateMock({ plan: selfPlan, contact });

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith({
          to: 'dana@test.com',
          contactFirstName: 'Dana',
          ownerName: 'Sam Rivera',
          accessLevel: 'full_view',
          accessTiming: 'immediate',
          invitationUrl: 'https://app.test.com/invitations/mock-token',
          dependentSubject: undefined,
        });
      });

      it('names the person the plan is for in the email for a dependent plan', async () => {
        setupCreateMock({ plan: dependentPlan, contact });

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({
            ownerName: 'Sam Rivera',
            dependentSubject: { fullName: 'Linda Rivera', firstName: 'Linda' },
          }),
        );
      });

      it('uses only the first name when a dependent plan has no last name', async () => {
        setupCreateMock({
          plan: { ...dependentPlan, forLastName: null },
          contact,
        });

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({
            dependentSubject: { fullName: 'Linda', firstName: 'Linda' },
          }),
        );
      });

      it('says "Someone" when the owner has no name', async () => {
        setupCreateMock({
          plan: { ...selfPlan, ownerFirstName: null, ownerLastName: null },
          contact,
        });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({
            ownerName: 'Someone',
            dependentSubject: undefined,
          }),
        );
        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          'Someone invited you as a trusted contact.',
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });

      it('says "Someone" when the owner name is only whitespace, on a dependent plan', async () => {
        setupCreateMock({
          plan: { ...dependentPlan, ownerFirstName: ' ', ownerLastName: '' },
          contact,
        });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({
            ownerName: 'Someone',
            dependentSubject: { fullName: 'Linda Rivera', firstName: 'Linda' },
          }),
        );
        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          "Someone invited you as a trusted contact for Linda Rivera's plan.",
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });

      it('uses only the first name when the owner has no last name', async () => {
        setupCreateMock({
          plan: { ...selfPlan, ownerLastName: null },
          contact,
        });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        // "Sam", never "Sam null".
        expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
          expect.objectContaining({ ownerName: 'Sam' }),
        );
        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          'Sam invited you as a trusted contact.',
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });

      it('keeps the push wording for a self plan', async () => {
        setupCreateMock({ plan: selfPlan, contact });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          'Sam Rivera invited you as a trusted contact.',
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });

      it('names whose plan it is in the push for a dependent plan', async () => {
        setupCreateMock({ plan: dependentPlan, contact });
        mockInviteeHasAccount();

        await service.create('plan-1', dto);

        expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
          'invitee-1',
          "You've Been Invited",
          "Sam Rivera invited you as a trusted contact for Linda Rivera's plan.",
          { type: 'invitation_received', planId: 'plan-1' },
        );
      });
    });
  });

  describe('resendInvitation', () => {
    const pendingContact = {
      id: 'tc-1',
      planId: 'plan-1',
      email: 'dana@test.com',
      firstName: 'Dana',
      lastName: 'Okafor',
      accessLevel: 'full_edit',
      accessTiming: 'upon_passing',
      accessStatus: 'pending',
    };

    function setupResendMock(plan: Record<string, unknown>) {
      mockDbService.rls.mockImplementation(async (cb) => {
        const tx = {
          // Call 1: the trusted contact. Call 2: the plan with its owner.
          select: jest
            .fn()
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                where: jest.fn().mockResolvedValue([pendingContact]),
              }),
            })
            .mockReturnValueOnce({
              from: jest.fn().mockReturnValue({
                innerJoin: jest.fn().mockReturnValue({
                  where: jest.fn().mockResolvedValue([plan]),
                }),
              }),
            }),
        };
        return cb(tx);
      });
    }

    it('keeps the self plan wording', async () => {
      setupResendMock({
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
        planType: 'self',
        forName: null,
        forLastName: null,
      });
      mockInviteeHasAccount();

      await service.resendInvitation('tc-1', 'plan-1');

      expect(mockEmailService.sendInvitation).toHaveBeenCalledWith({
        to: 'dana@test.com',
        contactFirstName: 'Dana',
        ownerName: 'Sam Rivera',
        accessLevel: 'full_edit',
        accessTiming: 'upon_passing',
        invitationUrl: 'https://app.test.com/invitations/mock-token',
        dependentSubject: undefined,
      });
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'invitee-1',
        "You've Been Invited",
        'Sam Rivera invited you as a trusted contact.',
        { type: 'invitation_received', planId: 'plan-1' },
      );
    });

    it('names the person the plan is for on a dependent plan', async () => {
      setupResendMock({
        ownerFirstName: 'Sam',
        ownerLastName: 'Rivera',
        planType: 'dependent',
        forName: 'Linda',
        forLastName: 'Rivera',
      });
      mockInviteeHasAccount();

      await service.resendInvitation('tc-1', 'plan-1');

      expect(mockEmailService.sendInvitation).toHaveBeenCalledWith(
        expect.objectContaining({
          ownerName: 'Sam Rivera',
          dependentSubject: { fullName: 'Linda Rivera', firstName: 'Linda' },
        }),
      );
      expect(mockPushNotificationsService.sendToUser).toHaveBeenCalledWith(
        'invitee-1',
        "You've Been Invited",
        "Sam Rivera invited you as a trusted contact for Linda Rivera's plan.",
        { type: 'invitation_received', planId: 'plan-1' },
      );
    });
  });

  // Against a real database, for the owner and for the contact themselves:
  // test/plan-delete.integration.e2e-spec.ts.
  describe('a deleted plan', () => {
    const PLAN_ID = 'deleted-plan-id';
    const CONTACT_ID = 'contact-row-id';

    beforeEach(() => {
      mockPlanAccessService.isPlanDeleted.mockResolvedValue(true);
    });

    it('lists no contacts', async () => {
      await expect(service.findAll(PLAN_ID)).resolves.toEqual([]);

      expect(mockPlanAccessService.isPlanDeleted).toHaveBeenCalledWith(PLAN_ID);
      expect(mockDbService.rls).not.toHaveBeenCalled();
    });

    it.each([
      ['findOne', () => service.findOne(CONTACT_ID, PLAN_ID)],
      ['update', () => service.update(CONTACT_ID, PLAN_ID, { notes: 'New' })],
      ['revoke', () => service.revoke(CONTACT_ID, PLAN_ID)],
      ['delete', () => service.delete(CONTACT_ID, PLAN_ID)],
      ['resendInvitation', () => service.resendInvitation(CONTACT_ID, PLAN_ID)],
    ])(
      '%s answers not-found before reading or changing anything',
      async (_name, call) => {
        await expect(call()).rejects.toThrow(
          new NotFoundException('Trusted contact not found'),
        );

        expect(mockPlanAccessService.isPlanDeleted).toHaveBeenCalledWith(
          PLAN_ID,
        );
        expect(mockDbService.rls).not.toHaveBeenCalled();
        expect(
          mockEncryptionService.deleteDekCopyForContact,
        ).not.toHaveBeenCalled();
        expect(mockEmailService.sendInvitation).not.toHaveBeenCalled();
        expect(mockPushNotificationsService.sendToUser).not.toHaveBeenCalled();
      },
    );
  });

  describe("create, for a plan that is not the caller's own live plan", () => {
    const newContact = {
      email: 'new-contact@example.com',
      firstName: 'Alex',
      lastName: 'Rivera',
      accessLevel: 'full_view' as const,
      accessTiming: 'immediate' as const,
    };

    /**
     * A transaction whose selects answer from `selectResults`, in order,
     * and then with no rows.
     *
     * @returns the mocks to assert on: `where` sees every select's condition
     */
    function mockCreateTx(selectResults: unknown[][]) {
      const where = jest.fn((condition: SQL) => {
        void condition;
        return Promise.resolve(selectResults.shift() ?? []);
      });
      const tx = {
        execute: jest.fn().mockResolvedValue(undefined),
        select: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        where,
        insert: jest.fn().mockReturnThis(),
        values: jest.fn().mockReturnThis(),
        returning: jest.fn().mockResolvedValue([{ id: 'contact-row-id' }]),
      };
      mockDbService.rls.mockImplementation(async (cb) => cb(tx));
      return tx;
    }

    it('answers not-found before it locks, counts or writes anything', async () => {
      // The own-plan check finds no row: the plan is deleted, doesn't exist,
      // or belongs to someone else. The service can't tell which.
      const tx = mockCreateTx([[]]);

      await expect(service.create('plan-id', newContact)).rejects.toThrow(
        new NotFoundException('Plan not found'),
      );

      expect(tx.where).toHaveBeenCalledTimes(1);
      const ownPlanCheck = new PgDialect().sqlToQuery(
        tx.where.mock.calls[0][0],
      );
      expect(ownPlanCheck.sql).toBe(
        `("plans"."id" = $1 and "plans"."user_id" = current_setting('app.user_id', true) and "plans"."deleted_at" is null)`,
      );
      expect(ownPlanCheck.params).toEqual(['plan-id']);
      expect(tx.execute).not.toHaveBeenCalled();
      expect(tx.insert).not.toHaveBeenCalled();
      expect(mockEntitlementsService.requireQuotaInTx).not.toHaveBeenCalled();
      expect(mockEmailService.sendInvitation).not.toHaveBeenCalled();
    });

    it('decides inside the transaction, without asking whether the plan is deleted first', async () => {
      mockCreateTx([[]]);

      await expect(service.create('plan-id', newContact)).rejects.toThrow(
        NotFoundException,
      );

      // A separate "is it deleted?" lookup would answer a stranger
      // differently for a deleted plan than for an unknown one.
      expect(mockPlanAccessService.isPlanDeleted).not.toHaveBeenCalled();
      expect(mockDbService.bypassRls).not.toHaveBeenCalled();
    });

    it('rolls back when the plan is deleted while the request runs', async () => {
      // The own-plan check sees a live plan, no contact has this email, and
      // by the time the owner is looked up the plan is deleted.
      const tx = mockCreateTx([[{ id: 'plan-id' }], [], []]);

      await expect(service.create('plan-id', newContact)).rejects.toThrow(
        new NotFoundException('Plan not found'),
      );

      const planLookups = tx.where.mock.calls
        .map(([condition]) => new PgDialect().sqlToQuery(condition).sql)
        .filter((text) => text.includes('"plans"."id"'));
      expect(planLookups).toHaveLength(2);
      expect(planLookups[1]).toContain('"plans"."deleted_at" is null');
      expect(mockEmailService.sendInvitation).not.toHaveBeenCalled();
    });
  });
});
