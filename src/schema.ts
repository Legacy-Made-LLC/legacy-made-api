/**
 * Legacy Made - Database Schema
 *
 * Drizzle ORM schema for Neon Postgres with Row-Level Security (RLS)
 * Authentication: Clerk (user ID passed via set_config)
 *
 * Structure:
 * - users: Synced from Clerk, owns plans
 * - plans: Container for all user data, future-proofed for sharing
 * - entries: Generic storage for all entry types (taskKey determines type)
 *
 * Note: The frontend controls entry type definitions and metadata validation.
 * The backend accepts generic entries identified by taskKey.
 */

import { sql } from 'drizzle-orm';
import { crudPolicy } from 'drizzle-orm/neon';
import {
  type AnyPgColumn,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// =============================================================================
// HELPER: RLS Policy Expression
// =============================================================================

/**
 * Returns SQL expression that checks if the current user owns the plan.
 * Used in RLS policies to restrict access to rows where the user owns the plan.
 *
 * Expects `app.user_id` to be set via:
 *   SET LOCAL app.user_id = 'clerk_user_id';
 *
 * NOTE: Uses raw SQL string for table/column references to avoid circular
 * initialization issues with drizzle-kit snapshot generation.
 */
const userOwnsPlan = (planIdColumn: AnyPgColumn) => sql`
  EXISTS (
    SELECT 1 FROM plans 
    WHERE plans.id = ${planIdColumn} 
    AND plans.user_id = current_setting('app.user_id', true)
  )
`;

const userOwnsPlanPolicy = (planIdColumn: AnyPgColumn) =>
  crudPolicy({
    role: 'public',
    read: userOwnsPlan(planIdColumn),
    modify: userOwnsPlan(planIdColumn),
  });

/**
 * Returns SQL expression that checks if the current user has trusted contact
 * access to a plan with one of the specified access levels.
 *
 * Only matches contacts that are:
 * - accepted (access_status = 'accepted')
 * - immediate access (access_timing = 'immediate')
 * - at one of the specified access levels
 *
 * NOTE: accessLevels are compile-time constants, safe to embed via sql.raw().
 */
const userHasAccessToPlan = (
  planIdColumn: AnyPgColumn,
  accessLevels: string[],
) => {
  const levelsList = accessLevels.map((l) => `'${l}'`).join(', ');
  return sql`
    EXISTS (
      SELECT 1 FROM trusted_contacts
      WHERE trusted_contacts.plan_id = ${planIdColumn}
      AND trusted_contacts.clerk_user_id = current_setting('app.user_id', true)
      AND trusted_contacts.access_status = 'accepted'
      AND trusted_contacts.access_timing = 'immediate'
      AND trusted_contacts.access_level IN (${sql.raw(levelsList)})
    )
  `;
};

/**
 * Combined read policy: user owns the plan OR is an accepted trusted contact
 * with one of the specified access levels.
 */
const ownerOrTrustedContactPolicy = (
  planIdColumn: AnyPgColumn,
  readAccessLevels: string[],
  writeAccessLevels: string[] = ['full_edit'],
) =>
  crudPolicy({
    role: 'public',
    read: sql`(${userOwnsPlan(planIdColumn)}) OR (${userHasAccessToPlan(planIdColumn, readAccessLevels)})`,
    modify: sql`(${userOwnsPlan(planIdColumn)}) OR (${userHasAccessToPlan(planIdColumn, writeAccessLevels)})`,
  });

/**
 * Direct user ownership check for tables with user_id column
 * NOTE: Uses raw SQL string to avoid circular initialization issues
 */
const isCurrentUser = (userIdColumn: AnyPgColumn) =>
  sql`${userIdColumn} = current_setting('app.user_id', true)`;

const isCurrentUserPolicy = (userIdColumn: AnyPgColumn) =>
  crudPolicy({
    role: 'public',
    read: isCurrentUser(userIdColumn),
    modify: isCurrentUser(userIdColumn),
  });

const shouldBypassRls = () =>
  sql`'on' = current_setting('app.bypass_rls_status', true)`;

const shouldBypassRlsPolicy = () => [
  pgPolicy('bypass_rls_policy', {
    to: 'public',
    using: shouldBypassRls(),
  }),
];

// =============================================================================
// TABLES
// =============================================================================

/**
 * Users table - synced from Clerk
 *
 * This table stores basic user info synced from Clerk.
 * The id is the Clerk user ID (text, not UUID).
 */
export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(), // Clerk user ID
    email: text('email'),
    firstName: text('first_name'),
    lastName: text('last_name'),
    avatarUrl: text('avatar_url'),
    // Why the user signed up: 'self' (planning for themselves) or 'other'
    // (helping someone else). Set once, from the type of their first plan.
    signupIntent: text('signup_intent'),
    // The highest key version of any device key this user has deleted. A new
    // key always gets a higher version, so a deleted key's version is never
    // given out again (see EncryptionService.nextKeyVersionInTx).
    keyVersionFloor: integer('key_version_floor').default(0).notNull(),
    // Set when a purge removes the plan that was the account's oldest at that
    // moment. From then on GET /plans/me (app versions that hold one plan key)
    // answers "update the app" instead of handing over a different plan.
    plansMeRetiredAt: timestamp('plans_me_retired_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [shouldBypassRlsPolicy(), isCurrentUserPolicy(table.id)],
).enableRLS();

/**
 * Subscriptions table - tracks user subscription tier
 *
 * Each user has exactly one subscription record that determines their
 * entitlements (feature access and quotas). Created automatically when
 * a user signs up, defaulting to 'free' tier.
 *
 * Paid tiers are populated from RevenueCat webhooks. See src/revenuecat/.
 */
export const subscriptions = pgTable(
  'subscriptions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .unique()
      .references(() => users.id, { onDelete: 'cascade' }),
    tier: text('tier').notNull().default('free'),

    // Derived status. NULL for free users (no subscription).
    // For paid users: 'active' (period valid), 'in_grace_period' (billing
    // retry with grace), or 'expired' (access revoked).
    status: text('status'),

    // RevenueCat identity fields (nullable — populated from webhooks).
    // original_transaction_id is the stable identifier across renewals;
    // use it as the webhook-to-subscription anchor.
    rcOriginalTransactionId: text('rc_original_transaction_id'),
    rcProductId: text('rc_product_id'),
    rcStore: text('rc_store'), // e.g. 'app_store', 'play_store', 'promotional'

    // Set when RC fires CANCELLATION with an active subscription. Access
    // continues until currentPeriodEnd; UI can surface "cancellation pending".
    unsubscribeDetectedAt: timestamp('unsubscribe_detected_at', {
      withTimezone: true,
    }),

    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),

    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('subscriptions_user_id_idx').on(table.userId),
    index('subscriptions_rc_original_transaction_id_idx').on(
      table.rcOriginalTransactionId,
    ),
    check(
      'subscriptions_status_check',
      sql`${table.status} IS NULL OR ${table.status} IN ('active', 'in_grace_period', 'expired')`,
    ),
    shouldBypassRlsPolicy(),
    isCurrentUserPolicy(table.userId),
  ],
).enableRLS();

