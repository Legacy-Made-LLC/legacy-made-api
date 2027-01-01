import { Injectable, Logger } from '@nestjs/common';
import { eq, inArray, or, sql } from 'drizzle-orm';
import { ApiConfigService } from 'src/config/api-config.service';
import { DbService } from 'src/db/db.service';
import { EmailService } from 'src/email/email.service';
import {
  planPropertiesFor,
  PlanProperties,
  readPlanStates,
} from 'src/email/loops-plan';
import { SubscriptionTier } from 'src/entitlements';
import {
  accountDeletions,
  entries,
  files,
  messages,
  NewUser,
  plans,
  subscriptions,
  users,
  wishes,
} from 'src/schema';

/**
 * Service for managing user records.
 *
 * This service is primarily used for Clerk webhook operations where the
 * authenticated user context may not be available. Operations that modify
 * specific users use `withRLSAs` to set the user context explicitly.
 *
 * RLS policies on the users table:
 * - SELECT: Only own record (users.id = app.user_id)
 * - INSERT: Allowed (webhooks create users; security at app layer)
 * - UPDATE: Only own record (users.id = app.user_id)
 * - DELETE: Only own record (users.id = app.user_id)
 */
@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly db: DbService,
    private readonly config: ApiConfigService,
    private readonly email: EmailService,
  ) {}

  /**
   * Get the default subscription tier for new users.
   * Normally returns 'free', but when GRANT_LIFETIME_TO_NEW_USERS is enabled,
   * returns 'lifetime' for Early Access users.
   */
  getDefaultSubscription(): SubscriptionTier {
    if (this.config.get('GRANT_LIFETIME_TO_NEW_USERS')) {
      return 'lifetime';
    }
    return 'free';
  }

  /**
   * Create or update a user record.
   * Called by Clerk webhook on user.created and user.updated events.
   * Creates the user with a default subscription if they don't exist yet.
   */
  async upsertUser(data: NewUser) {
    const { user, plan, isNewUser } = await this.db.bypassRls(async (tx) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { id, createdAt, ...updateData } = data;
      const [upserted] = await tx
        .insert(users)
        .values(data)
        .onConflictDoUpdate({
          target: users.id,
          set: updateData,
        })
        .returning();

      // Ensure subscription exists (no-op if already present)
      const tier = this.getDefaultSubscription();
      const [newSubscription] = await tx
        .insert(subscriptions)
        .values({ userId: upserted.id, tier })
        .onConflictDoNothing()
        .returning();

      // Send the stored plan with every contact update so a contact Loops
      // creates later (e.g. after an email change) still gets it.
      // planChangedAt only on sign-up, so a profile update keeps the date.
      const [state] = await readPlanStates(tx, [upserted.id]);
      const plan: PlanProperties | undefined = state && {
        ...planPropertiesFor(state),
        ...(newSubscription && { planChangedAt: newSubscription.createdAt }),
      };

      return { user: upserted, plan, isNewUser: !!newSubscription };
    });

    if (user.email) {
      try {
        await this.email.updateSubscriberProperties({
          email: user.email,
          firstName: user.firstName,
          lastName: user.lastName,
          userId: user.id,
          signedUpAt: user.createdAt,
          plan,
        });
        if (isNewUser) await this.email.sendSignedUpEvent(user.email);
      } catch (e) {
        this.logger.error(
          `Failed to update Loops after upserting user with email: ${user.email}`,
          e,
        );
      }
    }

    return user;
  }

  /**
   * Delete a user record.
   * Called by Clerk webhook when a user is deleted.
   *
   * Everything they own goes by cascade, except their file rows: those are
   * marked as deleted and stay until DeletedFilesPurgeService has deleted the
   * stored objects. All in one transaction, so a deletion is always recorded.
   */
  async deleteUser(id: string) {
    return this.db.bypassRls(async (tx) => {
      // Step 1: lock the user row before the file rows, the order
      // PlanPurgeService takes them in, so the two can't wait on each other.
      // NO KEY UPDATE: an item being deleted right now still needs to
      // reference this user in the activity log.
      await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.id, id))
        .for('no key update');

      // Step 2: mark the files in the user's plans, and blank their names. A
      // file deleted on its own earlier keeps its deletion time. Files of items
      // deleted earlier no longer lead to the user; they are marked already.
      const ownedPlans = tx
        .select({ id: plans.id })
        .from(plans)
        .where(eq(plans.userId, id));
      const ownedItems = (
        table: typeof entries | typeof wishes | typeof messages,
      ) =>
        tx
          .select({ id: table.id })
          .from(table)
          .where(inArray(table.planId, ownedPlans));
      await tx
        .update(files)
        .set({
          deletedAt: sql`coalesce(${files.deletedAt}, now())`,
          filename: '',
          shareToken: null,
        })
        .where(
          or(
            inArray(files.entryId, ownedItems(entries)),
            inArray(files.wishId, ownedItems(wishes)),
            inArray(files.messageId, ownedItems(messages)),
          ),
        );

      // Step 3: delete the user, and record it unless it was already gone.
      const [deleted] = await tx
        .delete(users)
        .where(eq(users.id, id))
        .returning();
      if (deleted) {
        await tx
          .insert(accountDeletions)
          .values({ userId: id })
          .onConflictDoNothing();
      }
      return deleted;
    });
  }

  /**
   * Find a user by their ID.
   * Uses withRLSAs to ensure we only access the specified user's record.
   */
  async findById(id: string) {
    return this.db.bypassRls(async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, id));
      return user;
    });
  }
}
