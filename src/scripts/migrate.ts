/**
 * Prepares the database for a deploy, from the built image. Railway runs it as
 * the pre-deploy command, so a failure (exit code 1) stops the deploy.
 *
 * - Checks that the app can connect with DATABASE_URL_APP. This comes first, so
 *   a deploy that can't work changes nothing.
 * - Applies pending migrations with DATABASE_URL_MIGRATIONS. `drizzle-kit
 *   migrate` does the same in development, but it is a dev dependency.
 *
 * Usage (after `npm run build`): npm run db:migrate
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

/** Connects with the URL in `variable`, runs `task`, then disconnects. */
async function withDatabase(
  variable: 'DATABASE_URL_APP' | 'DATABASE_URL_MIGRATIONS',
  task: (db: ReturnType<typeof drizzle>) => Promise<unknown>,
) {
  const connectionString = process.env[variable];
  if (!connectionString) {
    throw new Error(`${variable} is not set`);
  }

  const db = drizzle({
    connection: { connectionString, connectionTimeoutMillis: 10_000 },
  });
  try {
    await task(db);
  } catch (error) {
    throw new Error(`${variable} failed`, { cause: error });
  } finally {
    await db.$client.end();
  }
}

async function main() {
  await withDatabase('DATABASE_URL_APP', (db) => db.execute('select 1'));
  await withDatabase('DATABASE_URL_MIGRATIONS', (db) =>
    migrate(db, { migrationsFolder: 'migrations' }),
  );
  console.log('Migrations are up to date.');
}

main().catch((error) => {
  console.error('Pre-deploy check failed:', error);
  process.exit(1);
});