/**
 * Plans table - container for all user data
 *
 * A plan is about one person (its subject) and is controlled by one account
 * (its owner, `user_id`):
 * - 'self' plan: the owner is the subject. At most one per account.
 * - 'dependent' plan: the owner manages it for someone else (a parent, a
 *   grandparent). The `for_*` columns describe that person.
 *
 * How many plans an account may own comes from its tier's `family_profiles`
 * quota (plans beyond the first). See src/entitlements/entitlements.config.ts.
 *
 * This indirection allows:
 * - Sharing: multiple users can access one plan
 * - Clean RLS: all data tables reference plan_id, not user_id
 */
export const plans = pgTable(
  'plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .default(sql`current_setting('app.user_id', true)`)
      .references(() => users.id, { onDelete: 'cascade' }),
    // Legacy column from the one-plan-per-user days. No client shows it; the
    // display name is the nickname, or else built from the subject's name.
    name: text('name').default('My Legacy Plan').notNull(),
    // Optional name the owner gave the plan ("Mom's Wishes"). Replaces the
    // whole default name wherever the plan is listed.
    nickname: text('nickname'),
    planType: text('plan_type').default('self').notNull(), // 'self' | 'dependent'

    // The subject of a dependent plan. All null on a self plan, where the
    // subject is the owner and the name comes from the users table.
    forName: text('for_name'), // First name, shown to every viewer and in emails
    forLastName: text('for_last_name'),
    // What the owner calls them ("Mom"). Used only in the owner's own wording.
    forCalledName: text('for_called_name'),
    forRelationship: text('for_relationship'), // PLAN_RELATIONSHIPS
    // Unverified, typed by the owner. Never emailed unless the owner sends an
    // invite, and never used to change the email owner's own experience.
    forEmail: text('for_email'),

    e2eeEnabled: boolean('e2ee_enabled').notNull().default(false),
    // Set when the owner deletes the plan. The plan then sits in a recovery
    // window (PLAN_RECOVERY_WINDOW_DAYS) and is hidden by the service layer,
    // not by RLS: every query that reads a plan must filter on this column.
    // The purge job removes the row once the window has ended.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('plans_user_id_idx').on(table.userId),
    // One live plan for yourself per account; a deleted one doesn't count, so
    // a new own plan can be started during the recovery window. The migration
    // skips this index if duplicate self plans exist; PlansService also checks.
    uniqueIndex('plans_one_self_per_user_uniq')
      .on(table.userId)
      .where(sql`${table.planType} = 'self' AND ${table.deletedAt} IS NULL`),
    check(
      'plans_plan_type_check',
      sql`${table.planType} IN ('self', 'dependent')`,
    ),
    shouldBypassRlsPolicy(),
    isCurrentUserPolicy(table.userId),
  ],
).enableRLS();

// =============================================================================
// ENTRIES
// =============================================================================

/**
 * Entries table - generic storage for all entry types
 *
 * The taskKey identifies the entry type (controlled by frontend).
 * Metadata is a flexible JSONB field for type-specific data.
 * The backend does not validate metadata structure beyond ensuring valid JSON.
 */
