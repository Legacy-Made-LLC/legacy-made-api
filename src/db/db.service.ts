import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ApiConfigService } from 'src/config/api-config.service';
import { ApiClsService } from 'src/lib/api-cls.service';

export type DrizzleInstance = ReturnType<typeof drizzle>;
export type DrizzleTransaction = Parameters<
  Parameters<DrizzleInstance['transaction']>[0]
>[0];

/**
 * Partial unique index that allows one live self plan per user. Created by
 * migration 0022 and replaced by 0023, which made it ignore deleted plans.
 */
const SELF_PLAN_UNIQUE_INDEX = 'plans_one_self_per_user_uniq';

/** Column the 0023 definition of the index filters on. */
const SELF_PLAN_INDEX_DELETED_COLUMN = 'deleted_at';

@Injectable()
export class DbService implements OnModuleInit {
  private readonly logger = new Logger(DbService.name);
  public readonly drizzle: DrizzleInstance;

  constructor(
    private readonly config: ApiConfigService,
    private readonly cls: ApiClsService,
  ) {
    const dbUrl = this.config.get('DATABASE_URL_APP');
    this.drizzle = drizzle(dbUrl);
  }

  async onModuleInit() {
    const migrationsDb = drizzle(this.config.get('DATABASE_URL_MIGRATIONS'));
    await migrate(migrationsDb, { migrationsFolder: 'migrations' });
    await this.reportMissingSelfPlanIndex(migrationsDb);
  }

  /**
   * Logs an error when the one-self-plan-per-user unique index is missing or
   * still has its old definition.
   *
   * - Migrations 0022 and 0023 skip the index, with only a Postgres warning,
   *   when some user already has more than one self plan. That warning is easy
   *   to miss, so every boot repeats it here (`logger.error` also reports to
   *   Sentry).
   * - An index created by hand from the 0022 statement after 0023 ran counts
   *   deleted plans. It would stop a user from starting a new own plan while
   *   the old one is in its recovery window, so that is reported too.
   * - Never throws: a failed check must not keep the API from starting.
   * - Remove this once the index exists in every environment.
   *
   * @param migrationsDb - connection that just ran the migrations
   */
  private async reportMissingSelfPlanIndex(
    migrationsDb: DrizzleInstance,
  ): Promise<void> {
    try {
      // NULL when the index doesn't exist.
      const result = await migrationsDb.execute<{
        indexDefinition: string | null;
      }>(
        sql`SELECT pg_get_indexdef(to_regclass(${`public.${SELF_PLAN_UNIQUE_INDEX}`})) AS "indexDefinition"`,
      );
      const indexDefinition = result.rows[0]?.indexDefinition;

      if (!indexDefinition) {
        this.logger.error(
          `Unique index ${SELF_PLAN_UNIQUE_INDEX} is missing. Migrations 0022 ` +
            'and 0023 skipped it because at least one user owned more than ' +
            'one self plan. PlansService still enforces one self plan per ' +
            'user, but the database does not. Resolve the duplicate self ' +
            'plans, then create the index by hand with the statement in ' +
            'migrations/0023_plan_delete.sql.',
        );
        return;
      }

      if (!indexDefinition.includes(SELF_PLAN_INDEX_DELETED_COLUMN)) {
        this.logger.error(
          `Unique index ${SELF_PLAN_UNIQUE_INDEX} has its old definition, ` +
            'which counts deleted plans. A user with a deleted self plan ' +
            "can't start a new one until it is replaced. Drop it and create " +
            'it again with the statements in migrations/0023_plan_delete.sql.',
        );
      }
    } catch (error) {
      this.logger.warn(
        `Could not check for index ${SELF_PLAN_UNIQUE_INDEX}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Execute database operations with RLS context.
   *
   * This wraps the callback in a transaction and sets the `app.user_id`
   * session variable so that RLS policies can identify the current user.
   *
   * @param callback - Function receiving a transaction-scoped drizzle instance
   * @returns The result of the callback
   * @throws UnauthorizedException if no user is in the current context
   *
   * @example
   * ```ts
   * const plans = await this.db.withRLS(async (tx) => {
   *   return tx.select().from(plans);
   * });
   * ```
   */
  public readonly rls: DrizzleInstance['transaction'] = async (
    callback,
    ...rest
  ) => {
    const userId = this.cls.get('userId');
    if (!userId) {
      throw new Error(
        'No user ID in context. withRLS() must be called within an authenticated request.',
      );
    }

    return this.drizzle.transaction(
      async (tx) => {
        // Set the user ID for RLS policies
        // Using parameterized query to prevent SQL injection
        await tx.execute(
          sql`SELECT set_config('app.user_id', ${userId}, true)`,
        );
        return callback(tx);
      },
      ...rest,
    );
  };

  /**
   * Execute database operations with a specific user ID for RLS.
   *
   * Useful for background jobs, webhooks, or admin operations where
   * the user context isn't set via the normal auth flow.
   *
   * @param userId - The user ID to set for RLS policies
   * @param callback - Function receiving a transaction-scoped drizzle instance
   * @returns The result of the callback
   */
  public readonly bypassRls: DrizzleInstance['transaction'] = async (
    callback,
    ...rest
  ) => {
    return this.drizzle.transaction(
      async (tx) => {
        await tx.execute(
          sql`SELECT set_config('app.bypass_rls_status', 'on', true)`,
        );
        return callback(tx);
      },
      ...rest,
    );
  };
}
