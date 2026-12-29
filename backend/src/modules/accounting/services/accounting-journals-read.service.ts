import { tenantBaseCurrency } from '../accounting-currency';
import {
  getTenantTimezone,
  tenantDayEndInstant,
  tenantDayStartInstant,
} from '../../../common/utils/tenant-timezone.util';
import { type MoneyDigits, currencyMoneyDigits } from '../engines/money-minor-units.engine';
import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../database/database.types';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { JournalEntriesQueryDto } from '../dto/accounting.dto';
import { resolveBusinessDateKey, nextAccountingDay } from '../engines/accounting-date.engine';
import { accountingDateKey } from '../accounting-tax-lock';
import { resolveJournalSourceLink } from '../engines/account-ledger.engine';

/**
 * AccountingJournalsReadService — slice S1 of the accounting split.
 * Pure move of 4 methods from AccountingService (journals read: the
 * two reference asserts + the two journal reads). No behavior change:
 * the bodies are byte-identical; the facade keeps thin delegates with
 * the same names and signatures. Deps are kernel only (db + the three
 * bound kernel helpers); no cross-slice deps. The posting fallback
 * does not apply here (no posting in S1). Date handling travels
 * verbatim: listJournalEntries carries serverTime: new Date()
 * .toISOString() (list-response server time, no instant comparison,
 * no UTC-slice normalizer) + nextAccountingDay for the dateTo bound
 * + getTenantTimezone for the server timezone; assertNotInLockedPeriod
 * resolves the entry date through resolveBusinessDateKey (tenant day)
 * and compares lock dates through accountingDateKey.
 * assertJournalReferences is public here (private in the facade
 * delegate) — the facade, a different class, cannot call a private
 * slice method (tsc TS2341); the facade delegate stays private, so
 * the facade public surface is unchanged. Its only callers (the S2
 * writers) reach it through the facade delegate.
 * Driving specs: je-list-numeric-sort (listJournalEntries +
 * getJournalEntry). No spec repoint travels in this patch —
 * merge-owned (je-sort pin + p0a multi-file read).
 */

export interface AccountingJournalsReadDeps {
  db: Kysely<Database>;
  // Bound kernel helpers (same names as the facade members, so the
  // moved bodies are byte-identical). assertAccountingAccess +
  // tenantPredicate + toMoney stay in the facade forever.
  assertAccountingAccess: (auth: AuthContext) => void;
  tenantPredicate: (auth: AuthContext, alias?: string) => any;
  toMoney: (value: unknown, digits: MoneyDigits) => number;
}

@Injectable()
export class AccountingJournalsReadService {
  private readonly db: Kysely<Database>;
  private readonly assertAccountingAccess: (auth: AuthContext) => void;
  private readonly tenantPredicate: (auth: AuthContext, alias?: string) => any;
  private readonly toMoney: (value: unknown, digits: MoneyDigits) => number;

  constructor(deps: AccountingJournalsReadDeps) {
    this.db = deps.db;
    this.assertAccountingAccess = deps.assertAccountingAccess;
    this.tenantPredicate = deps.tenantPredicate;
    this.toMoney = deps.toMoney;
  }

