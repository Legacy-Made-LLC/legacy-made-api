/**
 * Replaces one user's plan with the made-up content in sample-data.json, and
 * shares a second person's plan with them. Safe to repeat.
 *
 * Usage (inside the helper container):
 *   npx ts-node -T stack/helper/seed.ts <user id> <tier>
 */
import { and, eq, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Client } from 'pg';
import type { DrizzleTransaction as Tx } from '../../src/db/db.service';
import {
  type NewEntry,
  type NewMessage,
  type NewProgress,
  type NewSubscription,
  type NewTrustedContact,
  type NewWish,
  entries,
  messages,
  plans,
  progress,
  subscriptions,
  trustedContacts,
  users,
  wishes,
} from '../../src/schema';
import sample from './sample-data.json';

const [userId, tier] = process.argv.slice(2);

const client = new Client({ connectionString: process.env.DATABASE_URL });
const db = drizzle(client);

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

async function getOrCreatePlan(tx: Tx, ownerId: string) {
  const [existing] = await tx
    .select({ id: plans.id })
    .from(plans)
    .where(and(eq(plans.userId, ownerId), eq(plans.planType, 'self')));
  if (existing) return existing.id;

  const [created] = await tx
    .insert(plans)
    .values({ userId: ownerId })
    .returning({ id: plans.id });
  return created.id;
}

async function setTier(tx: Tx, ownerId: string, newTier: string) {
  const values: NewSubscription = {
    userId: ownerId,
    tier: newTier,
    status: newTier === 'free' ? null : 'active',
    currentPeriodEnd:
      newTier === 'free' || newTier === 'lifetime' ? null : daysAgo(-365),
  };
  await tx
    .insert(subscriptions)
    .values(values)
    .onConflictDoUpdate({ target: subscriptions.userId, set: values });
}

/** What entries, wishes and messages have in common in the sample. */
type SampleItem = {
  taskKey: string;
  title: string | null;
  notes?: string;
  sortOrder: number;
  metadata: object;
  createdDaysAgo: number;
  updatedDaysAgo: number;
};

// Rows list their columns instead of spreading the sample: TypeScript doesn't
// check spread keys, and Drizzle skips unknown ones, so a renamed column would
// silently stay empty.
async function fillPlan(tx: Tx, planId: string) {
  for (const table of [entries, wishes, messages, progress, trustedContacts]) {
    await tx.delete(table).where(eq(table.planId, planId));
  }

  const shared = (item: SampleItem) =>
    ({
      planId,
      taskKey: item.taskKey,
      title: item.title,
      notes: item.notes,
      sortOrder: item.sortOrder,
      metadata: item.metadata,
      modifiedBy: userId,
      createdAt: daysAgo(item.createdDaysAgo),
      updatedAt: daysAgo(item.updatedDaysAgo),
    }) satisfies NewEntry satisfies NewWish satisfies NewMessage;
  await tx.insert(entries).values(
    sample.entries.map(
      (item): NewEntry => ({
        ...shared(item),
        completionStatus: item.completionStatus,
      }),
    ),
  );
  await tx.insert(wishes).values(sample.wishes.map(shared));
  await tx.insert(messages).values(
    sample.messages.map(
      (item): NewMessage => ({
        ...shared(item),
        completionStatus: item.completionStatus,
      }),
    ),
  );

  await tx.insert(progress).values(
    sample.progress.map(({ key, status, daysAgo: days }): NewProgress => {
      const updatedAt = daysAgo(days);
      const dateField = {
        complete: 'completedAt',
        not_applicable: 'notApplicableAt',
      }[status];
      return {
        planId,
        key,
        data: { status, ...(dateField && { [dateField]: updatedAt }) },
        updatedAt,
      };
    }),
  );

  await tx.insert(trustedContacts).values(
    sample.trustedContacts.map(
      (contact): NewTrustedContact => ({
        planId,
        email: contact.email,
        firstName: contact.firstName,
        lastName: contact.lastName,
        relationship: contact.relationship,
        accessLevel: contact.accessLevel,
        accessTiming: contact.accessTiming,
        accessStatus: contact.accessStatus,
        notes: contact.notes,
        invitedAt: daysAgo(contact.invitedDaysAgo),
        acceptedAt:
          contact.acceptedDaysAgo === undefined
            ? null
            : daysAgo(contact.acceptedDaysAgo),
      }),
    ),
  );
}

/** Gives the user something under "shared with me". */
async function shareAnotherPlan(tx: Tx, user: typeof users.$inferSelect) {
  const owner = {
    id: 'user_sample_owner',
    email: 'linda.thompson@example.com',
    firstName: 'Linda',
    lastName: 'Thompson',
  };
  await tx.insert(users).values(owner).onConflictDoNothing();
  await setTier(tx, owner.id, 'individual');
  const planId = await getOrCreatePlan(tx, owner.id);

  // By email too: deleting a user leaves their contact row without an id.
  const email = user.email!;
  await tx
    .delete(trustedContacts)
    .where(
      and(
        eq(trustedContacts.planId, planId),
        or(
          eq(trustedContacts.clerkUserId, user.id),
          eq(trustedContacts.email, email),
        ),
      ),
    );
  await tx.insert(trustedContacts).values({
    planId,
    email,
    firstName: user.firstName ?? 'Test',
    lastName: user.lastName ?? 'User',
    relationship: 'Child',
    accessLevel: 'full_view',
    accessTiming: 'immediate',
    accessStatus: 'accepted',
    clerkUserId: user.id,
    invitedAt: daysAgo(30),
    acceptedAt: daysAgo(30),
  });
}

async function main() {
  await client.connect();
  try {
    await db.transaction(async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, userId));
      if (!user) throw new Error(`No user ${userId} in the stack's database`);
      await setTier(tx, userId, tier);
      await fillPlan(tx, await getOrCreatePlan(tx, userId));
      await shareAnotherPlan(tx, user);
    });
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
