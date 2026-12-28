import { Logger } from '@nestjs/common';
import { Kysely, sql, type Transaction } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { AuditService } from '../../../../core/audit/audit.service';
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../../database/database.types';
import { TransactionHelper } from '../../../../database/helpers/transaction.helper';
import { type TripSaleContribution } from '../../../../common/utils/van-trip-counters.engine';
import { AccountingPostingService } from '../../../accounting/accounting-posting.service';
import { SalesAuthorizationService } from '../sales-authorization.service';
import { SalesFinanceService } from '../sales-finance.service';
import { SalesQueryService } from '../sales-query.service';
import { PlanFeatureService } from '../../../../core/auth/services/plan-feature.service';
import { OwnerAlertPort } from '../../../../common/utils/owner-alert.port';
import { CashDrawerService } from '../../../cash-drawer/cash-drawer.service';
import { calculateRemainingDebt, roundSaleResidual } from '../../helpers/sales-write.helper';
import { fetchLateDiscountTotals } from '../../../../common/utils/van-late-discount.helper';

/*
 * Sale edit + cancel (slice 3 of the sales-write split).
 * Pure move: updateSale, cancelSale, detectPreparedWasteSale and the two
 * closed-shift refresh helpers, plus the trip-counter top-level helpers
 * they use (lockOpenTripRow, applyTripCounterDelta), unchanged, behind
 * the SalesWriteService delegating facade. The facade owns the serials,
 * stock/pricing and restaurant helpers; this service receives them bound
 * via SalesEditAndCancelDeps, so the moved bodies are byte-identical to
 * the originals.
 *
 * Two deliberate deviations from byte-identical: refreshClosedShiftsForBackdatedOfflineSale
 * is public here (not private) because createSale still calls it through a
 * private facade forwarder; and the facade keeps importing
 * previewConsumableStockQty even though no method left in the facade calls
 * it, because check-architecture-guardrails.cjs requires that token in
 * sales-write.service.ts.
 */

/**
 * Trip-counter maintenance for field (van) sales edited or cancelled
 * through the generic writer. The field flow maintains four counters
 * on van_sales_trips at creation time; the generic paths never did,
 * so an edit or a cancellation left settleTrip expecting cash the
 * books no longer showed. The lock is taken early (right after the
 * locked sale row is read, before any stock work — the same order
 * settleTrip uses) and held for the transaction; the counter delta
 * is applied once the replacement rows exist. A settled trip's
 * counters are history: they are never moved, in either method.
 */
export type VanTripLockState = {
  exists: boolean;
  status: string | null;
  /** Trip exists and is not settled: its counters may still move. */
  open: boolean;
  /** Trip exists and is settled: its invoices are locked (P0-09). */
  settled: boolean;
};

/**
 * P0-09/P1-12: lock the trip row FOR UPDATE inside the caller's
 * transaction and report its state, distinguishing a MISSING trip
 * (historical/foreign id: no lock, no refusal) from a SETTLED one
 * (invoice immutable: edit/cancel/payment-adjustment refused with
 * VAN_TRIP_SETTLED_INVOICE_LOCKED, regardless of the prospective
 * sales.delivery_status='settled' stamp, which historical settled
 * sales may not carry). Holding the row lock serialises against a
 * concurrent settleTrip: either the settle commits first and this
 * read sees 'settled', or this transaction commits first and the
 * settle then sees the corrected counters.
 */
export async function lockVanTripRow(trx: any, tenantId: string, tripId: number): Promise<VanTripLockState> {
  const trip = await trx
    .selectFrom('van_sales_trips')
    .select(['id', 'status'])
    .where('id', '=', tripId)
    .where('tenant_id', '=', tenantId)
    .forUpdate()
    .executeTakeFirst();
  if (!trip) return { exists: false, status: null, open: false, settled: false };
  const status = String(trip.status || '');
  return { exists: true, status, open: status !== 'settled', settled: status === 'settled' };
}

