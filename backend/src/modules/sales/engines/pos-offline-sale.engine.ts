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
