import { sql } from '../../../database/kysely';

/**
 * INV-VAN-OPEN-TRIP-RETURN-CUSTODY-ONCE helpers, split out of
 * ReturnsSaleReturnService (file-size cap). Pure move, no behavior
 * change: field cash collected by the rep sits in trip custody
 * (cash_collected), stamped paid_amount 0 with no sale_payments row,
 * so an ordinary return must recognize that leg as paid cash once,
 * source the custody part of the refund from the trip instead of
 * the drawer, and deduct it from settlement expected cash exactly
 * once.
 */

export async function resolveVanFieldCashLeg(args: {
  trx: any;
  tenantId: string;
  sale: any;
  originalPayments: Array<{ payment_channel?: unknown; amount?: unknown }>;
  linkedVanTripId: number;
  exchangePrepared: unknown;
  moneyDigits: 2 | 3;
  roundBookMoney: (value: number, digits: 2 | 3) => number;
}): Promise<number> {
  const { trx, tenantId, sale, originalPayments, linkedVanTripId, exchangePrepared, moneyDigits, roundBookMoney } =
    args;
  // A pure cash sale's leg is its total, a split sale's leg is total
  // minus the credit leg on the customer ledger, and a
  // generic-writer sale's leg is its cash tender rows. Exchange
  // preparation keeps the old inputs: its unpaid-balance gate
  // already refuses a field-cash source.
  const fieldCashMarkers =
    linkedVanTripId > 0 &&
    (sale.payment_type === 'cash' || sale.payment_channel === 'cash' || sale.collection_status === 'prepaid_by_rep');
  if (!fieldCashMarkers || exchangePrepared) return 0;
  let fieldCashLeg = 0;
  if (originalPayments.length > 0) {
    fieldCashLeg = originalPayments
      .filter((row) => String(row.payment_channel || '') === 'cash')
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);
  } else if (sale.payment_type === 'cash' || sale.payment_channel === 'cash') {
    fieldCashLeg = Math.max(0, Number(sale.total || 0) - Number(sale.store_credit_used || 0));
  } else {
    let creditLeg = 0;
    try {
      const ledgerReg = await sql<{
        tbl: string | null;
      }>`select to_regclass('public.customer_ledger')::text as tbl`.execute(trx);
      if (ledgerReg.rows?.[0]?.tbl) {
        const creditRow = await trx
          .selectFrom('customer_ledger')
          .select(sql<number>`COALESCE(SUM(amount), 0)`.as('credit_owed'))
          .where('tenant_id', '=', tenantId)
          .where('reference_type', '=', 'sale')
          .where('reference_id', '=', Number(sale.id))
          .where('entry_type', '=', 'sale_credit')
          .executeTakeFirst();
        creditLeg = Math.max(0, Number(creditRow?.credit_owed || 0));
      }
    } catch {
      // Minimal test schema without customer_ledger
    }
    fieldCashLeg = Math.max(0, Number(sale.total || 0) - Number(sale.store_credit_used || 0) - creditLeg);
  }
  return roundBookMoney(fieldCashLeg, moneyDigits);
}

/**
 * The custody-sourced part of a cash refund: on an OPEN trip the
 * allocated cash leg is paid out of the rep's custody, never the
 * drawer, capped at the field-cash leg minus every prior cash
 * refund on the sale. Any allocated cash above that cap still
 * leaves the drawer exactly as before.
 */
export function computeCustodyCashRefund(args: {
  linkedVanTripStatus: string | null | undefined;
  settlementMode: string;
  exchangePrepared: unknown;
  allocatedCashRefund: number;
  fieldCashLeg: number;
  priorCashRefunded: number;
  moneyDigits: 2 | 3;
  roundBookMoney: (value: number, digits: 2 | 3) => number;
}): number {
  const {
    linkedVanTripStatus,
    settlementMode,
    exchangePrepared,
    allocatedCashRefund,
    fieldCashLeg,
    priorCashRefunded,
    moneyDigits,
    roundBookMoney,
  } = args;
  return linkedVanTripStatus === 'open' && settlementMode === 'refund' && !exchangePrepared
    ? roundBookMoney(Math.min(allocatedCashRefund, Math.max(0, fieldCashLeg - priorCashRefunded)), moneyDigits)
    : 0;
}

/**
 * Trip counters for a return on an open trip, in the return
 * transaction under the trip row lock taken at the sale load:
 * returns_amount sync plus the custody deduction exactly once, so
 * settlement expected cash (cash_collected - expenses) drops by the
 * refund the rep paid out of custody and he is never charged it
 * again as a shortage. Guarded probes keep a minimal schema
 * without the trip table/columns working.
 */
export async function syncVanTripReturnCounters(args: {
  trx: any;
  tenantId: string;
  linkedVanTripId: number;
  total: number;
  custodyCashRefund: number;
}): Promise<void> {
  const { trx, tenantId, linkedVanTripId, total, custodyCashRefund } = args;
  try {
    const tripReg = await sql<{
      tbl: string | null;
    }>`select to_regclass('public.van_sales_trips')::text as tbl`.execute(trx);
    if (tripReg.rows?.[0]?.tbl) {
      await trx
        .updateTable('van_sales_trips')
        .set({
          returns_amount: sql`COALESCE(returns_amount, 0) + ${total}`,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', linkedVanTripId)
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'open')
        .execute();
      if (custodyCashRefund > 0) {
        // Probe first: a failed statement inside the return
        // transaction would abort it, catch or not.
        const cashCols = await sql<{
          n: string;
        }>`select count(*) as n from information_schema.columns where table_schema = 'public' and table_name = 'van_sales_trips' and column_name in ('cash_collected', 'cash_refunds')`.execute(
          trx,
        );
        if (Number(cashCols.rows?.[0]?.n || 0) === 2)
          await trx
            .updateTable('van_sales_trips')
            .set({
              cash_refunds: sql`COALESCE(cash_refunds, 0) + ${custodyCashRefund}`,
              cash_collected: sql`COALESCE(cash_collected, 0) - ${custodyCashRefund}`,
              updated_at: sql`NOW()`,
            })
            .where('id', '=', linkedVanTripId)
            .where('tenant_id', '=', tenantId)
            .where('status', '=', 'open')
            .execute();
      }
    }
  } catch {
    // Minimal test schema without van_sales_trips
  }
}

/** INV-SALE-RETURN-CASH-ONLY: what COD settlement cleared is paid cash. */
export function settledCodPaidAmount(args: {
  sale: { paid_amount?: unknown; total?: unknown; store_credit_used?: unknown };
  originalPaid: number;
  previousDebtReversed: number;
  moneyDigits: 2 | 3;
  roundBookMoney: (value: number, digits: 2 | 3) => number;
}): number {
  const paidBefore = Math.max(args.originalPaid, Number(args.sale.paid_amount || 0));
  const cleared = Math.max(
    0,
    Number(args.sale.total || 0) - Number(args.sale.store_credit_used || 0) - paidBefore - args.previousDebtReversed,
  );
  return args.roundBookMoney(paidBefore + cleared, args.moneyDigits);
}
