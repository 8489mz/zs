import { roundMoney, type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';

/**
 * INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION: the frozen customer-account
 * snapshot of a counter POS sale. Written once at sale time (sales
 * .customer_balance_snapshot) and read back verbatim on every reprint —
 * later payments/returns never rewrite what the customer was shown.
 *
 * Money story (single document, balance-forward, never FIFO against
 * old invoices): store credit (2150 wallet) is consumed first, the
 * retained tender applies to this invoice, and any excess the cashier
 * explicitly sends to the account first reduces the prior debt (1130);
 * only the remainder becomes new store credit (2150). The flow can
 * therefore never create debt and store credit at the same time.
 */
export interface CustomerBalanceSnapshot {
  version: 1;
  disposition: 'change' | 'account';
  priorBalance: number;
  priorStoreCredit: number;
  invoiceTotal: number;
  /** Total money handed over now (retained + cash change given back). */
  paidNow: number;
  storeCreditUsed: number;
  appliedToInvoice: number;
  appliedToPriorBalance: number;
  newStoreCredit: number;
  accountExcess: number;
  cashChange: number;
  endingBalance: number;
  endingStoreCredit: number;
  /** Set only by the keep-payment cancellation path. */
  cancelledReallocation?: {
    appliedToPriorBalance: number;
    newStoreCredit: number;
    endingBalance: number;
    endingStoreCredit: number;
  };
  /** Set by every cancellation of a snapshotted customer sale. */
  cancelled?: {
    keptOnAccountAmount: number;
    endingBalance: number;
    endingStoreCredit: number;
  };
}

export function buildCustomerBalanceSnapshot(input: {
  disposition: 'change' | 'account';
  priorBalance: number;
  priorStoreCredit: number;
  invoiceTotal: number;
  storeCreditUsed: number;
  appliedToInvoice: number;
  retainedAmount: number;
  cashChange: number;
  digits: MoneyDigits;
}): CustomerBalanceSnapshot {
  const r = (value: number) => roundMoney(value, input.digits);
  const priorBalance = r(Math.max(0, input.priorBalance));
  const priorStoreCredit = r(Math.max(0, input.priorStoreCredit));
  const storeCreditUsed = r(Math.max(0, input.storeCreditUsed));
  const appliedToInvoice = r(Math.max(0, input.appliedToInvoice));
  const retainedAmount = r(Math.max(0, input.retainedAmount));
  const cashChange = r(Math.max(0, input.cashChange));
  const accountExcess = r(Math.max(0, retainedAmount - appliedToInvoice));
  const appliedToPriorBalance = r(Math.min(accountExcess, priorBalance));
  const newStoreCredit = r(Math.max(0, accountExcess - appliedToPriorBalance));
  const remainingDebt = r(Math.max(0, r(input.invoiceTotal) - storeCreditUsed - appliedToInvoice));
  return {
    version: 1,
    disposition: input.disposition,
    priorBalance,
    priorStoreCredit,
    invoiceTotal: r(input.invoiceTotal),
    paidNow: r(retainedAmount + cashChange),
    storeCreditUsed,
    appliedToInvoice,
    appliedToPriorBalance,
    newStoreCredit,
    accountExcess,
    cashChange,
    endingBalance: r(priorBalance - appliedToPriorBalance + remainingDebt),
    endingStoreCredit: r(priorStoreCredit - storeCreditUsed + newStoreCredit),
  };
}

/**
 * Keep-payment cancellation: the invoice-applied portion of the
 * retained money stays on the customer account. It first reduces the
 * prior debt that remained after the original excess allocation, and
 * only the remainder becomes store credit. The original prior/store
 * portions are untouched.
 */
export function planCancelledExcessReallocation(
  snapshot: CustomerBalanceSnapshot,
  digits: MoneyDigits,
): { appliedToPriorBalance: number; newStoreCredit: number } {
  const r = (value: number) => roundMoney(value, digits);
  const remainingPrior = r(Math.max(0, snapshot.priorBalance - snapshot.appliedToPriorBalance));
  const appliedToPriorBalance = r(Math.min(snapshot.appliedToInvoice, remainingPrior));
  return {
    appliedToPriorBalance,
    newStoreCredit: r(Math.max(0, snapshot.appliedToInvoice - appliedToPriorBalance)),
  };
}

export function parseCustomerBalanceSnapshot(value: unknown): CustomerBalanceSnapshot | null {
  if (!value) return null;
  const raw = typeof value === 'string' ? safeParse(value) : value;
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  if (Number(row.version) !== 1) return null;
  const num = (key: string) => {
    const parsed = Number(row[key]);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return {
    version: 1,
    disposition: row.disposition === 'account' ? 'account' : 'change',
    priorBalance: num('priorBalance'),
    priorStoreCredit: num('priorStoreCredit'),
    invoiceTotal: num('invoiceTotal'),
    paidNow: num('paidNow'),
    storeCreditUsed: num('storeCreditUsed'),
    appliedToInvoice: num('appliedToInvoice'),
    appliedToPriorBalance: num('appliedToPriorBalance'),
    newStoreCredit: num('newStoreCredit'),
    accountExcess: num('accountExcess'),
    cashChange: num('cashChange'),
    endingBalance: num('endingBalance'),
    endingStoreCredit: num('endingStoreCredit'),
    ...(row.cancelledReallocation && typeof row.cancelledReallocation === 'object'
      ? {
          cancelledReallocation: {
            appliedToPriorBalance: Number(
              (row.cancelledReallocation as Record<string, unknown>).appliedToPriorBalance || 0,
            ),
            newStoreCredit: Number((row.cancelledReallocation as Record<string, unknown>).newStoreCredit || 0),
            endingBalance: Number((row.cancelledReallocation as Record<string, unknown>).endingBalance || 0),
            endingStoreCredit: Number((row.cancelledReallocation as Record<string, unknown>).endingStoreCredit || 0),
          },
        }
      : {}),
    ...(row.cancelled && typeof row.cancelled === 'object'
      ? {
          cancelled: {
            keptOnAccountAmount: Number((row.cancelled as Record<string, unknown>).keptOnAccountAmount || 0),
            endingBalance: Number((row.cancelled as Record<string, unknown>).endingBalance || 0),
            endingStoreCredit: Number((row.cancelled as Record<string, unknown>).endingStoreCredit || 0),
          },
        }
      : {}),
  };
}

const SNAPSHOT_COLUMNS = [
  'customer_balance_snapshot',
  'account_excess_amount',
  'prior_balance_applied_amount',
  'store_credit_granted_amount',
] as const;

/** Lean pre-0392 schemas (some critical fixtures) lack the columns. */
export async function customerBalanceSnapshotColumnsPresent(queryable: {
  selectFrom: (table: string) => any;
}): Promise<boolean> {
  try {
    const rows = await queryable
      .selectFrom('information_schema.columns')
      .select(['column_name'])
      .where('table_name', '=', 'sales')
      .where('column_name', 'in', [...SNAPSHOT_COLUMNS])
      .execute();
    return rows.length >= SNAPSHOT_COLUMNS.length;
  } catch {
    return false;
  }
}

/**
 * Snapshot write fields for sales insert/update. Columns absent +
 * no account excess: omit (lean fixture keeps inserting). Columns
 * absent + account excess: still write and fail closed rather than
 * silently losing the allocation. Null snapshot + columns present:
 * clear, so removing the customer removes the frozen story.
 */
export function customerBalanceSnapshotWriteFields(
  snapshot: CustomerBalanceSnapshot | null,
  columnsPresent: boolean,
): Record<string, unknown> {
  if (!snapshot) {
    return columnsPresent
      ? {
          customer_balance_snapshot: null,
          account_excess_amount: 0,
          prior_balance_applied_amount: 0,
          store_credit_granted_amount: 0,
        }
      : {};
  }
  if (!columnsPresent && snapshot.accountExcess <= 0) return {};
  return {
    customer_balance_snapshot: JSON.stringify(snapshot),
    account_excess_amount: snapshot.accountExcess,
    prior_balance_applied_amount: snapshot.appliedToPriorBalance,
    store_credit_granted_amount: snapshot.newStoreCredit,
  };
}

function safeParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Phase-1 edit lock: account-excess sales are cancel+recreate only. */
export const ACCOUNT_EXCESS_EDIT_LOCK_MESSAGE =
  'هذه الفاتورة عليها زيادة مرحّلة لحساب العميل، فلا تُعدَّل ولا تُعدَّل دفعاتها — ألغِها (يبقى المدفوع في حساب العميل) ثم أنشئ فاتورة جديدة.';

export function isAccountExcessSaleRow(sale: {
  customer_balance_snapshot?: unknown;
  account_excess_amount?: unknown;
}): boolean {
  if (Number(sale.account_excess_amount || 0) > 0) return true;
  const snapshot = parseCustomerBalanceSnapshot(sale.customer_balance_snapshot);
  return Boolean(snapshot && snapshot.accountExcess > 0);
}
