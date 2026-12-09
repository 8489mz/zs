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
          CASE WHEN note ~ ${'#' + dailyPrefix + '[0-9]{1,4}\\)'}
               THEN CAST(SUBSTRING(note FROM ${'#' + dailyPrefix + '([0-9]{1,4})\\)'}) AS INTEGER)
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
          CASE WHEN ${sql.ref(columnName)} ~ ${'^' + dailyPrefix + '[0-9]{1,4}$'}
               THEN CAST(SPLIT_PART(${sql.ref(columnName)}, '-', 3) AS INTEGER)
               ELSE 0 END
        ), 0)`.as('last_seq'),
      )
      .where('tenant_id', '=', tenantId)
      .where(sql.ref(columnName), 'like', `${dailyPrefix}%`)
      .executeTakeFirst();
    lastSeq = Number(res?.last_seq || 0);
  }

  const nextSeq = lastSeq + 1;
  return formatDailyDocumentNumber(prefix, nextSeq, date, 4, businessTz);
}
