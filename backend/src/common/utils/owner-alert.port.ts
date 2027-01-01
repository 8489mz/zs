import type { Kysely, Transaction } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import { isDesktopRuntimeMode } from '../../config/app-mode';

export type OwnerAlertDbHandle = Kysely<Database> | Transaction<Database>;

export type OwnerAlertEventType =
  | 'sale_cancelled'
  | 'return_above_threshold'
  | 'manual_discount_above_pct'
  | 'sale_below_cost'
  | 'negative_stock_adjustment'
  | 'shift_shortage'
  | 'shift_close_digest'
  | 'shift_velocity_spike'
  | 'security_tamper'
  | 'preset_applied'
  | 'test_alert'
  | 'daily_digest'
  | 'morning_brief'
  | 'weekly_pulse'
  | 'late_shift_open'
  | 'zero_sale_gap'
  | 'stock_replenish'
  | 'stock_purchase_needed'
  | 'stock_imminent_out'
  | 'stock_radar'
  | 'stock_zero_replenish'
  | 'van_radar'
  | 'treasury_reconciliation'
  | 'manual_cash_journal'
  | 'owner_drawing'
  | 'rep_shortage_waiver';

export type OwnerAlertSeverity = 'info' | 'warning' | 'critical';

export type OwnerAlertVelocityKind = 'cancel' | 'return' | 'discount' | 'price_edit' | 'negative_stock';

export interface OwnerAlertShiftVelocitySummary {
  cancelCount: number;
  cancelTotal: number;
  returnCount: number;
  returnTotal: number;
  discountCount: number;
  discountTotal: number;
  priceEditCount: number;
  priceEditTotal: number;
  negativeStockCount: number;
  negativeStockTotal: number;
}

export interface ManualPriceReductionLine {
  productId: number;
  productName: string;
  qty: number;
  allowedUnitPrice: number;
  providedUnitPrice: number;
  reductionAmount: number;
  reductionPct: number;
}

export interface BelowCostSaleLine {
  productId: number;
  productName: string;
  qty: number;
  unitCost: number;
  netLineTotal: number;
  totalCost: number;
  lossAmount: number;
}

export interface SaleCancelledAlertInput {
  tenantId: string;
  accountId: string;
  saleId: number;
  docNo: string;
  total: number;
  reason: string;
  actorId: number | null;
  actorName: string;
  branchName?: string | null;
  postCloseCancel: boolean;
  originalShiftId?: number | null;
  moneyDigits?: number;
  occurredAt?: Date;
}

export interface SaleReturnAlertInput {
  tenantId: string;
  accountId: string;
  returnId: number;
  docNo: string;
  saleId: number;
  refundTotal: number;
  refundMethod: string;
  isExchange?: boolean;
  reason?: string;
  actorId: number | null;
  actorName: string;
  approvedByName?: string | null;
  branchName?: string | null;
  moneyDigits?: number;
  occurredAt?: Date;
}

export interface CashGovernanceAlertInput {
  tenantId: string;
  accountId: string;
  kind: 'treasury_reconciliation' | 'manual_cash_journal' | 'owner_drawing' | 'rep_shortage_waiver';
  dedupeKey: string;
  titleAr: string;
  detailsAr: string;
  amount: number;
  actorName: string;
  severity?: 'warning' | 'critical';
  moneyDigits?: number;
  occurredAt?: Date;
}

export interface SaleDiscountOrCostAlertInput {
  tenantId: string;
  accountId: string;
  saleId: number;
  docNo: string;
  isEdit?: boolean;
  subtotal: number;
  grossDiscountBase: number;
  total: number;
  manualHeaderDiscount: number;
  lineDiscountTotal: number;
  maxSingleLineDiscountPct: number;
  manualPriceReductions: ManualPriceReductionLine[];
  belowCostLines: BelowCostSaleLine[];
  actorId: number | null;
  actorName: string;
  approvedByName?: string | null;
  branchName?: string | null;
  moneyDigits?: number;
  occurredAt?: Date;
}

export interface NegativeStockAlertInput {
  tenantId: string;
  accountId: string;
  sourceKind: 'adjustment' | 'damaged_stock';
  referenceId: number;
  productId: number;
  productName: string;
  locationName: string;
  qtyDeducted: number;
  totalCost: number;
  reason: string;
  actorId: number | null;
  actorName: string;
  approvedByName?: string | null;
  moneyDigits?: number;
  occurredAt?: Date;
}

