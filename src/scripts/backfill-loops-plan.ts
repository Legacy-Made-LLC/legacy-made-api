/**
 * One-time backfill of the Loops plan properties (planTier,
 * subscriptionActive, planChangedAt) for existing users, from their stored
 * subscription. After deploy the API sends plan changes as they happen.
 *
 * - Dry run by default: reads the database and looks contacts up in Loops,
 *   writes nothing. Pass `--apply` to write.
 * - Only updates contacts that already exist in Loops. Loops' update call
 *   would otherwise create the contact, which could start the welcome series
 *   for a long-time user.
 * - Skips contacts whose planTier and subscriptionActive already match and
 *   that have planChangedAt, so it never overwrites a value the API sent
 *   correctly. A re-run fills gaps and repairs drift (e.g. a live push that
 *   failed).
 * - planChangedAt is the subscription row's updated_at, the closest stored
 *   time to the last plan change (a renewal also moves it).
 * - Unlike the API, it doesn't run migrations at start.
 *
 * Usage (after `npm run build`, with the API's environment):
 *   npm run loops:backfill-plan               # dry run
 *   npm run loops:backfill-plan -- --apply    # write
 */
import pRetry from '@n8n/p-retry';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { RateLimitExceededError } from 'loops';
import { AuthModule } from 'src/auth/auth.module';
import { configSchema } from 'src/config';
import { ApiConfigModule } from 'src/config/api-config.module';
import { DbService } from 'src/db/db.service';
import { EmailModule } from 'src/email/email.module';
import { EmailService } from 'src/email/email.service';
import { planPropertiesFor, readPlanStates } from 'src/email/loops-plan';

/**
 * Wait before each Loops request, in ms. Requests run one at a time, so this
 * stays under 5 per second: half of Loops' 10 per second team limit, which
 * the live API shares.
 */
export const REQUEST_SPACING_MS = 200;

/**
 * Run one Loops request after the spacing wait, retrying a 429 up to 5
 * times with backoff (1 s, 2 s, 4 s...).
 * @param request - the Loops call to make
 */
async function loopsRequest<T>(request: () => Promise<T>): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, REQUEST_SPACING_MS));
  return pRetry(request, {
    retries: 5,
    minTimeout: 1000,
    shouldRetry: (error) => error instanceof RateLimitExceededError,
  });
}

/** Counts from one backfill run. */
export interface BackfillSummary {
  /** Users with a subscription row. */
  users: number;
  /** Contacts updated (or to update, on a dry run), by planTier. */
  byTier: Record<string, number>;
  noEmail: number;
  noContact: number;
  alreadySynced: number;
  failed: number;
}

/**
 * Set the Loops plan properties for every user with a Loops contact that
 * is missing them or has stale values.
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
    alreadySynced: 0,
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
      const contact = await loopsRequest(() =>
        email.findLoopsContact(contactEmail),
      );
      if (!contact) {
        summary.noContact++;
        continue;
      }
      const current = planPropertiesFor(state);
      if (
        contact.planTier === current.planTier &&
        contact.subscriptionActive === current.subscriptionActive &&
        contact.planChangedAt
      ) {
        summary.alreadySynced++;
        continue;
      }
      const plan = { ...current, planChangedAt: state.updatedAt };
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
      EmailModule,
    ],
    providers: [
      // DbModule's DbService runs migrations at start; a backfill must not.
      {
        provide: DbService,
        useClass: class extends DbService {
          override async onModuleInit() {}
        },
      },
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
    console.log(`Skipped, already has planChangedAt: ${summary.alreadySynced}`);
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
