import {
  Injectable,
  Logger,
  BadRequestException,
  ConflictException,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { eq, and, or, sql, desc, inArray, ne } from 'drizzle-orm';
import { sameEmail } from '../lib/same-email';
import { DbService, DrizzleTransaction } from '../db/db.service';
import { ApiClsService } from '../lib/api-cls.service';
import { waitForUserRow } from '../lib/wait-for-user';
import { EmailService } from '../email/email.service';
import { PlanAccessService } from '../plan-access/plan-access.service';
import { PushNotificationsService } from '../push-notifications/push-notifications.service';
import { planInRecoveryWindow, planIsLive } from '../plans/plans.constants';
import {
  getPlanDisplay,
  OWNER_FACING_PLAN_COLUMNS,
  UNNAMED_OWNER,
} from '../plans/plan-display';
import { KmsService } from './kms.service';
import {
  userKeys,
  encryptedDeks,
  keyRecoveryEvents,
  plans,
  users,
  trustedContacts,
  type KeyRecoveryEventType,
  type Plan,
  type TrustedContact,
} from '../schema';
import {
  RegisterPublicKeyDto,
  StoreEncryptedDekDto,
  RotateDeksDto,
  EnableEscrowDto,
  InitiateRecoveryDto,
  SetupEncryptionDto,
} from './dto';

type OwnerFacingPlanRow = Pick<
  Plan,
  'planType' | 'forName' | 'forLastName' | 'forCalledName'
>;

/**
 * What to call a plan's subject in a notification sent to the plan's owner.
 *
 * @param plan the plan's naming columns; undefined when the plan wasn't found
 * @returns the owner's name for the subject ("Mom") for a dependent plan, or
 *   undefined for a self plan, where the text says "your"
 */
function ownerFacingPlanName(
  plan: OwnerFacingPlanRow | undefined,
): string | undefined {
  if (!plan) return undefined;
  return getPlanDisplay(plan).ownerFacingName ?? undefined;
}

@Injectable()
export class EncryptionService {
  private readonly logger = new Logger(EncryptionService.name);

  constructor(
    private readonly db: DbService,
    private readonly cls: ApiClsService,
    private readonly kms: KmsService,
    private readonly email: EmailService,
    private readonly pushNotifications: PushNotificationsService,
    private readonly planAccess: PlanAccessService,
  ) {}

  /**
   * Whether the plan is a live one the current user can read as its owner.
   *
   * For owner-only key routes that never read the plan row (escrow off,
   * recovery, deleting key copies). A deleted plan's key copies stay stored
   * for a restore, and RLS still shows them to the owner, so these routes
   * ask this and answer as they do when the plan has nothing for them.
   *
   * @param tx the current user's RLS transaction (plans RLS is owner-only)
   * @param planId the plan named in the request
   * @returns false for a deleted plan, and for one the user doesn't own
   */
  private async ownsLivePlanInTx(
    tx: DrizzleTransaction,
    planId: string,
  ): Promise<boolean> {
    const [livePlan] = await tx
      .select({ id: plans.id })
      .from(plans)
      .where(and(eq(plans.id, planId), planIsLive()));
    return !!livePlan;
  }

  // =========================================================================
  // User Keys
  // =========================================================================

  /**
   * First-launch setup: register a device key and store the plan's first
   * owner DEK copy atomically.
   *
   * Allowed while the plan has no DEK copy and isn't marked encrypted:
   * - an account with no keys gets key version 1, or the next unused
   *   version when it deleted every key it had (see nextKeyVersionInTx)
   * - an account that has keys but a plan with no DEK: the first key was
   *   registered without a plan (see registerPublicKey).
   *   - Set up from the device that holds that key: the key keeps its
   *     version and only the DEK copy is added.
   *   - Set up from another device: that device's key gets the next version.
   *
   * @throws ConflictException when the plan is already set up: the device
   *   needs recovery or linking, not a second DEK
   */
  async setupEncryption(dto: SetupEncryptionDto) {
    const userId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      // Verify plan ownership before inserting DEK. A deleted plan can't be
      // set up.
      const [plan] = await tx
        .select({ id: plans.id, e2eeEnabled: plans.e2eeEnabled })
        .from(plans)
        .where(and(eq(plans.id, dto.planId), planIsLive()));

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      // Serialized with every other key registration for this user, and
      // with a second setup of the same plan.
      await this.lockUserKeysInTx(tx, userId);

      const [existingDek] = await tx
        .select({ id: encryptedDeks.id })
        .from(encryptedDeks)
        .where(eq(encryptedDeks.planId, dto.planId))
        .limit(1);

      // A plan marked encrypted with no copy left is not a fresh plan either.
      if (existingDek || plan.e2eeEnabled) {
        throw new ConflictException(
          'Encryption already set up. Use POST /encryption/keys to add more keys.',
        );
      }

      // A device whose key is already registered doesn't get a second row.
      // Only an active device key counts; the newest wins if there are two.
      const [registeredKey] = await tx
        .select({
          id: userKeys.id,
          keyVersion: userKeys.keyVersion,
          deviceLabel: userKeys.deviceLabel,
        })
        .from(userKeys)
        .where(
          and(
            eq(userKeys.userId, userId),
            eq(userKeys.publicKey, dto.publicKey),
            eq(userKeys.keyType, 'device'),
            eq(userKeys.isActive, true),
          ),
        )
        .orderBy(desc(userKeys.keyVersion))
        .limit(1);

      const keyVersion =
        registeredKey?.keyVersion ??
        (await this.nextKeyVersionInTx(tx, userId));

      if (!registeredKey) {
        await tx.insert(userKeys).values({
          userId,
          publicKey: dto.publicKey,
          keyVersion,
          keyType: 'device',
          deviceLabel: dto.deviceLabel,
        });
      } else if (!registeredKey.deviceLabel && dto.deviceLabel) {
        // A key registered without a label takes the one sent now.
        await tx
          .update(userKeys)
          .set({ deviceLabel: dto.deviceLabel })
          .where(eq(userKeys.id, registeredKey.id));
      }

      const [dek] = await tx
        .insert(encryptedDeks)
        .values({
          planId: dto.planId,
          ownerId: userId,
          recipientId: userId,
          dekType: 'device',
          encryptedDek: dto.encryptedDek,
          keyVersion,
        })
        .returning();

      return { keyVersion, dekId: dek.id };
    });
  }

  /**
   * Register a public key for the current user, with the next key version.
   *
   * - Registrations for one user run one at a time (the user's key lock,
   *   see lockUserKeysInTx), so two can't pick the same version.
   * - An account with no keys can register its first device key here, as
   *   version 1. That is for a user who owns no plan (someone invited as a
   *   trusted contact): a plan's owner needs the key to share the plan's DEK
   *   with them. A user with a plan registers their first key together with
   *   the plan's first DEK copy, through setupEncryption.
   *
   * @throws NotFoundException when a recovery key is sent as the first key
   */
  async registerPublicKey(dto: RegisterPublicKeyDto) {
    const userId = this.cls.requireUserId();

    // The user row can lag sign-up, and a first key needs it. Wait with no
    // transaction open, so the wait holds no connection and no lock.
    await waitForUserRow(this.db, userId);

    return this.db.rls(async (tx) => {
      await this.lockUserKeysInTx(tx, userId);

      const maxVersion = await this.maxKeyVersionInTx(tx, userId);
      if (maxVersion === 0 && dto.keyType !== 'device') {
        throw new NotFoundException(
          'No keys registered. Register a device key first.',
        );
      }
      const nextVersion = await this.nextKeyVersionInTx(tx, userId, maxVersion);

      const [key] = await tx
        .insert(userKeys)
        .values({
          userId,
          publicKey: dto.publicKey,
          keyVersion: nextVersion,
          keyType: dto.keyType,
          deviceLabel: dto.deviceLabel,
        })
        .returning();

      if (dto.keyType === 'recovery') {
        await tx.insert(keyRecoveryEvents).values({
          userId,
          eventType: 'recovery_key_registered' satisfies KeyRecoveryEventType,
          ipAddress: this.cls.getIpAddress(),
          userAgent: this.cls.getUserAgent(),
          details: { keyVersion: nextVersion, deviceLabel: dto.deviceLabel },
        });
      }

      return key;
    });
  }

  /**
   * Make this transaction the only one adding or deleting this user's keys
   * until it ends, by locking the user's row.
   *
   * - Everything that adds or deletes a `user_keys` row calls it first:
   *   setup, registration and key deletion. Deactivating a key doesn't,
   *   since it neither gives out a version nor removes one.
   * - Locking the key rows is not enough. A registration that waited behind
   *   another one can't see, or lock, the key the other one added. That key
   *   could then be deleted and its version given out again before the
   *   waiting registration inserts.
   * - `FOR NO KEY UPDATE` leaves inserts that reference the user (plans,
   *   keys, key copies) unblocked.
   *
   * @param tx the caller's RLS transaction; the lock is released when it ends
   */
  private async lockUserKeysInTx(
    tx: DrizzleTransaction,
    userId: string,
  ): Promise<void> {
    await tx.execute(
      sql`SELECT 1 FROM users WHERE id = ${userId} FOR NO KEY UPDATE`,
    );
  }

  /**
   * The user's highest key version among the keys they have now, counting
   * deactivated keys. Call it after lockUserKeysInTx.
   * @returns 0 when the user has no keys
   */
  private async maxKeyVersionInTx(
    tx: DrizzleTransaction,
    userId: string,
  ): Promise<number> {
    const [newestKey] = await tx
      .select({ keyVersion: userKeys.keyVersion })
      .from(userKeys)
      .where(eq(userKeys.userId, userId))
      .orderBy(desc(userKeys.keyVersion))
      .limit(1);
    return newestKey?.keyVersion ?? 0;
  }

  /**
   * The version for a user's next key: one more than the highest version the
   * account has had since deleted versions were first recorded.
   *
   * The caller holds the user's key lock (lockUserKeysInTx), so the floor
   * read here can't change before the key is inserted.
   *
   * Device linking names the new device by its key version, and the existing
   * device wraps each plan's key for whatever public key the server lists at
   * that version. If a deleted key's version were given out again, a
   * signed-in session could delete the new device's key, register its own
   * under the same version, and receive the plan keys.
   *
   * @param highestCurrentVersion the result of maxKeyVersionInTx, when the
   *   caller already has it
   * @returns the version to give the next key
   */
  private async nextKeyVersionInTx(
    tx: DrizzleTransaction,
    userId: string,
    highestCurrentVersion?: number,
  ): Promise<number> {
    const highestCurrent =
      highestCurrentVersion ?? (await this.maxKeyVersionInTx(tx, userId));
    const [user] = await tx
      .select({ keyVersionFloor: users.keyVersionFloor })
      .from(users)
      .where(eq(users.id, userId));
    return Math.max(highestCurrent, user?.keyVersionFloor ?? 0) + 1;
  }

  /**
   * Delete a device key by version for the current user.
   * Only device keys can be deleted — recovery keys must be deregistered
   * through the DEK management endpoints (DELETE /encryption/deks).
   *
   * The key's version is retired: no later key of this user gets it (see
   * nextKeyVersionInTx).
   *
   * Also deletes, in the same transaction, the DEK copies wrapped for this
   * key: the user's own device copies and the copies other plan owners
   * shared with it. A recovery-document copy saved from this device stays.
   */
  async deleteKey(keyVersion: number) {
    const userId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      await this.lockUserKeysInTx(tx, userId);

      const deleted = await tx
        .delete(userKeys)
        .where(
          and(
            eq(userKeys.userId, userId),
            eq(userKeys.keyVersion, keyVersion),
            eq(userKeys.keyType, 'device'),
          ),
        )
        .returning();

      if (deleted.length === 0) {
        throw new NotFoundException(
          'Device key not found. Only device keys can be deleted via this endpoint.',
        );
      }

      // Retire the version in the same transaction as the delete. The key
      // row is gone, so without this record the version could be reused.
      const retired = await tx
        .update(users)
        .set({
          keyVersionFloor: sql`GREATEST(${users.keyVersionFloor}, ${keyVersion})`,
        })
        .where(eq(users.id, userId))
        .returning({ id: users.id });
      if (retired.length === 0) {
        // Rolls the delete back: a key must never go without its version
        // being retired.
        throw new InternalServerErrorException(
          'Could not retire the deleted key version',
        );
      }

      await this.deleteOwnDeviceCopiesInTx(tx, userId, keyVersion);
      await this.deleteSharedCopiesForKeyInTx(tx, userId, keyVersion);

      return { deleted: true, keyVersion };
    });
  }

  /**
   * Deactivate a device key by version for the current user.
   * Only device keys can be deactivated.
   *
   * Also deletes, in the same transaction, the DEK copies wrapped for this
   * key: the user's own device copies and the copies other plan owners
   * shared with it. A recovery-document copy saved from this device stays.
   *
   * The Report Lost endpoint reaches this through LostDeviceService, which
   * ends the user's other sign-in sessions first.
   */
  async deactivateKey(keyVersion: number) {
    const userId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      await this.requireActiveDeviceKeyInTx(tx, userId, keyVersion);

      const [updated] = await tx
        .update(userKeys)
        .set({ isActive: false, deactivatedAt: new Date() })
        .where(
          and(eq(userKeys.userId, userId), eq(userKeys.keyVersion, keyVersion)),
        )
        .returning();

      await this.deleteOwnDeviceCopiesInTx(tx, userId, keyVersion);
      await this.deleteSharedCopiesForKeyInTx(tx, userId, keyVersion);

      return updated;
    });
  }

  /**
   * Check that deactivateKey would accept this key, without changing
   * anything. Lets a caller refuse a bad request before it does work that
   * cannot be undone.
   *
   * @param keyVersion - the current user's key to check
   * @throws NotFoundException, BadRequestException or ConflictException, as
   *   deactivateKey does
   */
  async assertKeyCanBeDeactivated(keyVersion: number): Promise<void> {
    const userId = this.cls.requireUserId();

    await this.db.rls((tx) =>
      this.requireActiveDeviceKeyInTx(tx, userId, keyVersion),
    );
  }

  /**
   * Read one of the user's keys and refuse it unless it is an active device
   * key.
   *
   * @param tx - the caller's RLS transaction
   * @param keyVersion - the user's key to read
   * @returns the key row
   * @throws NotFoundException when the user has no key with that version
   * @throws BadRequestException when it is not a device key
   * @throws ConflictException when it is already deactivated
   */
  private async requireActiveDeviceKeyInTx(
    tx: DrizzleTransaction,
    userId: string,
    keyVersion: number,
  ) {
    const [key] = await tx
      .select()
      .from(userKeys)
      .where(
        and(eq(userKeys.userId, userId), eq(userKeys.keyVersion, keyVersion)),
      );

    if (!key) {
      throw new NotFoundException('Key not found');
    }

    if (key.keyType !== 'device') {
      throw new BadRequestException('Only device keys can be deactivated');
    }

    if (!key.isActive) {
      throw new ConflictException('Key is already deactivated');
    }

    return key;
  }

  /**
   * Delete the copies of the user's own plans' DEKs that are wrapped for one
   * of their device keys.
   *
   * Only `device` copies. A recovery-document copy carries the key version of
   * the device that saved it, but it is wrapped with the document's words,
   * not the device key, so it stays when that device is removed.
   *
   * @param tx - the caller's RLS transaction (the delete policy is owner-only)
   * @param keyVersion - the device key being removed or deactivated
   */
  private async deleteOwnDeviceCopiesInTx(
    tx: DrizzleTransaction,
    userId: string,
    keyVersion: number,
  ): Promise<void> {
    await tx
      .delete(encryptedDeks)
      .where(
        and(
          eq(encryptedDeks.ownerId, userId),
          eq(encryptedDeks.recipientId, userId),
          eq(encryptedDeks.keyVersion, keyVersion),
          eq(encryptedDeks.dekType, 'device'),
        ),
      );
  }

  /**
   * Delete the copies other plan owners wrapped for one of this user's
   * device keys (plans shared with them as a trusted contact).
   *
   * - Those rows belong to the plan owners, and the delete policy is
   *   owner-only, so RLS is bypassed for this one statement. It is scoped to
   *   copies addressed to this user at this key version, of type `contact`.
   * - Runs in the caller's transaction, so it commits or rolls back with the
   *   key change. Call it only after the key has been checked as the
   *   caller's own device key.
   *
   * @param tx - the caller's RLS transaction
   * @param keyVersion - the device key being removed or deactivated
   */
  private async deleteSharedCopiesForKeyInTx(
    tx: DrizzleTransaction,
    userId: string,
    keyVersion: number,
  ): Promise<void> {
    // The setting is local to the transaction. If the delete fails the
    // transaction is over anyway, so there is nothing to switch back.
    await tx.execute(
      sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
    );
    await tx
      .delete(encryptedDeks)
      .where(
        and(
          eq(encryptedDeks.recipientId, userId),
          eq(encryptedDeks.keyVersion, keyVersion),
          eq(encryptedDeks.dekType, 'contact'),
        ),
      );
    await tx.execute(
      sql`SELECT set_config('app.bypass_rls_status', 'off', true)`,
    );
  }

  /**
   * Get all public keys for the current user, ordered by keyVersion.
   */
  async getMyKeys(query?: { active?: boolean }) {
    const userId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      const conditions = [eq(userKeys.userId, userId)];

      if (query?.active !== undefined) {
        conditions.push(eq(userKeys.isActive, query.active));
      }

      return tx
        .select()
        .from(userKeys)
        .where(and(...conditions))
        .orderBy(userKeys.keyVersion);
    });
  }

  /**
   * Get another user's public keys (for key exchange).
   * Default: only active keys. Pass includeInactive=true to return all.
   */
  async getUserKeys(userId: string, query?: { includeInactive?: boolean }) {
    return this.db.rls(async (tx) => {
      const conditions = [eq(userKeys.userId, userId)];

      if (!query?.includeInactive) {
        conditions.push(eq(userKeys.isActive, true));
      }

      return tx
        .select({
          userId: userKeys.userId,
          publicKey: userKeys.publicKey,
          keyVersion: userKeys.keyVersion,
          keyType: userKeys.keyType,
          deviceLabel: userKeys.deviceLabel,
          isActive: userKeys.isActive,
          deactivatedAt: userKeys.deactivatedAt,
        })
        .from(userKeys)
        .where(and(...conditions))
        .orderBy(userKeys.keyVersion);
    });
  }

  /**
   * Look up a user's active public keys by email.
   * Used by clients to determine if an invited contact already has an account
   * and to encrypt DEKs for all their active device keys.
   *
   * Mitigations against user enumeration:
   * - Tight rate limits on the controller (5/s, 15/min)
   * - Uniform `{ found: false }` response for both "no account" and "account but no keys"
   * - Requires authentication (no anonymous access)
   */
  async getUserKeysByEmail(email: string) {
    return this.db.bypassRls(async (tx) => {
      const rows = await tx
        .select({
          publicKey: userKeys.publicKey,
          keyVersion: userKeys.keyVersion,
          keyType: userKeys.keyType,
          isActive: userKeys.isActive,
          userId: users.id,
        })
        .from(userKeys)
        .innerJoin(users, eq(userKeys.userId, users.id))
        .where(and(sameEmail(users.email, email), eq(userKeys.isActive, true)))
        .orderBy(desc(userKeys.keyVersion));

      if (rows.length === 0) {
        return { found: false as const };
      }

      return {
        found: true as const,
        userId: rows[0].userId,
        keys: rows.map((r) => ({
          publicKey: r.publicKey,
          keyVersion: r.keyVersion,
          keyType: r.keyType,
          isActive: r.isActive,
        })),
      };
    });
  }

  // =========================================================================
  // Encrypted DEKs
  // =========================================================================

  /**
   * Store an encrypted DEK copy. The owner is the current user.
   *
   * - A live plan: stores the copy, replacing one already stored for the
   *   same recipient, type and key version. For 'contact' copies the
   *   recipient must be a trusted contact on the plan.
   * - A deleted plan in its recovery window: see
   *   `addOwnCopyToDeletedPlanInTx`. The owner can add a copy for one of
   *   their own keys, and nothing else.
   *
   * @throws NotFoundException ('Plan not found') for a plan that isn't the
   *   caller's, doesn't exist, or is deleted and the request isn't one a
   *   deleted plan accepts
   * @throws ConflictException when the plan is deleted and already has a
   *   copy for that key
   */
  async storeEncryptedDek(dto: StoreEncryptedDekDto) {
    const ownerId = this.cls.requireUserId();

    const { dek, plan } = await this.db.rls(async (tx) => {
      // Verify plan ownership before inserting DEK. The name columns word the
      // recipient's push notification; the owner's called name stays out.
      const [plan] = await tx
        .select({
          id: plans.id,
          planType: plans.planType,
          forName: plans.forName,
          forLastName: plans.forLastName,
        })
        .from(plans)
        .where(and(eq(plans.id, dto.planId), planIsLive()))
        // Held until the copy is written: the plan can't be deleted in
        // between, which would leave a copy replaced or added on a deleted
        // plan. A call that waited for a delete finds no live plan.
        .for('share');

      if (!plan) {
        // Not a live plan of the caller's. The one thing still allowed is
        // adding their own copy to a plan they deleted.
        return {
          dek: await this.addOwnCopyToDeletedPlanInTx(tx, ownerId, dto),
          plan: null,
        };
      }

      // For contact DEKs, verify the recipient is a trusted contact on this plan
      if (dto.dekType === 'contact' && dto.recipientId !== ownerId) {
        const [contact] = await tx
          .select({ id: trustedContacts.id })
          .from(trustedContacts)
          .where(
            and(
              eq(trustedContacts.planId, dto.planId),
              eq(trustedContacts.clerkUserId, dto.recipientId),
            ),
          )
          .limit(1);

        if (!contact) {
          throw new BadRequestException(
            'Recipient is not a trusted contact on this plan',
          );
        }
      }

      const [result] = await tx
        .insert(encryptedDeks)
        .values({
          planId: dto.planId,
          ownerId,
          recipientId: dto.recipientId,
          dekType: dto.dekType,
          encryptedDek: dto.encryptedDek,
          keyVersion: dto.keyVersion,
        })
        .onConflictDoUpdate({
          target: [
            encryptedDeks.planId,
            encryptedDeks.ownerId,
            encryptedDeks.recipientId,
            encryptedDeks.keyVersion,
            encryptedDeks.dekType,
          ],
          set: {
            encryptedDek: dto.encryptedDek,
          },
        })
        .returning();

      return { dek: result, plan };
    });

    // Notify trusted contact when a contact DEK is shared. Never for a
    // deleted plan (`plan` is null): it takes no contact copies.
    if (plan && dto.dekType === 'contact' && dto.recipientId !== ownerId) {
      this.sendDekSharedNotification(
        ownerId,
        dto.recipientId,
        dto.planId,
        plan,
      ).catch((error) => {
        this.logger.error('Failed to send DEK shared push notification', error);
      });
    }

    return dek;
  }

  /**
   * Add the owner's own DEK copy to a plan they deleted, while its recovery
   * window is open.
   *
   * Why this write is allowed on a deleted plan: a device linked or a
   * recovery document saved during the window would otherwise have no copy
   * of the plan's key. If the devices that do hold it were then lost, a
   * restore would bring back a plan nobody could open.
   *
   * - Owner only, and only a copy for themselves: `dekType` 'device' or
   *   'recovery', with the owner as recipient. Nothing for contacts.
   * - Only for a key the owner has: `keyVersion` must be one of their active
   *   device keys. A recovery copy carries the key version of the device
   *   that saved it. A registered key can add at most two copies to a plan
   *   (one of each type), and key registration is rate limited.
   * - The key is checked without a lock. A key deleted at the same moment
   *   can leave its copy behind, which a live plan allows too: it takes a
   *   copy for any key version.
   * - Add only. This route never replaces a copy already stored for that
   *   key, and removes nothing. (The owner's recovery copies can be
   *   replaced and removed through the rotate and delete routes: see
   *   `assertRecoveryRotationOnDeletedPlanInTx`.)
   * - Reads still leave a deleted plan's copies out. A stored copy is never
   *   sent back from here either: only the row this call inserted.
   *
   * @param tx the caller's RLS transaction
   * @param ownerId the caller
   * @param dto the copy to store
   * @returns the inserted row
   * @throws NotFoundException ('Plan not found', the answer for an unknown
   *   plan) when the request isn't the owner adding their own copy to a plan
   *   in its window
   * @throws BadRequestException when the owner has no active device key at
   *   that key version
   * @throws ConflictException when a copy for that key is already stored
   */
  private async addOwnCopyToDeletedPlanInTx(
    tx: DrizzleTransaction,
    ownerId: string,
    dto: StoreEncryptedDekDto,
  ) {
    // Step 1: only the owner's own device or recovery copy.
    const isOwnCopy =
      (dto.dekType === 'device' || dto.dekType === 'recovery') &&
      dto.recipientId === ownerId;
    if (!isOwnCopy) {
      throw new NotFoundException('Plan not found');
    }

    // Step 2: the plan is the caller's and can take the copy, and its row
    // is held until the copy is written.
    // - Deleted and still restorable: the usual case.
    // - Live: the plan was being restored when the caller looked for a live
    //   plan a moment ago. The lock waits for that restore, and the copy is
    //   added to the restored plan. Asking for a deleted plan only would
    //   turn a copy the restored plan needs into a 404.
    // - The purge skips a plan whose row is held, so the plan can't be
    //   removed before step 4.
    const [ownedPlan] = await tx
      .select({ id: plans.id })
      .from(plans)
      .where(
        and(
          eq(plans.id, dto.planId),
          eq(plans.userId, ownerId),
          or(planIsLive(), planInRecoveryWindow()),
        ),
      )
      .for('share');
    if (!ownedPlan) {
      throw new NotFoundException('Plan not found');
    }

    // Step 3: the copy is for one of the owner's active device keys. The
    // caller is known to be the plan's owner by now, so the answer can say
    // what is wrong.
    const [activeDeviceKey] = await tx
      .select({ id: userKeys.id })
      .from(userKeys)
      .where(
        and(
          eq(userKeys.userId, ownerId),
          eq(userKeys.keyVersion, dto.keyVersion),
          eq(userKeys.keyType, 'device'),
          eq(userKeys.isActive, true),
        ),
      );
    if (!activeDeviceKey) {
      throw new BadRequestException(
        'No active device key of yours has that key version',
      );
    }

    // Step 4: insert, leaving any copy already stored for this key as it is.
    const [added] = await tx
      .insert(encryptedDeks)
      .values({
        planId: dto.planId,
        ownerId,
        recipientId: ownerId,
        dekType: dto.dekType,
        encryptedDek: dto.encryptedDek,
        keyVersion: dto.keyVersion,
      })
      .onConflictDoNothing({
        target: [
          encryptedDeks.planId,
          encryptedDeks.ownerId,
          encryptedDeks.recipientId,
          encryptedDeks.keyVersion,
          encryptedDeks.dekType,
        ],
      })
      .returning();
    if (!added) {
      throw new ConflictException(
        'This plan already has a key copy for that key',
      );
    }
    return added;
  }

  /**
   * Get my DEK copies from a specific owner for a specific plan (I am the recipient).
   * Returns an array (multiple copies at different keyVersions).
   *
   * Empty for a deleted plan, for the owner and for a trusted contact alike.
   * The copies stay stored and come back with a restore.
   */
  async getMyEncryptedDeks(ownerId: string, planId: string) {
    const recipientId = this.cls.requireUserId();

    // A trusted contact can't read the plans table under RLS, so this check
    // can't be a join in the query below.
    if (await this.planAccess.isPlanDeleted(planId)) {
      return [];
    }

    return this.db.rls(async (tx) => {
      return tx
        .select()
        .from(encryptedDeks)
        .where(
          and(
            eq(encryptedDeks.ownerId, ownerId),
            eq(encryptedDeks.recipientId, recipientId),
            eq(encryptedDeks.planId, planId),
          ),
        );
    });
  }

  /**
   * List all DEK copies I own (I am the data owner).
   * Optionally filter by planId.
   *
   * Copies for a deleted plan are left out. They stay stored and are listed
   * again after a restore.
   */
  async getEncryptedDeksForOwner(planId?: string) {
    const ownerId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      const conditions = [eq(encryptedDeks.ownerId, ownerId), planIsLive()];

      if (planId) {
        conditions.push(eq(encryptedDeks.planId, planId));
      }

      // The owner can read their own plans under RLS, so the join drops
      // only the copies of deleted plans.
      const rows = await tx
        .select({ dek: encryptedDeks })
        .from(encryptedDeks)
        .innerJoin(plans, eq(plans.id, encryptedDeks.planId))
        .where(and(...conditions));

      return rows.map((row) => row.dek);
    });
  }

  /**
   * Replace a plan's DEK copies of the types sent, in one transaction.
   *
   * - Only copies whose type appears in `newDeks` are deleted before the new
   *   set is inserted. The app saves a recovery document by sending just the
   *   recovery copy, and that must leave the plan's device and
   *   trusted-contact copies in place.
   * - Every copy of a type sent is replaced, not only the ones for the same
   *   recipient or key: one `device` entry removes the plan's other device
   *   copies, and one `contact` entry removes every other contact's copy. A
   *   caller that sends a type must send the full set for it.
   * - Escrow copies are never touched (they have their own endpoints).
   * - A deleted plan in its recovery window: only the owner's `recovery`
   *   copies can be replaced. See `assertRecoveryRotationOnDeletedPlanInTx`.
   *
   * @throws NotFoundException ('Plan not found') for a plan that isn't the
   *   caller's, doesn't exist, or is deleted and the request isn't one a
   *   deleted plan accepts
   */
  async rotateDeks(dto: RotateDeksDto) {
    const ownerId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      // Verify plan ownership before rotating DEKs. The row is locked
      // (`FOR SHARE`) until the copies are replaced, so the plan can't be
      // deleted in between: a delete that got there first is waited for,
      // and the plan then no longer counts as live.
      const [plan] = await tx
        .select({ id: plans.id })
        .from(plans)
        .where(and(eq(plans.id, dto.planId), planIsLive()))
        .for('share');

      if (!plan) {
        // Not a live plan of the caller's. The one rotation still allowed is
        // replacing their recovery copies on a plan they deleted.
        await this.assertRecoveryRotationOnDeletedPlanInTx(tx, ownerId, dto);
      }

      // Validate that all (recipientId, keyVersion) pairs reference active user keys
      const uniqueKeyPairs = [
        ...new Map(
          dto.newDeks.map((d) => [`${d.recipientId}:${d.keyVersion}`, d]),
        ).values(),
      ];

      for (const dek of uniqueKeyPairs) {
        const [key] = await tx
          .select({ id: userKeys.id })
          .from(userKeys)
          .where(
            and(
              eq(userKeys.userId, dek.recipientId),
              eq(userKeys.keyVersion, dek.keyVersion),
              eq(userKeys.isActive, true),
            ),
          )
          .limit(1);

        if (!key) {
          throw new BadRequestException(
            `No active key found for recipient ${dek.recipientId} at version ${dek.keyVersion}`,
          );
        }
      }

      // Validate contact DEK recipients are trusted contacts on this plan
      const contactRecipientIds = [
        ...new Set(
          dto.newDeks
            .filter((d) => d.dekType === 'contact' && d.recipientId !== ownerId)
            .map((d) => d.recipientId),
        ),
      ];

      for (const recipientId of contactRecipientIds) {
        const [contact] = await tx
          .select({ id: trustedContacts.id })
          .from(trustedContacts)
          .where(
            and(
              eq(trustedContacts.planId, dto.planId),
              eq(trustedContacts.clerkUserId, recipientId),
            ),
          )
          .limit(1);

        if (!contact) {
          throw new BadRequestException(
            `Recipient ${recipientId} is not a trusted contact on this plan`,
          );
        }
      }

      // Delete the plan's existing copies of the types being replaced
      const replacedTypes = [...new Set(dto.newDeks.map((d) => d.dekType))];
      await tx.delete(encryptedDeks).where(
        and(
          eq(encryptedDeks.ownerId, ownerId),
          eq(encryptedDeks.planId, dto.planId),
          inArray(encryptedDeks.dekType, replacedTypes),
          // The request schema can't name escrow; hold the rule here too.
          ne(encryptedDeks.dekType, 'escrow'),
        ),
      );

      // Insert all new DEK copies
      const inserted = await tx
        .insert(encryptedDeks)
        .values(
          dto.newDeks.map((dek) => ({
            planId: dto.planId,
            ownerId,
            recipientId: dek.recipientId,
            dekType: dek.dekType,
            encryptedDek: dek.encryptedDek,
            keyVersion: dek.keyVersion,
          })),
        )
        .returning();

      // Log recovery events for rotation: deregister old + register new
      const hasRecoveryDeks = dto.newDeks.some(
        (dek) => dek.dekType === 'recovery',
      );
      if (hasRecoveryDeks) {
        const recoveryKeyVersions = dto.newDeks
          .filter((dek) => dek.dekType === 'recovery')
          .map((dek) => dek.keyVersion);

        await tx.insert(keyRecoveryEvents).values([
          {
            userId: ownerId,
            eventType:
              'recovery_key_deregistered' satisfies KeyRecoveryEventType,
            ipAddress: this.cls.getIpAddress(),
            userAgent: this.cls.getUserAgent(),
            details: { planId: dto.planId, reason: 'dek_rotation' },
          },
          {
            userId: ownerId,
            eventType: 'recovery_key_registered' satisfies KeyRecoveryEventType,
            ipAddress: this.cls.getIpAddress(),
            userAgent: this.cls.getUserAgent(),
            details: {
              planId: dto.planId,
              keyVersions: recoveryKeyVersions,
              reason: 'dek_rotation',
            },
          },
        ]);
      }

      return inserted;
    });
  }

  /**
   * Check that a rotation is one a deleted plan accepts: the owner replacing
   * their own `recovery` copies while the plan's recovery window is open.
   *
   * Why this is allowed on a deleted plan: a recovery copy opens with one
   * recovery document only. When the owner makes a new document during the
   * window, the copy for the old one must not come back with a restore and
   * read as "covered by your recovery document". Replacing it keeps what
   * the server stores true to the document the owner holds.
   *
   * - Owner only, and only `recovery` entries with the owner as recipient.
   *   Device, contact and escrow copies of a deleted plan stay as they were
   *   (a device copy can still be added, never replaced).
   * - Only for a key the owner has: each `keyVersion` must be one of their
   *   active device keys, as for a copy added to a deleted plan.
   * - Reads still leave a deleted plan's copies out.
   *
   * @param tx the caller's RLS transaction
   * @param ownerId the caller
   * @param dto the rotation asked for
   * @throws NotFoundException ('Plan not found', the answer for an unknown
   *   plan) when the request isn't the owner replacing their own recovery
   *   copies on a plan in its window
   * @throws BadRequestException when the owner has no active device key at
   *   one of the key versions
   */
  private async assertRecoveryRotationOnDeletedPlanInTx(
    tx: DrizzleTransaction,
    ownerId: string,
    dto: RotateDeksDto,
  ): Promise<void> {
    // Step 1: nothing but the owner's own recovery copies.
    const onlyOwnRecoveryCopies = dto.newDeks.every(
      (dek) => dek.dekType === 'recovery' && dek.recipientId === ownerId,
    );
    if (!onlyOwnRecoveryCopies) {
      throw new NotFoundException('Plan not found');
    }

    // Step 2: the plan is the caller's, deleted, and still restorable. The
    // row is locked until the copies are replaced, so the purge job (which
    // skips a locked plan) can't remove the plan in between.
    const [deletedPlan] = await tx
      .select({ id: plans.id })
      .from(plans)
      .where(
        and(
          eq(plans.id, dto.planId),
          eq(plans.userId, ownerId),
          planInRecoveryWindow(),
        ),
      )
      .for('share');
    if (!deletedPlan) {
      throw new NotFoundException('Plan not found');
    }

    // Step 3: every copy is for one of the owner's active device keys. The
    // caller is known to be the plan's owner by now, so the answer can say
    // what is wrong.
    const keyVersions = [...new Set(dto.newDeks.map((dek) => dek.keyVersion))];
    for (const keyVersion of keyVersions) {
      const [activeDeviceKey] = await tx
        .select({ id: userKeys.id })
        .from(userKeys)
        .where(
          and(
            eq(userKeys.userId, ownerId),
            eq(userKeys.keyVersion, keyVersion),
            eq(userKeys.keyType, 'device'),
            eq(userKeys.isActive, true),
          ),
        );
      if (!activeDeviceKey) {
        throw new BadRequestException(
          'No active device key of yours has that key version',
        );
      }
    }
  }

  /**
   * Delete encrypted DEK copies by type and plan, optionally filtered by key version.
   * Does not touch the user_keys table.
   *
   * A deleted plan keeps its copies as they were, so a restore brings it
   * back with the same keys. The one exception is the owner's `recovery`
   * copies while the plan's recovery window is open: removing the recovery
   * document removes them, so a restore never brings back a copy for a
   * document the owner threw away.
   *
   * @throws NotFoundException ('Plan not found') for the caller's own
   *   deleted plan, unless the request removes `recovery` copies during the
   *   plan's recovery window
   */
  async deleteDeks(
    planId: string,
    dekType: string,
    recipientId?: string,
    keyVersion?: number,
  ) {
    const ownerId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      // A plan the user doesn't own still answers { deleted: true } below
      // (RLS shows no row for it here, and nothing matches). A deleted plan
      // of their own is refused, except for its recovery copies while it
      // can still be restored.
      //
      // The row is locked (`FOR SHARE`) until the copies are removed, so a
      // live plan can't be deleted in between, and the purge job skips a
      // deleted one.
      const [ownPlan] = await tx
        .select({
          id: plans.id,
          deletedAt: plans.deletedAt,
          isRestorable: sql<boolean>`${planInRecoveryWindow()}`,
        })
        .from(plans)
        .where(eq(plans.id, planId))
        .for('share');
      if (
        ownPlan?.deletedAt &&
        !(dekType === 'recovery' && ownPlan.isRestorable)
      ) {
        throw new NotFoundException('Plan not found');
      }

      const conditions = [
        eq(encryptedDeks.ownerId, ownerId),
        eq(encryptedDeks.planId, planId),
        eq(encryptedDeks.dekType, dekType),
      ];

      if (recipientId) {
        conditions.push(eq(encryptedDeks.recipientId, recipientId));
      }

      if (keyVersion !== undefined) {
        conditions.push(eq(encryptedDeks.keyVersion, keyVersion));
      }

      await tx.delete(encryptedDeks).where(and(...conditions));

      if (dekType === 'recovery') {
        await tx.insert(keyRecoveryEvents).values({
          userId: ownerId,
          eventType: 'recovery_key_deregistered' satisfies KeyRecoveryEventType,
          ipAddress: this.cls.getIpAddress(),
          userAgent: this.cls.getUserAgent(),
          details: { planId, keyVersion },
        });
      }

      return { deleted: true };
    });
  }

  // =========================================================================
  // KMS Escrow
  // =========================================================================

  /**
   * Get the KMS RSA public key for client-side escrow encryption.
   */
  async getEscrowPublicKey() {
    const publicKey = await this.kms.getPublicKey();
    return { publicKey };
  }

  /**
   * Enable KMS escrow by storing the client-encrypted DEK ciphertext.
   * Client encrypts the DEK locally with the KMS RSA public key (RSA-OAEP-SHA256)
   * and sends the ciphertext — the server never sees the plaintext DEK.
   *
   * Verifies the ciphertext is valid by performing a trial KMS decryption before
   * storing. This guarantees the escrow DEK is recoverable, preventing a scenario
   * where the user discovers corrupted escrow data months/years later.
   *
   * The plan must be the caller's own and live, checked before the KMS call
   * and again in the transaction that stores the copy.
   *
   * @throws NotFoundException ('Plan not found') for a plan that is deleted
   *   or not the caller's, including one deleted while the request runs
   * @throws BadRequestException when KMS can't decrypt the ciphertext
   */
  async enableEscrow(dto: EnableEscrowDto) {
    const userId = this.cls.requireUserId();

    // Verify plan ownership before expensive KMS call
    const plan = await this.db.rls(async (tx) => {
      const [plan] = await tx
        .select({ id: plans.id, ...OWNER_FACING_PLAN_COLUMNS })
        .from(plans)
        .where(and(eq(plans.id, dto.planId), planIsLive()));

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      return plan;
    });

    // Verify the ciphertext is valid RSA-OAEP by trial-decrypting, then discard
    const encryptedBuffer = Buffer.from(dto.encryptedDek, 'base64');
    const dekPlaintext = await this.kms
      .decryptDek(encryptedBuffer)
      .catch(() => {
        throw new BadRequestException(
          'Invalid escrow ciphertext. Ensure the DEK was encrypted with the KMS public key using RSA-OAEP-SHA256.',
        );
      });
    dekPlaintext.fill(0);

    const result = await this.db.rls(async (tx) => {
      // The plan may have been deleted while KMS was called, with no
      // transaction open. Look again in the transaction that writes, so a
      // deleted plan gets no new escrow copy and no "recovery turned on"
      // email.
      if (!(await this.ownsLivePlanInTx(tx, dto.planId))) {
        throw new NotFoundException('Plan not found');
      }

      const [dek] = await tx
        .insert(encryptedDeks)
        .values({
          planId: dto.planId,
          ownerId: userId,
          recipientId: userId,
          dekType: 'escrow',
          encryptedDek: dto.encryptedDek,
          keyVersion: 0, // KMS-encrypted, not tied to user key version
        })
        .onConflictDoUpdate({
          target: [
            encryptedDeks.planId,
            encryptedDeks.ownerId,
            encryptedDeks.recipientId,
            encryptedDeks.keyVersion,
            encryptedDeks.dekType,
          ],
          set: {
            encryptedDek: dto.encryptedDek,
          },
        })
        .returning();

      return { id: dek.id, enabled: true };
    });

    // Send email notification (fire and forget)
    this.sendEscrowEnabledNotification(userId, ownerFacingPlanName(plan)).catch(
      (error) => {
        this.logger.error('Failed to send escrow enabled notification', error);
      },
    );

    return result;
  }

  /**
   * Revoke KMS escrow for a plan.
   * Deletes the escrow DEK copy and logs an audit event.
   */
  async revokeEscrow(planId: string) {
    const userId = this.cls.requireUserId();

    const { result, plan } = await this.db.rls(async (tx) => {
      // A deleted plan keeps its escrow copy for a restore; it reads as a
      // plan with recovery off.
      if (!(await this.ownsLivePlanInTx(tx, planId))) {
        throw new NotFoundException(
          'No escrow DEK found for this plan. Escrow not enabled.',
        );
      }

      const deleted = await tx
        .delete(encryptedDeks)
        .where(
          and(
            eq(encryptedDeks.ownerId, userId),
            eq(encryptedDeks.recipientId, userId),
            eq(encryptedDeks.dekType, 'escrow'),
            eq(encryptedDeks.planId, planId),
          ),
        )
        .returning();

      if (deleted.length === 0) {
        throw new NotFoundException(
          'No escrow DEK found for this plan. Escrow not enabled.',
        );
      }

      await tx.insert(keyRecoveryEvents).values({
        userId,
        eventType: 'escrow_revoked' satisfies KeyRecoveryEventType,
        ipAddress: this.cls.getIpAddress(),
        userAgent: this.cls.getUserAgent(),
        details: { planId },
      });

      // Only used to name the plan in the email below
      const plan = await this.findOwnerFacingPlanRow(tx, planId);

      return { result: { revoked: true }, plan };
    });

    // Send email notification (fire and forget)
    this.sendEscrowRevokedNotification(userId, ownerFacingPlanName(plan)).catch(
      (error) => {
        this.logger.error('Failed to send escrow revoked notification', error);
      },
    );

    return result;
  }

  /**
   * Initiate KMS recovery.
   * Decrypts the escrow DEK via KMS and returns the plaintext over TLS.
   * Logs the event and sends email notification.
   */
  async initiateRecovery(dto: InitiateRecoveryDto) {
    const userId = this.cls.requireUserId();

    try {
      // Single RLS transaction: log initiation, fetch escrow DEK, log completion
      const { escrowDek, plan } = await this.db.rls(async (tx) => {
        // A deleted plan's key can't be recovered; it reads as a plan with
        // recovery off. Nothing is logged, as for any plan without escrow
        // (the throw rolls this transaction back).
        if (!(await this.ownsLivePlanInTx(tx, dto.planId))) {
          throw new NotFoundException(
            'No escrow DEK found. Escrow not enabled.',
          );
        }

        await tx.insert(keyRecoveryEvents).values({
          userId,
          eventType: 'escrow_recovery_initiated' satisfies KeyRecoveryEventType,
          ipAddress: this.cls.getIpAddress(),
          userAgent: this.cls.getUserAgent(),
          details: { newPublicKey: dto.newPublicKey },
        });

        const [dek] = await tx
          .select()
          .from(encryptedDeks)
          .where(
            and(
              eq(encryptedDeks.ownerId, userId),
              eq(encryptedDeks.recipientId, userId),
              eq(encryptedDeks.dekType, 'escrow'),
              eq(encryptedDeks.planId, dto.planId),
            ),
          );

        if (!dek) {
          throw new NotFoundException(
            'No escrow DEK found. Escrow not enabled.',
          );
        }

        // Only used to name the plan in the email below
        const plan = await this.findOwnerFacingPlanRow(tx, dto.planId);

        return { escrowDek: dek, plan };
      });

      // Decrypt via KMS (outside transaction — no DB needed)
      const encryptedBuffer = Buffer.from(escrowDek.encryptedDek, 'base64');
      const dekPlaintext = await this.kms.decryptDek(encryptedBuffer);
      const dekPlaintextBase64 = dekPlaintext.toString('base64');

      // Zero out the buffer after converting to base64
      dekPlaintext.fill(0);

      // Log recovery completion
      await this.db.rls(async (tx) => {
        await tx.insert(keyRecoveryEvents).values({
          userId,
          eventType: 'escrow_recovery_completed' satisfies KeyRecoveryEventType,
          ipAddress: this.cls.getIpAddress(),
          userAgent: this.cls.getUserAgent(),
        });
      });

      // Send email notification (fire and forget)
      this.sendRecoveryNotification(userId, ownerFacingPlanName(plan)).catch(
        (error) => {
          this.logger.error('Failed to send recovery notification', error);
        },
      );

      return { dekPlaintext: dekPlaintextBase64 };
    } catch (error) {
      // Log failure if it's not already a known exception
      if (!(error instanceof NotFoundException)) {
        await this.db.rls(async (tx) => {
          await tx.insert(keyRecoveryEvents).values({
            userId,
            eventType: 'escrow_recovery_failed' satisfies KeyRecoveryEventType,
            ipAddress: this.cls.getIpAddress(),
            userAgent: this.cls.getUserAgent(),
            details: {
              error: error instanceof Error ? error.message : 'Unknown error',
            },
          });
        });
      }
      throw error;
    }
  }

  /**
   * Get recovery event audit history for the current user.
   */
  async getRecoveryEvents() {
    const userId = this.cls.requireUserId();

    return this.db.rls(async (tx) => {
      return tx
        .select()
        .from(keyRecoveryEvents)
        .where(eq(keyRecoveryEvents.userId, userId))
        .orderBy(keyRecoveryEvents.createdAt);
    });
  }

  // =========================================================================
  // E2EE Plan Status
  // =========================================================================

  /**
   * Enable E2EE for a plan (owner only, enforced by RLS).
   */
  async enableE2ee(planId: string) {
    return this.db.rls(async (tx) => {
      const [updated] = await tx
        .update(plans)
        .set({ e2eeEnabled: true })
        .where(and(eq(plans.id, planId), planIsLive()))
        .returning();

      if (!updated) {
        throw new NotFoundException('Plan not found');
      }

      return { planId: updated.id, e2eeEnabled: updated.e2eeEnabled };
    });
  }

  /**
   * Get E2EE status for a plan.
   */
  async getE2eeStatus(planId: string) {
    return this.db.rls(async (tx) => {
      const [plan] = await tx
        .select({ id: plans.id, e2eeEnabled: plans.e2eeEnabled })
        .from(plans)
        .where(and(eq(plans.id, planId), planIsLive()));

      if (!plan) {
        throw new NotFoundException('Plan not found');
      }

      return { planId: plan.id, e2eeEnabled: plan.e2eeEnabled };
    });
  }

  // =========================================================================
  // Shared helpers (used by TrustedContactsService, InvitationActionsService)
  // =========================================================================

  /**
   * Delete contact DEK copies for a given recipient on a plan.
   * Returns true if any rows were deleted.
   *
   * When called with a transaction, the DEK deletion is atomic with the
   * caller's operation. When called without one, uses bypassRls for its own
   * connection.
   *
   * Callers removing a contact's access go through deleteDekCopyForContact,
   * which keeps a copy the same account still needs.
   */
  async deleteContactDekCopy(
    planId: string,
    recipientId: string,
    existingTx?: DrizzleTransaction,
  ): Promise<boolean> {
    const execute = async (tx: DrizzleTransaction) => {
      const [planOwner] = await tx
        .select({ userId: plans.userId })
        .from(plans)
        .where(eq(plans.id, planId));

      if (!planOwner) return [];

      return tx
        .delete(encryptedDeks)
        .where(
          and(
            eq(encryptedDeks.ownerId, planOwner.userId),
            eq(encryptedDeks.recipientId, recipientId),
            eq(encryptedDeks.dekType, 'contact'),
            eq(encryptedDeks.planId, planId),
          ),
        )
        .returning();
    };

    const deleted = existingTx
      ? await execute(existingTx)
      : await this.db.bypassRls(execute);

    return deleted.length > 0;
  }

  /**
   * Delete the plan DEK copy shared with a trusted contact, if there is one.
   * Used when an invitation is revoked, deleted or declined.
   *
   * - A pending invitation has no `clerkUserId` yet, but the owner may
   *   already have shared a copy with the invitee's account, so the
   *   recipient is found by the invitation's email.
   * - The copy is kept when the same account still has accepted access to
   *   the plan through another contact row (an invitation can be accepted
   *   from an account with a different email). The copy belongs to the
   *   account, not to one invitation.
   *
   * @param trustedContact - the contact row being revoked, deleted or declined
   * @param tx - the caller's transaction, so the delete commits with it. It
   *   must be able to read the plan's contact rows (the owner's, or one
   *   with RLS bypassed).
   * @returns true when a copy was deleted
   */
  async deleteDekCopyForContact(
    trustedContact: Pick<
      TrustedContact,
      'id' | 'planId' | 'email' | 'clerkUserId'
    >,
    tx: DrizzleTransaction,
  ): Promise<boolean> {
    const recipientId =
      trustedContact.clerkUserId ??
      (await this.resolveUserIdByEmail(trustedContact.email));
    if (!recipientId) return false;

    const [otherAcceptedRow] = await tx
      .select({ id: trustedContacts.id })
      .from(trustedContacts)
      .where(
        and(
          eq(trustedContacts.planId, trustedContact.planId),
          eq(trustedContacts.clerkUserId, recipientId),
          eq(trustedContacts.accessStatus, 'accepted'),
          ne(trustedContacts.id, trustedContact.id),
        ),
      )
      .limit(1);
    if (otherAcceptedRow) return false;

    return this.deleteContactDekCopy(trustedContact.planId, recipientId, tx);
  }

  /**
   * Resolve a user's clerk ID from their email, ignoring letter case (an
   * invitation keeps the email as the owner typed it).
   * Returns null if no user found.
   */
  async resolveUserIdByEmail(email: string): Promise<string | null> {
    const [user] = await this.db.bypassRls(async (tx) => {
      return tx
        .select({ id: users.id })
        .from(users)
        .where(sameEmail(users.email, email));
    });

    return user?.id ?? null;
  }

  /**
   * Store contact DEK copies for a trusted contact within an existing transaction.
   * Used by TrustedContactsService.create() for atomic DEK + contact creation.
   */
  async storeContactDekCopies(
    tx: DrizzleTransaction,
    planId: string,
    ownerId: string,
    deks: { recipientId: string; encryptedDek: string; keyVersion: number }[],
  ): Promise<void> {
    for (const dekEntry of deks) {
      await tx
        .insert(encryptedDeks)
        .values({
          planId,
          ownerId,
          recipientId: dekEntry.recipientId,
          dekType: 'contact',
          encryptedDek: dekEntry.encryptedDek,
          keyVersion: dekEntry.keyVersion,
        })
        .onConflictDoUpdate({
          target: [
            encryptedDeks.planId,
            encryptedDeks.ownerId,
            encryptedDeks.recipientId,
            encryptedDeks.keyVersion,
            encryptedDeks.dekType,
          ],
          set: { encryptedDek: dekEntry.encryptedDek },
        });
    }
  }

  // =========================================================================
  // Private helpers
  // =========================================================================

  /**
   * Load who a notification is to or about.
   *
   * @param userId the user to look up
   * @returns null when the user has no email. Otherwise:
   *   - `firstName`: for a greeting ("Hi Sam,"); "there" when they have none.
   *   - `givenFirstName`: the stored first name, null when they have none.
   *     For text that names the person, where "there" would read wrong.
   */
  private async getUserForNotification(userId: string): Promise<{
    email: string;
    firstName: string;
    givenFirstName: string | null;
  } | null> {
    const user = await this.db.bypassRls(async (tx) => {
      const [u] = await tx
        .select({
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(users)
        .where(eq(users.id, userId));
      return u;
    });

    if (!user?.email) {
      this.logger.warn(`Cannot send notification: no email for user ${userId}`);
      return null;
    }

    return {
      email: user.email,
      firstName: user.firstName ?? 'there',
      givenFirstName: user.firstName,
    };
  }

  /**
   * Loads the columns that name a plan in a notification to its owner.
   *
   * @param tx the caller's transaction, so its RLS context still applies
   * @param planId plan to look up
   * @returns the naming columns, or undefined when the plan isn't visible
   */
  private async findOwnerFacingPlanRow(
    tx: DrizzleTransaction,
    planId: string,
  ): Promise<OwnerFacingPlanRow | undefined> {
    const [plan] = await tx
      .select(OWNER_FACING_PLAN_COLUMNS)
      .from(plans)
      .where(eq(plans.id, planId));

    return plan;
  }

  /**
   * Tell a trusted contact that they can now open a plan.
   *
   * @param ownerId the plan's owner
   * @param recipientId the trusted contact who received the DEK copy
   * @param planId plan that was shared
   * @param plan the plan's type and subject name. The push goes to someone
   *   other than the owner, so it must not carry the owner's called name.
   */
  private async sendDekSharedNotification(
    ownerId: string,
    recipientId: string,
    planId: string,
    plan: Pick<Plan, 'planType' | 'forName' | 'forLastName'>,
  ): Promise<void> {
    const owner = await this.getUserForNotification(ownerId);
    const display = getPlanDisplay({
      ...plan,
      ownerFirstName: owner?.givenFirstName,
    });
    // Only the first name was passed in, so this is the owner's first name.
    const ownerName = display.ownerFullName || UNNAMED_OWNER;

    // A dependent plan is named after the person it is about, and says who
    // granted the access. A self plan is named after its owner.
    const message = display.isDependent
      ? `${ownerName} gave you access to ${display.subjectFirstName}'s plan.`
      : `You now have access to ${ownerName}'s plan.`;

    await this.pushNotifications.sendToUser(
      recipientId,
      'Plan Access Granted',
      message,
      { type: 'dek_shared', planId },
    );
  }

  /**
   * Email the user that a key recovery was performed.
   *
   * @param userId the plan's owner, who ran the recovery
   * @param planSubjectName dependent plans only: what the owner calls the
   *   person the recovered plan is about
   */
  private async sendRecoveryNotification(
    userId: string,
    planSubjectName?: string,
  ): Promise<void> {
    const user = await this.getUserForNotification(userId);
    if (!user) return;

    await this.email.sendRecoveryNotification({
      to: user.email,
      firstName: user.firstName,
      ipAddress: this.cls.getIpAddress(),
      userAgent: this.cls.getUserAgent(),
      recoveredAt: new Date(),
      planSubjectName,
    });
  }

  /**
   * Email the user that Legacy Made recovery was turned on for a plan.
   *
   * @param userId the plan's owner
   * @param planSubjectName dependent plans only: what the owner calls the
   *   person the plan is about
   */
  private async sendEscrowEnabledNotification(
    userId: string,
    planSubjectName?: string,
  ): Promise<void> {
    const user = await this.getUserForNotification(userId);
    if (!user) return;

    await this.email.sendEscrowEnabledNotification({
      to: user.email,
      firstName: user.firstName,
      enabledAt: new Date(),
      planSubjectName,
    });
  }

  /**
   * Email the user that Legacy Made recovery was turned off for a plan.
   *
   * @param userId the plan's owner
   * @param planSubjectName dependent plans only: what the owner calls the
   *   person the plan is about
   */
  private async sendEscrowRevokedNotification(
    userId: string,
    planSubjectName?: string,
  ): Promise<void> {
    const user = await this.getUserForNotification(userId);
    if (!user) return;

    await this.email.sendEscrowRevokedNotification({
      to: user.email,
      firstName: user.firstName,
      revokedAt: new Date(),
      planSubjectName,
    });
  }
}
