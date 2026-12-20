import { Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import { formatDailyDocumentNumber, getDailyDocumentPrefix } from './document-number.util';
import { getTenantTimezone } from './tenant-timezone.util';

/**
 * Generates a collision-proof, tenant-scoped daily sequence number (0001, 0002, ...)
 * strictly adhering to the Universal Document Numbering Standard (PREFIX-YYMMDD-XXXX).
 * Automatically resets to 0001 every single day, and guards against legacy high IDs.
 *
 * INV-SEQUENCE-NUMBER-FAIL-CLOSED: the first argument MUST be a transaction
 * handle. A pg_advisory_xact_lock lives only for its transaction, so calling
 * with the pool handle (the `db` itself) would release the lock the moment
 * the SELECT returns and silently unserialize the MAX+1 read. Passing the
 * pool is therefore rejected outright, and a lock failure is rethrown as a
 * named error instead of silently degrading to an unguarded MAX+1: a
 * document is never numbered without its lock. Test doubles must support
 * the advisory-lock query; there is no silent fallback for mocks.
 */

// Migration 0371 creates the counter table; ensuring it here keeps
// minimal-schema deployments (desktop first boot before migrations,
// test harnesses) numbering instead of failing on a missing table.
// In production, least-privilege app roles (zs_app) have no CREATE
// privilege on schema public, and PostgreSQL checks schema CREATE
// before evaluating IF NOT EXISTS — so skip runtime DDL in production.
async function ensureSequenceTable(executor: any): Promise<void> {
  if (process.env.NODE_ENV === 'production') return;
  await sql`
    CREATE TABLE IF NOT EXISTS tenant_document_sequences (
      tenant_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      last_value BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (tenant_id, scope_key)
    )
  `.execute(executor);
}

export async function generateDailySequenceNumber(
  trxOrDb: any,
  db: Kysely<Database>,
  tableName: string,
  columnName: string,
  prefix: string,
  tenantId: string,
  date = new Date(),
): Promise<string> {
  if (trxOrDb === db) {
    throw new AppError('Daily sequence numbering requires a transaction handle', 'SEQUENCE_REQUIRES_TRANSACTION', 500);
  }

  // Resolve through the caller's handle (trxOrDb), NOT the pool db:
  // on PGlite's single connection a pool query inside an open
  // transaction waits forever; on Postgres it would still be a
  // second connection for a value the transaction could read itself.
  const businessTz = await getTenantTimezone(trxOrDb, tenantId);
  const dailyPrefix = getDailyDocumentPrefix(prefix, date, businessTz);

  // Advisory transaction lock to prevent concurrent races for this tenant + daily prefix.
  // Fail closed: any lock failure means the number is not issued.
  try {
    await trxOrDb.executeQuery(
      sql`SELECT pg_advisory_xact_lock(hashtext(${'daily_seq_' + tenantId + '_' + dailyPrefix}))`.compile(db),
    );
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('Daily sequence lock failed; the document was not numbered', 'SEQUENCE_LOCK_FAILED', 500);
  }

  let lastSeq = 0;
  if (tableName === 'customer_payments') {
    const res = await trxOrDb
      .selectFrom('customer_payments')
      .select(
        sql<number>`COALESCE(MAX(
          CASE WHEN note ~ ${'#' + dailyPrefix + '[0-9]+\\)'}
               THEN CAST(SUBSTRING(note FROM ${'#' + dailyPrefix + '([0-9]+)\\)'}) AS INTEGER)
               ELSE 0 END
        ), 0)`.as('last_seq'),
      )
      .where('tenant_id', '=', tenantId)
      .where('note', 'like', `%#${dailyPrefix}%`)
      .executeTakeFirst();
    lastSeq = Number(res?.last_seq || 0);
  } else {
    const res = await trxOrDb
      .selectFrom(tableName)
      .select(
        sql<number>`COALESCE(MAX(
          CASE WHEN ${sql.ref(columnName)} ~ ${'^' + dailyPrefix + '[0-9]+$'}
               THEN CAST(SUBSTRING(${sql.ref(columnName)} FROM '([0-9]+)$') AS INTEGER)
               ELSE 0 END
        ), 0)`.as('last_seq'),
      )
      .where('tenant_id', '=', tenantId)
      .where(sql.ref(columnName), 'like', `${dailyPrefix}%`)
      .executeTakeFirst();
    lastSeq = Number(res?.last_seq || 0);
  }

  // INV-CORE6-DOCUMENT-SEQUENCE-ATOMIC: the counter lives in
  // tenant_document_sequences and advances with one atomic
  // INSERT .. ON CONFLICT .. RETURNING, seeded from the highest
  // number already issued today so a pre-existing document (restore,
  // manual insert, >9999 day) is never reissued. The advisory lock
  // above still serializes same-prefix callers; the row lock makes
  // the increment itself race-proof even across prefixes sharing a
  // scope. Sequence values past 9999 keep growing ([0-9]+ above),
  // never wrap or collide with the 4-digit form.
  const scopeKey = `${tableName}.${columnName}:${dailyPrefix}`;
  await ensureSequenceTable(trxOrDb);
  const issued = await sql<{ last_value: string }>`
    INSERT INTO tenant_document_sequences (tenant_id, scope_key, last_value, updated_at)
    VALUES (${tenantId}, ${scopeKey}, ${lastSeq + 1}, NOW())
    ON CONFLICT (tenant_id, scope_key)
    DO UPDATE SET last_value = GREATEST(tenant_document_sequences.last_value + 1, EXCLUDED.last_value),
                  updated_at = NOW()
    RETURNING last_value
  `.execute(trxOrDb);
  const nextSeq = Number(issued.rows[0]?.last_value ?? 0);
  if (!Number.isSafeInteger(nextSeq) || nextSeq <= 0) {
    throw new AppError('Daily sequence counter did not issue a value', 'SEQUENCE_COUNTER_FAILED', 500);
  }
  return formatDailyDocumentNumber(prefix, nextSeq, date, 4, businessTz);
}

/**
 * INV-CORE6-DOCUMENT-SEQUENCE-ATOMIC (non-daily scopes): atomic
 * tenant counter for document families that used COUNT(*) + 1,
 * which duplicates under concurrency and reissues numbers after a
 * delete. `seed` is the highest value already issued (MAX of the
 * existing numbers, or COUNT as a floor for legacy rows); the
 * counter never goes below seed + 1 and never repeats.
 * The executor may be a transaction or the pool: the single
 * INSERT .. ON CONFLICT statement is atomic either way.
 */
export async function nextTenantSequence(
  executor: any,
  tenantId: string,
  scopeKey: string,
  seed: number,
): Promise<number> {
  const floor = Number.isSafeInteger(seed) && seed > 0 ? seed : 0;
  await ensureSequenceTable(executor);
  const issued = await sql<{ last_value: string }>`
    INSERT INTO tenant_document_sequences (tenant_id, scope_key, last_value, updated_at)
    VALUES (${tenantId}, ${scopeKey}, ${floor + 1}, NOW())
    ON CONFLICT (tenant_id, scope_key)
    DO UPDATE SET last_value = GREATEST(tenant_document_sequences.last_value + 1, EXCLUDED.last_value),
                  updated_at = NOW()
    RETURNING last_value
  `.execute(executor);
  const value = Number(issued.rows[0]?.last_value ?? 0);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AppError('Document sequence counter did not issue a value', 'SEQUENCE_COUNTER_FAILED', 500);
  }
  return value;
}