export const entries = pgTable(
  'entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),

    // Common fields
    taskKey: text('task_key').notNull(),
    title: text('title'), // Display name / summary (optional)
    notes: text('notes'), // General notes (optional)
    sortOrder: integer('sort_order').default(0).notNull(),

    // Completion status (e.g., "draft", "pending", "complete") - frontend-controlled
    completionStatus: text('completion_status'),

    // Category-specific data
    metadata: jsonb('metadata').default({}).notNull(),
    metadataSchema: jsonb('metadata_schema'),

    // Audit trail - tracks who last modified this entry
    modifiedBy: text('modified_by').references(() => users.id, {
      onDelete: 'set null',
    }),

    // Timestamps
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('entries_plan_id_idx').on(table.planId),
    index('entries_category_idx').on(table.planId, table.taskKey),
    shouldBypassRlsPolicy(),
    ownerOrTrustedContactPolicy(table.planId, ['full_edit', 'full_view']),
  ],
).enableRLS();

// =============================================================================
// WISHES
// =============================================================================

/**
 * Wishes table - storage for wishes and guidance items
 *
 * Similar to entries but for the "Wishes & Guidance" pillar.
 * The taskKey identifies the wish type (controlled by frontend).
 * Metadata is a flexible JSONB field for type-specific data.
 */
export const wishes = pgTable(
  'wishes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),

    // Common fields
    taskKey: text('task_key').notNull(),
    title: text('title'), // Display name / summary (optional)
    notes: text('notes'), // General notes (optional)
    sortOrder: integer('sort_order').default(0).notNull(),

    // Category-specific data
    metadata: jsonb('metadata').default({}).notNull(),
    metadataSchema: jsonb('metadata_schema'),

    // Audit trail - tracks who last modified this wish
    modifiedBy: text('modified_by').references(() => users.id, {
      onDelete: 'set null',
    }),

    // Timestamps
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('wishes_plan_id_idx').on(table.planId),
    index('wishes_task_key_idx').on(table.planId, table.taskKey),
    shouldBypassRlsPolicy(),
    ownerOrTrustedContactPolicy(table.planId, [
      'full_edit',
      'full_view',
      'limited_view',
    ]),
  ],
).enableRLS();

// =============================================================================
// MESSAGES
// =============================================================================

/**
 * Messages table - storage for legacy messages
 *
 * Similar to entries and wishes but for the "Messages" pillar.
 * The taskKey identifies the message type (controlled by frontend).
 * Metadata is a flexible JSONB field for type-specific data.
 */
export const messages = pgTable(
  'messages',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),

    // Common fields
    taskKey: text('task_key').notNull(),
    title: text('title'), // Display name / summary (optional)
    notes: text('notes'), // General notes (optional)
    sortOrder: integer('sort_order').default(0).notNull(),

    // Completion status (e.g., "draft", "pending", "complete") - frontend-controlled
    completionStatus: text('completion_status'),

    // Category-specific data
    metadata: jsonb('metadata').default({}).notNull(),
    metadataSchema: jsonb('metadata_schema'),

    // Audit trail - tracks who last modified this message
    modifiedBy: text('modified_by').references(() => users.id, {
      onDelete: 'set null',
    }),

    // Timestamps
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('messages_plan_id_idx').on(table.planId),
    index('messages_task_key_idx').on(table.planId, table.taskKey),
    shouldBypassRlsPolicy(),
    ownerOrTrustedContactPolicy(table.planId, [
      'full_edit',
      'full_view',
      'limited_view',
    ]),
  ],
).enableRLS();

// =============================================================================
// PROGRESS
// =============================================================================

/**
 * Progress table - key-value store for tracking plan task completion
 *
 * Each (planId, key) pair maps to a JSONB data object containing arbitrary
 * progress state. Used by the frontend to persist user progress as they
 * work through plan tasks (e.g., which entries/wishes are complete).
 */
export const progress = pgTable(
  'progress',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    data: jsonb('data').default({}).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('progress_plan_id_key_idx').on(table.planId, table.key),
    index('progress_plan_id_idx').on(table.planId),
    shouldBypassRlsPolicy(),
    ownerOrTrustedContactPolicy(table.planId, [
      'full_edit',
      'full_view',
      'limited_view',
    ]),
  ],
).enableRLS();

// =============================================================================
// TRUSTED CONTACTS
// =============================================================================

/**
 * Trusted Contacts table - manages family access to plans
 *
 * Allows plan owners to grant access to their plan to other users.
 * Supports multiple access levels (full_edit, full_view, limited_view)
 * and timing modes (immediate, upon_passing).
 *
 * When a trusted contact accepts, their clerk_user_id is set, enabling
 * RLS policies to grant them access to the plan's data based on access_level.
 */