export async function lockOpenTripRow(trx: any, tenantId: string, tripId: number): Promise<boolean> {
  return (await lockVanTripRow(trx, tenantId, tripId)).open;
}

/** P0-09: the one refusal for mutating a settled-trip van invoice. */
export function assertVanTripNotSettled(state: VanTripLockState | null): void {
  if (state?.settled) {
    throw new AppError(
      'لا يمكن تعديل أو إلغاء فاتورة رحلة فان تمت تصفيتها؛ استخدم مرتجعاً أو تسوية محاسبية',
      'VAN_TRIP_SETTLED_INVOICE_LOCKED',
      409,
    );
  }
}

/**
 * INV-VAN-LATE-DISCOUNT-CANCEL-ADJUST-LOCK: a supervisor late
 * discount already moved trip counters, custody GL and the customer
 * subledger under its own document; cancelling or re-legging the
 * sale at gross would drive counters negative (1000 cash, 400 late
 * discount, cancel -> -400) and orphan that journal. Refuse and
 * point at the return path, which caps net of the discount.
 */
export async function assertSaleHasNoVanLateDiscount(
  trx: any,
  tenantId: string,
  saleId: number,
  action: 'cancel' | 'adjust',
): Promise<void> {
  const late = await fetchLateDiscountTotals(trx, tenantId, saleId);
  if (late.amount > 0) {
    throw new AppError(
      action === 'cancel'
        ? `لا يمكن إلغاء فاتورة عليها خصم لاحق معتمد (${late.amount})؛ الخصم حرّك العهدة والقيود بمستند مستقل — استخدم مرتجعاً بالمتبقي (يُحسب صافي الخصم) أو تسوية محاسبية`
        : `لا يمكن تعديل دفعات فاتورة عليها خصم لاحق معتمد (${late.amount})؛ استخدم مرتجعاً بالمتبقي (يُحسب صافي الخصم) أو تسوية محاسبية`,
      action === 'cancel' ? 'SALE_CANCEL_HAS_LATE_DISCOUNT' : 'SALE_EDIT_HAS_LATE_DISCOUNT',
      409,
    );
  }
}

export async function applyTripCounterDelta(
  trx: any,
  tenantId: string,
  tripId: number,
  delta: TripSaleContribution,
): Promise<void> {
  if (!delta.salesAmount && !delta.cashCollected && !delta.creditSales && !delta.instapaySales) return;
  await trx
    .updateTable('van_sales_trips')
    .set({
      sales_amount: sql`sales_amount + ${delta.salesAmount}`,
      cash_collected: sql`cash_collected + ${delta.cashCollected}`,
      credit_sales: sql`credit_sales + ${delta.creditSales}`,
      total_instapay_sales: sql`total_instapay_sales + ${delta.instapaySales}`,
      updated_at: sql`NOW()`,
    })
    .where('id', '=', tripId)
    .where('tenant_id', '=', tenantId)
    .execute();
}

/**
 * Splits a prior posted sale's unpaid remainder into:
 * - `oldCustomerDebt`: the receivable actually posted to `customers.balance` / `customer_ledger`
 * - `oldRepCash`: field cash held in rep custody (`1130`, `partner_type='none'`) on a van sale
 *   (`sale_origin='van_sale'`), where `sales.paid_amount` is 0 and `sale_payments` is empty.
 *
 * Without this split, editing, cancelling, or payment-adjusting a van cash or split sale with a
 * named customer falsely reverses rep-collected cash out of `customers.balance` and drifts
 * `CUSTOMER_GL_SUBLEDGER`.
 */
