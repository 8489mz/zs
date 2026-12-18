import { clampCreditDays } from './customer-credit-permissions.util';

/**
 * Van Package 4 slice B (P1-09/P1-10): the ONE overdue computation,
 * shared by the field-sale credit gate and the customer field
 * statement so the two can never disagree.
 *
 * Source of truth is the customer_ledger, not the sales header:
 * - Debits are 'sale_credit' entries (a full credit sale AND the
 *   credit leg of a split sale both write one — the old sales-header
 *   query filtered payment_type='credit', so split-sale debt and
 *   partially-paid credit never aged).
 * - Relief is every negative entry that is not a sale_credit:
 *   collections (customer_collection), payments (customer_payment /
 *   payment), credit returns (return) and journal credits.
 * - Relief is allocated FIFO against the oldest debits first, in
 *   code, so a partial collection shrinks the oldest debt instead of
 *   leaving the full invoice "overdue" forever.
 * - An entry is overdue when its age in whole days exceeds the
 *   customer's credit days, clamped to 0..365.
 */

export interface CustomerLedgerEntryLike {
  id?: number | string | null;
  entry_type?: string | null;
  amount?: number | string | null;
  created_at?: string | Date | null;
}

export interface CustomerOverdueResult {
  allowedCreditDays: number;
  hasOverdueInvoices: boolean;
  overdueCount: number;
  totalOverdueAmount: number;
  oldestOverdueDays: number;
  /** Remaining (unrelieved) amount per overdue sale_credit entry, oldest first. */
  overdueEntries: Array<{ id: number | null; createdAt: Date; remaining: number; ageDays: number }>;
}

const EPSILON = 0.000001;

function entryTime(raw: string | Date | null | undefined): number {
  const time = raw instanceof Date ? raw.getTime() : new Date(String(raw || '')).getTime();
  return Number.isFinite(time) ? time : 0;
}

export function computeCustomerOverdueFromLedger(
  entries: CustomerLedgerEntryLike[],
  creditDaysRaw: unknown,
  now: Date = new Date(),
): CustomerOverdueResult {
  const allowedCreditDays = clampCreditDays(creditDaysRaw, 30);
  const sorted = [...(entries || [])].sort((a, b) => {
    const byTime = entryTime(a.created_at) - entryTime(b.created_at);
    if (byTime !== 0) return byTime;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const debits: Array<{ id: number | null; createdAt: Date; remaining: number }> = [];
  let reliefPool = 0;
  for (const entry of sorted) {
    const amount = Number(entry.amount || 0);
    if (!Number.isFinite(amount) || Math.abs(amount) <= EPSILON) continue;
    if (String(entry.entry_type || '') === 'sale_credit' && amount > 0) {
      debits.push({
        id: entry.id != null ? Number(entry.id) : null,
        createdAt: new Date(entryTime(entry.created_at)),
        remaining: amount,
      });
    } else if (amount < 0) {
      reliefPool += -amount;
    }
  }

  // FIFO: collections/returns relieve the OLDEST credit first.
  for (const debit of debits) {
    if (reliefPool <= EPSILON) break;
    const relieved = Math.min(debit.remaining, reliefPool);
    debit.remaining -= relieved;
    reliefPool -= relieved;
  }

  const nowMs = now.getTime();
  const overdueEntries = debits
    .filter((debit) => debit.remaining > EPSILON)
    .map((debit) => ({
      ...debit,
      ageDays: Math.max(0, Math.floor((nowMs - debit.createdAt.getTime()) / 86_400_000)),
    }))
    .filter((debit) => debit.ageDays > allowedCreditDays);

  const totalOverdueAmount = overdueEntries.reduce((sum, entry) => sum + entry.remaining, 0);
  return {
    allowedCreditDays,
    hasOverdueInvoices: overdueEntries.length > 0,
    overdueCount: overdueEntries.length,
    totalOverdueAmount,
    oldestOverdueDays: overdueEntries.length ? Math.max(...overdueEntries.map((entry) => entry.ageDays)) : 0,
    overdueEntries,
  };
}

/**
 * Loads the customer's ledger on the given handle (pool or
 * transaction — the caller picks, never the pool inside an open
 * transaction) and computes overdue with the shared FIFO rule.
 */
export async function loadCustomerOverdueFromLedger(
  dbConn: any,
  tenantId: string,
  customerId: number,
  creditDaysRaw: unknown,
  now: Date = new Date(),
): Promise<CustomerOverdueResult> {
  const rows = await dbConn
    .selectFrom('customer_ledger')
    .select(['id', 'entry_type', 'amount', 'created_at'])
    .where('tenant_id', '=', tenantId)
    .where('customer_id', '=', Number(customerId))
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return computeCustomerOverdueFromLedger(rows || [], creditDaysRaw, now);
}
