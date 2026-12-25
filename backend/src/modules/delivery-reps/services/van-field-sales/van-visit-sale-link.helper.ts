import { sql } from '../../../../database/kysely';

// Extracted from execute-field-sale-internal.ts (file-size cap): the
// visit-sale link + breadcrumb trail point, run inside the sale transaction.
export async function linkOpenVisitToSale(
  trxAny: any,
  args: {
    tenantId: string;
    accountId: string;
    tripId: number;
    repId: number;
    resolvedCustomerId: number | null;
    createdSaleId: number;
    totalSale: number;
    deliveryGpsLat?: number | null;
    deliveryGpsLng?: number | null;
  },
): Promise<void> {
  const {
    tenantId,
    accountId,
    tripId,
    repId,
    resolvedCustomerId,
    createdSaleId,
    totalSale,
    deliveryGpsLat,
    deliveryGpsLng,
  } = args;
  // INV-VAN-VISIT-SALE-LINK: link the open store visit to this
  // sale (has_sale/sale_id/amount) and drop a trail point, in
  // the sale transaction. Without the link the supervisor saw
  // a no-sale visit PLUS a direct-sale visit of unknown
  // duration for one real shop stop.
  const visitsTable = await sql<{
    reg: string | null;
  }>`SELECT to_regclass('public.van_store_visits')::text AS reg`.execute(trxAny);
  if (resolvedCustomerId && visitsTable.rows[0]?.reg) {
    const openVisit = await trxAny
      .selectFrom('van_store_visits')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('trip_id', '=', tripId)
      .where('rep_id', '=', repId)
      .where('customer_id', '=', resolvedCustomerId)
      .where('check_out_at', 'is', null)
      .orderBy('check_in_at', 'desc')
      .executeTakeFirst();
    if (openVisit) {
      await trxAny
        .updateTable('van_store_visits')
        .set({
          has_sale: true,
          sale_id: createdSaleId,
          sale_amount: Number(totalSale || 0),
          updated_at: sql`NOW()`,
        })
        .where('id', '=', Number(openVisit.id))
        .where('tenant_id', '=', tenantId)
        .execute();
    }
  }
  const crumbsTable = await sql<{
    reg: string | null;
  }>`SELECT to_regclass('public.van_rep_live_breadcrumbs')::text AS reg`.execute(trxAny);
  if (crumbsTable.rows[0]?.reg && deliveryGpsLat != null && deliveryGpsLng != null) {
    await trxAny
      .insertInto('van_rep_live_breadcrumbs')
      .values({
        tenant_id: tenantId,
        account_id: accountId,
        trip_id: tripId,
        rep_id: repId,
        latitude: Number(deliveryGpsLat),
        longitude: Number(deliveryGpsLng),
        speed_kmh: 0,
        battery_level: 100,
        recorded_at: sql`NOW()`,
        created_at: sql`NOW()`,
      })
      .execute();
  }
}