export const trustedContacts = pgTable(
  'trusted_contacts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),

    // Contact information
    email: text('email').notNull(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),
    relationship: text('relationship'), // Free text (spouse, child, attorney, etc.)

    // Access configuration
    accessLevel: text('access_level').notNull(), // 'full_edit' | 'full_view' | 'limited_view'
    accessTiming: text('access_timing').notNull(), // 'immediate' | 'upon_passing'
    accessStatus: text('access_status').notNull().default('pending'), // 'pending' | 'accepted' | 'declined' | 'revoked_by_owner' | 'revoked_by_contact'

    // Linked user (set when invitation is accepted)
    clerkUserId: text('clerk_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),

    // Status timestamps
    invitedAt: timestamp('invited_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    acceptedAt: timestamp('accepted_at', { withTimezone: true }),
    declinedAt: timestamp('declined_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),

    // Plan owner's private notes about this contact
    notes: text('notes'),

    // Standard timestamps
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('trusted_contacts_plan_email_uniq').on(
      table.planId,
      table.email,
    ),
    index('trusted_contacts_plan_id_idx').on(table.planId),
    index('trusted_contacts_clerk_user_id_idx').on(table.clerkUserId),
    index('trusted_contacts_email_idx').on(table.email),
    shouldBypassRlsPolicy(),
    // Plan owners can fully manage their trusted contacts
    userOwnsPlanPolicy(table.planId),
    // Trusted contacts can read their own record (needed for RLS subqueries
    // on entries/wishes/messages that check trusted contact access)
    pgPolicy('trusted_contacts_self_read', {
      for: 'select',
      to: 'public',
      using: sql`${table.clerkUserId} = current_setting('app.user_id', true)`,
    }),
  ],
).enableRLS();

// =============================================================================
// PLAN ACTIVITY LOG
// =============================================================================

/**
 * Plan Activity Log table - audit trail for plan modifications
 *
 * Tracks who (owner or trusted contact) performed what action on plan data.
 * Critical for accountability when multiple users have edit access to a plan.
 */
export const planActivityLog = pgTable(
  'plan_activity_log',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),

    // Actor information
    actorUserId: text('actor_user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    actorType: text('actor_type').notNull(), // 'owner' | 'trusted_contact'

    // Action details
    action: text('action').notNull(), // 'created' | 'updated' | 'deleted'
    resourceType: text('resource_type').notNull(), // 'entry' | 'wish' | 'message' | 'trusted_contact'
    resourceId: uuid('resource_id'), // ID of the modified resource (nullable for bulk operations)

    // Optional metadata (old/new values, etc.)
    details: jsonb('details'),

    // Timestamp
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('plan_activity_log_plan_id_idx').on(table.planId),
    index('plan_activity_log_actor_user_id_idx').on(table.actorUserId),
    index('plan_activity_log_resource_idx').on(
      table.resourceType,
      table.resourceId,
    ),
    shouldBypassRlsPolicy(),
    // Only plan owners can read activity logs
    pgPolicy('plan_activity_log_select', {
      for: 'select',
      to: 'public',
      using: userOwnsPlan(table.planId),
    }),
    // Both owners and trusted contacts can insert log entries
    pgPolicy('plan_activity_log_insert', {
      for: 'insert',
      to: 'public',
      withCheck: sql`(${userOwnsPlan(table.planId)}) OR (${userHasAccessToPlan(table.planId, ['full_edit', 'full_view', 'limited_view'])})`,
    }),
  ],
).enableRLS();

// =============================================================================
// FILES
// =============================================================================

/**
 * Files table - stores metadata for uploaded files
 *
 * Files can be attached to entries, wishes, or messages (polymorphic relationship).
 * Exactly one of entryId, wishId, or messageId must be set on a file in use.
 * Actual file storage is in Cloudflare R2.
 *
 * Deleting a file sets `deletedAt`; DeletedFilesPurgeService later deletes the
 * stored object and then the row. So:
 * - Every query that serves files must filter on `deletedAt`.
 * - Before deleting an entry, wish, message, plan or user, mark its files as
 *   deleted in the same transaction. `files_parent_or_deleted_check` refuses
 *   the delete otherwise.
 *
 * RLS policies ensure users can only access files belonging to their plans.
 */
export const files = pgTable(
  'files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    // Polymorphic: exactly one of entryId, wishId, or messageId must be set,
    // until the parent is deleted and a deleted file is left with none.
    entryId: uuid('entry_id').references(() => entries.id, {
      onDelete: 'set null',
    }),
    wishId: uuid('wish_id').references(() => wishes.id, {
      onDelete: 'set null',
    }),
    messageId: uuid('message_id').references(() => messages.id, {
      onDelete: 'set null',
    }),

    // Relationship: link child files to a parent (e.g. thumbnail → video)
    parentFileId: uuid('parent_file_id').references(() => files.id, {
      onDelete: 'set null',
    }),

    // File metadata
    role: text('role').default('primary').notNull(),
    filename: text('filename').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),

    // Storage location
    storageType: text('storage_type').notNull(), // 'r2'
    storageKey: text('storage_key').notNull().unique(), // R2 object key

    // Upload status (for multipart/async uploads)
    uploadStatus: text('upload_status').default('pending').notNull(), // 'pending' | 'uploading' | 'complete' | 'failed'

    // E2EE
    isEncrypted: boolean('is_encrypted').notNull().default(false),

    // Access control
    accessLevel: text('access_level').default('private').notNull(), // 'private' | 'shareable'
    shareToken: text('share_token'), // Unique token for shareable links
    shareExpiresAt: timestamp('share_expires_at', { withTimezone: true }),

    // Set when someone deletes the file, or the item or account it belongs to.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),

    // Timestamps
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('files_entry_id_idx').on(table.entryId),
    index('files_wish_id_idx').on(table.wishId),
    index('files_message_id_idx').on(table.messageId),
    index('files_parent_file_id_idx').on(table.parentFileId),
    index('files_share_token_idx').on(table.shareToken),
    check(
      'files_parent_or_deleted_check',
      sql`${table.deletedAt} IS NOT NULL OR num_nonnulls(${table.entryId}, ${table.wishId}, ${table.messageId}) = 1`,
    ),
    shouldBypassRlsPolicy(),
    // Files RLS: uses separate EXISTS subqueries (not JOIN) for the owner
    // and trusted-contact checks. A JOIN to plans would fail for trusted
    // contacts because plans' RLS is owner-only, filtering out the joined
    // row before the OR clause can evaluate the trusted_contacts branch.
    crudPolicy({
      role: 'public',
      read: sql`
        (
          ${table.entryId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM entries e
            WHERE e.id = ${table.entryId}
            AND (
              EXISTS (
                SELECT 1 FROM plans p
                WHERE p.id = e.plan_id
                AND p.user_id = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM trusted_contacts tc
                WHERE tc.plan_id = e.plan_id
                AND tc.clerk_user_id = current_setting('app.user_id', true)
                AND tc.access_status = 'accepted'
                AND tc.access_timing = 'immediate'
                AND tc.access_level IN ('full_edit', 'full_view')
              )
            )
          )
        )
        OR
        (
          ${table.wishId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM wishes w
            WHERE w.id = ${table.wishId}
            AND (
              EXISTS (
                SELECT 1 FROM plans p
                WHERE p.id = w.plan_id
                AND p.user_id = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM trusted_contacts tc
                WHERE tc.plan_id = w.plan_id
                AND tc.clerk_user_id = current_setting('app.user_id', true)
                AND tc.access_status = 'accepted'
                AND tc.access_timing = 'immediate'
                AND tc.access_level IN ('full_edit', 'full_view', 'limited_view')
              )
            )
          )
        )
        OR
        (
          ${table.messageId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM messages m
            WHERE m.id = ${table.messageId}
            AND (
              EXISTS (
                SELECT 1 FROM plans p
                WHERE p.id = m.plan_id
                AND p.user_id = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM trusted_contacts tc
                WHERE tc.plan_id = m.plan_id
                AND tc.clerk_user_id = current_setting('app.user_id', true)
                AND tc.access_status = 'accepted'
                AND tc.access_timing = 'immediate'
                AND tc.access_level IN ('full_edit', 'full_view', 'limited_view')
              )
            )
          )
        )
      `,
      modify: sql`
        (
          ${table.entryId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM entries e
            WHERE e.id = ${table.entryId}
            AND (
              EXISTS (
                SELECT 1 FROM plans p
                WHERE p.id = e.plan_id
                AND p.user_id = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM trusted_contacts tc
                WHERE tc.plan_id = e.plan_id
                AND tc.clerk_user_id = current_setting('app.user_id', true)
                AND tc.access_status = 'accepted'
                AND tc.access_timing = 'immediate'
                AND tc.access_level = 'full_edit'
              )
            )
          )
        )
        OR
        (
          ${table.wishId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM wishes w
            WHERE w.id = ${table.wishId}
            AND (
              EXISTS (
                SELECT 1 FROM plans p
                WHERE p.id = w.plan_id
                AND p.user_id = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM trusted_contacts tc
                WHERE tc.plan_id = w.plan_id
                AND tc.clerk_user_id = current_setting('app.user_id', true)
                AND tc.access_status = 'accepted'
                AND tc.access_timing = 'immediate'
                AND tc.access_level = 'full_edit'
              )
            )
          )
        )
        OR
        (
          ${table.messageId} IS NOT NULL AND EXISTS (
            SELECT 1 FROM messages m
            WHERE m.id = ${table.messageId}
            AND (
              EXISTS (
                SELECT 1 FROM plans p
                WHERE p.id = m.plan_id
                AND p.user_id = current_setting('app.user_id', true)
              )
              OR EXISTS (
                SELECT 1 FROM trusted_contacts tc
                WHERE tc.plan_id = m.plan_id
                AND tc.clerk_user_id = current_setting('app.user_id', true)
                AND tc.access_status = 'accepted'
                AND tc.access_timing = 'immediate'
                AND tc.access_level = 'full_edit'
              )
            )
          )
        )
      `,
    }),
  ],
).enableRLS();