export interface ShiftCloseElectronicVariance {
  cardDelta: number;
  walletDelta: number;
  instapayDelta: number;
  totalElectronicDelta: number;
}

export interface ShiftCloseAlertInput {
  tenantId: string;
  accountId: string;
  shiftId: number;
  docNo: string;
  stage: 'closed_direct' | 'pending_review' | 'review_approved';
  openerUserId: number;
  openerName: string;
  closerName: string;
  reviewerName?: string | null;
  branchName?: string | null;
  expectedCash: number;
  countedCash: number;
  cashVariance: number;
  electronicVariance: ShiftCloseElectronicVariance;
  totalCombinedVariance: number;
  cashSalesTotal: number;
  cardSalesTotal: number;
  walletSalesTotal: number;
  instapaySalesTotal: number;
  creditSalesTotal: number;
  returnsTotal: number;
  grossSalesBeforeDiscount: number;
  shiftDiscountTotal: number;
  shiftDiscountPct: number;
  closeNote?: string | null;
  overrideStamps?: string[];
  moneyDigits?: number;
  occurredAt: Date;
}

export interface VanRadarAlertInput {
  tenantId: string;
  accountId: string;
  /** Canonical VAN_SUSPICION_* audit event code. */
  eventCode: string;
  repId: number;
  repName: string;
  customerName?: string | null;
  titleAr: string;
  detailsAr: string;
  amountInvolved?: number | null;
  /** true = the system stopped it; false = it posted and is evidence. */
  wasBlocked: boolean;
  severity: 'medium' | 'high' | 'critical';
  moneyDigits?: number;
  occurredAt?: Date;
}

export interface VelocityPostCommitInput {
  tenantId: string;
  accountId: string;
  userId: number;
  username: string;
  shiftId?: number | null;
  kind: OwnerAlertVelocityKind;
  amount: number;
  docNo?: string;
  branchName?: string | null;
  moneyDigits?: number;
  occurredAt?: Date;
}

/**
 * Pure runtime guard: Owner Alerts run EXCLUSIVELY in Cloud SaaS mode.
 * Never activates in Electron, Portable, LAN client, or local self-contained runtimes.
 */
export function isCloudSaasOwnerAlertsRuntime(): boolean {
  if (process.env.IS_ELECTRON === 'true') return false;
  if (process.env.PORTABLE_MODE === 'true') return false;
  if (process.env.ELECTRON_RUNTIME_MODE === 'lan_client') return false;
  if (isDesktopRuntimeMode(process.env.APP_MODE)) return false;
  return true;
}

/**
 * Shared port decoupling core domain modules (sales, returns, inventory, cash-drawer)
 * from OwnerAlertsModule to keep cross-module coupling at zero (`module-boundary.spec.ts`).
 */
export abstract class OwnerAlertPort {
  abstract enqueueSaleCancelled(trx: OwnerAlertDbHandle, input: SaleCancelledAlertInput): Promise<void>;
  abstract enqueueSaleReturn(trx: OwnerAlertDbHandle, input: SaleReturnAlertInput): Promise<void>;
  abstract enqueueSaleDiscountAndCost(trx: OwnerAlertDbHandle, input: SaleDiscountOrCostAlertInput): Promise<void>;
  abstract enqueueNegativeStock(trx: OwnerAlertDbHandle, input: NegativeStockAlertInput): Promise<void>;
  abstract enqueueShiftCloseAndShortage(trx: OwnerAlertDbHandle, input: ShiftCloseAlertInput): Promise<void>;
  abstract recordPostCommitVelocity(input: VelocityPostCommitInput): void;
  abstract enqueueVanRadar(trx: OwnerAlertDbHandle, input: VanRadarAlertInput): Promise<void>;
  abstract consumeShiftVelocitySummary(
    tenantId: string,
    userId: number,
    shiftId: number,
  ): OwnerAlertShiftVelocitySummary;
  // Optional default no-op so existing test mocks of OwnerAlertPort stay compatible.
  async enqueueCashGovernanceAlert(_trx: OwnerAlertDbHandle, _input: CashGovernanceAlertInput): Promise<void> {
    return;
  }
}