export async function resolveSalePriorCustomerDebtAndRepCash(
  trx: Kysely<Database> | Transaction<Database>,
  params: {
    tenantId: string;
    saleId: number;
    saleOrigin: string | null | undefined;
    paymentType: string | null | undefined;
    collectibleTotal: number;
    recordedPaid: number;
    moneyDigits: 2 | 3;
  },
): Promise<{ oldCustomerDebt: number; oldRepCash: number }> {
  const unpaidRemainder = calculateRemainingDebt(params.collectibleTotal, params.recordedPaid, params.moneyDigits);
  if (unpaidRemainder <= 0) {
    return { oldCustomerDebt: 0, oldRepCash: 0 };
  }

  const isVanSale =
    String(params.saleOrigin || '')
      .trim()
      .toLowerCase() === 'van_sale';
  if (!isVanSale) {
    return { oldCustomerDebt: unpaidRemainder, oldRepCash: 0 };
  }

  const paymentType = String(params.paymentType || '')
    .trim()
    .toLowerCase();
  if (paymentType === 'cash') {
    return { oldCustomerDebt: 0, oldRepCash: unpaidRemainder };
  }

  if (paymentType === 'split') {
    const creditLedgerRow = await trx
      .selectFrom('customer_ledger')
      .select(sql<number>`COALESCE(SUM(amount), 0)`.as('amount'))
      .where('reference_type', '=', 'sale')
      .where('reference_id', '=', params.saleId)
      .where('entry_type', 'in', ['sale_credit', 'sale_cancel_restore'])
      .where('tenant_id', '=', params.tenantId)
      .executeTakeFirst();
    const oldCustomerDebt = roundSaleResidual(
      Math.min(unpaidRemainder, Math.max(0, Number(creditLedgerRow?.amount || 0))),
      params.moneyDigits,
    );
    const oldRepCash = roundSaleResidual(Math.max(0, unpaidRemainder - oldCustomerDebt), params.moneyDigits);
    return { oldCustomerDebt, oldRepCash };
  }

  return { oldCustomerDebt: unpaidRemainder, oldRepCash: 0 };
}

/**
 * A dispatched COD sale already moved its receivable to courier custody
 * (GL reclassification + 'delivery_custody_transfer' customer leg), so an
 * edit / cancel / payment adjustment must not credit the customer again.
 * Call before any journal reversal.
 */
export async function isReceivableInCourierCustody(
  trx: any,
  accountingPosting: AccountingPostingService,
  sale: { delivery_status?: unknown; delivery_rep_id?: unknown },
  saleId: number,
  auth: AuthContext,
): Promise<boolean> {
  if (!sale.delivery_status || !sale.delivery_rep_id) return false;
  return accountingPosting.hasDeliveryCustodyReclassification(trx, saleId, auth);
}