// =============================================================================
// USER KEYS (E2EE)
// =============================================================================

/**
 * User Keys table - stores ECDH P-256 public keys for E2EE key exchange
 *
 * Each user can have multiple public keys (one per device + recovery keys).
 * Key types:
 * - 'device': keys generated on user devices
 * - 'recovery': offline recovery keys (PDF/QR/password manager)
 *
 * Any authenticated user can read any public key (they are public by
 * definition), but only the owner can insert or update their own keys.
 * The (userId, keyVersion) pair is unique across all keys for a user.
 */
export const userKeys = pgTable(
  'user_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(), // Base64-encoded SPKI public key
    keyVersion: integer('key_version').notNull(), // Server-assigned, monotonically increasing per user
    keyType: text('key_type').notNull(), // 'device' | 'recovery'
    deviceLabel: text('device_label'), // e.g. "iPhone 15", nullable
    isActive: boolean('is_active').notNull().default(true),
    deactivatedAt: timestamp('deactivated_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('user_keys_user_id_key_version_idx').on(
      table.userId,
      table.keyVersion,
    ),
    index('user_keys_user_id_idx').on(table.userId),
    shouldBypassRlsPolicy(),
    // Any authenticated user can read public keys (needed for key exchange)
    pgPolicy('user_keys_select', {
      for: 'select',
      to: 'public',
      using: sql`current_setting('app.user_id', true) IS NOT NULL`,
    }),
    // Only the key owner can insert/update/delete
    pgPolicy('user_keys_modify', {
      for: 'all',
      to: 'public',
      using: isCurrentUser(table.userId),
      withCheck: isCurrentUser(table.userId),
    }),
  ],
).enableRLS();

