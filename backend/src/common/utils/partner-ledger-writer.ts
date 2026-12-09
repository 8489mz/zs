import type { Insertable } from 'kysely';
import type { Kysely, Transaction } from '../../database/kysely';
import type { CustomerLedgerTable, Database, SupplierLedgerTable } from '../../database/database.types';
import { AppError } from '../errors/app-error';
import { roundMoney, type MoneyDigits } from '../../modules/accounting/engines/money-minor-units.engine';

/**
 * Priority 3A — Canonical Partner Sub-Ledger Writer (customer_ledger & supplier_ledger).
 *
 * Single write gateway mirroring `stock-movement-writer.ts`: every business write
 * into `customer_ledger` or `supplier_ledger` MUST flow through this module
 * (enforced by `backend/test/critical/financial-tables-writes.spec.ts`).
 *
 * Lives under `common/utils` (non-module shared layer) so Core, Tier-1, and
 * quarantined Tier-2 modules can write without introducing cross-module edges
 * or breaking `SCC = 0` in `module-boundary.spec.ts`.
 *
 * Fail-closed invariants:
 * - Executor (`trx`) must be a valid Kysely / Transaction handle.
 * - `tenantId` and `accountId` must be non-empty strings.
 * - `customerId` / `supplierId` must be a positive integer.
 * - `amount` and `balanceAfter` must be finite numbers (rejects NaN / Infinity)
 *   and are normalized via `roundMoney` from `money-minor-units.engine.ts`.
 * - When `moneyDigits` (2 | 3) is omitted, normalization defaults to 3 decimals
 *   so 3-decimal book currencies (KWD/BHD/OMR/JOD/TND/IQD/LYD) never drift while
 *   2-decimal values stay exact and IEEE-754 dust is eliminated.
 * - Optional columns (`return_document_id`, `branch_id`, `location_id`,
 *   `van_trip_id`, `gps_lat`, `gps_lng`, `created_by`, `created_at`) are
 *   included only when explicitly supplied (`!== undefined`), preserving exact
 *   column sets across all callers and minimal test schemas.
 */

export type PartnerLedgerExecutor = Kysely<Database> | Transaction<Database>;

interface PartnerLedgerBaseParams {
  tenantId: string;
  accountId: string;
  entryType: string;
  amount: number;
  balanceAfter: number;
  note?: string | null;
  referenceType?: string | null;
  referenceId?: number | null;
  returnDocumentId?: number | null;
  branchId?: number | null;
  locationId?: number | null;
  createdBy?: number | null;
  createdAt?: Date | string;
  moneyDigits?: MoneyDigits;
}

export interface RecordCustomerLedgerEntryParams extends PartnerLedgerBaseParams {
  customerId: number;
  vanTripId?: number | null;
  gpsLat?: number | null;
  gpsLng?: number | null;
}

export interface RecordSupplierLedgerEntryParams extends PartnerLedgerBaseParams {
  supplierId: number;
}

export interface PartnerLedgerWriteResult {
  amount: number;
  balanceAfter: number;
}

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function validateOptionalCoord(value: number | null, fieldName: string): number | null {
  if (value === null) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new AppError(`Invalid ${fieldName} for partner ledger entry`, 'INVALID_GPS_COORDINATE', 400);
  }
  return num;
}

