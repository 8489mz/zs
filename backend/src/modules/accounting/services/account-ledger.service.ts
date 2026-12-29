import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import {
  getTenantTimezone,
  tenantDayEndInstant,
  tenantDayStartInstant,
} from '../../../common/utils/tenant-timezone.util';
import { tenantBaseCurrency } from '../accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../engines/money-minor-units.engine';
import { nextAccountingDay } from '../engines/accounting-date.engine';
import { AccountLedgerQueryDto } from '../dto/accounting.dto';
import {
  buildAccountLedgerRows,
  signedAccountDelta,
  type AccountLedgerEntryRow,
} from '../engines/account-ledger.engine';

export interface AccountLedgerResponse {
  account: {
    id: string;
    code: string;
    nameAr: string;
    nameEn: string;
    accountType: string;
    accountGroup: string;
    normalBalance: string;
    isActive: boolean;
  };
  period: {
    dateFrom: string | null;
    dateTo: string | null;
    timezone: string;
  };
  summary: {
    openingBalance: number;
    periodDebit: number;
    periodCredit: number;
    closingBalance: number;
    totalItems: number;
    sourceBreakdown: Array<{ sourceType: string; debit: number; credit: number; net: number; count: number }>;
  };
  entries: AccountLedgerEntryRow[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
}

@Injectable()
export class AccountLedgerService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private get anyDb(): Kysely<Record<string, any>> {
    return this.db as unknown as Kysely<Record<string, any>>;
  }