// =============================================================================
// ENCRYPTED DEKs (E2EE)
// =============================================================================

/**
 * Encrypted DEKs table - stores encrypted Data Encryption Key copies
 *
 * Each plan has its own DEK for encrypting data. Copies of this DEK
 * are encrypted with different recipients' public keys:
 * - 'device': encrypted with one of the owner's device public keys
 * - 'recovery': encrypted with the owner's recovery public key
 * - 'contact': encrypted with a trusted contact's public key
 * - 'escrow': encrypted with KMS for recovery (created only via /encryption/escrow)
 *
 * UNIQUE on (plan_id, owner_id, recipient_id, key_version, dek_type)
 * allows one copy per plan+owner+recipient+keyVersion+type combination,
 * supporting multiple device keys per user and per-plan DEK isolation.
 */
export const encryptedDeks = pgTable(
  'encrypted_deks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'cascade' }),
    ownerId: text('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    recipientId: text('recipient_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    dekType: text('dek_type').notNull(), // 'device' | 'recovery' | 'contact' | 'escrow'
    encryptedDek: text('encrypted_dek').notNull(), // Base64-encoded ciphertext
    keyVersion: integer('key_version').notNull(), // Matches recipient's key version used
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex('encrypted_deks_plan_owner_recipient_kv_type_idx').on(
      table.planId,
      table.ownerId,
      table.recipientId,
      table.keyVersion,
      table.dekType,
    ),
    index('encrypted_deks_plan_id_idx').on(table.planId),
    index('encrypted_deks_owner_id_idx').on(table.ownerId),
    index('encrypted_deks_recipient_id_idx').on(table.recipientId),
    shouldBypassRlsPolicy(),
    // Owner can manage all DEK copies for their data
    // INSERT also requires that the plan belongs to the owner (prevents orphaned DEKs)
    pgPolicy('encrypted_deks_owner', {
      for: 'all',
      to: 'public',
      using: isCurrentUser(table.ownerId),
      withCheck: sql`${isCurrentUser(table.ownerId)} AND ${userOwnsPlan(table.planId)}`,
    }),
    // Recipients can read their own DEK copy
    pgPolicy('encrypted_deks_recipient_read', {
      for: 'select',
      to: 'public',
      using: isCurrentUser(table.recipientId),
    }),
  ],
).enableRLS();

// =============================================================================
// KEY RECOVERY EVENTS (E2EE)
// =============================================================================

/**
 * Key Recovery Events table - audit trail for KMS recovery operations
 *
 * Logs all recovery attempts with IP address, user agent, and details
 * for security auditing. Users can view their own recovery history.
 */
export type KeyRecoveryEventType =
  | 'recovery_key_registered'
  | 'recovery_key_deregistered'
  | 'escrow_revoked'
  | 'escrow_recovery_initiated'
  | 'escrow_recovery_completed'
  | 'escrow_recovery_failed';

export const keyRecoveryEvents = pgTable(
  'key_recovery_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull().$type<KeyRecoveryEventType>(), // see KeyRecoveryEventType
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    details: jsonb('details'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('key_recovery_events_user_id_idx').on(table.userId),
    shouldBypassRlsPolicy(),
    // Users can read their own recovery events
    pgPolicy('key_recovery_events_select', {
      for: 'select',
      to: 'public',
      using: isCurrentUser(table.userId),
    }),
    // Users can insert their own recovery events (service context)
    pgPolicy('key_recovery_events_insert', {
      for: 'insert',
      to: 'public',
      withCheck: isCurrentUser(table.userId),
    }),
  ],
).enableRLS();

// =============================================================================
// DEVICE LINKING SESSIONS (E2EE)
// =============================================================================

/**
 * Device Linking Sessions table - QR handshake signaling for device key transfer
 *
 * Ephemeral sessions for transferring encrypted key material between devices.
 * Sessions expire after 5 minutes and are cleaned up hourly.
 *
 * Flow:
 * 1. Source device creates session (status: 'pending'), gets session code
 * 2. New device scans QR code containing session code
 * 3. Source device deposits encrypted key material (status: 'claimed')
 * 4. New device retrieves payload (status: 'completed')
 */
export const deviceLinkingSessions = pgTable(
  'device_linking_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    sessionCode: text('session_code').notNull().unique(), // Random 16-byte base64url
    payload: text('payload'), // Encrypted key material from source device
    status: text('status').notNull().default('pending'), // 'pending' | 'claimed' | 'completed' | 'expired'
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('device_linking_sessions_user_id_idx').on(table.userId),
    index('device_linking_sessions_session_code_idx').on(table.sessionCode),
    index('device_linking_sessions_expires_at_idx').on(table.expiresAt),
    shouldBypassRlsPolicy(),
    // Only own user can access their sessions
    isCurrentUserPolicy(table.userId),
  ],
).enableRLS();

