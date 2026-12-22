import type { Insertable } from 'kysely';
import { sql, type Transaction } from '../../database/kysely';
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
 * - Executor (`trx`) must be a real Transaction handle (Core Pack 4
 *   Axis 1): the pool handle is rejected, so a subledger row can
 *   never commit apart from the journal/balance move it couples to.
 *   The type is `Transaction<Database>` only, and at runtime a pool
 *   handle (`isTransaction !== true` with a `transaction()` factory,
 *   the exact shape of a Kysely pool) throws before any SQL.
 * - `tenantId` and `accountId` must be non-empty strings.
 * - `customerId` / `supplierId` must be a positive integer.
 * - `amount` and `balanceAfter` must be finite numbers (rejects NaN / Infinity)
 *   and are normalized via `roundMoney` from `money-minor-units.engine.ts`.
 * - When `moneyDigits` (2 | 3) is omitted, normalization defaults to 3 decimals
 *   so 3-decimal book currencies (KWD/BHD/OMR/JOD/TND/IQD/LYD) never drift while
 *   2-decimal values stay exact and IEEE-754 dust is eliminated.
 * - `applyCustomerSubledgerEntry` is the single owner of a customer
 *   balance move: it increments `customers.balance` (tenant-scoped,
 *   returning the stored balance) and writes the matching
 *   `customer_ledger` row with that exact balance as `balance_after`,
 *   in the caller's transaction. Callers must not update the balance
 *   themselves and then record the ledger row separately — that split
 *   is the bypass class pinned by
 *   `backend/test/critical/customer-subledger-single-owner.spec.ts`.
 *   The balance delta and the ledger amount are the SAME normalized
 *   amount, so they can never drift apart by rounding.
 * - Optional columns (`return_document_id`, `branch_id`, `location_id`,
 *   `van_trip_id`, `gps_lat`, `gps_lng`, `created_by`, `created_at`) are
 *   included only when explicitly supplied (`!== undefined`), preserving exact
 *   column sets across all callers and minimal test schemas.
 */

export type PartnerLedgerExecutor = Transaction<Database>;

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

export interface ApplyCustomerSubledgerEntryParams extends Omit<RecordCustomerLedgerEntryParams, 'balanceAfter'> {
  /**
   * Error to throw when no customer with `customerId` exists in the
   * tenant. Lets a caller keep its established user-facing message
   * while the balance move itself stays canonical. Defaults to an
   * AppError with code CUSTOMER_NOT_IN_TENANT.
   */
  missingCustomerError?: () => Error;
  /**
   * Atomic credit-headroom guard (POS sale debt): when true and the
   * amount is positive, the balance increment itself refuses a
   * credit-blocked customer or one whose balance would pass the
   * credit limit (+0.001 tolerance, the established POS rule), so
   * the check and the move are one statement — no read-then-write
   * race. A refused guard throws `missingCustomerError` (the caller
   * pre-reads the locked row and supplies its established limit
   * message), exactly like a missing customer.
   */
  requireCreditHeadroom?: boolean;
}

export interface ApplyCustomerStoreCreditEntryParams {
  tenantId: string;
  customerId: number;
  /** Signed wallet delta: positive grants/restores, negative spends/claws back. */
  amount: number;
  moneyDigits?: MoneyDigits;
  /**
   * Atomic sufficiency guard for a spend: the decrement itself
   * refuses to drive the wallet below zero. Grant/restore paths
   * leave it off so a historical wallet that already diverged is
   * never made worse by a clawback refusal (prospective only; no
   * historical balance is rewritten).
   */
  requireSufficient?: boolean;
  missingCustomerError?: () => Error;
  insufficientError?: () => Error;
}

export interface CustomerStoreCreditWriteResult {
  amount: number;
  storeCreditBalanceAfter: number;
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
  digits: MoneyDigits;
  note: string;
  referenceType: string | null;
  referenceId: number | null;
  createdAt?: string;
} {
  assertPartnerLedgerTransaction(trx);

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
    digits,
    note: String(params.note ?? ''),
    referenceType: params.referenceType == null ? null : String(params.referenceType),
    referenceId,
    createdAt,
  };
}

