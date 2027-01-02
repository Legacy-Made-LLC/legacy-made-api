import { eq, sql, type Column } from 'drizzle-orm';

/**
 * Match an email column whatever its capitals: people type "Ben@example.com"
 * for someone who signed up as "ben@example.com".
 */
export const sameEmail = (column: Column, email: string) =>
  eq(sql`lower(${column})`, email.toLowerCase());
