import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { ApiClsService } from '../lib/api-cls.service';
import { waitForUserRow } from '../lib/wait-for-user';
import { encryptedDeks, Plan, plans, userKeys, users } from '../schema';
import { CreatePlanDto, PlanDekCopyDto } from './dto/create-plan.dto';
import { UpdatePlanDto } from './dto/update-plan.dto';
import { oldestPlanFirst, SignupIntent } from './plans.constants';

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
    const userId = this.cls.requireUserId();
    return this.db.rls((tx) =>
      tx
        .select()
        .from(plans)
        .where(eq(plans.userId, userId))
        .orderBy(
          sql`CASE WHEN ${plans.planType} = 'self' THEN 0 ELSE 1 END`,
          ...oldestPlanFirst(),
        ),
    );
  }

  /**
   * Get the plan a single-plan client should open, creating a self plan if
   * the user has none. Kept for app versions before multi-plan (GET /plans/me).
   *
   * Always the user's oldest plan, never "their own plan first": those app
   * versions keep one plan key per device, so the answer must not move to
   * another plan when the user adds one from a newer app.
   *
   * Nearly every call finds a plan, so the per-user lock is only taken when
   * the first read finds none.
   */
  async getOrCreate(): Promise<Plan> {
    // Step 1: the usual case. The plan exists; no lock needed to read it.
    const existingPlan = await this.db.rls((tx) => this.findOldestPlanInTx(tx));
    if (existingPlan) {
      return existingPlan;
    }

    // Step 2: no plan yet. The user row can lag sign-up; wait for it with
    // no transaction open, so the wait holds no connection and no lock.
    await this.waitForUser();

    return this.db.rls(async (tx) => {
      await this.lockUserPlans(tx);

      // Step 3: read again under the lock. A concurrent first request may
      // have created the plan while this one waited.
      const planCreatedMeanwhile = await this.findOldestPlanInTx(tx);
      if (planCreatedMeanwhile) {
        return planCreatedMeanwhile;
      }

      // Step 4: create the user's own plan (user_id defaults to the current
      // user, and RLS rejects any other).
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
   * - A user with active device keys must send the new plan's DEK wrapped for
   *   at least one of them (the app sends one copy, for the device creating
   *   the plan), so the plan never starts with a key no server copy holds.
   * - A user with no active device key sends none. The plan is created without
   *   a key and the client sets one up afterwards with POST /encryption/setup,
   *   which works while the plan has no DEK copy.
   *
   * @throws ConflictException when a second self plan is requested
   * @throws EntitlementException when the plan limit is reached
   * @throws BadRequestException for missing, unexpected or mismatched DEK
   *   copies, or when forEmail is the user's own address
   */
  async create(dto: CreatePlanDto): Promise<Plan> {
    const userId = this.cls.requireUserId();
    const { deks, ...planFields } = dto;

    // The user row can lag sign-up. Wait for it with no transaction open, so
    // the wait holds no connection and no lock.
    const user = await this.waitForUser();

    return this.db.rls(async (tx) => {
      await this.lockUserPlans(tx);

      // Step 1: one self plan per account.
      if (planFields.planType === 'self') {
        const [selfPlan] = await tx
          .select({ id: plans.id })
          .from(plans)
          .where(and(eq(plans.userId, userId), eq(plans.planType, 'self')));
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
   * (the queries filter by owner, and RLS enforces it too).
   *
   * On a self plan the subject fields are always empty: a value for one is
   * refused, and a null for one (clearing what is already empty) is ignored.
   *
   * @throws NotFoundException when the user doesn't own the plan
   * @throws BadRequestException when a subject value is sent for a self plan,
   *   or forEmail is the user's own address
   */
  async update(planId: string, dto: UpdatePlanDto): Promise<Plan> {
    const userId = this.cls.requireUserId();
    const ownsPlan = and(eq(plans.id, planId), eq(plans.userId, userId));

    return this.db.rls(async (tx) => {
      const [plan] = await tx.select().from(plans).where(ownsPlan);

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      // Step 1: on a self plan, refuse subject values and drop subject nulls.
      const changes: UpdatePlanDto = { ...dto };
      if (plan.planType === 'self') {
        const setsSubject = SUBJECT_FIELDS.some((field) => dto[field] != null);
        if (setsSubject) {
          throw new BadRequestException(
            "Your own plan can't have details for another person",
          );
        }
        for (const field of SUBJECT_FIELDS) {
          delete changes[field];
        }
      }

      // Step 2: nothing to change. Drizzle rejects an empty SET.
      if (Object.values(changes).every((value) => value === undefined)) {
        return plan;
      }

      // Step 3: field checks that need the database.
      if (changes.forEmail) {
        const [user] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, userId));
        this.assertNotOwnEmail(changes.forEmail, user?.email);
      }

      const [updated] = await tx
        .update(plans)
        .set(changes)
        .where(ownsPlan)
        .returning();

      return updated;
    });
  }

  /**
   * The current user's oldest plan: the one GET /plans/me returns.
   * @returns the plan, or undefined when the user owns none
   */
  private async findOldestPlanInTx(
    tx: DrizzleTransaction,
  ): Promise<Plan | undefined> {
    const userId = this.cls.requireUserId();
    const [oldestPlan] = await tx
      .select()
      .from(plans)
      .where(eq(plans.userId, userId))
      .orderBy(...oldestPlanFirst())
      .limit(1);
    return oldestPlan;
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
   * Call it with no transaction open.
   * @returns the user's id and email
   */
  private waitForUser(): Promise<{ id: string; email: string | null }> {
    return waitForUserRow(this.db, this.cls.requireUserId());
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
   * - No active device key: no copies may be sent, because there is no key
   *   for them to match. The error says what to do next.
   * - Otherwise: at least one copy, each for a different active device key.
   *
   * A copy for every device key is not required. A device wraps the new
   * plan's DEK only for its own key: the list of an account's device keys is
   * not proof that each one belongs to the owner (any signed-in session can
   * register a key), so the app does not hand new plan keys to all of them.
   * The owner's other devices get the plan's key by device linking or a
   * recovery method. One copy is enough to guarantee the plan is never
   * created with a key that exists nowhere on the server.
   *
   * @param deks - the copies sent with the request; an empty array is the
   *   same as none
   * @throws BadRequestException when the copies don't match the keys
   */
  private async assertDekCopiesMatchKeys(
    tx: DrizzleTransaction,
    userId: string,
    deks: PlanDekCopyDto[] | undefined,
  ): Promise<void> {
    const accountKeys = await tx
      .select({
        keyVersion: userKeys.keyVersion,
        keyType: userKeys.keyType,
        isActive: userKeys.isActive,
      })
      .from(userKeys)
      .where(eq(userKeys.userId, userId));
    const deviceKeys = accountKeys.filter(
      (key) => key.isActive && key.keyType === 'device',
    );

    if (deviceKeys.length === 0) {
      if (deks?.length) {
        throw new BadRequestException(
          accountKeys.length === 0
            ? "deks: encryption isn't set up on this account yet. Create the plan without deks, then call POST /encryption/setup for it."
            : "deks: this account has no active device key. Register this device's key with POST /encryption/keys first, or create the plan without deks.",
        );
      }
      return;
    }

    const copies = deks ?? [];
    const activeVersions = new Set(deviceKeys.map((key) => key.keyVersion));
    const sentVersions = new Set<number>();
    for (const dek of copies) {
      if (!activeVersions.has(dek.keyVersion)) {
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

    if (sentVersions.size === 0) {
      throw new BadRequestException(
        "deks must include a copy of the new plan key wrapped for this device's key",
      );
    }
  }
}
