import { listRepUsableWarehouseScope } from './van-common.util';

/*
 * Driver warehouse list, extracted verbatim from VanRequisitionsService
 * (file-size guard). Behaviour unchanged; the service delegates.
 */
export async function getDriverWarehouses(db: any, tenantId: string, repId?: number) {
  // INV-REP-SCOPED-DRIVER-READS (M19/D10): a driver call carries
  // repId and sees only the operational warehouses he has loaded
  // from (his trips' / requisitions' source warehouses). A rep with
  // no load history yet falls back to the full list — see
  // listRepUsableWarehouseScope — because no assignment source
  // exists to restrict him to. Staff calls (no repId) are unchanged.
  let rows: any[];
  if (repId != null) {
    const scope = await listRepUsableWarehouseScope(db, tenantId, repId);
    if (scope.hasLoadHistory) {
      rows = await db
        .selectFrom('stock_locations')
        .select(['id', 'name', 'code', 'location_type'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('location_type', '!=', 'van_stock')
        .where('id', 'in', [...scope.sourceWarehouseIds])
        .orderBy('id', 'asc')
        .execute();
      return rows.map((r: any) => ({
        id: Number(r.id),
        name: r.name,
        code: r.code || '',
        locationType: r.location_type,
      }));
    }
  }
  rows = await db
    .selectFrom('stock_locations')
    .select(['id', 'name', 'code', 'location_type'])
    .where('tenant_id', '=', tenantId)
    .where('is_active', '=', true)
    .where('location_type', '!=', 'van_stock')
    .orderBy('id', 'asc')
    .execute();

  return rows.map((r: any) => ({
    id: Number(r.id),
    name: r.name,
    code: r.code || '',
    locationType: r.location_type,
  }));
}
