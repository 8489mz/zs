import { sql, type Kysely } from '../../../database/kysely';

/**
 * INV-VAN-DUPLICATE-WAREHOUSE-CLEANUP (2027-01-02): a duplicate vehicle
 * warehouse is deactivated ONLY when it is provably empty and unreferenced:
 * no rep/vehicle pointer, no trip ever, no stock (positive, negative or
 * reserved), no movements/transfers/batches. Any reference or any check
 * error leaves it untouched (fail-closed) — never a blind delete, never
 * rewriting location_id in history. Deactivation + hiding inactive
 * van_stock from filter lists is the whole cleanup.
 */
const REFERENCE_CHECKS: Array<{ table: string; where: string }> = [
  { table: 'delivery_representatives', where: 'van_location_id = $1' },
  { table: 'fleet_vehicles', where: 'van_location_id = $1' },
  { table: 'van_sales_trips', where: 'van_location_id = $1 OR source_warehouse_id = $1' },
  { table: 'van_stock_transfers', where: 'from_van_location_id = $1 OR to_van_location_id = $1' },
  { table: 'stock_movements', where: 'location_id = $1' },
  { table: 'stock_transfers', where: 'from_location_id = $1 OR to_location_id = $1' },
  { table: 'inventory_batches', where: 'location_id = $1' },
  { table: 'sales', where: 'location_id = $1' },
  { table: 'van_load_requisitions', where: 'source_warehouse_id = $1' },
  { table: 'return_documents', where: 'location_id = $1' },
];

export async function deactivateOrphanVanLocationIfClean(
  db: Kysely<any>,
  tenantId: string,
  locationId: number,
): Promise<boolean> {
  try {
    const loc = await sql<{ id: number; location_type: string; is_active: boolean }>`
      SELECT id, location_type, is_active FROM stock_locations
      WHERE id = ${locationId} AND tenant_id = ${tenantId} FOR UPDATE
    `.execute(db);
    const row = loc.rows[0];
    if (!row || row.location_type !== 'van_stock' || !row.is_active) return false;

    const hasReserved = await sql<{ ok: boolean; tbl: boolean }>`
      SELECT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_name = 'product_location_stock' AND column_name = 'reserved_qty') AS ok,
        EXISTS (SELECT 1 FROM information_schema.tables
        WHERE table_name = 'product_location_stock') AS tbl
    `.execute(db);
    const stock = !hasReserved.rows[0]?.tbl
      ? { rows: [{ dirty: '0' }] }
      : hasReserved.rows[0]?.ok
        ? await sql<{ dirty: string }>`
          SELECT COUNT(*)::text AS dirty FROM product_location_stock
          WHERE tenant_id = ${tenantId} AND location_id = ${locationId}
            AND (qty <> 0 OR COALESCE(reserved_qty, 0) <> 0)
        `.execute(db)
        : await sql<{ dirty: string }>`
          SELECT COUNT(*)::text AS dirty FROM product_location_stock
          WHERE tenant_id = ${tenantId} AND location_id = ${locationId} AND qty <> 0
        `.execute(db);
    if (Number(stock.rows[0]?.dirty || 0) > 0) return false;

    for (const check of REFERENCE_CHECKS) {
      // Existence pre-check: a missing table/column must never poison an
      // enclosing transaction (error would abort the caller's whole tx).
      const cols = [...check.where.matchAll(/([a-z_]+) = \$1/g)].map((m) => m[1]);
      const exists = await sql<{ ok: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = ${check.table} AND column_name = 'tenant_id'
        ) AND ${cols.length} = (
          SELECT COUNT(*) FROM information_schema.columns
          WHERE table_name = ${check.table} AND column_name = ANY(${cols})
        ) AS ok
      `.execute(db);
      if (!exists.rows[0]?.ok) continue;
      const found = await sql<{ hit: number }>`
        SELECT 1 AS hit FROM ${sql.table(check.table)}
        WHERE tenant_id = ${tenantId}
          AND (${sql.raw(check.where.replaceAll('$1', String(Number(locationId))))})
        LIMIT 1
      `.execute(db);
      if (found.rows.length > 0) return false;
    }

    await sql`
      UPDATE stock_locations SET is_active = false
      WHERE id = ${locationId} AND tenant_id = ${tenantId}
    `.execute(db);
    const auditReg = await sql<{ reg: string | null }>`
      SELECT to_regclass('audit_logs')::text AS reg
    `.execute(db);
    if (auditReg.rows[0]?.reg) {
      await sql`
        INSERT INTO audit_logs (action, details, tenant_id, account_id)
        SELECT 'تعطيل مخزن سيارة مكرر فارغ',
               'تم تعطيل مخزن السيارة المكرر #' || ${locationId} || ' بعد التأكد أنه فارغ وبلا أي مرجع',
               tenant_id, account_id
        FROM stock_locations WHERE id = ${locationId} AND tenant_id = ${tenantId}
      `.execute(db);
    }
    return true;
  } catch {
    return false; // fail-closed: a failed check never deactivates
  }
}

/** Deactivate every clean, unpointed van_stock duplicate for the tenant. */
export async function cleanupDuplicateVanLocations(db: Kysely<any>, tenantId: string): Promise<number> {
  let cleaned = 0;
  try {
    const rows = await sql<{ id: number }>`
      SELECT l.id FROM stock_locations l
      WHERE l.tenant_id = ${tenantId} AND l.location_type = 'van_stock' AND l.is_active = true
        AND NOT EXISTS (SELECT 1 FROM delivery_representatives r WHERE r.tenant_id = l.tenant_id AND r.van_location_id = l.id)
        AND NOT EXISTS (SELECT 1 FROM fleet_vehicles v WHERE v.tenant_id = l.tenant_id AND v.van_location_id = l.id)
    `.execute(db);
    for (const row of rows.rows) {
      // Real transaction: the FOR UPDATE lock holds across check + deactivate.
      const done = await (db as any)
        .transaction()
        .execute((trx: any) => deactivateOrphanVanLocationIfClean(trx, tenantId, Number(row.id)))
        .catch(() => false);
      if (done) cleaned += 1;
    }
  } catch {
    return cleaned;
  }
  return cleaned;
}
