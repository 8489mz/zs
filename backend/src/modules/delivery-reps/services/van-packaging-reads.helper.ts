import { sql } from '../../../database/kysely';

/*
 * Returnable-packaging read queries, extracted verbatim from
 * VanExpensesPackagingCustomersService (file-size guard). Behaviour
 * unchanged; the service delegates with its bound deps.
 */
export type VanPackagingReadsDeps = {
  db: any;
  assertTripOwnedByRep: (tenantId: string, tripId: number, repId: number) => Promise<void>;
  assertRepServedCustomer: (tenantId: string, repId: number, customerId: number) => Promise<void>;
};

/**
 * Retrieves packaging movements for a van trip.
 */
export async function getTripPackagingMovements(
  deps: VanPackagingReadsDeps,
  tripId: number,
  tenantId: string,
  repId?: number,
) {
  if (repId != null) {
    await deps.assertTripOwnedByRep(tenantId, tripId, repId);
  }
  const rows = await deps.db
    .selectFrom('van_trip_packaging_movements as pm')
    .leftJoin('customers as c', (join: any) =>
      join.onRef('c.id', '=', 'pm.customer_id').onRef('c.tenant_id', '=', 'pm.tenant_id'),
    )
    .select([
      'pm.id',
      'pm.package_type as packageType',
      'pm.delivered_qty as deliveredQty',
      'pm.returned_qty as returnedQty',
      'pm.notes',
      'pm.created_at as createdAt',
      'c.id as customerId',
      'c.name as customerName',
    ])
    .where('pm.trip_id', '=', tripId)
    .where('pm.tenant_id', '=', tenantId)
    .orderBy('pm.created_at', 'desc')
    .execute();

  return rows.map((r: any) => ({
    id: Number(r.id),
    packageType: r.packageType,
    deliveredQty: Number(r.deliveredQty || 0),
    returnedQty: Number(r.returnedQty || 0),
    netBalance: Number(r.deliveredQty || 0) - Number(r.returnedQty || 0),
    notes: r.notes || '',
    createdAt: r.createdAt,
    customerId: r.customerId ? Number(r.customerId) : null,
    customerName: r.customerName || null,
  }));
}

/**
 * Retrieves customer returnable packaging balance summary across all trips.
 *
 * INV-DRIVER-PORTAL-REP-SCOPED-READS-FOLLOWUP: the driver-portal read is
 * scoped through the same assertRepServedCustomer predicate C1 used for
 * the other customer reads. Staff callers pass no repId and skip the check.
 */
export async function getCustomerPackagingBalance(
  deps: VanPackagingReadsDeps,
  customerId: number,
  tenantId: string,
  repId?: number,
) {
  if (repId != null) {
    await deps.assertRepServedCustomer(tenantId, repId, customerId);
  }
  const rows = await deps.db
    .selectFrom('van_trip_packaging_movements')
    .select([
      'package_type as packageType',
      sql<number>`cast(coalesce(sum(delivered_qty), 0) as numeric)`.as('totalDelivered'),
      sql<number>`cast(coalesce(sum(returned_qty), 0) as numeric)`.as('totalReturned'),
    ])
    .where('customer_id', '=', customerId)
    .where('tenant_id', '=', tenantId)
    .groupBy('package_type')
    .execute();

  return rows.map((r: any) => ({
    packageType: r.packageType,
    totalDelivered: Number(r.totalDelivered || 0),
    totalReturned: Number(r.totalReturned || 0),
    netOwedToCompany: Number(r.totalDelivered || 0) - Number(r.totalReturned || 0),
  }));
}
