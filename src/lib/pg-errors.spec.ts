import { DrizzleQueryError } from 'drizzle-orm';
import { isForeignKeyViolation, pgErrorCode } from './pg-errors';

/** An error shaped like node-postgres's, with a SQLSTATE on `code`. */
function driverError(code: string): Error {
  return Object.assign(new Error('driver error'), { code });
}

describe('pgErrorCode', () => {
  it('reads the code from the driver error Drizzle wrapped', () => {
    const wrapped = new DrizzleQueryError(
      'insert into "encrypted_deks"',
      [],
      driverError('23503'),
    );

    expect(pgErrorCode(wrapped)).toBe('23503');
  });

  it('reads the code from a driver error that was not wrapped', () => {
    expect(pgErrorCode(driverError('40P01'))).toBe('40P01');
  });

  it('answers undefined for anything that did not come from Postgres', () => {
    expect(pgErrorCode(new Error('boom'))).toBeUndefined();
    expect(pgErrorCode(new DrizzleQueryError('select 1', []))).toBeUndefined();
    expect(pgErrorCode('boom')).toBeUndefined();
    expect(pgErrorCode(null)).toBeUndefined();
    expect(pgErrorCode({ code: 23503 })).toBeUndefined();
  });
});

describe('isForeignKeyViolation', () => {
  it('is true for a foreign-key violation only', () => {
    expect(isForeignKeyViolation(driverError('23503'))).toBe(true);
    // A unique violation.
    expect(isForeignKeyViolation(driverError('23505'))).toBe(false);
    expect(isForeignKeyViolation(new Error('boom'))).toBe(false);
  });
});
