import { Kysely, sql, type Transaction } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import { isSellableLocationType } from '../engines/branch-sellable-locations.engine';

export interface OperationalLocationStockInput {
  locationId: number | null;
  qty: number | string | null | undefined;
  reservedQty?: number | string | null | undefined;
  locationType?: string | null;
  isActive?: boolean | null;
}

export interface OperationalSellableStockSnapshot {
  globalStockQty: number;
  globalReservedQty: number;
  operationalOnHandQty: number;
  operationalReservedQty: number;
  operationalSellableQty: number;
  nonSellableQty: number;
  damagedQty: number;
  quarantineQty: number;
  inTransitQty: number;
  vanStockQty: number;
}

type DbLike = Kysely<Database> | Transaction<Database>;

function roundQty(value: unknown): number {
  const parsed = Number(value || 0);
  if (!Number.isFinite(parsed)) return 0;
  return Number((parsed + Number.EPSILON).toFixed(3));
}

/**
 * Pure operational sellable stock computation grounded in `NEVER_SELLABLE_TYPES`
 * (`damaged`, `in_transit`, `quarantine`, `van_stock`) without mutating historical
 * `products.stock_qty` or `GL 1140` valuation.
 *
 * Legacy/floating stock (`products.stock_qty` exceeding the sum of `product_location_stock`)
 * remains sellable so single-location / unprovisioned products retain exact backward
 * compatibility, while stock placed in non-sellable or inactive locations is strictly excluded.
 */
export function computeOperationalSellableStock(params: {
  globalStockQty: number | string | null | undefined;
  globalReservedQty?: number | string | null | undefined;
  locationRows: OperationalLocationStockInput[];
}): OperationalSellableStockSnapshot {
  const globalStockQty = roundQty(params.globalStockQty);
  const globalReservedQty = Math.max(0, roundQty(params.globalReservedQty));

  let locatedSum = 0;
  let unassignedRowQty = 0;
  let unassignedRowReserved = 0;
  let sellableOnHand = 0;
  let sellableRowReserved = 0;
  let sellableRowAvailable = 0;
  let nonSellableQty = 0;
  let damagedQty = 0;
  let quarantineQty = 0;
  let inTransitQty = 0;
  let vanStockQty = 0;

  for (const row of params.locationRows || []) {
    const qty = roundQty(row.qty);
    const reserved = Math.max(0, roundQty(row.reservedQty));
    locatedSum = roundQty(locatedSum + qty);

    if (row.locationId == null) {
      unassignedRowQty = roundQty(unassignedRowQty + qty);
      unassignedRowReserved = roundQty(unassignedRowReserved + reserved);
      continue;
    }

    const type = String(row.locationType || '').trim();
    const isActive = row.isActive !== false;

    if (isActive && isSellableLocationType(type)) {
      sellableOnHand = roundQty(sellableOnHand + qty);
      sellableRowReserved = roundQty(sellableRowReserved + reserved);
      sellableRowAvailable = roundQty(sellableRowAvailable + Math.max(0, roundQty(qty - reserved)));
    } else {
      nonSellableQty = roundQty(nonSellableQty + qty);
      if (type === 'damaged') damagedQty = roundQty(damagedQty + qty);
      else if (type === 'quarantine') quarantineQty = roundQty(quarantineQty + qty);
      else if (type === 'in_transit') inTransitQty = roundQty(inTransitQty + qty);
      else if (type === 'van_stock') vanStockQty = roundQty(vanStockQty + qty);
    }
  }

  const floatingDiscrepancy = Math.max(0, roundQty(globalStockQty - locatedSum));
  const effectiveUnassignedQty = roundQty(unassignedRowQty + floatingDiscrepancy);
  const operationalOnHandQty = roundQty(sellableOnHand + effectiveUnassignedQty);
  const operationalReservedQty = Math.max(globalReservedQty, roundQty(sellableRowReserved + unassignedRowReserved));

  const rowLevelAvailable = roundQty(
    sellableRowAvailable + Math.max(0, roundQty(effectiveUnassignedQty - unassignedRowReserved)),
  );
  const netAfterGlobalReserved = Math.max(0, roundQty(operationalOnHandQty - globalReservedQty));
  const operationalSellableQty = roundQty(Math.max(0, Math.min(rowLevelAvailable, netAfterGlobalReserved)));

  return {
    globalStockQty,
    globalReservedQty,
    operationalOnHandQty,
    operationalReservedQty,
    operationalSellableQty,
    nonSellableQty,
    damagedQty,
    quarantineQty,
    inTransitQty,
    vanStockQty,
  };
}

/**
 * Batch loader for operational sellable stock across one or more products of a tenant.
 * Works on both full production PostgreSQL schemas and minimal PGlite test fixtures.
 */