/**
 * Core Pack 4 Axis 1 — trx-only gate shared by every partner
 * subledger write in this module. A Kysely pool handle carries a
 * `transaction()` factory and `isTransaction !== true`; a real
 * transaction handle carries `isTransaction === true`. Anything
 * pool-shaped is rejected before SQL so the ledger row, the
 * partner balance and the caller's journal commit or roll back
 * as one unit — never as separate pool commits.
 */
export function assertPartnerLedgerTransaction(trx: PartnerLedgerExecutor): void {
  const handle = trx as unknown as {
    insertInto?: unknown;
    isTransaction?: boolean;
    transaction?: unknown;
  } | null;
  if (!handle || typeof handle.insertInto !== 'function') {
    throw new AppError(
      'Partner ledger write requires a valid database transaction executor',
      'PARTNER_LEDGER_EXECUTOR_REQUIRED',
      500,
    );
  }
  if (handle.isTransaction !== true && typeof handle.transaction === 'function') {
    throw new AppError(
      'Partner ledger write requires a transaction; the pool handle is rejected so the subledger cannot commit apart from its journal',
      'PARTNER_LEDGER_TRANSACTION_REQUIRED',
      500,
    );
  }
}

export interface ApplySupplierSubledgerEntryParams extends Omit<RecordSupplierLedgerEntryParams, 'balanceAfter'> {
  /** Error to throw when no supplier with `supplierId` exists in the tenant. */
  missingSupplierError?: () => Error;
}

/**
 * The ONE canonical supplier subledger move, mirroring
 * `applyCustomerSubledgerEntry`: `suppliers.balance` increment +
 * matching `supplier_ledger` row with the exact stored balance as
 * `balance_after`, tenant-scoped, in the caller's transaction.
 * Callers must not update the balance themselves and then record
 * the ledger row separately (the split partner-subledger and
 * withholding-tax used to hand-roll).
 */
export async function applySupplierSubledgerEntry(
  trx: PartnerLedgerExecutor,
  params: ApplySupplierSubledgerEntryParams,
): Promise<PartnerLedgerWriteResult> {
  const base = validateAndNormalizeBase(trx, params.supplierId, { ...params, balanceAfter: 0 });
  const updated = await trx
    .updateTable('suppliers')
    .set({ balance: sql`ROUND(COALESCE(balance, 0) + ${base.amount}, ${base.digits})` })
    .where('tenant_id', '=', base.tenantId)
    .where('id', '=', base.partnerId)
    .returning('balance')
    .executeTakeFirst();
  if (!updated) {
    throw (
      params.missingSupplierError?.() ??
      new AppError('Supplier does not belong to this tenant', 'SUPPLIER_NOT_IN_TENANT', 400)
    );
  }
  return recordSupplierLedgerEntry(trx, {
    ...params,
    amount: base.amount,
    balanceAfter: Number(updated.balance),
  });
}

export interface SupplierPayableAvailability {
  balance: number;
  reservedInstallments: number;
  available: number;
}

/**
 * Core Pack 4 Axis 1 — AP-deduction gate (PDC issue/endorse/
 * restore, withholding-tax remittance, contracting subcontractor
 * payment). Locks the supplier row FOR UPDATE inside the caller's
 * transaction, then refuses a deduction larger than the payable
 * that is actually free: `suppliers.balance` minus the unpaid
 * remainder of active installment schedules
 * (`supplier_payment_schedules`, status <> 'cancelled'). Amounts
 * reserved by installments are not free debt — deducting them
 * through a cheque/tax/contracting payment would settle the same
 * payable twice while the installment stays outstanding (the
 * ordinary supplier-payment guard, now shared by every AP
 * deduction path). The lock is held to commit, so two concurrent
 * deductions cannot both pass against the same available amount.
 */
