import { DrizzleQueryError } from 'drizzle-orm';

/** Postgres error code (SQLSTATE) for a row that points at a missing row. */
const FOREIGN_KEY_VIOLATION = '23503';

/**
 * Read the Postgres error code behind an error a query threw.
 *
 * Drizzle wraps the driver's error in a `DrizzleQueryError` and keeps the
 * original as `cause`; node-postgres puts the code on `code`.
 *
 * @param error whatever the query rejected with
 * @returns the five-character SQLSTATE, or undefined when the error didn't
 *   come from Postgres
 */
export function pgErrorCode(error: unknown): string | undefined {
  const driverError = error instanceof DrizzleQueryError ? error.cause : error;
  if (typeof driverError !== 'object' || driverError === null) {
    return undefined;
  }
  const code = (driverError as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * @param error whatever the query rejected with
 * @returns true when an insert or update pointed at a row that isn't there
 *   (anymore)
 */
export function isForeignKeyViolation(error: unknown): boolean {
  return pgErrorCode(error) === FOREIGN_KEY_VIOLATION;
}
