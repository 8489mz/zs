import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';

/** Hard ceiling for every instant-query / scheduled-report statement so they can never pin the pool. */
export const OWNER_ALERT_STATEMENT_TIMEOUT_MS = 2_000;

/**
 * Runs read-only work on ONE pooled connection inside a short transaction with
 * `SET TRANSACTION READ ONLY` + `SET LOCAL statement_timeout`. Both settings die with the transaction,
 * so nothing leaks back into the pool. Queries inside should be awaited sequentially.
 */
export async function runBoundedReadOnly<T>(
  db: Kysely<Database>,
  work: (trx: Transaction<Database>) => Promise<T>,
  timeoutMs = OWNER_ALERT_STATEMENT_TIMEOUT_MS,
): Promise<T> {
  const safeTimeout = Math.max(100, Math.min(10_000, Math.trunc(timeoutMs)));
  return db.transaction().execute(async (trx) => {
    await sql`SET TRANSACTION READ ONLY`.execute(trx);
    await sql.raw(`SET LOCAL statement_timeout = ${safeTimeout}`).execute(trx);
    return work(trx);
  });
}

export function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Tender rows (payment_channel, amount) for a set of already-filtered `posted` sales `ts`:
 * the real `sale_payments` legs, plus the sale header for legacy rows that have no legs.
 * Mirrors the cash-drawer breakdown semantic, restricted to a single tenant window.
 */
export function tenderRowsSql(tenantId: string) {
  return sql`
    SELECT sp.payment_channel AS channel, COALESCE(sp.applied_amount, sp.amount) AS amount
    FROM sale_payments sp
    INNER JOIN ts ON ts.id = sp.sale_id
    WHERE sp.tenant_id = ${tenantId}
    UNION ALL
    SELECT CASE WHEN ts.payment_channel IN ('card', 'wallet', 'instapay') THEN ts.payment_channel ELSE 'cash' END AS channel,
           ts.paid_amount AS amount
    FROM ts
    WHERE ts.payment_channel IN ('cash', 'card', 'wallet', 'instapay')
      AND NOT EXISTS (SELECT 1 FROM sale_payments sp2 WHERE sp2.tenant_id = ${tenantId} AND sp2.sale_id = ts.id)
  `;
}