// =============================================================================
// PUSH TOKENS
// =============================================================================

/**
 * Push Tokens table - stores Expo push notification tokens
 *
 * Each user can have multiple push tokens (one per device).
 * Uses isCurrentUserPolicy so users manage their own tokens,
 * plus shouldBypassRlsPolicy so the system can look up tokens
 * for other users when sending notifications.
 */
export const pushTokens = pgTable(
  'push_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token: text('token').notNull().unique(),
    platform: text('platform'), // 'ios' | 'android'
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index('push_tokens_user_id_idx').on(table.userId),
    shouldBypassRlsPolicy(),
    isCurrentUserPolicy(table.userId),
  ],
).enableRLS();

// =============================================================================
// USER PREFERENCES
// =============================================================================

/**
 * User Preferences table - per-user settings for timezone and notifications
 *
 * One row per user. Created on first preference write or timezone upsert.
 * Never deleted. The notifications column is a JSONB blob keyed by
 * notification type (reminders, invites, etc.) — validated at the
 * application layer using Zod.
 */
export const userPreferences = pgTable(
  'user_preferences',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    timezone: text('timezone').notNull().default('UTC'),
    notifications: jsonb('notifications').notNull().default({}),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [shouldBypassRlsPolicy(), isCurrentUserPolicy(table.userId)],
).enableRLS();

// =============================================================================
// NOTIFICATION LOG
// =============================================================================

/**
 * Notification Log table - append-only record of sent notifications
 *
 * One row per send event. The scheduler joins this table to find each
 * user's most recent reminder and checks whether enough time has elapsed
 * based on their frequency preference. Only accessed by the scheduler
 * via bypassRls — no user-facing endpoints.
 */
export const notificationLog = pgTable(
  'notification_log',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    channel: text('channel').notNull(),
    sentAt: timestamp('sent_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index('notification_log_user_id_type_idx').on(table.userId, table.type),
    shouldBypassRlsPolicy(),
  ],
).enableRLS();

/**
 * Push tickets - Expo tickets awaiting a delivery receipt
 *
 * One row per message Expo accepted. Expo only reports most delivery failures
 * (dead device tokens, bad Apple/FCM credentials) in a receipt fetched after
 * the send, so the receipt job reads these rows ~15 minutes later, acts on the
 * receipt, and deletes the row. Expo keeps receipts for 24 hours; older rows
 * are dropped. Only accessed via bypassRls.
 */
