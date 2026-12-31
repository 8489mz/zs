import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { scopeReportQuery } from '../../../common/utils/report-branch-scope.util';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { expectedTripCash, splitPaymentLegs } from './van-reports.engine';
import {
  isUnlinkedExcluded,
  matchesFilters,
  resolveVanReportContext,
  type VanReportQuery,
} from './van-reports-context.helper';
import { fetchCollections, fetchVanSales } from './van-reports-query.helper';
import { fetchPeriodTrips, fetchReturnsTabRows, fetchSettledShortageOverage } from './van-reports-query2.helper';
import { fetchClassifiedVisits } from './van-reports-visits.helper';
import { fetchCustody, type CustodyRow } from './van-reports-custody.helper';
import { fetchSoldByItem } from './van-reports-items.helper';
import { VanReportsOverviewService } from './van-reports-overview.service';

/**
 * Van distribution reports V1 — detail tabs (sales, collections,
 * returns, visits, trips + custody) and the export payload. The
 * frontend builds the Excel file from {summary, tab, tabName, range};
 * export rows are the full filtered tab, unpaginated.
 */

export const VAN_REPORT_TABS = ['sales', 'items', 'collections', 'returns', 'visits', 'trips'] as const;
export type VanReportTab = (typeof VAN_REPORT_TABS)[number];

export const VAN_REPORT_TAB_NAMES: Record<VanReportTab, string> = {
  sales: 'المبيعات',
  items: 'المبيع بالصنف',
  collections: 'تحصيل الآجل',
  returns: 'المرتجعات',
  visits: 'الزيارات',
  trips: 'الرحلات والتسوية',
};

function parseTab(value: string | undefined): VanReportTab {
  const tab = String(value || '').trim() as VanReportTab;
  if (!(VAN_REPORT_TABS as readonly string[]).includes(tab)) {
    throw new AppError('تبويب التقرير غير معروف', 'INVALID_TAB', 400);
  }
  return tab;
}

function paginate<T>(rows: T[], query: VanReportQuery) {
  const page = Math.max(1, Math.floor(Number(query.page || 1)) || 1);
  const pageSize = Math.min(200, Math.max(1, Math.floor(Number(query.pageSize || 50)) || 50));
  const totalItems = rows.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(page, totalPages);
  return {
    rows: rows.slice((safePage - 1) * pageSize, safePage * pageSize),
    pagination: { page: safePage, pageSize, totalItems, totalPages },
  };
}

const matchesSearch = (search: string | undefined, fields: Array<string | null | undefined>) => {
  const needle = String(search || '')
    .trim()
    .toLowerCase();
  if (!needle) return true;
  return fields.some((field) =>
    String(field || '')
      .toLowerCase()
      .includes(needle),
  );
};

