import { sql } from '../../../database/kysely';

/**
 * INV-VAN-LOAD-REVERSAL-DOCUMENT: vehicle -> warehouse returns happen
 * in ONE place (مخزن السيارة والجرد). The returned quantity is
 * auto-allocated LIFO to the latest dispatched load permits that
 * contain the item: allocation markers ride on the out-movement note
 * ([van-load-reversal:req:ID:product:PID:qty:Q]) so each permit line
 * can show issued / returned / remaining without ever editing the
 * permit. Legacy per-permit reversal documents (marker without
 * product/qty on the transfer note) still count as prior returns.
 */
export interface PermitReturnAllocation {
  requisitionId: number;
  docNo: string;
  productId: number;
  qty: number;
}

const DETAILED = /\[van-load-reversal:req:(\d+):product:(\d+):qty:([\d.]+)\]/g;
const LEGACY = /\[van-load-reversal:req:(\d+)\]/;

async function tableExists(db: any, table: string): Promise<boolean> {
  try {
    const row = await sql<{ reg: string | null }>`select to_regclass(${'public.' + table}) as reg`.execute(db);
    return Boolean(row.rows?.[0]?.reg);
  } catch {
    return false;
  }
}

function parseItems(raw: any): any[] {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Prior returned qty keyed `${reqId}:${productId}`. */
export async function loadPriorPermitReturns(db: any, tenantId: string): Promise<Map<string, number>> {
  const prior = new Map<string, number>();
  const add = (reqId: number, productId: number, qty: number) => {
    const key = `${reqId}:${productId}`;
    prior.set(key, Number(((prior.get(key) || 0) + qty).toFixed(3)));
  };
  try {
    if (!(await tableExists(db, 'stock_movements'))) throw new Error('no stock_movements');
    const movements = await db
      .selectFrom('stock_movements')
      .select(['note'])
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`note LIKE '%[van-load-reversal:req:%:product:%'`)
      .execute();
    for (const row of movements || []) {
      for (const m of String(row.note || '').matchAll(DETAILED)) add(Number(m[1]), Number(m[2]), Number(m[3]));
    }
  } catch {
    /* table shape in narrow specs */
  }
  try {
    if (!(await tableExists(db, 'stock_transfers'))) throw new Error('no stock_transfers');
    const legacy = await db
      .selectFrom('stock_transfer_items as sti')
      .innerJoin('stock_transfers as st', (join: any) =>
        join.onRef('st.id', '=', 'sti.transfer_id').onRef('st.tenant_id', '=', 'sti.tenant_id'),
      )
      .select(['sti.product_id as productId', 'sti.qty as qty', 'st.note as note'])
      .where('sti.tenant_id', '=', tenantId)
      .where('st.status', '=', 'received')
      .where(sql<boolean>`st.note LIKE '%[van-load-reversal:req:%'`)
      .execute();
    for (const row of legacy || []) {
      const note = String(row.note || '');
      if (note.includes(':product:')) continue;
      const match = note.match(LEGACY);
      if (match) add(Number(match[1]), Number(row.productId), Number(row.qty || 0));
    }
  } catch {
    /* table shape in narrow specs */
  }
  return prior;
}

export async function allocateVehicleReturnToPermits(
  trx: any,
  tenantId: string,
  repId: number,
  lines: { productId: number; qty: number }[],
): Promise<PermitReturnAllocation[]> {
  if (lines.length === 0) return [];
  let permits: any[] = [];
  if (!(await tableExists(trx, 'van_load_requisitions'))) return [];
  try {
    permits = await trx
      .selectFrom('van_load_requisitions')
      .select(['id', 'doc_no', 'approved_items', 'requested_items', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('status', '=', 'dispatched')
      .orderBy('id', 'desc')
      .execute();
  } catch {
    return [];
  }
  const prior = await loadPriorPermitReturns(trx, tenantId);
  const allocations: PermitReturnAllocation[] = [];
  for (const line of lines) {
    let remaining = Number(line.qty.toFixed(3));
    for (const permit of permits) {
      if (remaining <= 0) break;
      const items = parseItems(permit.approved_items).length
        ? parseItems(permit.approved_items)
        : parseItems(permit.requested_items);
      const issued = items
        .filter((it: any) => Number(it.productId) === line.productId)
        .reduce((sum: number, it: any) => sum + Number(it.qty || 0), 0);
      if (issued <= 0) continue;
      const already = prior.get(`${Number(permit.id)}:${line.productId}`) || 0;
      const allocatable = Number((issued - already).toFixed(3));
      if (allocatable <= 0) continue;
      const qty = Math.min(remaining, allocatable);
      allocations.push({
        requisitionId: Number(permit.id),
        docNo: String(permit.doc_no || permit.id),
        productId: line.productId,
        qty: Number(qty.toFixed(3)),
      });
      remaining = Number((remaining - qty).toFixed(3));
    }
  }
  return allocations;
}

export function allocationMarkers(allocations: PermitReturnAllocation[], productId: number): string {
  return allocations
    .filter((a) => a.productId === productId)
    .map((a) => `[van-load-reversal:req:${a.requisitionId}:product:${a.productId}:qty:${a.qty}]`)
    .join(' ');
}
