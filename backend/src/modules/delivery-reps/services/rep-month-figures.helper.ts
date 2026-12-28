import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import {
  getTenantTimezone,
  tenantDayEndInstant,
  tenantDayStartInstant,
  todayTenantDate,
} from '../../../common/utils/tenant-timezone.util';

/*
 * One definition of a representative's monthly figures, shared by the target
 * tab, the driver mobile view and the rep performance report:
 * - sales: posted invoices minus return_documents minus approved
 *   van_field_returns;
 * - collections: customer_payments linked to a trip and to the rep, every
 *   channel, EXCLUDING collections a supervisor reversed
 *   (van_field_collection_reversal journal) — a reversed duplicate
 *   is not money the rep collected, and counting it inflated the
 *   monthly figure and any commission/target built on it. Cash
 *   sales are not collections.
 * Month and day boundaries follow the tenant timezone, never the server's.
 */

export interface RepMonthBounds {
  timezone: string;
  /** Today in the tenant zone, YYYY-MM-DD. */
  todayKey: string;
  todayStart: Date;
  todayEnd: Date;
  /** YYYY-MM */
  month: string;
  startKey: string;
  endKey: string;
  start: Date;
  end: Date;
  /** Calendar month as host-local Dates, the shape the holiday lookup takes. */
  calendarStart: Date;
  calendarEnd: Date;
}

export interface RepMonthlyFigures {
  /** Net of returns, never below zero. */
  netSales: number;
  collections: number;
}

export async function resolveRepMonthBounds(
  db: Kysely<Database>,
  tenantId: string,
  periodMonth?: string,
  now: Date = new Date(),
): Promise<RepMonthBounds> {
  const timezone = await getTenantTimezone(db, tenantId);
  const todayKey = todayTenantDate(timezone, now);
  const month = periodMonth || todayKey.slice(0, 7);
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  const startKey = `${month}-01`;
  const endKey = `${month}-${String(lastDay).padStart(2, '0')}`;
  return {
    timezone,
    todayKey,
    todayStart: tenantDayStartInstant(todayKey, timezone),
    todayEnd: tenantDayEndInstant(todayKey, timezone),
    month,
    startKey,
    endKey,
    start: tenantDayStartInstant(startKey, timezone),
    end: tenantDayEndInstant(endKey, timezone),
    calendarStart: new Date(year, monthNumber - 1, 1),
    calendarEnd: new Date(year, monthNumber - 1, lastDay, 23, 59, 59),
  };
}

async function getRepReturnsMap(
  db: Kysely<Database>,
  tenantId: string,
  bounds: Pick<RepMonthBounds, 'start' | 'end'>,
  repId?: number,
): Promise<Map<number, number>> {
  const anyDb = db as any;
  const returnsMap = new Map<number, number>();
  const add = (rows: Array<{ rep_id?: unknown; returns_total?: unknown }>) => {
    for (const row of rows || []) {
      const id = Number(row.rep_id || 0);
      if (id > 0) returnsMap.set(id, (returnsMap.get(id) || 0) + Number(row.returns_total || 0));
    }
  };
  const flags = (
    await sql<{ has_rd: boolean; has_vfr: boolean }>`
      SELECT
        (to_regclass('public.return_documents') IS NOT NULL) AS has_rd,
        (to_regclass('public.van_field_returns') IS NOT NULL) AS has_vfr
    `.execute(db)
  ).rows[0];

  if (flags?.has_rd) {
    let rdQuery = anyDb
      .selectFrom('return_documents as rd')
      .innerJoin('sales as s', (j: any) =>
        j.onRef('s.id', '=', 'rd.invoice_id').onRef('s.tenant_id', '=', 'rd.tenant_id'),
      )
      .select([
        's.delivery_rep_id as rep_id',
        sql<number>`coalesce(sum(cast(rd.total as numeric)), 0)`.as('returns_total'),
      ])
      .where('rd.tenant_id', '=', tenantId)
      .where('rd.return_type', '=', 'sale')
      .where('rd.created_at', '>=', bounds.start)
      .where('rd.created_at', '<=', bounds.end)
      .where(sql<boolean>`s.delivery_rep_id is not null`);
    if (repId != null) rdQuery = rdQuery.where('s.delivery_rep_id', '=', repId);
    add(await rdQuery.groupBy('s.delivery_rep_id').execute());
  }

  if (flags?.has_vfr) {
    let vfrQuery = anyDb
      .selectFrom('van_field_returns as vfr')
      .leftJoin('sales as s', (j: any) =>
        j.onRef('s.id', '=', 'vfr.sale_id').onRef('s.tenant_id', '=', 'vfr.tenant_id'),
      )
      .select([
        sql<number>`coalesce(vfr.rep_id, s.delivery_rep_id)`.as('rep_id'),
        sql<number>`coalesce(sum(cast(vfr.total_amount as numeric)), 0)`.as('returns_total'),
      ])
      .where('vfr.tenant_id', '=', tenantId)
      .where('vfr.status', '=', 'approved')
      .where(sql<boolean>`coalesce(vfr.approved_at, vfr.created_at) >= ${bounds.start}`)
      .where(sql<boolean>`coalesce(vfr.approved_at, vfr.created_at) <= ${bounds.end}`)
      .where(sql<boolean>`coalesce(vfr.rep_id, s.delivery_rep_id) is not null`);
    if (repId != null) vfrQuery = vfrQuery.where(sql<boolean>`coalesce(vfr.rep_id, s.delivery_rep_id) = ${repId}`);
    add(await vfrQuery.groupBy(sql`coalesce(vfr.rep_id, s.delivery_rep_id)`).execute());
  }

  return returnsMap;
}