  async assertJournalReferences(
    queryable: Kysely<Database>,
    tenantId: string,
    lines: Array<{
      costCenterId?: number | null;
      branchId?: number | null;
      locationId?: number | null;
      partnerType?: string;
      partnerId?: number | null;
    }>,
  ): Promise<void> {
    const ids = (values: Array<number | null | undefined>) =>
      Array.from(new Set(values.filter((value): value is number => Number.isSafeInteger(value) && Number(value) > 0)));
    const branches = ids(lines.map((line) => line.branchId));
    const locations = ids(lines.map((line) => line.locationId));
    const centers = ids(lines.map((line) => line.costCenterId));
    const customers = ids(lines.filter((line) => line.partnerType === 'customer').map((line) => line.partnerId));
    const suppliers = ids(lines.filter((line) => line.partnerType === 'supplier').map((line) => line.partnerId));
    if (
      branches.length &&
      (
        await queryable
          .selectFrom('branches')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', branches)
          .execute()
      ).length !== branches.length
    ) {
      throw new BadRequestException('فرع القيد لا ينتمي لهذه المنشأة.');
    }
    if (
      locations.length &&
      (
        await queryable
          .selectFrom('stock_locations')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', locations)
          .execute()
      ).length !== locations.length
    ) {
      throw new BadRequestException('موقع القيد لا ينتمي لهذه المنشأة.');
    }
    if (
      centers.length &&
      (
        await queryable
          .selectFrom('cost_centers')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', centers)
          .execute()
      ).length !== centers.length
    ) {
      throw new BadRequestException('مركز تكلفة القيد لا ينتمي لهذه المنشأة.');
    }
    if (
      customers.length &&
      (
        await queryable
          .selectFrom('customers')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', customers)
          .execute()
      ).length !== customers.length
    ) {
      throw new BadRequestException('عميل القيد لا ينتمي لهذه المنشأة.');
    }
    if (
      suppliers.length &&
      (
        await queryable
          .selectFrom('suppliers')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', suppliers)
          .execute()
      ).length !== suppliers.length
    ) {
      throw new BadRequestException('مورد القيد لا ينتمي لهذه المنشأة.');
    }
  }

  private async resolveUserNames(
    tenantId: string,
    rawIds: Array<number | string | null | undefined>,
  ): Promise<Map<number, string>> {
    const ids = Array.from(
      new Set(rawIds.map((v) => Number(v || 0)).filter((id) => Number.isSafeInteger(id) && id > 0)),
    );
    const out = new Map<number, string>();
    if (ids.length === 0) return out;
    try {
      const rows: any[] = await (this.db as any)
        .selectFrom('users')
        .select(['id', sql<string | null>`coalesce(to_jsonb(users)->>'display_name', users.username)`.as('label')])
        .where('tenant_id', '=', tenantId)
        .where('id', 'in', ids)
        .execute();
      for (const u of rows) {
        if (u.label) out.set(Number(u.id), String(u.label));
      }
    } catch {
      // Minimal-schema specs may omit the users table or display_name column.
    }
    return out;
  }