  async getAccountLedger(
    accountId: number,
    filters: AccountLedgerQueryDto,
    auth: AuthContext,
  ): Promise<AccountLedgerResponse> {
    const { tenantId } = requireTenantScope(auth);
    const [baseCurrency, timeZone] = await Promise.all([
      tenantBaseCurrency(this.db, tenantId),
      getTenantTimezone(this.db, tenantId),
    ]);
    const digits = currencyMoneyDigits(baseCurrency);

    const account = await this.db
      .selectFrom('accounting_accounts')
      .select(['id', 'code', 'name_ar', 'name_en', 'account_type', 'account_group', 'normal_balance', 'is_active'])
      .where('id', '=', accountId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();

    if (!account) {
      throw new NotFoundException('الحساب المحاسبي غير موجود.');
    }

    const normalBalance = String(account.normal_balance || 'debit');
    const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
    const dateFromRaw = filters.dateFrom?.trim() || null;
    const dateToRaw = filters.dateTo?.trim() || null;
    const dateFrom = !dateFromRaw
      ? null
      : isDay(dateFromRaw)
        ? tenantDayStartInstant(dateFromRaw, timeZone)
        : new Date(dateFromRaw);
    const dateToExclusive = !dateToRaw
      ? null
      : isDay(dateToRaw)
        ? new Date(tenantDayEndInstant(dateToRaw, timeZone).getTime() + 1)
        : nextAccountingDay(new Date(dateToRaw));
    const branchId = filters.branchId && Number(filters.branchId) > 0 ? Number(filters.branchId) : null;
    const sourceType = filters.sourceType?.trim() || null;
    const searchRaw = filters.search?.trim() || null;
    const numericSearch =
      searchRaw && /^-?\d+(?:\.\d{1,3})?$/.test(searchRaw.replace(/,/g, ''))
        ? Number(searchRaw.replace(/,/g, ''))
        : null;

    const page = Math.max(1, Number(filters.page || 1));
    const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize || 50)));
    const offset = (page - 1) * pageSize;

    // 1. Opening balance strictly before dateFrom (0 when no dateFrom is set).
    let openingBalance = 0;
    if (dateFrom) {
      let openQuery = this.db
        .selectFrom('journal_entry_lines as l')
        .innerJoin('journal_entries as je', (join) =>
          join.onRef('je.id', '=', 'l.journal_entry_id').onRef('je.tenant_id', '=', 'l.tenant_id'),
        )
        .select([
          sql<number>`COALESCE(SUM(l.debit), 0)`.as('debit'),
          sql<number>`COALESCE(SUM(l.credit), 0)`.as('credit'),
        ])
        .where('je.tenant_id', '=', tenantId)
        .where('l.tenant_id', '=', tenantId)
        .where('je.status', '=', 'posted')
        .where('l.account_id', '=', accountId)
        .where('je.entry_date', '<', dateFrom);
      if (branchId) {
        openQuery = openQuery.where('l.branch_id', '=', branchId);
      }
      const openRow = await openQuery.executeTakeFirst();
      openingBalance = signedAccountDelta(
        normalBalance,
        Number(openRow?.debit || 0),
        Number(openRow?.credit || 0),
        digits,
      );
    }

    // Shared filter builder for posted movements on this account within period.
    const applyPeriodFilters = (qb: any): any => {
      let q: any = qb
        .where('je.tenant_id', '=', tenantId)
        .where('l.tenant_id', '=', tenantId)
        .where('je.status', '=', 'posted')
        .where('l.account_id', '=', accountId);
      if (dateFrom) q = q.where('je.entry_date', '>=', dateFrom);
      if (dateToExclusive) q = q.where('je.entry_date', '<', dateToExclusive);
      if (branchId) q = q.where('l.branch_id', '=', branchId);
      if (sourceType) q = q.where('je.source_type', '=', sourceType);
      if (searchRaw) {
        const pattern = `%${searchRaw}%`;
        if (numericSearch !== null && Number.isFinite(numericSearch)) {
          q = q.where(
            sql<boolean>`(je.entry_no ILIKE ${pattern} OR COALESCE(je.description, '') ILIKE ${pattern} OR COALESCE(l.description, '') ILIKE ${pattern} OR ABS(COALESCE(l.debit, 0) - ${numericSearch}) < 0.005 OR ABS(COALESCE(l.credit, 0) - ${numericSearch}) < 0.005)`,
          );
        } else {
          q = q.where(
            sql<boolean>`(je.entry_no ILIKE ${pattern} OR COALESCE(je.description, '') ILIKE ${pattern} OR COALESCE(l.description, '') ILIKE ${pattern})`,
          );
        }
      }
      return q;
    };

    // 2. Period totals + total count + source breakdown.
    const [totalsRow, breakdownRows] = await Promise.all([
      applyPeriodFilters(
        this.db
          .selectFrom('journal_entry_lines as l')
          .innerJoin('journal_entries as je', (join) =>
            join.onRef('je.id', '=', 'l.journal_entry_id').onRef('je.tenant_id', '=', 'l.tenant_id'),
          )
          .select([
            sql<number>`COUNT(*)`.as('count'),
            sql<number>`COALESCE(SUM(l.debit), 0)`.as('debit'),
            sql<number>`COALESCE(SUM(l.credit), 0)`.as('credit'),
          ]),
      ).executeTakeFirst(),
      applyPeriodFilters(
        this.db
          .selectFrom('journal_entry_lines as l')
          .innerJoin('journal_entries as je', (join) =>
            join.onRef('je.id', '=', 'l.journal_entry_id').onRef('je.tenant_id', '=', 'l.tenant_id'),
          )
          .select([
            sql<string>`COALESCE(je.source_type, 'manual')`.as('source_type'),
            sql<number>`COUNT(*)`.as('count'),
            sql<number>`COALESCE(SUM(l.debit), 0)`.as('debit'),
            sql<number>`COALESCE(SUM(l.credit), 0)`.as('credit'),
          ])
          .groupBy('je.source_type'),
      ).execute(),
    ]);

    const totalItems = Number(totalsRow?.count || 0);
    const periodDebit = roundMoney(Number(totalsRow?.debit || 0), digits);
    const periodCredit = roundMoney(Number(totalsRow?.credit || 0), digits);
    const closingBalance = roundMoney(
      openingBalance + signedAccountDelta(normalBalance, periodDebit, periodCredit, digits),
      digits,
    );

    const sourceBreakdown = (breakdownRows || [])
      .map((r: any) => {
        const d = roundMoney(Number(r.debit || 0), digits);
        const c = roundMoney(Number(r.credit || 0), digits);
        return {
          sourceType: String(r.source_type || 'manual'),
          debit: d,
          credit: c,
          net: signedAccountDelta(normalBalance, d, c, digits),
          count: Number(r.count || 0),
        };
      })
      .sort((a: any, b: any) => Math.abs(b.net) - Math.abs(a.net));

    // Check once whether van_shortage_resolutions exists (keeps pre-migration harnesses safe).
    const resTableCheck = await sql<{ exists: boolean }>`
      SELECT to_regclass('van_shortage_resolutions') IS NOT NULL AS exists
    `.execute(this.db);
    const hasResolutionsTable = resTableCheck.rows[0]?.exists === true;

    // 3. Prior lines sum on earlier pages so running balance stays exact on page > 1.
    let priorPageDelta = 0;
    if (offset > 0 && totalItems > 0) {
      const priorSubquery = applyPeriodFilters(
        this.db
          .selectFrom('journal_entry_lines as l')
          .innerJoin('journal_entries as je', (join) =>
            join.onRef('je.id', '=', 'l.journal_entry_id').onRef('je.tenant_id', '=', 'l.tenant_id'),
          )
          .select(['l.debit', 'l.credit']),
      )
        .orderBy('je.entry_date', 'asc')
        .orderBy('je.entry_no', 'asc')
        .orderBy('l.id', 'asc')
        .limit(offset);

      const priorTotals = await this.db
        .selectFrom(priorSubquery.as('prior_lines'))
        .select([
          sql<number>`COALESCE(SUM(prior_lines.debit), 0)`.as('debit'),
          sql<number>`COALESCE(SUM(prior_lines.credit), 0)`.as('credit'),
        ])
        .executeTakeFirst();
      priorPageDelta = signedAccountDelta(
        normalBalance,
        Number(priorTotals?.debit || 0),
        Number(priorTotals?.credit || 0),
        digits,
      );
    }

    // 4. Fetch paged lines chronologically with cost center and resolution links.
    const resolutionSubquery = hasResolutionsTable
      ? sql<number | null>`(select vsr.settlement_item_id from van_shortage_resolutions vsr
           where je.source_type in ('rep_shortage_waiver_reversal', 'rep_shortage_transfer_settlement')
             and vsr.id = je.source_id and vsr.tenant_id = ${tenantId} limit 1)`
      : sql<number | null>`NULL`;

    const rawRows: any[] = await applyPeriodFilters(
      this.anyDb
        .selectFrom('journal_entry_lines as l')
        .innerJoin('journal_entries as je', (join: any) =>
          join.onRef('je.id', '=', 'l.journal_entry_id').onRef('je.tenant_id', '=', 'l.tenant_id'),
        )
        .leftJoin('cost_centers as cc', (join: any) =>
          join.onRef('cc.id', '=', 'l.cost_center_id').onRef('cc.tenant_id', '=', 'l.tenant_id'),
        )
        .select([
          'l.id as line_id',
          'je.id as journal_entry_id',
          'je.entry_no',
          'je.entry_date',
          'je.posted_at',
          'je.description',
          'l.description as line_description',
          'je.source_type',
          'je.source_id',
          'je.created_by',
          'je.posted_by',
          'l.debit',
          'l.credit',
          'cc.name as cost_center_name',
          'je.reversed_by_entry_id',
          'je.reversal_of_entry_id',
          resolutionSubquery.as('resolution_settlement_item_id'),
        ]),
    )
      .orderBy('je.entry_date', 'asc')
      .orderBy('je.entry_no', 'asc')
      .orderBy('l.id', 'asc')
      .limit(pageSize)
      .offset(offset)
      .execute();

    // 5. Batch-resolve actor names & rep names cleanly via tenant-scoped Kysely queries.
    const actorIds = Array.from(
      new Set(
        rawRows
          .flatMap((r) => [Number(r.created_by || 0), Number(r.posted_by || 0)])
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    );
    const actorNames = new Map<number, string>();
    if (actorIds.length > 0) {
      try {
        const userRows: any[] = await this.anyDb
          .selectFrom('users')
          .select(['id', sql<string | null>`coalesce(to_jsonb(users)->>'display_name', users.username)`.as('label')])
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', actorIds)
          .execute();
        for (const u of userRows) {
          if (u.label) actorNames.set(Number(u.id), String(u.label));
        }
      } catch {
        // Minimal-schema tests may omit the users table.
      }
    }

    const jeIds = Array.from(new Set(rawRows.map((r) => Number(r.journal_entry_id)).filter((id) => id > 0)));
    const repByJeId = new Map<number, string>();
    if (jeIds.length > 0) {
      try {
        const lineReps: any[] = await this.anyDb
          .selectFrom('journal_entry_lines as rl')
          .innerJoin('delivery_representatives as dr', (join: any) =>
            join.onRef('dr.id', '=', 'rl.partner_id').onRef('dr.tenant_id', '=', 'rl.tenant_id'),
          )
          .select([
            'rl.journal_entry_id',
            sql<string | null>`coalesce(to_jsonb(dr)->>'full_name', dr.name)`.as('rep_name'),
          ])
          .where('rl.tenant_id', '=', tenantId)
          .where('rl.journal_entry_id', 'in', jeIds)
          .where('rl.partner_type', '=', 'rep')
          .execute();
        for (const row of lineReps) {
          if (row.rep_name && !repByJeId.has(Number(row.journal_entry_id))) {
            repByJeId.set(Number(row.journal_entry_id), String(row.rep_name));
          }
        }
      } catch {
        // Best-effort rep attribution.
      }

      const tripSourceIds = Array.from(
        new Set(
          rawRows
            .filter(
              (r) =>
                !repByJeId.has(Number(r.journal_entry_id)) &&
                ['van_trip_settlement', 'van_load_transfer', 'van_unload_transfer'].includes(
                  String(r.source_type || ''),
                ) &&
                Number(r.source_id || 0) > 0,
            )
            .map((r) => Number(r.source_id)),
        ),
      );
      if (tripSourceIds.length > 0) {
        try {
          const tripReps: any[] = await this.anyDb
            .selectFrom('van_sales_trips as vt')
            .innerJoin('delivery_representatives as dr', (join: any) =>
              join.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
            )
            .select(['vt.id', sql<string | null>`coalesce(to_jsonb(dr)->>'full_name', dr.name)`.as('rep_name')])
            .where('vt.tenant_id', '=', tenantId)
            .where('vt.id', 'in', tripSourceIds)
            .execute();
          const byTrip = new Map<number, string>(
            tripReps.filter((x) => x.rep_name).map((x) => [Number(x.id), String(x.rep_name)]),
          );
          for (const r of rawRows) {
            const name = byTrip.get(Number(r.source_id || 0));
            if (
              name &&
              ['van_trip_settlement', 'van_load_transfer', 'van_unload_transfer'].includes(String(r.source_type || ''))
            ) {
              repByJeId.set(Number(r.journal_entry_id), name);
            }
          }
        } catch {
          // Best-effort.
        }
      }

      const itemSourceIds = Array.from(
        new Set(
          rawRows
            .filter((r) => {
              if (repByJeId.has(Number(r.journal_entry_id))) return false;
              const st = String(r.source_type || '');
              return (
                ['rep_shortage_cash_collection', 'rep_shortage_waiver', 'rep_expense_reimbursement_payout'].includes(
                  st,
                ) ||
                (['rep_shortage_waiver_reversal', 'rep_shortage_transfer_settlement'].includes(st) &&
                  Number(r.resolution_settlement_item_id || 0) > 0)
              );
            })
            .map((r) =>
              ['rep_shortage_waiver_reversal', 'rep_shortage_transfer_settlement'].includes(String(r.source_type || ''))
                ? Number(r.resolution_settlement_item_id || 0)
                : Number(r.source_id || 0),
            )
            .filter((id) => id > 0),
        ),
      );
      if (itemSourceIds.length > 0) {
        try {
          const itemReps: any[] = await this.anyDb
            .selectFrom('van_rep_financial_settlements as vrs')
            .innerJoin('delivery_representatives as dr', (join: any) =>
              join.onRef('dr.id', '=', 'vrs.rep_id').onRef('dr.tenant_id', '=', 'vrs.tenant_id'),
            )
            .select(['vrs.id', sql<string | null>`coalesce(to_jsonb(dr)->>'full_name', dr.name)`.as('rep_name')])
            .where('vrs.tenant_id', '=', tenantId)
            .where('vrs.id', 'in', itemSourceIds)
            .execute();
          const byItem = new Map<number, string>(
            itemReps.filter((x) => x.rep_name).map((x) => [Number(x.id), String(x.rep_name)]),
          );
          for (const r of rawRows) {
            const st = String(r.source_type || '');
            const lookupId = ['rep_shortage_waiver_reversal', 'rep_shortage_transfer_settlement'].includes(st)
              ? Number(r.resolution_settlement_item_id || 0)
              : Number(r.source_id || 0);
            const name = byItem.get(lookupId);
            if (name && !repByJeId.has(Number(r.journal_entry_id))) {
              repByJeId.set(Number(r.journal_entry_id), name);
            }
          }
        } catch {
          // Best-effort.
        }
      }
    }

    const entries = buildAccountLedgerRows(
      rawRows.map((r) => ({
        lineId: Number(r.line_id),
        journalEntryId: Number(r.journal_entry_id),
        entryNo: String(r.entry_no || ''),
        entryDate: r.entry_date,
        postedAt: r.posted_at ?? null,
        description: String(r.description || ''),
        lineDescription: String(r.line_description || ''),
        sourceType: String(r.source_type || 'manual'),
        sourceId: r.source_id != null ? Number(r.source_id) : null,
        debit: Number(r.debit || 0),
        credit: Number(r.credit || 0),
        repName: repByJeId.get(Number(r.journal_entry_id)) ?? null,
        costCenterName: r.cost_center_name ?? null,
        createdByName: actorNames.get(Number(r.created_by || 0)) ?? null,
        postedByName: actorNames.get(Number(r.posted_by || 0)) ?? null,
        reversedByEntryId: r.reversed_by_entry_id != null ? Number(r.reversed_by_entry_id) : null,
        reversalOfEntryId: r.reversal_of_entry_id != null ? Number(r.reversal_of_entry_id) : null,
        resolutionSettlementItemId:
          r.resolution_settlement_item_id != null ? Number(r.resolution_settlement_item_id) : null,
      })),
      roundMoney(openingBalance + priorPageDelta, digits),
      normalBalance,
      digits,
    );

    return {
      account: {
        id: String(account.id),
        code: String(account.code),
        nameAr: String(account.name_ar || ''),
        nameEn: String(account.name_en || ''),
        accountType: String(account.account_type || ''),
        accountGroup: String(account.account_group || ''),
        normalBalance,
        isActive: Boolean(account.is_active),
      },
      period: {
        dateFrom: dateFromRaw ? dateFromRaw.slice(0, 10) : null,
        dateTo: dateToRaw ? dateToRaw.slice(0, 10) : null,
        timezone: timeZone,
      },
      summary: {
        openingBalance,
        periodDebit,
        periodCredit,
        closingBalance,
        totalItems,
        sourceBreakdown,
      },
      entries,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
      },
    };
  }
}
