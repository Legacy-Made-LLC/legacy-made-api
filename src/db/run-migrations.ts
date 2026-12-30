import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

/**
 * Applies pending migrations, then closes its connections.
 * @param databaseUrl - connection string for the role that owns the schema
 */
export async function runMigrations(databaseUrl: string): Promise<void> {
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
}