export async function assertSupplierPayableAvailableForDeduction(
  trx: PartnerLedgerExecutor,
  params: {
    tenantId: string;
    supplierId: number;
    amount: number;
    moneyDigits?: MoneyDigits;
    missingSupplierError?: () => Error;
  },
): Promise<SupplierPayableAvailability> {
  assertPartnerLedgerTransaction(trx);
  const tenantId = String(params.tenantId ?? '').trim();
  if (!tenantId) {
    throw new AppError('Supplier payable check requires a non-empty tenantId', 'TENANT_SCOPE_REQUIRED', 500);
  }
  const supplierId = Number(params.supplierId);
  if (!Number.isInteger(supplierId) || supplierId <= 0) {
    throw new AppError('Supplier payable check requires a positive integer supplierId', 'INVALID_PARTNER_ID', 400);
  }
  if (typeof params.amount !== 'number' || !Number.isFinite(params.amount) || params.amount <= 0) {
    throw new AppError(
      'Supplier payable deduction amount must be a positive finite number',
      'INVALID_LEDGER_AMOUNT',
      400,
    );
  }
  if (params.moneyDigits !== undefined && params.moneyDigits !== 2 && params.moneyDigits !== 3) {
    throw new AppError('Invalid book digits for supplier payable check', 'INVALID_MONEY_DIGITS', 400);
  }
  const digits: MoneyDigits = params.moneyDigits ?? 3;
  const amount = roundMoney(params.amount, digits);
  const supplier = await trx
    .selectFrom('suppliers')
    .select(['id', 'balance'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', supplierId)
    .forUpdate()
    .executeTakeFirst();
  if (!supplier) {
    throw (
      params.missingSupplierError?.() ??
      new AppError('Supplier does not belong to this tenant', 'SUPPLIER_NOT_IN_TENANT', 400)
    );
  }
  const reservedRow = await trx
    .selectFrom('supplier_payment_schedules')
    .select(sql<number>`coalesce(sum(greatest(amount - paid_amount, 0)), 0)`.as('reserved'))
    .where('tenant_id', '=', tenantId)
    .where('supplier_id', '=', supplierId)
    .where('status', '!=', 'cancelled')
    .executeTakeFirst();
  const balance = roundMoney(Number(supplier.balance || 0), digits);
  const reservedInstallments = roundMoney(Number(reservedRow?.reserved || 0), digits);
  const available = roundMoney(Math.max(0, balance - reservedInstallments), digits);
  if (amount > available + 10 ** -digits / 2) {
    const reservedIsTheBlocker = reservedInstallments > 0 && amount <= balance + 10 ** -digits / 2;
    throw new AppError(
      reservedIsTheBlocker
        ? `جزء من رصيد المورد محجوز في أقساط (${reservedInstallments})؛ المتاح للخصم ${available} من رصيد ${balance} والمطلوب ${amount} — سدد الأقساط من جدولها أو استخدم الرصيد غير المجدول`
        : `مبلغ الخصم (${amount}) يتجاوز مستحقات المورد المتاحة (${available}) من رصيد ${balance} بعد حجز أقساط ${reservedInstallments}`,
      reservedIsTheBlocker ? 'SUPPLIER_PAYMENT_SCHEDULE_RESERVED' : 'SUPPLIER_PAYABLE_INSUFFICIENT',
      409,
    );
  }
  return { balance, reservedInstallments, available };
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

/**
 * The ONE canonical customer subledger move: `customers.balance`
 * increment + matching `customer_ledger` row, tenant-scoped, in the
 * caller's transaction.
 *
 * Validation runs BEFORE the balance update (via the same
 * fail-closed checks as the ledger insert), so an invalid entry
 * never moves the balance. A customer that does not exist in the
 * tenant throws and writes nothing. `balance_after` is the exact
 * stored balance returned by the increment — never recomputed in
 * JS — normalized only at the ledger's storage precision (default
 * 3dp, the scale of the balance_after column).
 */
export async function applyCustomerSubledgerEntry(
  trx: PartnerLedgerExecutor,
  params: ApplyCustomerSubledgerEntryParams,
): Promise<PartnerLedgerWriteResult> {
  // balanceAfter is not known until the increment returns; validate
  // everything else first with a placeholder so no invalid input can
  // move the balance and only then fail on the ledger insert.
  const base = validateAndNormalizeBase(trx, params.customerId, { ...params, balanceAfter: 0 });
  if (params.gpsLat !== undefined) validateOptionalCoord(params.gpsLat, 'gpsLat');
  if (params.gpsLng !== undefined) validateOptionalCoord(params.gpsLng, 'gpsLng');
  let balanceUpdate = trx
    .updateTable('customers')
    .set({ balance: sql`ROUND(COALESCE(balance, 0) + ${base.amount}, ${base.digits})` })
    .where('tenant_id', '=', base.tenantId)
    .where('id', '=', base.partnerId);
  if (params.requireCreditHeadroom) {
    balanceUpdate = balanceUpdate.where(
      // Prompt 6 [P16]: unlimited only via explicit credit_unlimited
      // (absent column = legacy harness, old behaviour).
      sql<boolean>`(${base.amount}::numeric <= 0 OR (NOT COALESCE(is_credit_blocked, FALSE)
        AND ((NOT (to_jsonb(customers) ? 'credit_unlimited') AND COALESCE(credit_limit, 0) <= 0)
          OR COALESCE((to_jsonb(customers)->>'credit_unlimited')::boolean, FALSE)
          OR COALESCE(balance, 0) + ${base.amount} <= COALESCE(credit_limit, 0) + 0.001)))`,
    );
  }
  const updated = await balanceUpdate.returning('balance').executeTakeFirst();
  if (!updated) {
    throw (
      params.missingCustomerError?.() ??
      new AppError('Customer does not belong to this tenant', 'CUSTOMER_NOT_IN_TENANT', 400)
    );
  }
  return recordCustomerLedgerEntry(trx, {
    ...params,
    amount: base.amount,
    balanceAfter: Number(updated.balance),
  });
}

/**
 * The ONE canonical store-credit wallet move.
 *
 * `customers.store_credit_balance` is the subledger of GL account
 * 2150 (Customer Advances / store credit): a grant credits 2150, a
 * spend debits it. The wallet therefore moves ONLY through this
 * owner, as one atomic tenant-scoped increment (never an absolute
 * set computed from a stale read), inside the caller's transaction
 * — the same transaction that posts the matching 2150 journal leg
 * (sale use, return grant, sale cancel/edit restore, exchange
 * clawback, opening store credit). Wallet and GL commit or roll
 * back together; neither can land alone.
 *
 * It deliberately does NOT write a customer_ledger row and does
 * NOT move customers.balance: that ledger/balance pair is the
 * 1130 receivable subledger (sum(amount) = balance = 1130), and
 * folding the 2150 wallet into it would net two different GL
 * control accounts into one number and break credit-limit and
 * statement semantics. Historical wallets/GL are untouched: this
 * is prospective only, with no backfill or rewrite of past
 * grants/spends whose GL leg may be missing.
 */
export async function applyCustomerStoreCreditEntry(
  trx: PartnerLedgerExecutor,
  params: ApplyCustomerStoreCreditEntryParams,
): Promise<CustomerStoreCreditWriteResult> {
  assertPartnerLedgerTransaction(trx);
  const tenantId = String(params.tenantId ?? '').trim();
  if (!tenantId) {
    throw new AppError('Store credit write requires a non-empty tenantId', 'TENANT_SCOPE_REQUIRED', 500);
  }
  const customerId = Number(params.customerId);
  if (!Number.isInteger(customerId) || customerId <= 0) {
    throw new AppError('Store credit write requires a positive integer customerId', 'INVALID_PARTNER_ID', 400);
  }
  if (typeof params.amount !== 'number' || !Number.isFinite(params.amount)) {
    throw new AppError('Store credit amount must be a finite number', 'INVALID_LEDGER_AMOUNT', 400);
  }
  if (params.moneyDigits !== undefined && params.moneyDigits !== 2 && params.moneyDigits !== 3) {
    throw new AppError('Invalid book digits for store credit entry', 'INVALID_MONEY_DIGITS', 400);
  }
  const amount = normalizeZero(roundMoney(params.amount, params.moneyDigits ?? 3));
  let walletUpdate = trx
    .updateTable('customers')
    .set({ store_credit_balance: sql`COALESCE(store_credit_balance, 0) + ${amount}` })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', customerId);
  if (params.requireSufficient) {
    walletUpdate = walletUpdate.where(sql<boolean>`COALESCE(store_credit_balance, 0) + ${amount} >= 0`);
  }
  const updated = await walletUpdate.returning('store_credit_balance').executeTakeFirst();
  if (!updated) {
    if (params.requireSufficient) {
      const existing = await trx
        .selectFrom('customers')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', customerId)
        .executeTakeFirst();
      if (existing) {
        throw (
          params.insufficientError?.() ??
          new AppError('Store credit exceeds available balance', 'STORE_CREDIT_EXCEEDED', 400)
        );
      }
    }
    throw (
      params.missingCustomerError?.() ??
      new AppError('Customer does not belong to this tenant', 'CUSTOMER_NOT_IN_TENANT', 400)
    );
  }
  return { amount, storeCreditBalanceAfter: Number(updated.store_credit_balance) };
}
