import type { Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import type {
  BelowCostSaleLine,
  ManualPriceReductionLine,
  OwnerAlertPort,
} from '../../../common/utils/owner-alert.port';
import type { AllocatedInvoiceLine } from '../engines/invoice-discount.engine';

export interface SaleOwnerAlertLineLike {
  productId: number;
  productName?: string;
  isService?: boolean;
  qty: number;
  unitPrice?: number;
  costPrice: number;
  lineDiscount?: number;
}

export interface SaleOwnerAlertVelocityMeta {
  manualDiscountAmount: number;
  priceEditTotal: number;
  docNo: string;
  branchName: string | null;
  moneyDigits: number;
}

function roundDecimal(value: number, digits: number): number {
  const factor = Math.pow(10, digits);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function buildManualPriceReductionLine(params: {
  productId: number;
  productName: string;
  qty: number;
  allowedUnitPrice: number;
  providedUnitPrice: number;
  moneyDigits: number;
}): ManualPriceReductionLine | null {
  const allowed = Number(params.allowedUnitPrice || 0);
  const provided = Number(params.providedUnitPrice || 0);
  const qty = Math.max(0, Number(params.qty || 0));
  if (!(allowed > 0.0001) || !(qty > 0) || !(provided + 0.0001 < allowed)) return null;
  const digits = params.moneyDigits === 3 ? 3 : 2;
  const reductionAmount = roundDecimal((allowed - provided) * qty, digits);
  const reductionPct = roundDecimal(((allowed - provided) / allowed) * 100, 2);
  return {
    productId: params.productId,
    productName: params.productName,
    qty,
    allowedUnitPrice: roundDecimal(allowed, digits),
    providedUnitPrice: roundDecimal(provided, digits),
    reductionAmount,
    reductionPct,
  };
}

export function extractStrictBelowCostLines(
  preparedItems: SaleOwnerAlertLineLike[],
  allocationByItem: Map<any, AllocatedInvoiceLine>,
  moneyDigits: number,
): BelowCostSaleLine[] {
  const factor = Math.pow(10, moneyDigits === 3 ? 3 : 2);
  const round = (v: number) => Math.round((v + Number.EPSILON) * factor) / factor;
  const below: BelowCostSaleLine[] = [];
  for (const item of preparedItems) {
    if (item.isService) continue;
    const qty = Math.max(0, Number(item.qty || 0));
    const unitCost = Math.max(0, Number(item.costPrice || 0));
    if (qty <= 0 || unitCost <= 0) continue;
    const alloc = allocationByItem.get(item);
    if (!alloc) continue;
    const totalCost = round(unitCost * qty);
    const netLineTotal = round(Number(alloc.netLineTotal || 0));
    if (netLineTotal + 0.001 < totalCost) {
      below.push({
        productId: Number(item.productId),
        productName: String(item.productName || `#${item.productId}`),
        qty,
        unitCost: round(unitCost),
        netLineTotal,
        totalCost,
        lossAmount: round(totalCost - netLineTotal),
      });
    }
  }
  return below;
}

export function computeMaxSingleLineDiscountPct(
  items: Array<{ qty?: number; price?: number; lineDiscount?: number }>,
): number {
  let maxPct = 0;
  for (const item of items) {
    const lineDisc = Math.max(0, Number(item.lineDiscount || 0));
    if (lineDisc <= 0.0001) continue;
    const gross = Math.max(0, Number(item.qty || 0) * Number(item.price || 0));
    const pct = gross > 0.0001 ? (lineDisc / gross) * 100 : 100;
    if (pct > maxPct) maxPct = pct;
  }
  return roundDecimal(maxPct, 2);
}

export async function emitSaleOwnerAlertsInTrx(
  ownerAlerts: OwnerAlertPort | undefined,
  trx: Transaction<Database>,
  params: {
    tenantId: string;
    accountId: string;
    saleId: number;
    docNo: string;
    isEdit?: boolean;
    subtotal: number;
    total: number;
    manualHeaderDiscount: number;
    lineDiscountTotal: number;
    rawItems: Array<{ qty?: number; price?: number; lineDiscount?: number }>;
    preparedItems: SaleOwnerAlertLineLike[];
    allocationByItem: Map<any, AllocatedInvoiceLine>;
    manualPriceReductions: ManualPriceReductionLine[];
    auth: AuthContext;
    approvedByName?: string | null;
    branchName?: string | null;
    moneyDigits: number;
    occurredAt?: Date;
  },
): Promise<SaleOwnerAlertVelocityMeta> {
  const manualHeader = Math.max(0, Number(params.manualHeaderDiscount || 0));
  const lineDisc = Math.max(0, Number(params.lineDiscountTotal || 0));
  const priceEditTotal = params.manualPriceReductions.reduce((s, r) => s + Number(r.reductionAmount || 0), 0);
  const meta: SaleOwnerAlertVelocityMeta = {
    manualDiscountAmount: manualHeader + lineDisc,
    priceEditTotal,
    docNo: params.docNo,
    branchName: params.branchName ?? null,
    moneyDigits: params.moneyDigits,
  };
  if (!ownerAlerts) return meta;

  const belowCostLines = extractStrictBelowCostLines(params.preparedItems, params.allocationByItem, params.moneyDigits);
  const maxSingleLineDiscountPct = computeMaxSingleLineDiscountPct(params.rawItems);

  await ownerAlerts.enqueueSaleDiscountAndCost(trx, {
    tenantId: params.tenantId,
    accountId: params.accountId,
    saleId: params.saleId,
    docNo: params.docNo,
    isEdit: params.isEdit,
    subtotal: params.subtotal,
    grossDiscountBase: params.subtotal + lineDisc,
    total: params.total,
    manualHeaderDiscount: manualHeader,
    lineDiscountTotal: lineDisc,
    maxSingleLineDiscountPct,
    manualPriceReductions: params.manualPriceReductions,
    belowCostLines,
    actorId: params.auth.userId,
    actorName: params.auth.username,
    approvedByName: params.approvedByName,
    branchName: params.branchName,
    moneyDigits: params.moneyDigits,
    occurredAt: params.occurredAt,
  });

  return meta;
}

export function recordSalePostCommitVelocity(
  ownerAlerts: OwnerAlertPort | undefined,
  params: {
    tenantId: string;
    accountId: string;
    auth: AuthContext;
    shiftId?: number | null;
    meta: SaleOwnerAlertVelocityMeta | null;
  },
): void {
  if (!ownerAlerts || !params.meta) return;
  if (params.meta.manualDiscountAmount > 0.0001) {
    ownerAlerts.recordPostCommitVelocity({
      tenantId: params.tenantId,
      accountId: params.accountId,
      userId: params.auth.userId,
      username: params.auth.username,
      shiftId: params.shiftId,
      kind: 'discount',
      amount: params.meta.manualDiscountAmount,
      docNo: params.meta.docNo,
      branchName: params.meta.branchName,
      moneyDigits: params.meta.moneyDigits,
    });
  }
  if (params.meta.priceEditTotal > 0.0001) {
    ownerAlerts.recordPostCommitVelocity({
      tenantId: params.tenantId,
      accountId: params.accountId,
      userId: params.auth.userId,
      username: params.auth.username,
      shiftId: params.shiftId,
      kind: 'price_edit',
      amount: params.meta.priceEditTotal,
      docNo: params.meta.docNo,
      branchName: params.meta.branchName,
      moneyDigits: params.meta.moneyDigits,
    });
  }
}
