import { validateOfflineCreatedAt } from '../../../common/utils/client-date-bounds.util';

export interface OfflineStockShortfallItem {
  productId: number;
  productName: string;
  availableQty: number;
  requiredQty: number;
  deficitQty: number;
}

export interface OfflinePriceDriftItem {
  productId: number;
  productName: string;
  soldUnitPrice: number;
  currentAllowedUnitPrice: number;
}

export interface ResolvedPosOfflineSyncIdentity {
  isOfflineSyncSale: boolean;
  offlineDocNo: string;
  offlineCreatedAt: Date | null;
  posTerminalCode: string | null;
  // INV-OFFLINE-SYNC-SERVER-TIMESTAMP: the server instant at sync
  // time (the `now` argument — this code runs on the server, so
  // `new Date()` here IS the server clock). Business decisions
  // (offer validity, the accounting date, the shift window, doc
  // numbering) use this instant, never the client-claimed
  // offlineCreatedAt, which stays stored as evidence only.
  serverSyncAt: Date;
}

/**
 * Resolves and validates the offline-sync identity of a POS sale payload upfront
 * before Phase 1..5 execute so stock reconciliation, price-drift
 * auditing, and shift matching share one identity. The client-claimed
 * offlineCreatedAt is validated (bounds only) and kept as evidence;
 * the business timestamp for the sync is the server instant.
 */
export function resolvePosOfflineSyncIdentity(
  payload: {
    offlineDocNo?: unknown;
    offlineCreatedAt?: unknown;
    terminalCode?: unknown;
    source?: unknown;
  },
  now: Date = new Date(),
): ResolvedPosOfflineSyncIdentity {
  const offlineDocNo = String(payload?.offlineDocNo || '').trim();
  const offlineCreatedAt = validateOfflineCreatedAt(payload?.offlineCreatedAt, now);
  const posTerminalCode = String(payload?.terminalCode || '').trim() || null;
  const isOfflineSyncSale = Boolean(offlineDocNo && offlineCreatedAt);

  return {
    isOfflineSyncSale,
    offlineDocNo,
    offlineCreatedAt,
    posTerminalCode,
    serverSyncAt: now,
  };
}

/**
 * S3 closure: a verified offline sale gets NO negative-stock
 * allowance. The fact-of-sale argument no longer mints stock: if
 * the balance cannot cover the line, the sync is refused like an
 * online sale (a tenant that explicitly enabled negative-stock
 * sales in settings keeps that authorised setting; BOM/service
 * lines keep theirs). The shortfall record is gone with the
 * allowance.
 */
export function decideOfflineSaleStockGate(params: {
  isOfflineSyncSale: boolean;
  allowNegativeStockSales: boolean;
  hasBom: boolean;
  isService: boolean;
  availableStockQty: number;
  requiredQty: number;
  productId: number;
  productName: string;
}): {
  allowSale: boolean;
  allowNegativeMovement: boolean;
  shortfall: OfflineStockShortfallItem | null;
} {
  void params.isOfflineSyncSale;
  const baseAllowsNegative = Boolean(params.allowNegativeStockSales || params.hasBom || params.isService);
  if (baseAllowsNegative || params.availableStockQty >= params.requiredQty) {
    return {
      allowSale: true,
      allowNegativeMovement: baseAllowsNegative,
      shortfall: null,
    };
  }
  return {
    allowSale: false,
    allowNegativeMovement: false,
    shortfall: null,
  };
}

/**
 * S3 closure: offline price drift is bounded by the normal
 * authorised discount cap (the tenant POS threshold, default 10%),
 * never a blanket 50% swallow. A collected price further below the
 * current allowed price than the cap refuses the sync; within the
 * cap it posts at the collected price with an audit record. The
 * selling-floor gate still applies separately.
 */
