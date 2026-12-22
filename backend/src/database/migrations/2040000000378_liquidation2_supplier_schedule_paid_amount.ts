import { Kysely, sql } from 'kysely';
import { roundMoney } from '../../modules/accounting/engines/money-minor-units.engine';

/**
 * 0378 — Liquidation 2 [P3b]: purchases.paid_amount becomes the
 * single settled-amount truth for supplier installments.
 *
 * Until now payInstallment moved only the schedule row, and every
 * reader (open bills, manual allocation, purchase returns, the
 * schedule service itself) re-summed supplier_payment_schedules and
 * subtracted it beside paid_amount. From this package payInstallment
 * moves purchases.paid_amount in the same transaction and the
 * readers stop subtracting schedules — so history must be folded in
 * exactly once here: paid_amount += SUM(schedule paid_amount) per
 * purchase, capped at the purchase total, never reducing a
 * paid_amount that already exceeds its total.
 *
 * Reconciliation (house rule): per tenant, row count and the exact
 * expected delta are snapshotted before the update and asserted
 * after it; any discrepancy raises and aborts the migration
 * transaction. Forward-only: the capped fold cannot be reversed
 * safely, so down() is a no-op.
 */
interface TenantSnapshot {
  tenant_id: string;
  row_count: string;
  paid_sum: string;
  expected_delta: string;
}

export async function up(db: Kysely<any>): Promise<void> {
  const before = (
    await sql<TenantSnapshot>`
      SELECT p.tenant_id,
             count(*)::text AS row_count,
             coalesce(sum(coalesce(p.paid_amount, 0)), 0)::text AS paid_sum,
             coalesce(sum(
               CASE
                 WHEN coalesce(p.paid_amount, 0) >= p.total THEN 0
                 ELSE least(coalesce(s.scheduled_paid, 0), p.total - coalesce(p.paid_amount, 0))
               END
             ), 0)::text AS expected_delta
        FROM purchases p
        LEFT JOIN (
          SELECT tenant_id, purchase_id, sum(coalesce(paid_amount, 0)) AS scheduled_paid
            FROM supplier_payment_schedules
           WHERE purchase_id IS NOT NULL
           GROUP BY tenant_id, purchase_id
        ) s ON s.tenant_id = p.tenant_id AND s.purchase_id = p.id
       GROUP BY p.tenant_id
    `.execute(db)
  ).rows;

  await sql`
    UPDATE purchases p
       SET paid_amount = least(p.total, coalesce(p.paid_amount, 0) + s.scheduled_paid)
      FROM (
        SELECT tenant_id, purchase_id, sum(coalesce(paid_amount, 0)) AS scheduled_paid
          FROM supplier_payment_schedules
         WHERE purchase_id IS NOT NULL
         GROUP BY tenant_id, purchase_id
      ) s
     WHERE s.tenant_id = p.tenant_id
       AND s.purchase_id = p.id
       AND s.scheduled_paid > 0
       AND coalesce(p.paid_amount, 0) < p.total
  `.execute(db);

  const after = (
    await sql<Omit<TenantSnapshot, 'expected_delta'>>`
      SELECT tenant_id,
             count(*)::text AS row_count,
             coalesce(sum(coalesce(paid_amount, 0)), 0)::text AS paid_sum
        FROM purchases
       GROUP BY tenant_id
    `.execute(db)
  ).rows;

  const afterByTenant = new Map(after.map((row) => [row.tenant_id, row]));
  const mismatches: string[] = [];
  for (const row of before) {
    const next = afterByTenant.get(row.tenant_id);
    const expectedSum = roundMoney(Number(row.paid_sum) + Number(row.expected_delta), 3);
    if (!next || next.row_count !== row.row_count || roundMoney(Number(next.paid_sum), 3) !== expectedSum) {
      mismatches.push(row.tenant_id);
    }
    afterByTenant.delete(row.tenant_id);
  }
  for (const tenantId of afterByTenant.keys()) mismatches.push(tenantId);
  if (mismatches.length > 0) {
    throw new Error(
      `0378 supplier schedule paid_amount backfill reconciliation failed for tenant(s): ${mismatches.join(', ')}`,
    );
  }
}

export async function down(_db: Kysely<any>): Promise<void> {
  // Forward-only: the capped schedule fold into paid_amount stays.
}
