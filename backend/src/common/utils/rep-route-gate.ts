import { extractAssignedRepIdsFromMetadata } from './rep-linked-user.util';

/**
 * F3 (trial problem 3, 2026-11-21, test10k): a rep sold to a customer
 * NOT on his route ("عميل اختبار 00001", Z-261121-16631, 10.00) with
 * no warning and no block. The portal picker only OFFERS route
 * customers, but no server-side gate stood on the sale itself.
 *
 * THE PREDICATE: the SAME canonical served definition as
 * RepScopedReadsSlice.listRepServedCustomerIds (a field visit on one
 * of the rep's trips, a pre-sale order assigned to him, or a delivered
 * sale carrying his delivery_rep_id — there is no static
 * customer-to-rep assignment in the schema, so history is the
 * association), transposed from rep -> customers to customer -> reps.
 *
 * THE THREE-WAY DISTINCTION (the subtlety the raw predicate cannot
 * express — assertRepServedCustomer refuses ANY unserved customer,
 * including a brand-new one): the serving-rep set for the customer
 * decides. Empty set = NO history anywhere = the first sale, which
 * CREATES the association, so it is allowed. Non-empty set containing
 * this rep = his own served customer, allowed. Non-empty set NOT
 * containing this rep = served by a DIFFERENT rep / on a different
 * route. Owner decision 2026-12-24: that no longer blocks the sale
 * (the assigned rep may be sick at home and the customer still
 * needs goods) — the gate reports crossRep so the caller records a
 * manager-visible alert and the sale posts.
 *
 * FAULT TOLERANCE: each evidence source is queried independently and
 * a failed source reads as empty. The gate runs on the hot sale path
 * (both sale writers), and older PGlite harnesses declare only the
 * tables their path touches — the field-sale book-digits harness, for
 * example, has no sales_orders table, and a missing evidence table
 * must never fail a sale: it only narrows the evidence, it never
 * invents a serving rep. In production all three tables exist, so
 * the gate enforces on the full evidence there. This mirrors the F1a
 * precedent (a missing phone column simply matches nothing).
 */
export async function listCustomerServingRepIds(
  queryable: any,
  tenantId: string,
  customerId: number,
): Promise<Set<number>> {
  // Wave 2 #12: explicit static route assignment (customers.metadata.assigned_rep_ids
  // / assigned_rep_id) is authoritative when set — so Day-1 assigned customers are
  // protected immediately before any sale history exists, and admin reassignments
  // take effect right away without legacy sales locking out the new rep.
  try {
    const cust = await queryable
      .selectFrom('customers')
      .select(['metadata'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', Number(customerId))
      .executeTakeFirst();
    const assigned = extractAssignedRepIdsFromMetadata(cust?.metadata);
    if (assigned.length > 0) {
      return new Set<number>(assigned);
    }
  } catch {
    // Missing customers.metadata in minimal harness — fall through to history tables.
  }

  const ids = new Set<number>();
  const collect = (rows: any[]): void => {
    for (const row of rows || []) {
      const id = Number(row.rep_id ?? row.repId ?? row.delivery_rep_id);
      if (Number.isInteger(id) && id > 0) ids.add(id);
    }
  };
  const sources: Array<() => Promise<any[]>> = [
    () =>
      queryable
        .selectFrom('van_field_visits')
        .select('rep_id')
        .where('tenant_id', '=', tenantId)
        .where('customer_id', '=', Number(customerId))
        .execute(),
    () =>
      queryable
        .selectFrom('sales_orders')
        .select('rep_id')
        .where('tenant_id', '=', tenantId)
        .where('customer_id', '=', Number(customerId))
        .execute(),
    () =>
      queryable
        .selectFrom('sales')
        .select('delivery_rep_id')
        .where('tenant_id', '=', tenantId)
        .where('customer_id', '=', Number(customerId))
        .execute(),
  ];
  for (const run of sources) {
    try {
      collect(await run());
    } catch {
      // Missing evidence table in an older harness: no evidence from
      // this source (see the header note). Never invents a rep.
    }
  }
  return ids;
}

export interface RepRouteGateResult {
  /** True when the customer is served/assigned to a different rep. */
  crossRep: boolean;
  servingRepIds: number[];
}

export async function assertRepRouteForSale(
  queryable: any,
  tenantId: string,
  repId: number,
  customerId: number,
): Promise<RepRouteGateResult> {
  const serving = await listCustomerServingRepIds(queryable, tenantId, customerId);
  const servingRepIds = [...serving];
  if (serving.size === 0) return { crossRep: false, servingRepIds };
  if (serving.has(Number(repId))) return { crossRep: false, servingRepIds };
  return { crossRep: true, servingRepIds };
}

/**
 * F3 (trial problem 3): the field-sale route gate. Runs BEFORE the
 * transaction opens. Owner decision 2026-12-24: a customer served
 * by a DIFFERENT rep no longer blocks — the result flags crossRep
 * so the caller logs a manager alert after the sale posts.
 * No-history (first sale) and own-served customers pass silently.
 */
export async function assertRouteGate(
  queryable: any,
  repId: number,
  tenantId: string,
  customerId: number,
): Promise<RepRouteGateResult> {
  return assertRepRouteForSale(queryable, tenantId, repId, customerId);
}
