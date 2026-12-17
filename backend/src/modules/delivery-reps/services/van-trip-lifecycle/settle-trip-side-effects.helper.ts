import { sql } from '../../../../database/kysely';

/*
 * Settlement side effects (vehicle odometer stamp + auto-finish of an
 * ongoing customer visit), extracted verbatim from SettleTripService
 * (file-size guard). Behaviour unchanged; runs on the caller's
 * transaction handle exactly as before.
 */
export async function updateSettledVehicleOdometer(
  trxAny: any,
  tenantId: string,
  vehicleId: unknown,
  effectiveEndOdometer: number | undefined,
): Promise<void> {
  // 5. Update vehicle current odometer if vehicle was tracked
  if (vehicleId && effectiveEndOdometer !== undefined) {
    await trxAny
      .updateTable('fleet_vehicles')
      .set({
        current_odometer: effectiveEndOdometer,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', Number(vehicleId))
      .where('tenant_id', '=', tenantId)
      .execute();
  }
}

export async function finishActiveVisitOnSettlement(
  trxAny: any,
  params: {
    tenantId: string;
    accountId: string;
    repId: number;
    tripId: number;
    activeVisitCustomerId?: number | null;
  },
): Promise<void> {
  const { tenantId, accountId, repId, tripId, activeVisitCustomerId } = params;
  // Auto-record / finish any ongoing active customer visit upon settlement
  if (activeVisitCustomerId) {
    const custId = Number(activeVisitCustomerId);
    if (custId > 0) {
      const existingVisit = await trxAny
        .selectFrom('van_field_visits')
        .select(['id'])
        .where('trip_id', '=', tripId)
        .where('customer_id', '=', custId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();

      if (!existingVisit) {
        const custSale = await trxAny
          .selectFrom('sales')
          .select(['id'])
          .where('van_trip_id', '=', tripId)
          .where('customer_id', '=', custId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();

        await trxAny
          .insertInto('van_field_visits')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            trip_id: tripId,
            rep_id: repId,
            customer_id: custId,
            visit_type: custSale?.id ? 'positive' : 'negative',
            sale_id: custSale?.id ? Number(custSale.id) : null,
            negative_reason: custSale?.id ? null : 'other',
            notes: 'تم إنهاء وتوثيق الزيارة تلقائياً عند تصفية وإغلاق اليومية',
            visited_at: sql`NOW()`,
            created_at: sql`NOW()`,
          })
          .execute();
      }
    }
  }
}
