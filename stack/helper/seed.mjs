/**
 * Replaces one user's plan with the made-up content in sample-data.json, and
 * shares a second person's plan with them. Safe to repeat.
 *
 * Usage (inside the helper container): node stack/helper/seed.mjs <user id> <tier>
 */
import { readFileSync } from 'node:fs';
import pg from 'pg';

const [userId, tier] = process.argv.slice(2);
const sample = JSON.parse(
  readFileSync(new URL('./sample-data.json', import.meta.url), 'utf8'),
);

const daysAgo = (days) =>
  days === undefined ? null : new Date(Date.now() - days * 86_400_000);

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });

/** Inserts one row; the keys of `row` are column names. */
async function insert(table, row, onConflict = '') {
  const columns = Object.keys(row);
  const { rows } = await db.query(
    `INSERT INTO ${table} (${columns.join(', ')})
     VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})
     ${onConflict} RETURNING *`,
    Object.values(row),
  );
  return rows[0];
}

async function getOrCreatePlan(ownerId) {
  const { rows } = await db.query(
    "SELECT id FROM plans WHERE user_id = $1 AND plan_type = 'self'",
    [ownerId],
  );
  return (rows[0] ?? (await insert('plans', { user_id: ownerId }))).id;
}

const setTier = (ownerId, newTier) =>
  insert(
    'subscriptions',
    {
      user_id: ownerId,
      tier: newTier,
      status: newTier === 'free' ? null : 'active',
      current_period_end:
        newTier === 'free' || newTier === 'lifetime' ? null : daysAgo(-365),
    },
    `ON CONFLICT (user_id) DO UPDATE SET tier = EXCLUDED.tier,
       status = EXCLUDED.status, current_period_end = EXCLUDED.current_period_end`,
  );

async function fillPlan(planId) {
  for (const table of [
    'entries',
    'wishes',
    'messages',
    'progress',
    'trusted_contacts',
  ]) {
    await db.query(`DELETE FROM ${table} WHERE plan_id = $1`, [planId]);
  }

  for (const table of ['entries', 'wishes', 'messages']) {
    for (const item of sample[table]) {
      await insert(table, {
        plan_id: planId,
        task_key: item.taskKey,
        title: item.title,
        notes: item.notes,
        sort_order: item.sortOrder,
        metadata: item.metadata,
        // Wishes have no completion status.
        ...(table !== 'wishes' && { completion_status: item.completionStatus }),
        modified_by: userId,
        created_at: daysAgo(item.createdDaysAgo),
        updated_at: daysAgo(item.updatedDaysAgo),
      });
    }
  }

  for (const { key, status, daysAgo: days } of sample.progress) {
    const at = daysAgo(days);
    const dateField = {
      complete: 'completedAt',
      not_applicable: 'notApplicableAt',
    }[status];
    await insert('progress', {
      plan_id: planId,
      key,
      data: { status, ...(dateField && { [dateField]: at.toISOString() }) },
      updated_at: at,
    });
  }

  for (const contact of sample.trustedContacts) {
    await insert('trusted_contacts', {
      plan_id: planId,
      email: contact.email,
      first_name: contact.firstName,
      last_name: contact.lastName,
      relationship: contact.relationship,
      access_level: contact.accessLevel,
      access_timing: contact.accessTiming,
      access_status: contact.accessStatus,
      notes: contact.notes,
      invited_at: daysAgo(contact.invitedDaysAgo),
      accepted_at: daysAgo(contact.acceptedDaysAgo),
    });
  }
}

/** Gives the user something under "shared with me". */
async function shareAnotherPlan(user) {
  const owner = await insert(
    'users',
    {
      id: 'user_sample_owner',
      email: 'linda.thompson@example.com',
      first_name: 'Linda',
      last_name: 'Thompson',
    },
    'ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email',
  );
  await setTier(owner.id, 'individual');
  const planId = await getOrCreatePlan(owner.id);
  await db.query(
    // By email too: deleting a user leaves their contact row without an id.
    'DELETE FROM trusted_contacts WHERE plan_id = $1 AND (clerk_user_id = $2 OR email = $3)',
    [planId, user.id, user.email],
  );
  await insert('trusted_contacts', {
    plan_id: planId,
    email: user.email,
    first_name: user.first_name ?? 'Test',
    last_name: user.last_name ?? 'User',
    relationship: 'Child',
    access_level: 'full_view',
    access_timing: 'immediate',
    access_status: 'accepted',
    clerk_user_id: user.id,
    invited_at: daysAgo(30),
    accepted_at: daysAgo(30),
  });
}

await db.connect();
try {
  await db.query('BEGIN');
  const { rows } = await db.query('SELECT * FROM users WHERE id = $1', [
    userId,
  ]);
  if (!rows[0]) throw new Error(`No user ${userId} in the stack's database`);
  await setTier(userId, tier);
  await fillPlan(await getOrCreatePlan(userId));
  await shareAnotherPlan(rows[0]);
  await db.query('COMMIT');
} finally {
  await db.end();
}
