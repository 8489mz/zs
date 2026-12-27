import { sql } from '../../../../database/kysely';

/**
 * INV-VAN-VEHICLE-PLATE-SYNC (2026-12-27 live: fleet plate 9851 was
 * renamed to 1961, the rep still showed 9851 and saw none of the
 * 1961 route customers): the plate lives in several copies — the
 * fleet row, the rep's vehicle_plate text (a rep linked only by
 * that text has no assigned_rep_id pointing back), the van
 * warehouse names, and customer route text ("عربية 9851") that the
 * import rep-link heal matches against the rep plate. Renaming the
 * fleet plate must follow every copy in the same transaction, or
 * the copies silently diverge and the rep loses his book.
 */

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace the plate as a standalone token ("عربية 9851 و 3242"). */
export function replacePlateToken(text: string, oldPlate: string, newPlate: string): string {
  const pattern = new RegExp(`(?<![0-9A-Za-z])${escapeRegExp(oldPlate)}(?![0-9A-Za-z])`, 'g');
  return text.replace(pattern, newPlate);
}

export async function syncVehiclePlateRename(
  trx: any,
  tenantId: string,
  vehicle: { id: number; assignedRepId: number | null; vanLocationId: number | null },
  oldPlate: string,
  newPlate: string,
): Promise<void> {
  if (!oldPlate || !newPlate || oldPlate === newPlate) return;

  // Every rep tied to this vehicle: assigned, on an active shift,
  // or carrying the old plate as text (the live case).
  const repIds = new Set<number>();
  if (vehicle.assignedRepId) repIds.add(Number(vehicle.assignedRepId));
  const shiftReps = await trx
    .selectFrom('fleet_vehicle_drivers')
    .select(['rep_id'])
    .where('tenant_id', '=', tenantId)
    .where('vehicle_id', '=', vehicle.id)
    .where('is_active', '=', true)
    .execute()
    .catch(() => []);
  for (const row of shiftReps) if (row.rep_id) repIds.add(Number(row.rep_id));
  const plateReps = await trx
    .selectFrom('delivery_representatives')
    .select(['id', 'van_location_id'])
    .where('tenant_id', '=', tenantId)
    .where('vehicle_plate', '=', oldPlate)
    .execute();
  for (const row of plateReps) repIds.add(Number(row.id));

  const locationIds = new Set<number>();
  if (vehicle.vanLocationId) locationIds.add(Number(vehicle.vanLocationId));
  for (const row of plateReps) if (row.van_location_id) locationIds.add(Number(row.van_location_id));

  if (repIds.size > 0) {
    const linkedReps = await trx
      .selectFrom('delivery_representatives')
      .select(['id', 'van_location_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', Array.from(repIds))
      .execute();
    for (const row of linkedReps) if (row.van_location_id) locationIds.add(Number(row.van_location_id));
    await trx
      .updateTable('delivery_representatives')
      .set({ vehicle_plate: newPlate, updated_at: sql`NOW()` })
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', Array.from(repIds))
      .execute();
  }

  // Warehouse names carry the plate in parentheses on both doors
  // ("سيارة فان (9851) - أسطول التوزيع" / "سيارة مندوب: الزيكو (9851)").
  const namedLocations = await trx
    .selectFrom('stock_locations')
    .select(['id', 'name'])
    .where('tenant_id', '=', tenantId)
    .where('location_type', '=', 'van_stock')
    .where('name', 'like', `%(${oldPlate})%`)
    .execute()
    .catch(() => []);
  for (const row of namedLocations) locationIds.add(Number(row.id));
  if (locationIds.size > 0) {
    const locations = await trx
      .selectFrom('stock_locations')
      .select(['id', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', Array.from(locationIds))
      .execute();
    for (const row of locations) {
      const renamed = String(row.name || '')
        .split(`(${oldPlate})`)
        .join(`(${newPlate})`);
      if (renamed !== row.name) {
        await trx
          .updateTable('stock_locations')
          .set({ name: renamed })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', Number(row.id))
          .execute();
      }
    }
  }

  // Customer route text is how sheet-imported customers find their
  // rep (INV-VAN-IMPORT-REP-LINK-HEAL); it follows the vehicle.
  const customersTable = await sql<{ reg: string | null }>`
    SELECT to_regclass('customers')::text AS reg
  `
    .execute(trx)
    .then((r: any) => r.rows?.[0]?.reg ?? null)
    .catch(() => null);
  if (!customersTable) return;
  const customers = await trx
    .selectFrom('customers')
    .select(['id', 'metadata'])
    .where('tenant_id', '=', tenantId)
    .where(sql`metadata::text`, 'like', `%${oldPlate}%`)
    .execute()
    .catch(() => []);
  for (const row of customers) {
    let meta: Record<string, any> | null = null;
    if (typeof row.metadata === 'string') {
      try {
        meta = JSON.parse(row.metadata);
      } catch {
        meta = null;
      }
    } else if (row.metadata && typeof row.metadata === 'object') meta = { ...row.metadata };
    if (!meta) continue;
    let changed = false;
    if (typeof meta.route === 'string') {
      const next = replacePlateToken(meta.route, oldPlate, newPlate);
      if (next !== meta.route) {
        meta.route = next;
        changed = true;
      }
    }
    if (Array.isArray(meta.routes)) {
      const nextRoutes = meta.routes.map((r: any) =>
        typeof r === 'string' ? replacePlateToken(r, oldPlate, newPlate) : r,
      );
      if (JSON.stringify(nextRoutes) !== JSON.stringify(meta.routes)) {
        meta.routes = nextRoutes;
        changed = true;
      }
    }
    if (changed) {
      await trx
        .updateTable('customers')
        .set({ metadata: meta })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', Number(row.id))
        .execute();
    }
  }
}
