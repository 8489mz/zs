import { Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';

export const DEFAULT_REPORT_STATEMENT_TIMEOUT_MS = 8000;

/**
 * Executes a heavy read-only report inside a single PostgreSQL READ ONLY
 * transaction with a bounded `SET LOCAL statement_timeout`, preventing accidental
 * writes and protecting the connection pool from runaway analytical scans.
 *
 * - If `db` is already inside a transaction (`isTransaction === true`), reuses it
 *   directly to avoid nested-transaction pool starvation (and PGlite deadlocks).
 * - If `db` is a lightweight unit-test double (`FakeDb`) without `.transaction()`,
 *   runs `fn(db)` directly so existing unit specs stay green.
 */
export async function runReadOnlyReport<T>(
  db: Kysely<Database>,
  fn: (trx: Kysely<Database>) => Promise<T>,
  timeoutMs: number = DEFAULT_REPORT_STATEMENT_TIMEOUT_MS,
): Promise<T> {
  const handle = db as unknown as {
    isTransaction?: boolean;
    transaction?: () => { execute: <R>(cb: (trx: Kysely<Database>) => Promise<R>) => Promise<R> };
  };
  if (handle?.isTransaction || typeof handle?.transaction !== 'function') {
    return fn(db);
  }
  const safeTimeoutMs = Math.max(
    1000,
    Math.min(60_000, Math.trunc(Number(timeoutMs) || DEFAULT_REPORT_STATEMENT_TIMEOUT_MS)),
  );
  return db.transaction().execute(async (trx) => {
    await sql`SET TRANSACTION READ ONLY`.execute(trx);
    await sql.raw(`SET LOCAL statement_timeout = '${safeTimeoutMs}'`).execute(trx);
    return fn(trx);
  });
}
