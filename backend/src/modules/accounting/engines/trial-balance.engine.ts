import { roundMoney, type MoneyDigits } from './money-minor-units.engine';

/* Trial balance engine (INV-TRIAL-BALANCE-PAGE): a trial balance lists EVERY
 * tenant account (ordered by code) with its posted debit/credit totals and
 * shows the balance in a single debit column or a single credit column.
 * A zero-balance account is INCLUDED with 0.00 / 0.00 (documented rule) so
 * the accountant sees the whole chart, not only accounts that moved. Only
 * posted journal lines feed the sums; the service owns that filter.
 */

export interface TrialBalanceAccountInput {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  accountType: string;
}

export interface TrialBalanceSumsInput {
  accountId: number;
  totalDebit: number;
  totalCredit: number;
}

/* Money-2+3 (INV-VAN-CUSTODY-GL-SPLIT-STATEMENT-PAID): the customer-leg
 * net of the receivable control account (1130), read-side input for
 * the split. The service sums posted 1130 lines with partner_type
 * 'customer' under the same as-of / branch filters as the row totals;
 * the engine derives custody as total − customer, so the split always
 * reconciles to the row total. */
export interface ReceivableSplitInput {
  accountId: number;
  customer: number;
}

export interface TrialBalanceRow {
  id: number;
  code: string;
  nameAr: string;
  nameEn: string;
  accountType: string;
  totalDebit: number;
  totalCredit: number;
  /** Net debit balance (0 when the account nets to credit or zero). */
  debit: number;
  /** Net credit balance (0 when the account nets to debit or zero). */
  credit: number;
  /** 1130 only: customer legs vs rep-custody legs vs row total. */
  receivableSplit?: { customer: number; custody: number; total: number };
}

export interface TrialBalanceReportData {
  asOfDate: string;
  rows: TrialBalanceRow[];
  totalDebit: number;
  totalCredit: number;
  difference: number;
  isBalanced: boolean;
}

/* Digits-aware rounding: the caller passes the tenant's book digits
 * (2dp default preserves the old shaping for callers that do not pass
 * digits yet). Non-finite input still shapes to 0, as before. */
function toMoney(value: unknown, digits: MoneyDigits = 2): number {
  const n = Number(value || 0);
  return Number.isFinite(n) ? roundMoney(n, digits) : 0;
}

export function buildTrialBalance(
  asOfDate: string,
  accounts: TrialBalanceAccountInput[],
  sums: TrialBalanceSumsInput[],
  digits: MoneyDigits = 2,
  receivableSplitInput?: ReceivableSplitInput,
): TrialBalanceReportData {
  const sumsByAccountId = new Map<number, { debit: number; credit: number }>();
  for (const row of sums) {
    sumsByAccountId.set(Number(row.accountId), {
      debit: toMoney(row.totalDebit, digits),
      credit: toMoney(row.totalCredit, digits),
    });
  }

  const rows: TrialBalanceRow[] = [...accounts]
    .sort((a, b) => String(a.code).localeCompare(String(b.code)))
    .map((acc) => {
      const s = sumsByAccountId.get(Number(acc.id)) || { debit: 0, credit: 0 };
      const net = toMoney(s.debit - s.credit, digits);
      const row: TrialBalanceRow = {
        id: Number(acc.id),
        code: String(acc.code),
        nameAr: String(acc.nameAr || ''),
        nameEn: String(acc.nameEn || ''),
        accountType: String(acc.accountType || ''),
        totalDebit: s.debit,
        totalCredit: s.credit,
        debit: net > 0 ? net : 0,
        credit: net < 0 ? toMoney(-net, digits) : 0,
      };
      // The 1130 split attaches to the receivable control account
      // only, and only when the service supplied the customer-leg
      // net. Custody is total − customer by construction, so the
      // split can never disagree with the row total.
      if (
        receivableSplitInput &&
        Number(acc.id) === Number(receivableSplitInput.accountId) &&
        String(acc.code) === '1130'
      ) {
        const customer = toMoney(receivableSplitInput.customer, digits);
        row.receivableSplit = { customer, custody: toMoney(net - customer, digits), total: net };
      }
      return row;
    });

  const totalDebit = toMoney(
    rows.reduce((sum, r) => sum + r.debit, 0),
    digits,
  );
  const totalCredit = toMoney(
    rows.reduce((sum, r) => sum + r.credit, 0),
    digits,
  );
  const difference = toMoney(totalDebit - totalCredit, digits);
  return {
    asOfDate,
    rows,
    totalDebit,
    totalCredit,
    difference,
    // Every money value is rounded at book digits by toMoney before the
    // difference is computed, so float dust is already gone: a real
    // one-minor-unit difference is a real imbalance and must NOT read
    // as balanced (money strict).
    isBalanced: difference === 0,
  };
}