@Injectable()
export class VanReportsTabsService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly overviewService: VanReportsOverviewService,
  ) {}

  async getTab(auth: AuthContext, tabParam: string, query: VanReportQuery) {
    const tab = parseTab(tabParam);
    const { rows, custody, unlinkedCount } = await this.buildTabRows(auth, tab, query);
    const page = paginate(rows, query);
    return {
      tab,
      rows: page.rows,
      pagination: page.pagination,
      unlinkedCount,
      ...(tab === 'trips' ? { custody } : {}),
    };
  }

  async getExport(auth: AuthContext, query: VanReportQuery) {
    const tab = parseTab(query.tab || 'sales');
    const [summary, built] = await Promise.all([
      this.overviewService.getOverview(auth, query),
      this.buildTabRows(auth, tab, query),
    ]);
    return {
      summary,
      // Tab filters travel with the export so the summary sheet and
      // the tab sheet describe the same filtered cohort; rows capped.
      tabFilters: {
        search: query.search || null,
        status: query.status || null,
        route: query.route || null,
        paymentType: query.paymentType || null,
        paymentChannel: query.paymentChannel || null,
        refundMethod: query.refundMethod || null,
        result: query.result || null,
        reason: query.reason || null,
      },
      truncated: built.rows.length > 5000,
      tab: { name: tab, rows: built.rows.slice(0, 5000), ...(tab === 'trips' ? { custody: built.custody } : {}) },
      tabName: VAN_REPORT_TAB_NAMES[tab],
      range: summary.range,
    };
  }

  private async buildTabRows(
    auth: AuthContext,
    tab: VanReportTab,
    query: VanReportQuery,
  ): Promise<{ rows: Array<Record<string, unknown>>; custody: CustodyRow[]; unlinkedCount: number }> {
    const { tenantId } = requireTenantScope(auth);
    const scopedQuery = await scopeReportQuery(this.db, auth, query);
    const ctx = await resolveVanReportContext(this.db, tenantId, scopedQuery);
    const route = String(query.route || '').trim();

    if (tab === 'sales') {
      const allSales = await fetchVanSales(this.db, ctx);
      const sales = allSales.filter((row) => matchesFilters(row, ctx.filters));
      const rows = sales
        .filter((row) => !route || row.route === route)
        .filter((row) => !query.paymentType || row.paymentType === query.paymentType)
        .filter((row) => matchesSearch(query.search, [row.invoiceNumber, row.customerName, row.repName]))
        .map((row) => {
          const legs = splitPaymentLegs(row.paymentType, row.total, row.splitCreditLeg, ctx.digits);
          return {
            id: row.id,
            invoiceNumber: row.invoiceNumber,
            createdAt: row.createdAt,
            customerName: row.customerName,
            repName: row.repName,
            paymentType: row.paymentType,
            total: row.total,
            cashLeg: legs.cashLeg,
            creditLeg: legs.creditLeg,
            electronicLeg: legs.electronicLeg,
            unverifiedSplit: legs.unverifiedSplit,
            route: row.route,
            tripId: row.tripId,
          };
        });
      return {
        rows,
        custody: [],
        unlinkedCount: allSales.filter((row) => isUnlinkedExcluded(row, ctx.filters)).length,
      };
    }

    if (tab === 'collections') {
      const allCollections = await fetchCollections(this.db, ctx);
      const collections = allCollections.filter((row) => matchesFilters(row, ctx.filters));
      const rows = collections
        .filter((row) => !query.paymentChannel || row.paymentChannel === query.paymentChannel)
        .filter((row) => matchesSearch(query.search, [row.customerName, row.repName]))
        .map((row) => ({
          id: row.id,
          createdAt: row.createdAt,
          customerName: row.customerName,
          repName: row.repName,
          paymentChannel: row.paymentChannel,
          amount: row.amount,
          tripId: row.tripId,
        }));
      return {
        rows,
        custody: [],
        unlinkedCount: allCollections.filter((row) => isUnlinkedExcluded(row, ctx.filters)).length,
      };
    }

    if (tab === 'returns') {
      const allReturns = await fetchReturnsTabRows(this.db, ctx);
      const returns = allReturns.filter((row) => matchesFilters(row, ctx.filters));
      const rows = returns
        .filter((row) => !query.status || row.status === query.status)
        .filter((row) => !query.refundMethod || row.refundMethod === query.refundMethod)
        .filter((row) => !query.reason || row.reason === query.reason)
        .filter((row) => matchesSearch(query.search, [row.customerName, row.repName, row.reason]))
        .map((row) => ({
          id: row.id,
          createdAt: row.createdAt,
          approvedAt: row.approvedAt,
          customerName: row.customerName,
          repName: row.repName,
          status: row.status,
          isPending: row.status === 'pending_approval',
          cohort: row.status === 'pending_approval' ? 'pending_created' : 'approved_coalesce',
          refundMethod: row.refundMethod,
          reason: row.reason,
          totalAmount: row.totalAmount,
          source: row.source,
          tripId: row.tripId,
        }));
      return {
        rows,
        custody: [],
        unlinkedCount: allReturns.filter((row) => isUnlinkedExcluded(row, ctx.filters)).length,
      };
    }

    if (tab === 'visits') {
      const [sales, collections] = await Promise.all([fetchVanSales(this.db, ctx), fetchCollections(this.db, ctx)]);
      const visits = await fetchClassifiedVisits(
        this.db,
        ctx,
        sales.filter((row) => matchesFilters(row, ctx.filters)),
        collections.filter((row) => matchesFilters(row, ctx.filters)),
      );
      const rows = visits
        .filter((row) => !route || row.route === route)
        .filter((row) => !query.result || row.result === query.result)
        .filter((row) => !query.reason || row.reason === query.reason)
        .filter((row) => matchesSearch(query.search, [row.customerName, row.repName]))
        .map((row) => ({
          repId: row.repId,
          repName: row.repName,
          customerId: row.customerId,
          customerName: row.customerName,
          day: row.day,
          result: row.result,
          reason: row.reason,
          route: row.route,
          saleId: row.saleId,
          paymentId: row.paymentId,
        }));
      return { rows, custody: [], unlinkedCount: 0 };
    }

    if (tab === 'items') {
      const trips = await fetchPeriodTrips(this.db, ctx);
      const items = await fetchSoldByItem(this.db, ctx, trips);
      const rows = items
        .filter((row) => matchesSearch(query.search, [row.productName, row.repName, row.vehicleName]))
        .map((row) => ({ ...row }));
      return { rows, custody: [], unlinkedCount: 0 };
    }

    // trips + custody
    const [trips, settlements] = await Promise.all([
      fetchPeriodTrips(this.db, ctx),
      fetchSettledShortageOverage(this.db, ctx),
    ]);
    const shortageByTrip = new Map<number, number>();
    const overageByTrip = new Map<number, number>();
    for (const row of settlements) {
      const target = row.entryType === 'cash_shortage' ? shortageByTrip : overageByTrip;
      target.set(row.tripId, (target.get(row.tripId) ?? 0) + row.amount);
    }
    const rows = trips
      .filter((row) => matchesFilters(row, ctx.filters))
      .filter((row) => !query.status || row.status === query.status || row.settlementStatus === query.status)
      .filter((row) => matchesSearch(query.search, [row.repName, row.vehicleName, row.warehouseName]))
      .map((row) => {
        const expected = expectedTripCash(row.cashCollected, row.expenses, ctx.digits);
        return {
          id: row.id,
          repName: row.repName,
          businessDay: row.businessDay,
          status: row.status,
          settlementStatus: row.settlementStatus,
          cashCollected: row.cashCollected,
          expenses: row.expenses,
          expectedCashToHandOver: expected.expectedCashToHandOver,
          expenseReimbursementDue: expected.expenseReimbursementDue,
          shortage: shortageByTrip.get(row.id) ?? 0,
          overage: overageByTrip.get(row.id) ?? 0,
          vehicleName: row.vehicleName,
          warehouseName: row.warehouseName,
        };
      });
    const custody = await fetchCustody(this.db, ctx, trips);
    return { rows, custody, unlinkedCount: 0 };
  }
}
