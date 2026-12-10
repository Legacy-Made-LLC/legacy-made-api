import pRetry from '@n8n/p-retry';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { ApiClsService } from '../lib/api-cls.service';
import { encryptedDeks, Plan, plans, userKeys, users } from '../schema';
import { CreatePlanDto, PlanDekCopyDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { SignupIntent } from './plans.constants';

/** Columns that describe the subject of a dependent plan. */
const SUBJECT_FIELDS = [
  'forName',
  'forLastName',
  'forCalledName',
  'forRelationship',
  'forEmail',
] as const;

@Injectable()
export class PlansService {
  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
    private readonly entitlements: EntitlementsService,
  ) {}

  /**
   * List the plans the current user owns.
   * @returns their own (self) plan first, then the rest oldest first
   */
  async findAll(): Promise<Plan[]> {
    return this.db.rls((tx) => this.findOwnedInTx(tx));
  }

  /**
   * Get the plan a single-plan client should open, creating a self plan if
   * the user has none. Kept for app versions before multi-plan (GET /plans/me).
   *
   * Always the user's oldest plan, never "their own plan first": those app
   * versions keep one plan key per device, so the answer must not move to
   * another plan when the user adds one from a newer app.
   */
  async getOrCreate(): Promise<Plan> {
    return this.db.rls(async (tx) => {
      await this.lockUserPlans(tx);

      const [oldestPlan] = await tx
        .select()
        .from(plans)
        .orderBy(asc(plans.createdAt))
        .limit(1);
      if (oldestPlan) {
        return oldestPlan;
      }

      await this.waitForUser(tx);

      // Create new plan for user (RLS validates userId matches current user)
      const [newPlan] = await tx.insert(plans).values({}).returning();
      await this.recordSignupIntent(tx, 'self');

      return newPlan;
    });
  }

  /**
   * Create a plan for the current user or for someone they help.
   *
   * Rules:
   * - One self plan per account.
   * - The first plan is always allowed; more need a free `family_profiles`
   *   slot on the user's tier.
   * - A user who already has device keys must send the new plan's DEK wrapped
   *   for each of them, so a plan never exists that one of their devices
   *   can't unlock. A user with no keys yet sends none and runs
   *   POST /encryption/setup next.
   *
   * @throws ConflictException when a second self plan is requested
   * @throws EntitlementException when the plan limit is reached
   * @throws BadRequestException for missing, unexpected or mismatched DEK
   *   copies, or when forEmail is the user's own address
   */
  async create(dto: CreatePlanDto): Promise<Plan> {
    const userId = this.cls.requireUserId();
    const { deks, ...planFields } = dto;

    return this.db.rls(async (tx) => {
      await this.lockUserPlans(tx);
      const user = await this.waitForUser(tx);

      // Step 1: one self plan per account.
      if (planFields.planType === 'self') {
        const [selfPlan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(eq(plans.planType, 'self'));
        if (selfPlan) {
          throw new ConflictException('You already have your own plan');
        }
      }

      // Step 2: plan limit for the user's tier.
      await this.entitlements.requirePlanSlotInTx(tx);

      // Step 3: field checks that need the database.
      if (planFields.planType === 'dependent') {
        this.assertNotOwnEmail(planFields.forEmail, user.email);
      }
      await this.assertDekCopiesMatchKeys(tx, userId, deks);

      // Step 4: the plan and its DEK copies, in this one transaction.
      const [plan] = await tx
        .insert(plans)
        .values({ ...planFields, e2eeEnabled: !!deks?.length })
        .returning();

      if (deks?.length) {
        await tx.insert(encryptedDeks).values(
          deks.map((dek) => ({
            planId: plan.id,
            ownerId: userId,
            recipientId: userId,
            dekType: 'device',
            encryptedDek: dek.encryptedDek,
            keyVersion: dek.keyVersion,
          })),
        );
      }

      await this.recordSignupIntent(
        tx,
        planFields.planType === 'self' ? 'self' : 'other',
      );

      return plan;
    });
  }

  /**
   * Update a plan's nickname or the details of who it's for. Owner only
   * (enforced by RLS).
   *
   * @throws NotFoundException when the user doesn't own the plan
   * @throws BadRequestException when subject fields are sent for a self plan,
   *   or forEmail is the user's own address
   */
  async update(planId: string, dto: UpdatePlanDto): Promise<Plan> {
    return this.db.rls(async (tx) => {
      const [plan] = await tx.select().from(plans).where(eq(plans.id, planId));

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      // Nothing to change: Drizzle rejects an empty SET.
      if (Object.values(dto).every((value) => value === undefined)) {
        return plan;
      }

      const changesSubject = SUBJECT_FIELDS.some(
        (field) => dto[field] !== undefined,
      );
      if (changesSubject && plan.planType === 'self') {
        throw new BadRequestException(
          "Your own plan can't have details for another person",
        );
      }

      if (dto.forEmail) {
        const [user] = await tx.select({ email: users.email }).from(users);
        this.assertNotOwnEmail(dto.forEmail, user?.email);
      }

      const [updated] = await tx
        .update(plans)
        .set(dto)
        .where(eq(plans.id, planId))
        .returning();

      return updated;
    });
  }

  /** The current user's plans (RLS scopes the query), self plan first. */
  private findOwnedInTx(tx: DrizzleTransaction): Promise<Plan[]> {
    return tx
      .select()
      .from(plans)
      .orderBy(
        sql`CASE WHEN ${plans.planType} = 'self' THEN 0 ELSE 1 END`,
        asc(plans.createdAt),
      );
  }

  /**
   * Serialize plan creation per user for the rest of the transaction, so two
   * concurrent requests can't both pass the "no plan yet" or plan-limit check.
   */
  private async lockUserPlans(tx: DrizzleTransaction): Promise<void> {
    const userId = this.cls.requireUserId();
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${'plans:' + userId}))`,
    );
  }

  /**
   * Wait for the current user's row. A just-created user may not be synced
   * yet, because the Clerk webhook that inserts it can lag the first request.
   * @returns the user's id and email
   */
  private async waitForUser(
    tx: DrizzleTransaction,
  ): Promise<{ id: string; email: string | null }> {
    const userCheck = async () => {
      // RLS policy on users table only allows seeing own record
      const [user] = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .limit(1);
      if (!user) {
        throw new Error('User not found');
      }
      return user;
    };

    return pRetry(userCheck, {
      retries: 5,
      factor: 2,
      minTimeout: 1000,
      maxTimeout: 10000,
    });
  }

  /** Store why the user signed up, the first time they get a plan. */
  private async recordSignupIntent(
    tx: DrizzleTransaction,
    intent: SignupIntent,
  ): Promise<void> {
    const userId = this.cls.requireUserId();
    await tx
      .update(users)
      .set({ signupIntent: intent })
      .where(and(eq(users.id, userId), isNull(users.signupIntent)));
  }

  /**
   * Reject the user's own email as the subject's email. People type their own
   * address when the person they help has none; it should be left blank.
   */
  private assertNotOwnEmail(
    forEmail: string | null | undefined,
    ownEmail: string | null | undefined,
  ): void {
    if (forEmail && ownEmail && forEmail === ownEmail.toLowerCase()) {
      throw new BadRequestException(
        "That's your own email. Leave it blank if they don't have one.",
      );
    }
  }

  /**
   * Check the DEK copies sent with a new plan against the user's device keys.
   *
   * - No active device key yet (first plan, before POST /encryption/setup):
   *   no copies may be sent, because there is no key for them to match.
   * - Otherwise: exactly one copy for each active device key.
   */
  private async assertDekCopiesMatchKeys(
    tx: DrizzleTransaction,
    userId: string,
    deks: PlanDekCopyDto[] | undefined,
  ): Promise<void> {
    const deviceKeys = await tx
      .select({ keyVersion: userKeys.keyVersion })
      .from(userKeys)
      .where(
        and(
          eq(userKeys.userId, userId),
          eq(userKeys.isActive, true),
          eq(userKeys.keyType, 'device'),
        ),
      );

    if (deviceKeys.length === 0) {
      if (deks?.length) {
        throw new BadRequestException(
          'Encryption is not set up yet. Create the plan without deks, then call POST /encryption/setup.',
        );
      }
      return;
    }

    const copies = deks ?? [];
    const requiredVersions = new Set(deviceKeys.map((key) => key.keyVersion));
    const sentVersions = new Set<number>();
    for (const dek of copies) {
      if (!requiredVersions.has(dek.keyVersion)) {
        throw new BadRequestException(
          `deks: key version ${dek.keyVersion} is not one of your active device keys`,
        );
      }
      if (sentVersions.has(dek.keyVersion)) {
        throw new BadRequestException(
          `deks: key version ${dek.keyVersion} appears more than once`,
        );
      }
      sentVersions.add(dek.keyVersion);
    }

    const missingVersions = [...requiredVersions].filter(
      (keyVersion) => !sentVersions.has(keyVersion),
    );
    if (missingVersions.length > 0) {
      throw new BadRequestException(
        `deks must include a copy of the new plan key for each of your active device keys (missing key version ${missingVersions.join(', ')})`,
      );
    }
  }
}