export const pushTickets = pgTable(
  'push_tickets',
  {
    ticketId: text('ticket_id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    token: text('token').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('push_tickets_created_at_idx').on(table.createdAt),
    shouldBypassRlsPolicy(),
  ],
).enableRLS();

/**
 * Processed RevenueCat events - webhook replay dedupe log
 *
 * Append-only. One row per RevenueCat webhook event we've processed,
 * keyed by the event's `id` field. The webhook controller checks this
 * before dispatching to handlers so duplicate deliveries (RC retries up
 * to 5 times over ~2.5h) are no-ops. Only accessed via bypassRls.
 */
export const processedRevenuecatEvents = pgTable(
  'processed_revenuecat_events',
  {
    eventId: text('event_id').primaryKey(), // RevenueCat event id
    eventType: text('event_type').notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    outcome: text('outcome').notNull(), // 'handled' | 'skipped'
  },
  (table) => [
    index('processed_revenuecat_events_received_at_idx').on(table.receivedAt),
    shouldBypassRlsPolicy(),
  ],
).enableRLS();

/**
 * Account deletions - which accounts were deleted, and when.
 *
 * Nothing else shows that an account existed. This answers questions about
 * deleted accounts, and lets later clean-up in other services start from a
 * recorded deletion. Written by UsersService.deleteUser. No name or email. Only accessed via
 * bypassRls.
 */
export const accountDeletions = pgTable(
  'account_deletions',
  {
    userId: text('user_id').primaryKey(), // Clerk user id; the user row is gone
    deletedAt: timestamp('deleted_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  () => [shouldBypassRlsPolicy()],
).enableRLS();

// =============================================================================
// COMMUNITIES (sponsored accounts)
// =============================================================================

/**
 * A senior living community that pays for its apartments.
 *
 * Coverage is always worked out from `paid_through` (see
 * communities/coverage.ts), so no end date is stored per family.
 * Nothing here opens a plan or holds anything a family wrote.
 */
export const communities = pgTable(
  'communities',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    /** Families see this as "Provided by ..." */
    displayName: text('display_name').notNull(),
    /** The limits each covered account gets */
    tier: text('tier').notNull().default('family'),
    accountsPerApartment: integer('accounts_per_apartment')
      .notNull()
      .default(3),
    /** For a pilot, the day the free trial ends */
    paidThrough: timestamp('paid_through', { withTimezone: true }).notNull(),
    /** Null while they're on a free pilot. Decides how long the wind-down is. */
    firstPaidAt: timestamp('first_paid_at', { withTimezone: true }),
    /** Set when they leave. Coverage still runs to the date they paid for. */
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .defaultNow()
      .notNull()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    check(
      'communities_tier_check',
      sql`${table.tier} IN ('individual', 'family')`,
    ),
    check(
      'communities_accounts_per_apartment_check',
      sql`${table.accountsPerApartment} > 0`,
    ),
    shouldBypassRlsPolicy(),
    // Read-only, and one way: this looks at the two tables below, and they
    // never look back, so the policies can't loop.
    pgPolicy('communities_covered_read', {
      for: 'select',
      to: 'public',
      using: sql`EXISTS (
        SELECT 1 FROM community_apartments
        WHERE community_apartments.community_id = ${table.id}
      )`,
    }),
  ],
).enableRLS();

/**
 * One covered apartment and the code on its card. A move closes the row and
 * the next residents get a new one, so a code is never passed on.
 */
export const communityApartments = pgTable(
  'community_apartments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    communityId: uuid('community_id')
      .notNull()
      .references(() => communities.id, { onDelete: 'cascade' }),
    code: text('code').notNull().unique(),
    movedOutAt: timestamp('moved_out_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    index('community_apartments_community_id_idx').on(table.communityId),
    shouldBypassRlsPolicy(),
    pgPolicy('community_apartments_covered_read', {
      for: 'select',
      to: 'public',
      using: sql`EXISTS (
        SELECT 1 FROM community_accounts
        WHERE community_accounts.apartment_id = ${table.id}
      )`,
    }),
  ],
).enableRLS();

/**
 * An account covered through an apartment. Claimed with an email on the
 * website, often before the person has the app. `user_id` is filled in later
 * and keeps the coverage if they change their email.
 */
export const communityAccounts = pgTable(
  'community_accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    apartmentId: uuid('apartment_id')
      .notNull()
      .references(() => communityApartments.id, { onDelete: 'cascade' }),
    /** Always lower case */
    email: text('email').notNull(),
    userId: text('user_id').references(() => users.id, {
      onDelete: 'cascade',
    }),
    removedAt: timestamp('removed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex('community_accounts_apartment_email_uniq')
      .on(table.apartmentId, table.email)
      .where(sql`removed_at IS NULL`),
    index('community_accounts_user_id_idx').on(table.userId),
    index('community_accounts_email_idx').on(table.email),
    shouldBypassRlsPolicy(),
    pgPolicy('community_accounts_own_read', {
      for: 'select',
      to: 'public',
      using: sql`${table.userId} = current_setting('app.user_id', true)
        OR (${table.userId} IS NULL AND ${table.email} = (
          SELECT lower(users.email) FROM users
          WHERE users.id = current_setting('app.user_id', true)
        ))`,
    }),
  ],
).enableRLS();

// =============================================================================
// TYPE EXPORTS
// =============================================================================

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;

export type Subscription = typeof subscriptions.$inferSelect;
export type NewSubscription = typeof subscriptions.$inferInsert;

export type Plan = typeof plans.$inferSelect;
export type NewPlan = typeof plans.$inferInsert;

export type Entry = typeof entries.$inferSelect;
export type NewEntry = typeof entries.$inferInsert;

export type Wish = typeof wishes.$inferSelect;
export type NewWish = typeof wishes.$inferInsert;

export type Message = typeof messages.$inferSelect;
export type NewMessage = typeof messages.$inferInsert;

export type TrustedContact = typeof trustedContacts.$inferSelect;
export type NewTrustedContact = typeof trustedContacts.$inferInsert;

export type PlanActivityLog = typeof planActivityLog.$inferSelect;
export type NewPlanActivityLog = typeof planActivityLog.$inferInsert;

export type Progress = typeof progress.$inferSelect;
export type NewProgress = typeof progress.$inferInsert;

export type File = typeof files.$inferSelect;
export type NewFile = typeof files.$inferInsert;

export type UserKey = typeof userKeys.$inferSelect;
export type NewUserKey = typeof userKeys.$inferInsert;

export type EncryptedDek = typeof encryptedDeks.$inferSelect;
export type NewEncryptedDek = typeof encryptedDeks.$inferInsert;

export type KeyRecoveryEvent = typeof keyRecoveryEvents.$inferSelect;
export type NewKeyRecoveryEvent = typeof keyRecoveryEvents.$inferInsert;

export type DeviceLinkingSession = typeof deviceLinkingSessions.$inferSelect;
export type NewDeviceLinkingSession = typeof deviceLinkingSessions.$inferInsert;

export type PushToken = typeof pushTokens.$inferSelect;
export type NewPushToken = typeof pushTokens.$inferInsert;

export type UserPreference = typeof userPreferences.$inferSelect;
export type NewUserPreference = typeof userPreferences.$inferInsert;

export type NotificationLogEntry = typeof notificationLog.$inferSelect;
export type NewNotificationLogEntry = typeof notificationLog.$inferInsert;

export type PushTicket = typeof pushTickets.$inferSelect;
export type NewPushTicket = typeof pushTickets.$inferInsert;

export type ProcessedRevenuecatEvent =
  typeof processedRevenuecatEvents.$inferSelect;
export type NewProcessedRevenuecatEvent =
  typeof processedRevenuecatEvents.$inferInsert;