export async function getRepMonthlyFigures(
  db: Kysely<Database>,
  tenantId: string,
  bounds: Pick<RepMonthBounds, 'start' | 'end'>,
  repId?: number,
): Promise<Map<number, RepMonthlyFigures>> {
  const anyDb = db as any;
  // Minimal harnesses may carry a narrow journal_entries (no
  // source_id); referencing it there errors inside Promise.all and
  // wedges the single PGlite connection. Real schemas always have
  // it, so the reversal exclusion applies wherever it can.
  const reversalLink = (
    await sql<{ ok: boolean }>`
      SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'journal_entries' AND column_name = 'source_id'
      ) AS ok
    `.execute(db)
  ).rows[0]?.ok;
  let salesQuery = anyDb
    .selectFrom('sales')
    .select(['delivery_rep_id as rep_id', sql<number>`coalesce(sum(cast(total as numeric)), 0)`.as('total')])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'posted')
    .where('created_at', '>=', bounds.start)
    .where('created_at', '<=', bounds.end)
    .where(sql<boolean>`delivery_rep_id is not null`);
  let collectionsQuery = anyDb
    .selectFrom('customer_payments as cp')
    .select(['cp.rep_id as rep_id', sql<number>`coalesce(sum(cast(cp.amount as numeric)), 0)`.as('total')])
    .where('cp.tenant_id', '=', tenantId)
    .where('cp.created_at', '>=', bounds.start)
    .where('cp.created_at', '<=', bounds.end)
    .where(sql<boolean>`cp.van_trip_id is not null`)
    .where(sql<boolean>`cp.rep_id is not null`);
  if (reversalLink) {
    collectionsQuery = collectionsQuery.where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM journal_entries je WHERE je.tenant_id = cp.tenant_id AND je.source_type = 'van_field_collection_reversal' AND je.source_id = cp.id)`,
    );
  }
  if (repId != null) {
    salesQuery = salesQuery.where('delivery_rep_id', '=', repId);
    collectionsQuery = collectionsQuery.where('cp.rep_id', '=', repId);
  }

  const [salesRows, returnsMap, collectionRows] = await Promise.all([
    salesQuery.groupBy('delivery_rep_id').execute(),
    getRepReturnsMap(db, tenantId, bounds, repId),
    collectionsQuery.groupBy('cp.rep_id').execute(),
  ]);

  const toMap = (rows: Array<{ rep_id?: unknown; total?: unknown }>) =>
    new Map<number, number>((rows || []).map((row) => [Number(row.rep_id), Number(row.total || 0)]));
  const salesMap = toMap(salesRows);
  const collectionsMap = toMap(collectionRows);

  const result = new Map<number, RepMonthlyFigures>();
  for (const id of new Set([...salesMap.keys(), ...returnsMap.keys(), ...collectionsMap.keys()])) {
    result.set(id, {
      netSales: Math.max(0, (salesMap.get(id) || 0) - (returnsMap.get(id) || 0)),
      collections: collectionsMap.get(id) || 0,
    });
  }
  return result;
}
