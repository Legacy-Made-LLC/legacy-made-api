/**
 * Applies pending database migrations from the built image, for the
 * pre-deploy command. `drizzle-kit migrate` does the same in development, but
 * it is a dev dependency.
 *
 * - Needs only DATABASE_URL_MIGRATIONS.
 * - Exits with code 1 on failure, which stops the deploy.
 *
 * Usage (after `npm run build`): npm run db:migrate
 */
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

async function main() {
  const databaseUrl = process.env.DATABASE_URL_MIGRATIONS;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL_MIGRATIONS is not set');
  }

  const db = drizzle({
    connection: {
      connectionString: databaseUrl,
      connectionTimeoutMillis: 10_000,
    },
  });
  try {
    await migrate(db, { migrationsFolder: 'migrations' });
  } finally {
    await db.$client.end();
  }
  console.log('Migrations are up to date.');
}

main().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});
