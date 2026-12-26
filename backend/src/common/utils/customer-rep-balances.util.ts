/**
 * Per-customer per-rep balance breakdown, shared by the van module and
 * the customers list (partners). Lives in common so a van-only change
 * never touches what every activity's customer list reads. Must not
 * import from modules/delivery-reps.
 */
import { sql } from '../../database/kysely';
import { type MoneyDigits, roundMoney as roundBookMoney } from './money-minor-units.engine';

export interface CustomerRepLedgerEntryInput {
  customerId: number;
  repId: number | null;
  repName?: string | null;
  amount: number; // positive = debit (sale), negative = credit (payment / return)
}

export interface CustomerRepBalanceItem {
  repId: number;
  repName: string;
  balance: number;
  totalDebit: number;
  totalCredit: number;
  /** Supervisor debt-by-rep view only: latest field sale /
   *  collection instants for this customer+rep. */
  lastSaleAt?: string | null;
  lastCollectionAt?: string | null;
}

export interface CustomerRepBalanceBreakdown {
  customerId: number;
  totalCustomerBalance: number;
  totalRepBalance: number;
  unassignedBalance: number;
  repBalances: CustomerRepBalanceItem[];
  byRepId: Record<number, CustomerRepBalanceItem>;
}

/**
 * Pure aggregation engine for Rep-to-Rep Customer Account Isolation (عزل حسابات المناديب للعميل المشترك).
 * Ensures that if Rep 1 is owed 500 EGP and Rep 2 is owed 2,000 EGP by the same shop (e.g. "محل البركة" C-0002),
 * each rep's balance is strictly isolated, while the Supervisor/Owner sees the unified 2,500 EGP total
 * alongside each rep's exact share.
 */
export function aggregateCustomerBalancesByRep(
  entries: CustomerRepLedgerEntryInput[],
  // Defaulted (not `?`) so the required `digits` may follow it: a
  // required parameter cannot follow an optional one (TS1016).
  customerTotalBalances: Record<number, number> | undefined = undefined,
  digits: MoneyDigits,
): Map<number, CustomerRepBalanceBreakdown> {
  const result = new Map<number, CustomerRepBalanceBreakdown>();

  const ensureCustomer = (customerId: number): CustomerRepBalanceBreakdown => {
    let item = result.get(customerId);
    if (!item) {
      item = {
        customerId,
        totalCustomerBalance: 0,
        totalRepBalance: 0,
        unassignedBalance: 0,
        repBalances: [],
        byRepId: {},
      };
      result.set(customerId, item);
    }
    return item;
  };

  if (customerTotalBalances) {
    for (const [cidKey, bal] of Object.entries(customerTotalBalances)) {
      const cid = Number(cidKey);
      if (Number.isInteger(cid) && cid > 0) {
        const item = ensureCustomer(cid);
        item.totalCustomerBalance = roundBookMoney(Number(bal || 0), digits);
      }
    }
  }

  for (const row of entries || []) {
    const cid = Number(row.customerId);
    if (!Number.isInteger(cid) || cid <= 0) continue;
    const amt = roundBookMoney(Number(row.amount || 0), digits);
    if (amt === 0) continue;

    const item = ensureCustomer(cid);
    const repId = row.repId !== undefined && row.repId !== null ? Number(row.repId) : null;

    if (repId && Number.isInteger(repId) && repId > 0) {
      let repItem = item.byRepId[repId];
      if (!repItem) {
        repItem = {
          repId,
          repName: String(row.repName || `مندوب #${repId}`).trim(),
          balance: 0,
          totalDebit: 0,
          totalCredit: 0,
        };
        item.byRepId[repId] = repItem;
      } else if (row.repName && repItem.repName.startsWith('مندوب #')) {
        repItem.repName = String(row.repName).trim();
      }

      repItem.balance = roundBookMoney(repItem.balance + amt, digits);
      if (amt > 0) {
        repItem.totalDebit = roundBookMoney(repItem.totalDebit + amt, digits);
      } else {
        repItem.totalCredit = roundBookMoney(repItem.totalCredit + Math.abs(amt), digits);
      }
    } else {
      item.unassignedBalance = roundBookMoney(item.unassignedBalance + amt, digits);
    }
  }

  for (const [cid, item] of result.entries()) {
    const repList = Object.values(item.byRepId).sort((a, b) => {
      if (b.balance !== a.balance) return b.balance - a.balance;
      return a.repId - b.repId;
    });
    item.repBalances = repList;
    item.totalRepBalance = roundBookMoney(
      repList.reduce((sum, r) => sum + r.balance, 0),
      digits,
    );

    const hasExplicitCustomerTotal =
      customerTotalBalances !== undefined && Object.prototype.hasOwnProperty.call(customerTotalBalances, cid);

    if (hasExplicitCustomerTotal) {
      const explicitTotal = roundBookMoney(Number(customerTotalBalances![cid] || 0), digits);
      item.totalCustomerBalance = explicitTotal;
      item.unassignedBalance = roundBookMoney(explicitTotal - item.totalRepBalance, digits);
    } else {
      item.totalCustomerBalance = roundBookMoney(item.totalRepBalance + item.unassignedBalance, digits);
    }
  }

  return result;
}

