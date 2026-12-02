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
 * Fact-of-Sale Stock Gate for POS Offline Sync:
 * When a sale occurred offline (`isOfflineSyncSale === true`), the customer already paid
 * cash/card and physically left the store with the goods hours ago. Rejecting the sync with
 * `INSUFFICIENT_STOCK` hides collected cash from the drawer and deadlocks shift closing.
 * Instead, an offline synced sale permits negative stock deduction and emits a structured
 * shortfall record for manager inventory reconciliation and `pos_audit_events`.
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
  const baseAllowsNegative = Boolean(params.allowNegativeStockSales || params.hasBom || params.isService);
  if (baseAllowsNegative || params.availableStockQty >= params.requiredQty) {
    return {
      allowSale: true,
      allowNegativeMovement: baseAllowsNegative,
      shortfall: null,
    };
  }

  if (params.isOfflineSyncSale) {
    const deficitQty = Number((params.requiredQty - params.availableStockQty).toFixed(3));
    return {
      allowSale: true,
      allowNegativeMovement: true,
      shortfall: {
        productId: params.productId,
        productName: params.productName,
        availableQty: params.availableStockQty,
        requiredQty: params.requiredQty,
        deficitQty,
      },
    };
  }

  return {
    allowSale: false,
    allowNegativeMovement: false,
    shortfall: null,
  };
}

/**
 * Evaluates whether a positive unit price sold on an offline POS receipt that drifted
 * from current server truth (e.g. HQ updated retail price during a branch internet outage)
 * should post at the collected receipt price with an explicit manager audit record.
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
  // Prevent forging an offline sync to sell zero-cost/service items for pennies (e.g. 0.01 on 1,000).
  const hasFloor = Number(params.costPrice || 0) > 0 || Number(params.minSellingPrice || 0) > 0;
  if (!hasFloor && allowed > 0 && provided < allowed * 0.5) {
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
