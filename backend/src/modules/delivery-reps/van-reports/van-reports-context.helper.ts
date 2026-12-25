import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { reportBranchRowVisible } from '../../../common/utils/report-branch-scope.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import type { MoneyDigits } from './van-reports-money.helper';
import { resolveVanBookDigits } from '../services/van-common.util';
import {
  normalizeWeekStartDay,
  resolveVanReportRange,
  type ResolvedVanRange,
  type WeekStartDay,
} from './van-reports.engine';

/**
 * Shared read context for van reports V1: tenant scope, tenant
 * timezone + week-start setting, resolved period, and the document
 * fetchers every card/tab shares. Filters warehouse/vehicle/branch
 * always resolve through the trip (branch = the van location's
 * branch); rows that cannot be linked to the filtered dimension are
 * excluded and counted as unlinked, never silently dropped.
 */

export interface VanReportQuery {
  preset?: string;
  fromDate?: string;
  toDate?: string;
  from?: string;
  to?: string;
  repId?: string;
  warehouseId?: string;
  vehicleId?: string;
  branchId?: string;
  route?: string;
  search?: string;
  paymentType?: string;
  paymentChannel?: string;
  status?: string;
  refundMethod?: string;
  result?: string;
  reason?: string;
  tab?: string;
  page?: string;
  pageSize?: string;
  /** Server-only: always overwritten by scopeReportQuery. */
  branchScopeIds?: number[];
  branchScopeCentral?: boolean;
}

export interface VanReportFilters {
  repId: number | null;
  warehouseId: number | null;
  vehicleId: number | null;
  branchId: number | null;
  /** Enforced branch scope of a branch-restricted caller. */
  branchScopeIds?: number[];
  branchScopeCentral?: boolean;
}

export interface VanReportContext {
  tenantId: string;
  timezone: string;
  weekStartDay: WeekStartDay;
  range: ResolvedVanRange;
  filters: VanReportFilters;
  digits: MoneyDigits;
}

function parseOptionalId(value: string | undefined, label: string): number | null {
  if (value == null || String(value).trim() === '') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw new AppError(`${label} غير صالح`, 'INVALID_FILTER', 400);
  return id;
}

export function parseVanReportFilters(query: VanReportQuery): VanReportFilters {
  return {
    repId: parseOptionalId(query.repId, 'المندوب'),
    warehouseId: parseOptionalId(query.warehouseId, 'المخزن'),
    vehicleId: parseOptionalId(query.vehicleId, 'العربية'),
    branchId: parseOptionalId(query.branchId, 'الفرع'),
    ...(query.branchScopeIds
      ? { branchScopeIds: query.branchScopeIds, branchScopeCentral: query.branchScopeCentral }
      : {}),
  };
}

/** The caller's enforced scope only (ignores the requested branch filter). */
export function isBranchInScope(filters: VanReportFilters, branchId: number | null | undefined): boolean {
  return reportBranchRowVisible(
    { branchScopeIds: filters.branchScopeIds, branchScopeCentral: filters.branchScopeCentral },
    branchId,
  );
}

/** Settings values may be stored raw or JSON-encoded; accept both. */
export function parseSettingString(value: unknown): string {
  if (typeof value !== 'string') return value == null ? '' : String(value);
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'string' ? parsed : value;
  } catch {
    return value;
  }
}

export async function resolveVanReportContext(
  db: Kysely<Database>,
  tenantId: string,
  query: VanReportQuery,
): Promise<VanReportContext> {
  const [timezone, weekRow, digits] = await Promise.all([
    getTenantTimezone(db, tenantId),
    db
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', ['week_start_day', 'weekStartDay'])
      .execute(),
    resolveVanBookDigits(db, tenantId),
  ]);
  const weekValue =
    weekRow.find((row) => row.key === 'week_start_day')?.value ??
    weekRow.find((row) => row.key === 'weekStartDay')?.value;
  const weekStartDay = normalizeWeekStartDay(parseSettingString(weekValue));
  const range = resolveVanReportRange({
    preset: query.preset,
    fromDate: query.fromDate ?? query.from,
    toDate: query.toDate ?? query.to,
    timezone,
    weekStartDay,
  });
  return { tenantId, timezone, weekStartDay, range, filters: parseVanReportFilters(query), digits };
}

/** Trip-dimension attributes carried by every document row. */
export interface TripDims {
  repId: number;
  warehouseId: number | null;
  vehicleId: number | null;
  branchId: number | null;
  tripId: number | null;
}

export function matchesFilters(row: TripDims, filters: VanReportFilters): boolean {
  if (!isBranchInScope(filters, row.branchId)) return false;
  if (filters.repId != null && row.repId !== filters.repId) return false;
  if (filters.warehouseId != null && row.warehouseId !== filters.warehouseId) return false;
  if (filters.vehicleId != null && row.vehicleId !== filters.vehicleId) return false;
  if (filters.branchId != null && row.branchId !== filters.branchId) return false;
  return true;
}

/**
 * A row is "unlinked" when a warehouse/vehicle/branch filter is active
 * and the row was excluded only because that dimension is missing
 * (no trip, or the trip carries no vehicle/branch), not because it
 * belongs to a different warehouse/vehicle/branch.
 */
export function isUnlinkedExcluded(row: TripDims, filters: VanReportFilters): boolean {
  if (!isBranchInScope(filters, row.branchId)) return false;
  if (filters.repId != null && row.repId !== filters.repId) return false;
  const dims: Array<[number | null, number | null]> = [
    [filters.warehouseId, row.warehouseId],
    [filters.vehicleId, row.vehicleId],
    [filters.branchId, row.branchId],
  ];
  let missing = false;
  for (const [filter, value] of dims) {
    if (filter == null) continue;
    if (value == null) missing = true;
    else if (value !== filter) return false;
  }
  return missing;
}

export function customerRoute(metadata: unknown): string | null {
  let meta: unknown = metadata;
  if (typeof meta === 'string') {
    try {
      meta = JSON.parse(meta);
    } catch {
      return null;
    }
  }
  if (!meta || typeof meta !== 'object') return null;
  const route = (meta as Record<string, unknown>).route;
  const text = typeof route === 'string' ? route.trim() : '';
  return text || null;
}