function validateAndNormalizeBase(
  trx: PartnerLedgerExecutor,
  rawPartnerId: number,
  params: PartnerLedgerBaseParams,
): {
  tenantId: string;
  accountId: string;
  partnerId: number;
  entryType: string;
  amount: number;
  balanceAfter: number;
  note: string;
  referenceType: string | null;
  referenceId: number | null;
  createdAt?: string;
} {
  if (!trx || typeof trx.insertInto !== 'function') {
    throw new AppError(
      'Partner ledger write requires a valid database transaction executor',
      'PARTNER_LEDGER_EXECUTOR_REQUIRED',
      500,
    );
  }

  const tenantId = String(params.tenantId ?? '').trim();
  if (!tenantId) {
    throw new AppError('Partner ledger write requires a non-empty tenantId', 'TENANT_SCOPE_REQUIRED', 500);
  }

  const accountId = String(params.accountId ?? '').trim();
  if (!accountId) {
    throw new AppError('Partner ledger write requires a non-empty accountId', 'TENANT_SCOPE_REQUIRED', 500);
  }

  const partnerId = Number(rawPartnerId);
  if (!Number.isInteger(partnerId) || partnerId <= 0) {
    throw new AppError('Partner ledger write requires a positive integer partnerId', 'INVALID_PARTNER_ID', 400);
  }

  const entryType = String(params.entryType ?? '').trim();
  if (!entryType) {
    throw new AppError('Partner ledger write requires a non-empty entryType', 'INVALID_LEDGER_ENTRY_TYPE', 400);
  }

  if (typeof params.amount !== 'number' || !Number.isFinite(params.amount)) {
    throw new AppError('Partner ledger amount must be a finite number', 'INVALID_LEDGER_AMOUNT', 400);
  }

  if (typeof params.balanceAfter !== 'number' || !Number.isFinite(params.balanceAfter)) {
    throw new AppError('Partner ledger balanceAfter must be a finite number', 'INVALID_LEDGER_BALANCE', 400);
  }

  if (params.moneyDigits !== undefined && params.moneyDigits !== 2 && params.moneyDigits !== 3) {
    throw new AppError('Invalid book digits for partner ledger entry', 'INVALID_MONEY_DIGITS', 400);
  }
  const digits: MoneyDigits = params.moneyDigits ?? 3;
  const amount = normalizeZero(roundMoney(params.amount, digits));
  const balanceAfter = normalizeZero(roundMoney(params.balanceAfter, digits));

  let createdAt: string | undefined;
  if (params.createdAt !== undefined) {
    if (params.createdAt instanceof Date) {
      if (!Number.isFinite(params.createdAt.getTime())) {
        throw new AppError('Invalid createdAt timestamp for partner ledger entry', 'INVALID_LEDGER_TIMESTAMP', 400);
      }
      createdAt = params.createdAt.toISOString();
    } else {
      const trimmed = String(params.createdAt).trim();
      if (!trimmed) {
        throw new AppError('Invalid createdAt timestamp for partner ledger entry', 'INVALID_LEDGER_TIMESTAMP', 400);
      }
      createdAt = trimmed;
    }
  }

  const referenceId = params.referenceId == null ? null : Number(params.referenceId);
  if (referenceId !== null && !Number.isFinite(referenceId)) {
    throw new AppError('Invalid referenceId for partner ledger entry', 'INVALID_LEDGER_REFERENCE', 400);
  }

  return {
    tenantId,
    accountId,
    partnerId,
    entryType,
    amount,
    balanceAfter,
    note: String(params.note ?? ''),
    referenceType: params.referenceType == null ? null : String(params.referenceType),
    referenceId,
    createdAt,
  };
}

/**
 * The ONE canonical business insert site into `customer_ledger`.
 */
export async function recordCustomerLedgerEntry(
  trx: PartnerLedgerExecutor,
  params: RecordCustomerLedgerEntryParams,
): Promise<PartnerLedgerWriteResult> {
  const base = validateAndNormalizeBase(trx, params.customerId, params);
  const row: Insertable<CustomerLedgerTable> = {
    tenant_id: base.tenantId,
    account_id: base.accountId,
    customer_id: base.partnerId,
    entry_type: base.entryType,
    amount: base.amount,
    balance_after: base.balanceAfter,
    note: base.note,
    reference_type: base.referenceType,
    reference_id: base.referenceId,
    ...(params.returnDocumentId !== undefined ? { return_document_id: params.returnDocumentId } : {}),
    ...(params.branchId !== undefined ? { branch_id: params.branchId } : {}),
    ...(params.locationId !== undefined ? { location_id: params.locationId } : {}),
    ...(params.vanTripId !== undefined ? { van_trip_id: params.vanTripId } : {}),
    ...(params.gpsLat !== undefined ? { gps_lat: validateOptionalCoord(params.gpsLat, 'gpsLat') } : {}),
    ...(params.gpsLng !== undefined ? { gps_lng: validateOptionalCoord(params.gpsLng, 'gpsLng') } : {}),
    ...(params.createdBy !== undefined ? { created_by: params.createdBy } : {}),
    ...(base.createdAt !== undefined ? { created_at: base.createdAt } : {}),
  };

  await trx.insertInto('customer_ledger').values(row).execute();
  return { amount: base.amount, balanceAfter: base.balanceAfter };
}

/**
 * The ONE canonical business insert site into `supplier_ledger`.
 */
export async function recordSupplierLedgerEntry(
  trx: PartnerLedgerExecutor,
  params: RecordSupplierLedgerEntryParams,
): Promise<PartnerLedgerWriteResult> {
  const base = validateAndNormalizeBase(trx, params.supplierId, params);
  const row: Insertable<SupplierLedgerTable> = {
    tenant_id: base.tenantId,
    account_id: base.accountId,
    supplier_id: base.partnerId,
    entry_type: base.entryType,
    amount: base.amount,
    balance_after: base.balanceAfter,
    note: base.note,
    reference_type: base.referenceType,
    reference_id: base.referenceId,
    ...(params.returnDocumentId !== undefined ? { return_document_id: params.returnDocumentId } : {}),
    ...(params.branchId !== undefined ? { branch_id: params.branchId } : {}),
    ...(params.locationId !== undefined ? { location_id: params.locationId } : {}),
    ...(params.createdBy !== undefined ? { created_by: params.createdBy } : {}),
    ...(base.createdAt !== undefined ? { created_at: base.createdAt } : {}),
  };

  await trx.insertInto('supplier_ledger').values(row).execute();
  return { amount: base.amount, balanceAfter: base.balanceAfter };
}