export async function loadOperationalSellableStockMap(
  db: DbLike,
  tenantId: string,
  productIds: number[],
  preloadedProducts?: Map<number, { stock_qty: unknown; reserved_qty?: unknown }>,
): Promise<Map<number, OperationalSellableStockSnapshot>> {
  const uniqueIds = Array.from(
    new Set((productIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)),
  );
  const result = new Map<number, OperationalSellableStockSnapshot>();
  if (!uniqueIds.length) return result;

  const productMeta = new Map<number, { stock_qty: number; reserved_qty: number }>();
  if (preloadedProducts && preloadedProducts.size > 0) {
    for (const id of uniqueIds) {
      const p = preloadedProducts.get(id);
      if (p) {
        productMeta.set(id, {
          stock_qty: roundQty(p.stock_qty),
          reserved_qty: Math.max(0, roundQty(p.reserved_qty)),
        });
      }
    }
  }

  const missingProductIds = uniqueIds.filter((id) => !productMeta.has(id));
  if (missingProductIds.length > 0) {
    const productRows = await sql<{
      id: number | string;
      stock_qty: number | string | null;
      reserved_qty: number | string | null;
    }>`
      SELECT
        p.id,
        COALESCE(p.stock_qty, 0) AS stock_qty,
        COALESCE(NULLIF(to_jsonb(p)->>'reserved_qty', '')::numeric, 0) AS reserved_qty
      FROM products p
      WHERE p.tenant_id = ${tenantId}
        AND p.id IN (${sql.join(missingProductIds)})
    `.execute(db);

    for (const row of productRows.rows) {
      productMeta.set(Number(row.id), {
        stock_qty: roundQty(row.stock_qty),
        reserved_qty: Math.max(0, roundQty(row.reserved_qty)),
      });
    }
  }

  const schemaFlags = (
    await sql<{ has_pls: boolean; has_sl: boolean }>`
      SELECT
        (to_regclass('product_location_stock') IS NOT NULL) AS has_pls,
        (to_regclass('stock_locations') IS NOT NULL) AS has_sl
    `.execute(db)
  ).rows[0];

  const rowsByProduct = new Map<number, OperationalLocationStockInput[]>();
  if (schemaFlags?.has_pls) {
    type LocationQueryRow = {
      product_id: number | string;
      location_id: number | string | null;
      qty: number | string | null;
      reserved_qty: number | string | null;
      location_type?: string | null;
      is_active?: boolean | null;
    };
    const locationRows: LocationQueryRow[] = schemaFlags.has_sl
      ? (
          await sql<LocationQueryRow>`
            SELECT
              pls.product_id,
              pls.location_id,
              COALESCE(pls.qty, 0) AS qty,
              COALESCE(NULLIF(to_jsonb(pls)->>'reserved_qty', '')::numeric, 0) AS reserved_qty,
              NULLIF(to_jsonb(sl)->>'location_type', '') AS location_type,
              CASE
                WHEN sl.id IS NULL THEN TRUE
                ELSE COALESCE((to_jsonb(sl)->>'is_active')::boolean, TRUE)
              END AS is_active
            FROM product_location_stock pls
            LEFT JOIN stock_locations sl
              ON sl.id = pls.location_id
             AND sl.tenant_id = pls.tenant_id
            WHERE pls.tenant_id = ${tenantId}
              AND pls.product_id IN (${sql.join(uniqueIds)})
          `.execute(db)
        ).rows
      : (
          await sql<LocationQueryRow>`
            SELECT
              pls.product_id,
              pls.location_id,
              COALESCE(pls.qty, 0) AS qty,
              COALESCE(NULLIF(to_jsonb(pls)->>'reserved_qty', '')::numeric, 0) AS reserved_qty
            FROM product_location_stock pls
            WHERE pls.tenant_id = ${tenantId}
              AND pls.product_id IN (${sql.join(uniqueIds)})
          `.execute(db)
        ).rows;

    for (const row of locationRows) {
      const pid = Number(row.product_id);
      const list = rowsByProduct.get(pid) || [];
      list.push({
        locationId: row.location_id == null ? null : Number(row.location_id),
        qty: row.qty,
        reservedQty: row.reserved_qty,
        locationType: row.location_type ?? null,
        isActive: row.is_active ?? true,
      });
      rowsByProduct.set(pid, list);
    }
  }

  for (const id of uniqueIds) {
    const meta = productMeta.get(id);
    if (!meta) continue;
    result.set(
      id,
      computeOperationalSellableStock({
        globalStockQty: meta.stock_qty,
        globalReservedQty: meta.reserved_qty,
        locationRows: rowsByProduct.get(id) || [],
      }),
    );
  }

  return result;
}

/**
 * Rejects booking/selling from a location whose type is in `NEVER_SELLABLE_TYPES`
 * (`damaged`, `in_transit`, `quarantine`, `van_stock`) or that is inactive.
 */
export async function assertLocationIsSellable(
  db: DbLike,
  tenantId: string,
  locationId: number | null | undefined,
): Promise<void> {
  if (!locationId || !(Number(locationId) > 0)) return;
  const hasSl = (
    await sql<{ has_sl: boolean }>`SELECT (to_regclass('stock_locations') IS NOT NULL) AS has_sl`.execute(db)
  ).rows[0]?.has_sl;
  if (!hasSl) return;
  const loc = (
    await sql<{ id: number | string; name: string | null; location_type: string | null; is_active: boolean | null }>`
      SELECT
        sl.id,
        to_jsonb(sl)->>'name' AS name,
        NULLIF(to_jsonb(sl)->>'location_type', '') AS location_type,
        COALESCE((to_jsonb(sl)->>'is_active')::boolean, TRUE) AS is_active
      FROM stock_locations sl
      WHERE sl.id = ${Number(locationId)}
        AND sl.tenant_id = ${tenantId}
      LIMIT 1
    `.execute(db)
  ).rows[0];

  if (!loc) return;
  if (loc.is_active === false || !isSellableLocationType(loc.location_type)) {
    throw new AppError(
      `لا يمكن البيع أو الحجز من مخزن غير صالح للبيع ("${loc.name || `#${locationId}`}" — ${loc.location_type || 'inactive'})`,
      'NON_SELLABLE_LOCATION',
      400,
    );
  }
}