export type SalesEditAndCancelDeps = {
  db: Kysely<Database>;
  tx: TransactionHelper;
  audit: AuditService;
  authz: SalesAuthorizationService;
  finance: SalesFinanceService;
  query: SalesQueryService;
  accountingPosting: AccountingPostingService;
  planFeatureService: PlanFeatureService;
  cashDrawerService?: CashDrawerService;
  ownerAlerts?: OwnerAlertPort;
  logger: Logger;
  assertDiscountChangeAllowed: (
    trx: Kysely<Database> | Transaction<Database>,
    auth: AuthContext,
    discount: number,
    managerPin?: string | null,
    subtotal?: number,
  ) => Promise<void>;
  assertUnitPriceChangeAllowed: (
    trx: Kysely<Database> | Transaction<Database>,
    auth: AuthContext,
    providedPrice: number,
    allowedPrice: number,
    productId: number,
    managerPin?: string,
    saleId?: number,
  ) => Promise<void>;
  getTenantSettingsMap: (trx: Kysely<Database> | Transaction<Database>, tenantId: string) => Promise<Map<string, any>>;
  claimSaleSerials: (
    trx: Kysely<Database>,
    item: { productId: number; requiredQty: number; serials?: unknown },
    saleId: number,
    saleItemId: number,
    tenantId: string,
  ) => Promise<string[]>;
  releaseSaleSerials: (trx: Kysely<Database>, saleId: number, tenantId: string) => Promise<void>;
  resolveSaleModifierCosts: (
    trx: Kysely<Database> | Transaction<Database>,
    items: any[],
    tenantId: string,
    restaurantEnabled: boolean,
    approvedModifierPrices?: Record<string, number>,
  ) => Promise<void>;
  loadFlatAddonCosts: (
    trx: Kysely<Database> | Transaction<Database>,
    tenantId: string,
    items: any[],
  ) => Promise<Map<number, number>>;
  enforceRestaurantModifierContract: (
    trx: Kysely<Database> | Transaction<Database>,
    items: any[],
    tenantId: string,
    restaurantEnabled: boolean,
    approvedModifierPrices?: Record<string, number>,
  ) => Promise<void>;
  autoProduceShortfall: (
    trx: Kysely<Database> | Transaction<Database>,
    items: {
      productId: number;
      requiredQty: number;
      availableQty: number;
      hasBOM?: boolean;
      bomId?: number;
      unitMultiplier?: number;
    }[],
    saleId: number,
    branchId: number | null,
    locationId: number | null,
    scope: { tenantId: string; accountId: string },
    auth: AuthContext,
    visitedProductIds?: Set<number>,
    depth?: number,
  ) => Promise<void>;
  deductPharmacyBatchesFefo: (
    trx: Kysely<Database> | Transaction<Database>,
    productId: number,
    allocations: Array<{ locationId: number | null; qty: number }>,
    scope: { tenantId: string; accountId: string },
    saleId: number,
    saleItemId: number,
  ) => Promise<void>;
  deductInventoryBatchesFefo: (
    trx: Kysely<Database> | Transaction<Database>,
    productId: number,
    allocations: Array<{ locationId: number | null; qty: number }>,
    scope: { tenantId: string; accountId: string },
    saleId: number,
    saleItemId: number,
  ) => Promise<void>;
  restoreSalePharmacyBatches: (
    trx: Kysely<Database> | Transaction<Database>,
    saleId: number,
    items: Array<{ id: number; product_id: number | null }>,
    scope: { tenantId: string; accountId: string },
    removeAllocations: boolean,
  ) => Promise<void>;
  restoreSaleInventoryBatches: (
    trx: Kysely<Database> | Transaction<Database>,
    saleId: number,
    items: Array<{ id: number; product_id: number | null }>,
    scope: { tenantId: string; accountId: string },
    removeAllocations: boolean,
  ) => Promise<void>;
  recordImportLotShortfalls: (
    trx: Kysely<Database> | Transaction<Database>,
    scope: { tenantId: string; accountId: string },
    saleId: number,
    saleLineId: number,
    allocation: {
      items: Array<{
        productId: number;
        requestedQty: number;
        allocatedQty: number;
        shortfallQty: number;
        fullyCovered: boolean;
        reason: string;
      }>;
    },
    auth: AuthContext,
  ) => Promise<void>;
  getAllowNegativeStockSales: (trx: Kysely<Database> | Transaction<Database>, tenantId: string) => Promise<boolean>;
  buildInsufficientStockError: (
    trx: Kysely<Database> | Transaction<Database>,
    params: {
      productId: number;
      productName: string;
      currentLocationId?: number | string | null;
      currentLocationName?: string;
      excludedLocationIds?: number[];
      currentAvailableQty: number;
      requiredQty: number;
      tenantId: string;
    },
  ) => Promise<AppError>;
  lockProductRow: (
    trx: Kysely<Database> | Transaction<Database>,
    productId: number,
    scope: { tenantId: string; accountId: string },
  ) => Promise<void>;
  lockSaleStockRows: (
    trx: Kysely<Database> | Transaction<Database>,
    scope: { tenantId: string; accountId: string },
    items: any[],
  ) => Promise<void>;
  getCurrentProductOffers: (
    trx: Kysely<Database> | Transaction<Database>,
    productId: number,
    tenantId: string,
  ) => Promise<any[]>;
};