/**
 * Computes per-customer per-rep isolated balance breakdowns from `customer_ledger`
 * joined with `van_sales_trips`, `sales`, `van_field_returns`, and `delivery_representatives`.
 */
export async function getCustomerRepBalancesMap(
  anyDb: any,
  tenantId: string,
  options: {
    customerIds?: number[];
    customerTotalBalances?: Record<number, number>;
    // REQUIRED (INV-REP-COMMISSION-DIGITS): balances are money, so the
    // aggregation must round at the tenant's book digits, never at an
    // assumed 2 decimals. Callers derive it from the tenant's base
    // currency and reuse the same value for the isolated-balance
    // calls that read this map.
    moneyDigits: MoneyDigits;
  },
): Promise<Map<number, CustomerRepBalanceBreakdown>> {
  const customerIds = (options?.customerIds || []).filter((id) => Number.isInteger(Number(id)) && Number(id) > 0);
  if (options?.customerIds && customerIds.length === 0) {
    return aggregateCustomerBalancesByRep([], options?.customerTotalBalances, options.moneyDigits);
  }

  const repIdExpr = sql<
    number | null
  >`COALESCE(vt.rep_id, s.delivery_rep_id, vfr.rep_id, rds.delivery_rep_id, cp.rep_id)`;

  let query = anyDb
    .selectFrom('customer_ledger as cl')
    .leftJoin('van_sales_trips as vt', (join: any) =>
      join.onRef('vt.id', '=', 'cl.van_trip_id').onRef('vt.tenant_id', '=', 'cl.tenant_id'),
    )
    .leftJoin('sales as s', (join: any) =>
      join
        .onRef('s.id', '=', 'cl.reference_id')
        .onRef('s.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'sale'),
    )
    .leftJoin('van_field_returns as vfr', (join: any) =>
      join
        .onRef('vfr.id', '=', 'cl.reference_id')
        .onRef('vfr.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'van_field_return'),
    )
    // Older office returns and receipts carry no van_trip_id: resolve the rep
    // at read time. Every join is on a primary key, so no row is duplicated.
    .leftJoin('return_documents as rd', (join: any) =>
      join
        .onRef('rd.id', '=', 'cl.reference_id')
        .onRef('rd.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'return_document')
        .on('rd.return_type', '=', 'sale'),
    )
    .leftJoin('sales as rds', (join: any) =>
      join.onRef('rds.id', '=', 'rd.invoice_id').onRef('rds.tenant_id', '=', 'rd.tenant_id'),
    )
    .leftJoin('customer_payments as cp', (join: any) =>
      join
        .onRef('cp.id', '=', 'cl.reference_id')
        .onRef('cp.tenant_id', '=', 'cl.tenant_id')
        .on('cl.reference_type', '=', 'customer_payment'),
    )
    .leftJoin('delivery_representatives as dr', (join: any) =>
      join.on('dr.id', '=', repIdExpr).onRef('dr.tenant_id', '=', 'cl.tenant_id'),
    )
    .select([
      'cl.customer_id',
      repIdExpr.as('rep_id'),
      'dr.name as rep_name',
      sql<number>`COALESCE(SUM(CASE WHEN cl.amount > 0 THEN cl.amount ELSE 0 END), 0)`.as('total_debit'),
      sql<number>`COALESCE(SUM(CASE WHEN cl.amount < 0 THEN cl.amount ELSE 0 END), 0)`.as('total_credit_neg'),
    ])
    .where('cl.tenant_id', '=', tenantId)
    .groupBy(['cl.customer_id', repIdExpr, 'dr.name']);

  if (customerIds.length > 0) {
    query = query.where('cl.customer_id', 'in', customerIds);
  }

  const rows = await query.execute();
  const entries: CustomerRepLedgerEntryInput[] = [];

  for (const r of rows || []) {
    const cid = Number(r.customer_id);
    const repId = r.rep_id !== null && r.rep_id !== undefined ? Number(r.rep_id) : null;
    const repName = r.rep_name ? String(r.rep_name) : null;
    const debit = Number(r.total_debit || 0);
    const creditNeg = Number(r.total_credit_neg || 0);
    if (debit !== 0) {
      entries.push({ customerId: cid, repId, repName, amount: debit });
    }
    if (creditNeg !== 0) {
      entries.push({ customerId: cid, repId, repName, amount: creditNeg });
    }
  }

  return aggregateCustomerBalancesByRep(entries, options?.customerTotalBalances, options.moneyDigits);
}
