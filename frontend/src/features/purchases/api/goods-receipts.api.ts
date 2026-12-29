import { http } from '@/lib/http';
import { buildIdempotencyHeaders } from '@/lib/idempotency';

export interface GoodsReceiptLineItem {
  id?: number;
  productId: number;
  productName?: string;
  productSku?: string;
  purchaseOrderItemId?: number | null;
  orderedQty?: number;
  receivedQty: number;
  acceptedQty: number;
  rejectedQty?: number;
  rejectionReason?: string | null;
  batchNumber?: string | null;
  expiryDate?: string | null;
  manufacturingDate?: string | null;
  unitCost?: number;
  quarantineLocationId?: number | null;
  coaDocumentId?: number | null;
  overReceivedQty?: number;
  notes?: string | null;
}

export interface GoodsReceiptRecord {
  id: number;
  docNo: string;
  purchaseOrderId: number | null;
  poDocNo?: string | null;
  supplierId: number;
  supplierName: string;
  locationId: number;
  receivedAt: string;
  status: 'draft' | 'posted' | 'cancelled';
  pendingReview?: boolean;
  pendingReviewReason?: string | null;
  supplierDeliveryNoteRef?: string | null;
  grniJournalEntryId?: number | null;
  notes?: string | null;
  createdAt: string;
  lines?: GoodsReceiptLineItem[];
}

export interface CreateGoodsReceiptPayload {
  purchaseOrderId?: number | null;
  supplierId: number;
  locationId?: number;
  supplierDeliveryNoteRef?: string | null;
  receivedAt?: string;
  notes?: string | null;
  // INV-SHIPPING-ALLOCATION: freight (shipping) on this receipt,
  // allocated to item cost at posting time. Absent or 0 means no
  // freight and the receipt posts exactly as before.
  freight?: number;
  lines: Array<{
    productId: number;
    purchaseOrderItemId?: number | null;
    orderedQty?: number;
    receivedQty: number;
    acceptedQty: number;
    rejectedQty?: number;
    rejectionReason?: string | null;
    batchNumber?: string | null;
    expiryDate?: string | null;
    manufacturingDate?: string | null;
    unitCost?: number;
    quarantineLocationId?: number | null;
    coaDocumentId?: number | null;
    notes?: string | null;
  }>;
}

export interface VerifyThreeWayMatchPayload {
  tolerancePercentage?: number;
  isServiceItem?: boolean;
  serviceCompletionRef?: string;
  allowOverride?: boolean;
  overrideScope?: 'price_only' | 'full';
  overrideReason?: string;
}

/** Mirrors the backend three-way-match engine result exactly. */
export interface ThreeWayMatchResult {
  overallStatus: string;
  isValidForPosting: boolean;
  totalInvoicedAmount: number;
  totalGrniClearing: number;
  totalPpv: number;
  totalVat: number;
  totalAccountsPayable: number;
  reconciliationDiscrepancy: number;
  tolerancePercentage: number;
  lines: Array<{
    productId: number;
    invoicedQty: number;
    acceptedGrnQty: number;
    priorInvoicedQty: number;
    cumulativeInvoicedQty: number;
    poUnitCost: number;
    invoicedUnitCost: number;
    priceDeltaPct: number;
    linePpv: number;
    status: string;
  }>;
  blockingReasons: string[];
  blockingCodes: string[];
}

/**
 * A failed match is a 422 refusal carrying the computed result, so the
 * modal can show the lines and offer the manager override instead of
 * a dead-end error toast.
 */
export function extractThreeWayMatchResult(err: unknown): ThreeWayMatchResult | null {
  const details = (err as { details?: unknown })?.details as
    | { error?: { matchResult?: unknown }; matchResult?: unknown }
    | undefined;
  const candidate = details?.error?.matchResult ?? details?.matchResult;
  if (candidate && typeof candidate === 'object' && 'overallStatus' in candidate) {
    return candidate as ThreeWayMatchResult;
  }
  return null;
}

export const goodsReceiptsApi = {
  list: (params?: { supplierId?: number; status?: string; search?: string }) => {
    const searchParams = new URLSearchParams();
    if (params?.supplierId) searchParams.set('supplierId', String(params.supplierId));
    if (params?.status) searchParams.set('status', params.status);
    if (params?.search) searchParams.set('search', params.search);
    const qs = searchParams.toString();
    return http<GoodsReceiptRecord[]>(`/api/goods-receipts${qs ? `?${qs}` : ''}`);
  },

  getById: (id: number) => http<GoodsReceiptRecord>(`/api/goods-receipts/${id}`),

  create: (data: CreateGoodsReceiptPayload, idempotencyKey?: string) =>
    http<GoodsReceiptRecord>('/api/goods-receipts', {
      method: 'POST',
      body: JSON.stringify(data),
      headers: buildIdempotencyHeaders(idempotencyKey),
    }),

  post: (id: number, idempotencyKey?: string) =>
    http<{ success: boolean; grnId: number; grniJournalEntryId: number; message: string }>(
      `/api/goods-receipts/${id}/post`,
      {
        method: 'POST',
        headers: buildIdempotencyHeaders(idempotencyKey),
      },
    ),

  verifyThreeWayMatch: (purchaseId: number, data?: VerifyThreeWayMatchPayload, idempotencyKey?: string) =>
    http<ThreeWayMatchResult>(`/api/goods-receipts/purchases/${purchaseId}/verify-three-way-match`, {
      method: 'POST',
      body: JSON.stringify(data || {}),
      headers: buildIdempotencyHeaders(idempotencyKey),
    }),
};