  private async resolveJournalTotalDebits(tenantId: string, journalIds: number[]): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    if (journalIds.length === 0) return out;
    try {
      const rows = await this.db
        .selectFrom('journal_entry_lines')
        .select(['journal_entry_id', sql<number>`coalesce(sum(debit), 0)`.as('total_debit')])
        .where('tenant_id', '=', tenantId)
        .where('journal_entry_id', 'in', journalIds)
        .groupBy('journal_entry_id')
        .execute();
      for (const r of rows) {
        out.set(Number(r.journal_entry_id), Number(r.total_debit || 0));
      }
    } catch {
      // Minimal-schema specs may omit journal_entry_lines.debit.
    }
    return out;
  }

  async listJournalEntries(filters: JournalEntriesQueryDto, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertAccountingAccess(auth);
    const { tenantId } = requireTenantScope(auth);
    // P8 (RC-7): the JE page's date default comes from the server clock —
    // the list response carries it, the HR attendance list precedent.
    const tenantTimezone = await getTenantTimezone(this.db, auth.tenantId);
    const page = Math.max(1, Number(filters.page || 1));
    const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize || 20)));
    const offset = (page - 1) * pageSize;

    // Bare YYYY-MM-DD bounds are tenant calendar days; full datetimes keep their handling.
    const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
    const dateFrom = !filters.dateFrom
      ? null
      : isDay(filters.dateFrom)
        ? tenantDayStartInstant(filters.dateFrom, tenantTimezone)
        : new Date(filters.dateFrom);
    const dateToExclusive = !filters.dateTo
      ? null
      : isDay(filters.dateTo)
        ? new Date(tenantDayEndInstant(filters.dateTo, tenantTimezone).getTime() + 1)
        : nextAccountingDay(new Date(filters.dateTo));

    let countQuery = this.db.selectFrom('journal_entries as je').where(this.tenantPredicate(auth, 'je'));
    const resTableCheck = await sql<{ exists: boolean }>`
      SELECT to_regclass('van_shortage_resolutions') IS NOT NULL AS exists
    `.execute(this.db);
    const hasResolutionsTable = resTableCheck.rows[0]?.exists === true;
    const resolutionSubquery = hasResolutionsTable
      ? sql<number | null>`(select vsr.settlement_item_id from van_shortage_resolutions vsr
           where je.source_type in ('rep_shortage_waiver_reversal', 'rep_shortage_transfer_settlement')
             and vsr.id = je.source_id and vsr.tenant_id = ${tenantId} limit 1)`
      : sql<number | null>`NULL`;

    let rowsQuery = this.db
      .selectFrom('journal_entries as je')
      .select([
        'je.id',
        'je.entry_no',
        'je.entry_date',
        'je.description',
        'je.source_type',
        'je.source_id',
        'je.status',
        'je.branch_id',
        'je.location_id',
        'je.created_by',
        'je.posted_by',
        'je.posted_at',
        'je.cancelled_at',
        'je.created_at',
        sql<number | null>`NULLIF(to_jsonb(je)->>'reversed_by_entry_id', '')::bigint`.as('reversed_by_entry_id'),
        sql<number | null>`NULLIF(to_jsonb(je)->>'reversal_of_entry_id', '')::bigint`.as('reversal_of_entry_id'),
        resolutionSubquery.as('resolution_settlement_item_id'),
        // Round 10 A13 rep attribution: the rep behind a van/delivery
        // entry, resolved from the line partner where one is stamped
        // and otherwise from the source document that carries the rep
        // (field collection -> customer_payments, trip/load/unload ->
        // van_sales_trips, field return, damaged swap, shortage item,
        // delivery settlement -> the sale). Cost centre likewise from
        // the lines. Subqueries, not joins, so list rows never fan out.
        sql<string | null>`coalesce(
          (select coalesce(dr.full_name, dr.name) from journal_entry_lines l
             join delivery_representatives dr on dr.id = l.partner_id and dr.tenant_id = l.tenant_id
            where l.journal_entry_id = je.id and l.tenant_id = je.tenant_id and l.tenant_id = ${tenantId} and l.partner_type = 'rep' limit 1),
          (select coalesce(dr.full_name, dr.name) from customer_payments cp
             join delivery_representatives dr on dr.id = cp.rep_id and dr.tenant_id = cp.tenant_id
            where je.source_type in ('van_field_collection', 'van_field_collection_reversal') and cp.id = je.source_id and cp.tenant_id = je.tenant_id and cp.tenant_id = ${tenantId} limit 1),
          (select coalesce(dr.full_name, dr.name) from van_sales_trips vt
             join delivery_representatives dr on dr.id = vt.rep_id and dr.tenant_id = vt.tenant_id
            where je.source_type in ('van_trip_settlement', 'van_load_transfer', 'van_unload_transfer')
              and vt.id = je.source_id and vt.tenant_id = je.tenant_id and vt.tenant_id = ${tenantId} limit 1),
          (select coalesce(dr.full_name, dr.name) from van_field_returns vfr
             join delivery_representatives dr on dr.id = vfr.rep_id and dr.tenant_id = vfr.tenant_id
            where je.source_type = 'van_field_return' and vfr.id = je.source_id and vfr.tenant_id = je.tenant_id and vfr.tenant_id = ${tenantId} limit 1),
          (select coalesce(dr.full_name, dr.name) from van_damaged_swaps vds
             join delivery_representatives dr on dr.id = vds.rep_id and dr.tenant_id = vds.tenant_id
            where je.source_type = 'van_damaged_swap' and vds.id = je.source_id and vds.tenant_id = je.tenant_id and vds.tenant_id = ${tenantId} limit 1),
          (select coalesce(dr.full_name, dr.name) from van_rep_financial_settlements vrs
             join delivery_representatives dr on dr.id = vrs.rep_id and dr.tenant_id = vrs.tenant_id
            where je.source_type in ('rep_shortage_cash_collection', 'rep_shortage_waiver', 'rep_expense_reimbursement_payout')
              and vrs.id = je.source_id and vrs.tenant_id = je.tenant_id and vrs.tenant_id = ${tenantId} limit 1),
          (select coalesce(dr.full_name, dr.name) from sales s
             join delivery_representatives dr on dr.id = s.delivery_rep_id and dr.tenant_id = s.tenant_id
            where je.source_type in ('delivery_rep_settlement', 'delivery_rep_prepaid_variance') and s.id = je.source_id and s.tenant_id = je.tenant_id and s.tenant_id = ${tenantId} limit 1)
        )`.as('rep_name'),
        sql<string | null>`(select cc.name from journal_entry_lines l
             join cost_centers cc on cc.id = l.cost_center_id and cc.tenant_id = l.tenant_id
            where l.journal_entry_id = je.id and l.tenant_id = je.tenant_id and l.tenant_id = ${tenantId} and l.cost_center_id is not null limit 1)`.as(
          'cost_center_name',
        ),
      ] as any)
      .where(this.tenantPredicate(auth, 'je'));

    const applyFilter = (predicate: any) => {
      countQuery = countQuery.where(predicate);
      rowsQuery = rowsQuery.where(predicate);
    };

    if (dateFrom) {
      countQuery = countQuery.where('je.entry_date', '>=', dateFrom);
      rowsQuery = rowsQuery.where('je.entry_date', '>=', dateFrom);
    }
    if (dateToExclusive) {
      countQuery = countQuery.where('je.entry_date', '<', dateToExclusive);
      rowsQuery = rowsQuery.where('je.entry_date', '<', dateToExclusive);
    }
    if (filters.status) {
      countQuery = countQuery.where('je.status', '=', filters.status);
      rowsQuery = rowsQuery.where('je.status', '=', filters.status);
    }
    if (filters.sourceType) {
      countQuery = countQuery.where('je.source_type', '=', filters.sourceType.trim());
      rowsQuery = rowsQuery.where('je.source_type', '=', filters.sourceType.trim());
    }
    if (filters.createdBy && Number(filters.createdBy) > 0) {
      const uid = Number(filters.createdBy);
      applyFilter(sql<boolean>`(je.created_by = ${uid} OR je.posted_by = ${uid})`);
    }
    if (filters.accountId && Number(filters.accountId) > 0) {
      const accId = Number(filters.accountId);
      applyFilter(
        sql<boolean>`EXISTS (
          SELECT 1 FROM journal_entry_lines l
          WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId} AND l.account_id = ${accId}
        )`,
      );
    }
    if (filters.customerId && Number(filters.customerId) > 0) {
      const custId = Number(filters.customerId);
      applyFilter(
        sql<boolean>`EXISTS (
          SELECT 1 FROM journal_entry_lines l
          WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId}
            AND l.partner_type = 'customer' AND l.partner_id = ${custId}
        )`,
      );
    }
    if (filters.amountMin !== undefined && Number.isFinite(Number(filters.amountMin))) {
      const minVal = Number(filters.amountMin);
      applyFilter(
        sql<boolean>`EXISTS (
          SELECT 1 FROM journal_entry_lines l
          WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId}
            AND GREATEST(COALESCE(l.debit, 0), COALESCE(l.credit, 0)) >= ${minVal}
        )`,
      );
    }
    if (filters.amountMax !== undefined && Number.isFinite(Number(filters.amountMax))) {
      const maxVal = Number(filters.amountMax);
      applyFilter(
        sql<boolean>`EXISTS (
          SELECT 1 FROM journal_entry_lines l
          WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId}
            AND GREATEST(COALESCE(l.debit, 0), COALESCE(l.credit, 0)) <= ${maxVal}
            AND GREATEST(COALESCE(l.debit, 0), COALESCE(l.credit, 0)) > 0
        )`,
      );
    }
    if (filters.tripId && Number(filters.tripId) > 0) {
      const tid = Number(filters.tripId);
      applyFilter(
        sql<boolean>`(
          (je.source_type IN ('van_trip_settlement', 'van_load_transfer', 'van_unload_transfer') AND je.source_id = ${tid})
          OR (je.source_type IN ('rep_shortage_waiver', 'rep_shortage_cash_collection', 'rep_expense_reimbursement_payout')
              AND EXISTS (SELECT 1 FROM van_rep_financial_settlements vrs WHERE vrs.id = je.source_id AND vrs.tenant_id = ${tenantId} AND vrs.trip_id = ${tid}))
          OR (je.source_type IN ('van_field_collection', 'van_field_collection_reversal')
              AND EXISTS (SELECT 1 FROM customer_payments cp WHERE cp.id = je.source_id AND cp.tenant_id = ${tenantId} AND cp.van_trip_id = ${tid}))
          OR (je.source_type IN ('sale', 'sale_edit', 'sale_reversal')
              AND EXISTS (SELECT 1 FROM sales s WHERE s.id = je.source_id AND s.tenant_id = ${tenantId} AND s.van_trip_id = ${tid}))
        )`,
      );
    }
    if (filters.repId && Number(filters.repId) > 0) {
      const rid = Number(filters.repId);
      applyFilter(
        sql<boolean>`(
          EXISTS (SELECT 1 FROM journal_entry_lines l WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId} AND l.partner_type = 'rep' AND l.partner_id = ${rid})
          OR (je.source_type IN ('van_trip_settlement', 'van_load_transfer', 'van_unload_transfer')
              AND EXISTS (SELECT 1 FROM van_sales_trips vt WHERE vt.id = je.source_id AND vt.tenant_id = ${tenantId} AND vt.rep_id = ${rid}))
          OR (je.source_type IN ('rep_shortage_waiver', 'rep_shortage_cash_collection', 'rep_expense_reimbursement_payout')
              AND EXISTS (SELECT 1 FROM van_rep_financial_settlements vrs WHERE vrs.id = je.source_id AND vrs.tenant_id = ${tenantId} AND vrs.rep_id = ${rid}))
          OR (je.source_type IN ('van_field_collection', 'van_field_collection_reversal')
              AND EXISTS (SELECT 1 FROM customer_payments cp WHERE cp.id = je.source_id AND cp.tenant_id = ${tenantId} AND cp.rep_id = ${rid}))
          OR (je.source_type IN ('delivery_rep_settlement', 'delivery_rep_prepaid_variance')
              AND EXISTS (SELECT 1 FROM sales s WHERE s.id = je.source_id AND s.tenant_id = ${tenantId} AND s.delivery_rep_id = ${rid}))
        )`,
      );
    }
    if (filters.reversalState && filters.reversalState !== 'all') {
      if (filters.reversalState === 'reversed') {
        applyFilter(sql<boolean>`je.reversed_by_entry_id IS NOT NULL`);
      } else if (filters.reversalState === 'reversal') {
        applyFilter(sql<boolean>`je.reversal_of_entry_id IS NOT NULL`);
      } else if (filters.reversalState === 'active') {
        applyFilter(sql<boolean>`je.reversed_by_entry_id IS NULL AND je.reversal_of_entry_id IS NULL`);
      }
    }
    const qRaw = typeof filters.q === 'string' ? filters.q.trim() : '';
    if (qRaw) {
      const pattern = `%${qRaw}%`;
      const normalizedNum = qRaw.replace(/,/g, '');
      const isNumeric = /^\d+(?:\.\d{1,3})?$/.test(normalizedNum);
      if (isNumeric) {
        const numVal = Number(normalizedNum);
        applyFilter(
          sql<boolean>`(
            je.entry_no ILIKE ${pattern}
            OR COALESCE(je.description, '') ILIKE ${pattern}
            OR EXISTS (
              SELECT 1 FROM journal_entry_lines l
              LEFT JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
              WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId}
                AND (
                  ABS(COALESCE(l.debit, 0) - ${numVal}) < 0.005
                  OR ABS(COALESCE(l.credit, 0) - ${numVal}) < 0.005
                  OR a.code = ${normalizedNum}
                )
            )
            OR ABS(COALESCE((SELECT SUM(l2.debit) FROM journal_entry_lines l2 WHERE l2.journal_entry_id = je.id AND l2.tenant_id = ${tenantId}), 0) - ${numVal}) < 0.005
          )`,
        );
      } else {
        applyFilter(
          sql<boolean>`(
            je.entry_no ILIKE ${pattern}
            OR COALESCE(je.description, '') ILIKE ${pattern}
            OR EXISTS (
              SELECT 1 FROM journal_entry_lines l
              LEFT JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
              WHERE l.journal_entry_id = je.id AND l.tenant_id = ${tenantId}
                AND (COALESCE(l.description, '') ILIKE ${pattern} OR a.code ILIKE ${pattern} OR a.name_ar ILIKE ${pattern})
            )
          )`,
        );
      }
    }

    // List order is document order (entry_no), never the row identity or
    // the entry date. JE-00015026 is dated 2026-11-08 while JE-00015009
    // is dated 2026-11-09, so a date order puts the newer document after
    // the older one; and the identity is burned by failed inserts while
    // the visible number comes from the gapless allocator (MAX(entry_no)
    // + 1) — id order is not document order either. entry_no is
    // fixed-width (JE- + 8 zero-padded digits), so its lexicographic
    // order is its numeric order; je.id desc is only the tiebreak.
    const cursor = typeof filters.cursor === 'string' ? filters.cursor.trim() : '';
    const lastSeenId = Math.max(0, Number(filters.lastSeenId || 0));
    if (cursor) {
      rowsQuery = rowsQuery.where('je.entry_no', '<', cursor);
    } else if (lastSeenId > 0) {
      // Legacy id cursor (no caller sends it; the page uses page/pageSize).
      // Kept so an old caller still pages the same rows, now in document order.
      rowsQuery = rowsQuery.where('je.id', '<', lastSeenId);
    }

    const totalRow = await countQuery.select((eb) => eb.fn.countAll<number>().as('count')).executeTakeFirst();
    const totalItems = Number(totalRow?.count || 0);
    const rows: any[] = await rowsQuery
      .orderBy('je.entry_no', 'desc')
      .orderBy('je.id', 'desc')
      .limit(pageSize)
      .offset(cursor || lastSeenId > 0 ? 0 : offset)
      .execute();

    const nextCursor = rows.length === pageSize ? rows[rows.length - 1].entry_no : null;
    const [actorNames, totalDebits] = await Promise.all([
      this.resolveUserNames(
        tenantId,
        rows.flatMap((r) => [r.created_by, r.posted_by]),
      ),
      this.resolveJournalTotalDebits(
        tenantId,
        rows.map((r) => Number(r.id)).filter((id) => id > 0),
      ),
    ]);

    return {
      entries: rows.map((row) => ({
        id: String(row.id),
        entryNo: row.entry_no,
        entryDate: row.entry_date,
        description: row.description || '',
        sourceType: row.source_type || 'manual',
        sourceId: row.source_id ? String(row.source_id) : '',
        sourceLink: resolveJournalSourceLink(row.source_type, row.source_id, {
          resolutionSettlementItemId: row.resolution_settlement_item_id
            ? Number(row.resolution_settlement_item_id)
            : null,
        }),
        status: row.status,
        totalDebit: totalDebits.get(Number(row.id)) ?? 0,
        reversedByEntryId: row.reversed_by_entry_id ? String(row.reversed_by_entry_id) : null,
        reversalOfEntryId: row.reversal_of_entry_id ? String(row.reversal_of_entry_id) : null,
        branchId: row.branch_id ? String(row.branch_id) : '',
        locationId: row.location_id ? String(row.location_id) : '',
        createdBy: row.created_by ? String(row.created_by) : '',
        createdByName: actorNames.get(Number(row.created_by || 0)) || '',
        repName: (row as any).rep_name || '',
        costCenterName: (row as any).cost_center_name || '',
        postedBy: row.posted_by ? String(row.posted_by) : '',
        postedByName: actorNames.get(Number(row.posted_by || 0)) || '',
        postedAt: row.posted_at,
        cancelledAt: row.cancelled_at,
      })),
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages: Math.max(1, Math.ceil(totalItems / pageSize)),
        nextCursor,
      },
      // P8 (RC-7): the JE page's date default comes from the server clock.
      serverTime: new Date().toISOString(),
      serverTimezone: tenantTimezone,
    };
  }

  async getJournalEntry(id: number, auth: AuthContext): Promise<Record<string, unknown>> {
    this.assertAccountingAccess(auth);
    const { tenantId } = requireTenantScope(auth);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));
    const entry: any = await this.db
      .selectFrom('journal_entries as je')
      .selectAll()
      .where('je.id', '=', id)
      .where(this.tenantPredicate(auth, 'je'))
      .executeTakeFirst();
    if (!entry) throw new NotFoundException('Journal entry not found');
    const entryActors = await this.resolveUserNames(tenantId, [entry.created_by, entry.posted_by, entry.cancelled_by]);

    let resolutionSettlementItemId: number | null = null;
    if (
      (entry.source_type === 'rep_shortage_waiver_reversal' ||
        entry.source_type === 'rep_shortage_transfer_settlement') &&
      Number(entry.source_id || 0) > 0
    ) {
      const resCheck = await sql<{ exists: boolean }>`
        SELECT to_regclass('van_shortage_resolutions') IS NOT NULL AS exists
      `.execute(this.db);
      if (resCheck.rows[0]?.exists === true) {
        const resRow = await (this.db as any)
          .selectFrom('van_shortage_resolutions')
          .select(['settlement_item_id'])
          .where('id', '=', Number(entry.source_id))
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        if (resRow?.settlement_item_id) resolutionSettlementItemId = Number(resRow.settlement_item_id);
      }
    }

    const lines = await (this.db as any)
      .selectFrom('journal_entry_lines as l')
      .innerJoin('accounting_accounts as a', (j: any) =>
        j.onRef('a.id', '=', 'l.account_id').onRef('a.tenant_id', '=', 'l.tenant_id'),
      )
      .leftJoin('cost_centers as cc', (j: any) =>
        j.onRef('cc.id', '=', 'l.cost_center_id').onRef('cc.tenant_id', '=', 'l.tenant_id'),
      )
      .select([
        'l.id',
        'l.journal_entry_id',
        'l.account_id',
        'l.cost_center_id',
        'cc.code as cost_center_code',
        'cc.name as cost_center_name',
        'l.description',
        'l.debit',
        'l.credit',
        'l.partner_type',
        'l.partner_id',
        'l.branch_id',
        'l.location_id',
        'l.is_reconciled',
        'a.code as account_code',
        'a.name_ar as account_name_ar',
        'a.name_en as account_name_en',
      ])
      .where('l.journal_entry_id', '=', id)
      .where('l.tenant_id', '=', tenantId)
      .orderBy('l.id', 'asc')
      .execute();

    const totalDebit = this.toMoney(
      lines.reduce((sum: number, line: any) => sum + Number(line.debit || 0), 0),
      digits,
    );
    const totalCredit = this.toMoney(
      lines.reduce((sum: number, line: any) => sum + Number(line.credit || 0), 0),
      digits,
    );

    return {
      entry: {
        id: String(entry.id),
        entryNo: entry.entry_no,
        entryDate: entry.entry_date,
        description: entry.description || '',
        sourceType: entry.source_type || 'manual',
        sourceId: entry.source_id ? String(entry.source_id) : '',
        sourceLink: resolveJournalSourceLink(entry.source_type, entry.source_id, {
          resolutionSettlementItemId,
        }),
        status: entry.status,
        canReverse:
          entry.status === 'posted' &&
          entry.source_type === 'manual' &&
          !entry.reversal_of_entry_id &&
          !entry.reversed_by_entry_id &&
          !lines.some((line: { is_reconciled: boolean }) => line.is_reconciled),
        reversedByEntryId: entry.reversed_by_entry_id ? String(entry.reversed_by_entry_id) : null,
        reversalOfEntryId: entry.reversal_of_entry_id ? String(entry.reversal_of_entry_id) : null,
        branchId: entry.branch_id ? String(entry.branch_id) : '',
        locationId: entry.location_id ? String(entry.location_id) : '',
        createdBy: entry.created_by ? String(entry.created_by) : '',
        createdByName: entryActors.get(Number(entry.created_by || 0)) || '',
        postedBy: entry.posted_by ? String(entry.posted_by) : '',
        postedByName: entryActors.get(Number(entry.posted_by || 0)) || '',
        postedAt: entry.posted_at,
        cancelledBy: entry.cancelled_by ? String(entry.cancelled_by) : '',
        cancelledByName: entry.cancelled_by_name || '',
        cancelledAt: entry.cancelled_at,
        cancelReason: entry.cancel_reason || '',
        lines: lines.map((line: any) => ({
          id: String(line.id),
          accountId: String(line.account_id),
          accountCode: line.account_code,
          accountNameAr: line.account_name_ar,
          accountNameEn: line.account_name_en || '',
          costCenterId: line.cost_center_id ? Number(line.cost_center_id) : null,
          costCenterCode: line.cost_center_code || null,
          costCenterName: line.cost_center_name || null,
          description: line.description || '',
          debit: this.toMoney(line.debit, digits),
          credit: this.toMoney(line.credit, digits),
          partnerType: line.partner_type,
          partnerId: line.partner_id ? String(line.partner_id) : '',
          branchId: line.branch_id ? String(line.branch_id) : '',
          locationId: line.location_id ? String(line.location_id) : '',
        })),
        totals: {
          debit: totalDebit,
          credit: totalCredit,
          balanced: Math.abs(totalDebit - totalCredit) <= 0.0001,
        },
      },
    };
  }

  async assertNotInLockedPeriod(
    tenantId: string,
    entryDate: Date | string,
    options?: {
      auth?: AuthContext;
      isTaxOperation?: boolean;
      queryable?: Kysely<Database>;
    },
  ): Promise<void> {
    const queryable = options?.queryable || this.db;
    const settings = await queryable
      .selectFrom('accounting_settings')
      .select(['lock_date_all', 'lock_date_non_adviser', 'lock_date_tax'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', 1)
      .executeTakeFirst();

    const dateStr = await resolveBusinessDateKey(queryable, tenantId, entryDate);

    if (settings) {
      // 1. Hard lock (All users)
      if (settings.lock_date_all) {
        const lockAllStr = accountingDateKey(settings.lock_date_all);
        if (dateStr <= lockAllStr) {
          throw new BadRequestException(
            `الفترة المحاسبية مقفلة نهائياً حتى تاريخ ${lockAllStr}. لا يمكن إضافة أو تعديل قيود في فترة مغلقة.`,
          );
        }
      }

      // 2. Operational lock (Non-advisers)
      if (settings.lock_date_non_adviser) {
        const lockNonAdvStr = accountingDateKey(settings.lock_date_non_adviser);
        const isAdviser = options?.auth?.role === 'admin' || options?.auth?.role === 'super_admin';
        if (!isAdviser && dateStr <= lockNonAdvStr) {
          throw new BadRequestException(
            `الفترة المحاسبية مقفلة للعمليات التشغيلية حتى تاريخ ${lockNonAdvStr}. يرجى مراجعة الإدارة المالية.`,
          );
        }
      }

      // 3. Tax lock
      if (options?.isTaxOperation && settings.lock_date_tax) {
        const lockTaxStr = accountingDateKey(settings.lock_date_tax);
        if (dateStr <= lockTaxStr) {
          throw new BadRequestException(
            `الفترة الضريبية مقفلة حتى تاريخ ${lockTaxStr}. لا يمكن إجراء عمليات تؤثر على ضريبة هذه الفترة المغلقة.`,
          );
        }
      }
    }

    // 4. Monthly fiscal period lock (البند O6)
    const closedPeriod = await queryable
      .selectFrom('accounting_fiscal_periods')
      .select(['name', 'period_number'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'closed')
      .where('start_date', '<=', dateStr)
      .where('end_date', '>=', dateStr)
      .executeTakeFirst();

    if (closedPeriod) {
      throw new BadRequestException(
        `الفترة المحاسبية الشهرية [${closedPeriod.name}] مقفلة. لا يمكن إضافة أو تعديل قيود في فترة مغلقة.`,
      );
    }
  }
}
