import { sql } from '../../database/kysely';
import { AppError } from '../errors/app-error';
import type { LockedAccountingAccount } from './canonical-lock-order';

/**
 * Treasury overdraft guard (Core Pack 4 Axis 2).
 *
 * Called by the journal-posting core AFTER the journal's accounts are
 * locked ascending (canonical-lock-order) and BEFORE any journal row
 * is inserted: a net CREDIT to a cash/bank account (`is_cash_bank`)
 * may not drive its posted GL balance below zero. Bank accounts may
 * use their facility (`accounting_accounts.overdraft_limit`); physical
 * cash (111x) never may, whatever limit is stored.
 *
 * `accounting_settings.enforce_treasury_overdraft_guard` decides block
 * vs warn/log: migration 0368 defaults it TRUE for new tenants and
 * FALSE (warn/log) only for tenants that already existed before the
 * migration, so a live tenant is never silently trapped by a guard it
 * never opted into. Production schema (column present) enforces by
 * default: a missing settings row or NULL value still blocks, matching
 * the column DEFAULT TRUE every new tenant row receives. Only a
 * pre-migration schema without the column at all (legacy test fixture)
 * warns/logs, because that database predates the guard entirely.
 *
 * Exempt sources (fiscal transitions, reversal journals, shift
 * variance / safe-sweep) record cash that is already gone or close the
 * books; blocking them would trap the shift/period. An overdraft they
 * create is still logged.
 */
export async function assertCashBankSufficientUnderLock(
  queryable: any,
  params: {
    tenantId: string;
    lockedAccounts: LockedAccountingAccount[];
    lines: Array<{ accountId: number; debit: number; credit: number }>;
    bookDigits: number;
    sourceType: string;
    sourceId: number;
    exemptSource: boolean;
    logger: { warn: (message: string) => void };
  },
): Promise<void> {
  const { tenantId, lockedAccounts, lines, bookDigits, sourceType, sourceId, exemptSource, logger } = params;
  const unit = 10 ** -bookDigits;
  const toBookMoney = (value: number) => Math.round(value / unit) * unit;

  const cashBankById = new Map(lockedAccounts.filter((a) => a.is_cash_bank).map((a) => [a.id, a]));
  const netCreditByAccount = new Map<number, number>();
  for (const line of lines) {
    const accountId = Number(line.accountId);
    if (!cashBankById.has(accountId)) continue;
    netCreditByAccount.set(accountId, toBookMoney((netCreditByAccount.get(accountId) || 0) + line.credit - line.debit));
  }
  const creditedCashBankIds = [...netCreditByAccount.entries()]
    .filter(([, net]) => net > 0)
    .map(([id]) => id)
    .sort((a, b) => a - b);
  if (!creditedCashBankIds.length) return;

  const balanceRows = await sql<{ account_id: string; balance: string }>`
    SELECT l.account_id::text AS account_id, COALESCE(SUM(l.debit - l.credit), 0)::text AS balance
    FROM journal_entry_lines l
    JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${tenantId}
      AND j.status = 'posted'
      AND l.account_id IN (${sql.join(creditedCashBankIds)})
    GROUP BY l.account_id
  `.execute(queryable);
  const balanceById = new Map(balanceRows.rows.map((r) => [Number(r.account_id), Number(r.balance || 0)]));
  const guardRow = await sql<{ enforce: string | null; column_present: boolean }>`
    SELECT
      (SELECT to_jsonb(s)->>'enforce_treasury_overdraft_guard'
         FROM accounting_settings s
        WHERE s.tenant_id = ${tenantId}
        ORDER BY s.id ASC
        LIMIT 1) AS enforce,
      EXISTS (
        SELECT 1 FROM pg_attribute
         WHERE attrelid = 'accounting_settings'::regclass
           AND attname = 'enforce_treasury_overdraft_guard'
           AND NOT attisdropped
      ) AS column_present
  `.execute(queryable);
  const enforceGuard = guardRow.rows[0]?.column_present === true && guardRow.rows[0]?.enforce !== 'false';

  for (const accountId of creditedCashBankIds) {
    const account = cashBankById.get(accountId)!;
    const balance = toBookMoney(balanceById.get(accountId) || 0);
    const netCredit = netCreditByAccount.get(accountId)!;
    const isPhysicalCash = account.code.startsWith('111');
    const limit = isPhysicalCash ? 0 : Math.max(0, Number(account.overdraft_limit || 0));
    const projected = toBookMoney(balance - netCredit);
    if (projected < -limit - unit / 2) {
      const detail =
        `رصيد حساب ${account.code} الحالي (${balance.toFixed(bookDigits)}) لا يكفي لصرف (${netCredit.toFixed(bookDigits)})` +
        (limit > 0 ? ` حتى مع حد السحب على المكشوف (${limit.toFixed(bookDigits)})` : '') +
        `؛ سيصبح الرصيد (${projected.toFixed(bookDigits)}).`;
      if (enforceGuard && !exemptSource) {
        throw new AppError(detail, 'TREASURY_OVERDRAFT_GUARD', 422);
      }
      logger.warn(
        `Treasury overdraft ${exemptSource ? '(exempt source)' : '(guard warn-only)'}: ${sourceType} #${sourceId} tenant ${tenantId} account ${account.code} balance ${balance} credit ${netCredit} limit ${limit}`,
      );
    }
  }
}
