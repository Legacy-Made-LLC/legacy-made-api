/**
 * One-time backfill of the Loops plan properties (planTier,
 * subscriptionActive, planChangedAt) for every existing user, from their
 * stored subscription. New changes are pushed by the API as they happen.
 *
 * - Dry run by default: reads the database and looks contacts up in Loops,
 *   writes nothing. Pass `--apply` to write.
 * - Only updates contacts that already exist in Loops. Loops' update call
 *   would otherwise create the contact, which could start the welcome series
 *   for a long-time user.
 * - planChangedAt is the subscription row's updated_at, the closest stored
 *   time to the last plan change.
 * - Safe to re-run: unchanged rows get the same values again.
 * - Boots like the API, so it applies any pending migrations first.
 *
 * Usage (after `npm run build`, with the API's environment):
 *   node dist/scripts/backfill-loops-plan          # dry run
 *   node dist/scripts/backfill-loops-plan --apply  # write
 */
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { RateLimitExceededError } from 'loops';
import { AuthModule } from 'src/auth/auth.module';
import { configSchema } from 'src/config';
import { ApiConfigModule } from 'src/config/api-config.module';
import { DbModule } from 'src/db/db.module';
import { DbService } from 'src/db/db.service';
import { EmailModule } from 'src/email/email.module';
import { EmailService } from 'src/email/email.service';
import { planPropertiesFor, readPlanStates } from 'src/email/loops-plan';

/**
 * Loops allows 10 requests per second per team, shared with the live API.
 * Half of that leaves room for the API's own calls.
 */
const MIN_REQUEST_INTERVAL_MS = 200;
/** Retries after a 429 before giving up on a user, waiting 1 s, 2 s, 4 s... */
const RATE_LIMIT_RETRIES = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let lastRequestAt = 0;

/**
 * Run one Loops request, spaced out to stay under the rate limit, and
 * retried with backoff on a 429.
 * @param request - the Loops call to make
 */
async function loopsRequest<T>(request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await sleep(lastRequestAt + MIN_REQUEST_INTERVAL_MS - Date.now());
    lastRequestAt = Date.now();
    try {
      return await request();
    } catch (error) {
      if (
        !(error instanceof RateLimitExceededError) ||
        attempt >= RATE_LIMIT_RETRIES
      ) {
        throw error;
      }
      await sleep(1000 * 2 ** attempt);
    }
  }
}

/** Counts from one backfill run. */
export interface BackfillSummary {
  /** Users with a subscription row. */
  users: number;
  /** Contacts updated (or to update, on a dry run), by planTier. */
  byTier: Record<string, number>;
  noEmail: number;
  noContact: number;
  failed: number;
}

/**
 * Set the Loops plan properties for every user who has a Loops contact.
 * @param apply - false for a dry run: Loops is only read, never written
 */
export async function backfillLoopsPlan(
  db: DbService,
  email: EmailService,
  apply: boolean,
): Promise<BackfillSummary> {
  const states = await db.bypassRls((tx) => readPlanStates(tx));
  const summary: BackfillSummary = {
    users: states.length,
    byTier: {},
    noEmail: 0,
    noContact: 0,
    failed: 0,
  };

  for (const [index, state] of states.entries()) {
    if ((index + 1) % 100 === 0) {
      console.log(`...${index + 1} of ${states.length} users`);
    }
    const contactEmail = state.email;
    if (!contactEmail) {
      summary.noEmail++;
      continue;
    }
    try {
      if (!(await loopsRequest(() => email.hasLoopsContact(contactEmail)))) {
        summary.noContact++;
        continue;
      }
      const plan = {
        ...planPropertiesFor(state),
        planChangedAt: state.updatedAt,
      };
      if (apply) {
        await loopsRequest(() =>
          email.updatePlanProperties(contactEmail, plan),
        );
      }
      summary.byTier[plan.planTier] = (summary.byTier[plan.planTier] ?? 0) + 1;
    } catch (error) {
      summary.failed++;
      console.error(`User ${state.userId}: Loops request failed`, error);
    }
  }
  return summary;
}

async function main(): Promise<number> {
  const apply = process.argv.includes('--apply');

  // Defined here, not at the top level: ConfigModule validates the
  // environment as soon as forRoot() runs, and tests import this file.
  @Module({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        validate: (env) => configSchema.parse(env),
      }),
      ApiConfigModule,
      AuthModule, // provides the CLS service DbService needs
      DbModule,
      EmailModule,
    ],
  })
  class BackfillModule {}

  const app = await NestFactory.createApplicationContext(BackfillModule, {
    logger: ['error', 'warn'],
  });

  try {
    const summary = await backfillLoopsPlan(
      app.get(DbService),
      app.get(EmailService),
      apply,
    );
    const touched = Object.values(summary.byTier).reduce((a, b) => a + b, 0);
    console.log(apply ? 'Applied.' : 'Dry run: nothing written.');
    console.log(`Users with a subscription: ${summary.users}`);
    console.log(`Contacts ${apply ? 'updated' : 'to update'}: ${touched}`);
    for (const [tier, count] of Object.entries(summary.byTier)) {
      console.log(`  planTier ${tier}: ${count}`);
    }
    console.log(`Skipped, no email: ${summary.noEmail}`);
    console.log(`Skipped, no Loops contact: ${summary.noContact}`);
    console.log(`Failed: ${summary.failed}`);
    return summary.failed > 0 ? 1 : 0;
  } finally {
    await app.close();
  }
}

// Run only when started as a script, not when a test imports this file.
if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error);
      process.exit(1);
    },
  );
}
