/**
 * Applies pending database migrations from the built image, for a pre-deploy
 * step. `drizzle-kit migrate` does the same in development, but it is a dev
 * dependency.
 *
 * - Needs only DATABASE_URL_MIGRATIONS.
 * - Exits with code 1 on failure, which stops the deploy.
 *
 * Usage (after `npm run build`): npm run db:migrate
 */
import { runMigrations } from '../db/run-migrations';

async function main() {
  const databaseUrl = process.env.DATABASE_URL_MIGRATIONS;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL_MIGRATIONS is not set');
  }
  await runMigrations(databaseUrl);
  console.log('Migrations are up to date.');
}

main().catch((error) => {
  console.error('Migration failed:', error);
  process.exit(1);
});