export function decideOfflineSalePriceDrift(params: {
  isOfflineSyncSale: boolean;
  providedUnitPrice: number;
  allowedUnitPrice: number;
  productId: number;
  productName: string;
  source?: string;
  costPrice?: number;
  minSellingPrice?: number;
  maxDriftPercent?: number;
}): {
  acceptWithAudit: boolean;
  drift: OfflinePriceDriftItem | null;
} {
  const provided = Number(params.providedUnitPrice || 0);
  const allowed = Number(params.allowedUnitPrice || 0);
  if (!params.isOfflineSyncSale || !(provided > 0) || !Number.isFinite(provided)) {
    return { acceptWithAudit: false, drift: null };
  }
  if (params.source === 'dashboard') {
    return { acceptWithAudit: false, drift: null };
  }
  const capPercent = Math.min(90, Math.max(0, Number(params.maxDriftPercent ?? 10)));
  if (allowed > 0 && provided < allowed * (1 - capPercent / 100) - 0.0001) {
    return { acceptWithAudit: false, drift: null };
  }
  if (Math.abs(provided - allowed) <= 0.0001) {
    return { acceptWithAudit: true, drift: null };
  }
  return {
    acceptWithAudit: true,
    drift: {
      productId: params.productId,
      productName: params.productName,
      soldUnitPrice: provided,
      currentAllowedUnitPrice: allowed,
    },
  };
}

/**
 * INV-POS-OFFLINE-DRIFT-COMBINED-DISCOUNT-CAP: drift accepted line
 * by line must not stack under a second full invoice discount.
 * Judged separately, a 100 item collected at 90 (10% drift, inside
 * the cap) plus a 10% invoice discount on the lowered 90 posted at
 * 81 — a 19% total discount with no PIN. The combined gate adds
 * the accepted drift amount back to both sides: total discount
 * (drift + unapproved line/invoice discount) over the undrifted
 * gross base, against the same cap the seller is held to online.
 * Drift alone inside the cap needs no PIN (the cashier did not
 * cause the price move); only the stack above the cap does. A
 * fixed-amount threshold judges the combined amount instead.
 */
export function decideOfflineCombinedDiscountGate(params: {
  isOfflineSyncSale: boolean;
  driftAmount: number;
  unapprovedDiscount: number;
  grossDiscountBase: number;
  capPercent: number;
  fixedCapAmount?: number | null;
  // Online sales reuse the gate with driftAmount = the cashier's manual price cuts.
  appliesToOnlineSale?: boolean;
}): { needsManagerPin: boolean; combinedDiscount: number; combinedPercent: number } {
  const drift = Math.max(0, Number(params.driftAmount || 0));
  const unapproved = Math.max(0, Number(params.unapprovedDiscount || 0));
  const combinedDiscount = drift + unapproved;
  const base = Math.max(0, Number(params.grossDiscountBase || 0)) + drift;
  const combinedPercent = base > 0 ? (combinedDiscount / base) * 100 : 0;
  if (!(params.isOfflineSyncSale || params.appliesToOnlineSale) || !(drift > 0.0001) || !(unapproved > 0.0001)) {
    return { needsManagerPin: false, combinedDiscount, combinedPercent };
  }
  const fixedCap = Number(params.fixedCapAmount || 0);
  if (fixedCap > 0) {
    return { needsManagerPin: combinedDiscount > fixedCap + 0.0001, combinedDiscount, combinedPercent };
  }
  const capPercent = Math.min(90, Math.max(0, Number(params.capPercent ?? 10)));
  return { needsManagerPin: combinedPercent > capPercent + 0.0001, combinedDiscount, combinedPercent };
}

export function formatOfflineReconciliationNoteTags(params: {
  shortfalls: OfflineStockShortfallItem[];
  priceDrifts: OfflinePriceDriftItem[];
}): string[] {
  const tags: string[] = [];
  if (params.shortfalls.length > 0) {
    const summary = params.shortfalls.map((s) => `${s.productName} (عجز ${s.deficitQty})`).join('، ');
    tags.push(`[تسوية مخزون أوفلاين للمراجعة: ${summary}]`);
  }
  if (params.priceDrifts.length > 0) {
    const summary = params.priceDrifts
      .map((d) => `${d.productName} (بيع بـ ${d.soldUnitPrice} مقابل ${d.currentAllowedUnitPrice})`)
      .join('، ');
    tags.push(`[فرق سعر أثناء الأوفلاين: ${summary}]`);
  }
  return tags;
}
