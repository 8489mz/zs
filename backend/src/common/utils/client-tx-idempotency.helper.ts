import { sql } from '../../database/kysely';
import { AppError } from '../errors/app-error';

/**
 * Prompt 7: mandatory client-transaction idempotency for the van
 * writes that had no key at all (trip expenses, packaging, pre-sales,
 * van-to-van transfer, admin bonus/commission). The frontend sends a
 * stable key per user action; a retry with the same key returns the
 * original row instead of recording the money/stock twice. The DB
 * backstop is the partial UNIQUE index from migration 0377 (0361
 * pattern); this helper is the friendly pre-check + replay lookup.
 * Reads use to_jsonb so hand-DDL harnesses without the column read
 * NULL instead of dying with 42703.
 */
export function requireClientTxId(payload: { clientTxId?: unknown } | null | undefined, labelAr: string): string {
  const key = String(payload?.clientTxId || '').trim();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) {
    throw new AppError(
      `يلزم مفتاح عملية ثابت (clientTxId) لمنع تكرار ${labelAr} عند إعادة المحاولة`,
      'CLIENT_TX_ID_REQUIRED',
      400,
    );
  }
  return key;
}

export async function findByClientTxId(
  db: any,
  table: string,
  tenantId: string,
  clientTxId: string,
): Promise<any | null> {
  const rows = await sql`
    SELECT * FROM ${sql.table(table)}
     WHERE tenant_id = ${tenantId}
       AND to_jsonb(${sql.table(table)}) ->> 'client_tx_id' = ${clientTxId}
     LIMIT 1
  `.execute(db);
  return rows.rows?.[0] ?? null;
}

export async function replayTripExpense(db: any, tenantId: string, clientTxId: string) {
  const replay = await findByClientTxId(db, 'van_trip_expenses', tenantId, clientTxId);
  if (!replay) return null;
  const sum = await db
    .selectFrom('van_trip_expenses')
    .select(sql<number>`cast(coalesce(sum(amount), 0) as numeric)`.as('t'))
    .where('trip_id', '=', replay.trip_id)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return { kind: 'recorded' as const, expenseId: Number(replay.id), totalTripExpenses: Number(sum?.t || 0) };
}
