import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { getTenantTimezone, tenantDayEndInstant, todayTenantDate } from '../../../common/utils/tenant-timezone.util';
import { tenantBaseCurrency } from '../accounting-currency';
import { currencyMoneyDigits } from '../engines/money-minor-units.engine';
import {
  buildTrialBalance,
  TrialBalanceReportData,
  type AccountSourceBreakdownInput,
} from '../engines/trial-balance.engine';

/* Trial balance service (INV-TRIAL-BALANCE-PAGE): one dedicated read of the
 * posted general ledger, per account, as of a date. Same source and same
 * filters as the balance sheet (BalanceSheetService): only journals with
 * status 'posted' and entry_date <= asOf count, tenant-scoped, with an
 * optional branch filter on the journal lines. Draft/cancelled entries and
 * other tenants never enter the sums.
 */
@Injectable()
export class TrialBalanceService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async getTrialBalance(
    auth: AuthContext,
    params: { asOfDate?: string; branchId?: number },
  ): Promise<TrialBalanceReportData> {
    // Fail closed when the caller carries no tenant scope: a trial balance
    // must never run unscoped (it would leak or silently empty the book).
    const { tenantId } = requireTenantScope(auth);
    // D1: the live trial balance passes the tenant's book digits to the
    // engine — without this the engine's digits = 2 default applies and
    // the live page stays 2dp on a 3dp book. Fail-closed on a base
    // currency / settings mismatch, like the other D1 read paths.
    const [baseCurrency, timeZone] = await Promise.all([
      tenantBaseCurrency(this.db, tenantId),
      getTenantTimezone(this.db, tenantId),
    ]);
    const digits = currencyMoneyDigits(baseCurrency);
    const asOfDay = params.asOfDate
      ? String(params.asOfDate).trim().slice(0, 10)
      : todayTenantDate(timeZone, new Date());
    const targetExclusive = new Date(tenantDayEndInstant(asOfDay, timeZone).getTime() + 1);

    // 1. Every account of the tenant, including inactive ones that may carry
    // historical posted balances and zero-balance accounts (the engine
    // includes zero rows with 0.00 / 0.00 by documented rule).
    const accounts = await this.db
      .selectFrom('accounting_accounts')
      .select(['id', 'code', 'name_ar', 'name_en', 'account_type'])
      .where('tenant_id', '=', tenantId)
      .orderBy('code', 'asc')
      .execute();

    // 2. Posted debit/credit sums per account up to the target date.
    let sumsQuery = this.db
      .selectFrom('journal_entry_lines as jel')
      .innerJoin('journal_entries as je', (join: any) =>
        join.onRef('je.id', '=', 'jel.journal_entry_id').onRef('je.tenant_id', '=', 'jel.tenant_id'),
      )
      .select([
        'jel.account_id',
        sql<number>`COALESCE(SUM(jel.debit), 0)`.as('total_debit'),
        sql<number>`COALESCE(SUM(jel.credit), 0)`.as('total_credit'),
      ])
      .where('je.tenant_id', '=', tenantId)
      .where('jel.tenant_id', '=', tenantId)
      .where('je.status', '=', 'posted')
      .where('je.entry_date', '<', targetExclusive)
      .groupBy('jel.account_id');

    if (params.branchId) {
      sumsQuery = sumsQuery.where('jel.branch_id', '=', params.branchId);
    }

    const sums = await sumsQuery.execute();

    // Money-2+3 (read-side only): the customer-leg net of the 1130
    // receivable control account — posted 1130 lines with
    // partner_type 'customer', under the same as-of / branch filters
    // as the row totals. The engine derives the custody legs as
    // total − customer. No journal line is touched.
    let receivableSplitInput: { accountId: number; customer: number } | undefined;
    const receivableAccount = accounts.find((acc) => String(acc.code) === '1130');
    if (receivableAccount) {
      let legsQuery = this.db
        .selectFrom('journal_entry_lines as jel')
        .innerJoin('journal_entries as je', (join: any) =>
          join.onRef('je.id', '=', 'jel.journal_entry_id').onRef('je.tenant_id', '=', 'jel.tenant_id'),
        )
        .select(sql<number>`COALESCE(SUM(jel.debit - jel.credit), 0)`.as('customer_net'))
        .where('je.tenant_id', '=', tenantId)
        .where('jel.tenant_id', '=', tenantId)
        .where('je.status', '=', 'posted')
        .where('je.entry_date', '<', targetExclusive)
        .where('jel.account_id', '=', Number(receivableAccount.id))
        .where('jel.partner_type', '=', 'customer');
      if (params.branchId) {
        legsQuery = legsQuery.where('jel.branch_id', '=', params.branchId);
      }
      const legsRow = await legsQuery.executeTakeFirst();
      receivableSplitInput = {
        accountId: Number(receivableAccount.id),
        customer: Number(legsRow?.customer_net || 0),
      };
    }

    // Read-side source breakdown on adjustment-loss accounts (7200 / 7220) so
    // owners immediately see whether the balance came from a rep shortage waiver,
    // van stock shortage, FX revaluation, or manual entry without leaving Trial Balance.
    const lossBreakdownAccountIds = accounts
      .filter((acc) => String(acc.code) === '7200' || String(acc.code) === '7220')
      .map((acc) => Number(acc.id));
    const sourceBreakdownInputs: AccountSourceBreakdownInput[] = [];
    if (lossBreakdownAccountIds.length > 0) {
      let bdQuery = this.db
        .selectFrom('journal_entry_lines as jel')
        .innerJoin('journal_entries as je', (join: any) =>
          join.onRef('je.id', '=', 'jel.journal_entry_id').onRef('je.tenant_id', '=', 'jel.tenant_id'),
        )
        .select([
          'jel.account_id',
          sql<string>`COALESCE(je.source_type, 'manual')`.as('source_type'),
          sql<number>`COALESCE(SUM(jel.debit - jel.credit), 0)`.as('net'),
          sql<number>`COUNT(*)`.as('count'),
        ])
        .where('je.tenant_id', '=', tenantId)
        .where('jel.tenant_id', '=', tenantId)
        .where('je.status', '=', 'posted')
        .where('je.entry_date', '<', targetExclusive)
        .where('jel.account_id', 'in', lossBreakdownAccountIds)
        .groupBy(['jel.account_id', 'je.source_type']);
      if (params.branchId) {
        bdQuery = bdQuery.where('jel.branch_id', '=', params.branchId);
      }
      const bdRows = await bdQuery.execute();
      const byAcc = new Map<number, Array<{ sourceType: string; net: number; count: number }>>();
      for (const r of bdRows) {
        const aid = Number(r.account_id);
        const list = byAcc.get(aid) || [];
        list.push({
          sourceType: String(r.source_type || 'manual'),
          net: Number(r.net || 0),
          count: Number(r.count || 0),
        });
        byAcc.set(aid, list);
      }
      for (const [aid, items] of byAcc.entries()) {
        sourceBreakdownInputs.push({ accountId: aid, items });
      }
    }

    return buildTrialBalance(
      asOfDay,
      accounts.map((acc) => ({
        id: Number(acc.id),
        code: String(acc.code),
        nameAr: String(acc.name_ar || ''),
        nameEn: String(acc.name_en || ''),
        accountType: String(acc.account_type || ''),
      })),
      sums.map((row) => ({
        accountId: Number(row.account_id),
        totalDebit: Number(row.total_debit),
        totalCredit: Number(row.total_credit),
      })),
      digits,
      receivableSplitInput,
      sourceBreakdownInputs,
    );
  }
}
