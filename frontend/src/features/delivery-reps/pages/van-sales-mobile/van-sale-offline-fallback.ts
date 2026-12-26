/*
 * Offline fallback for a van sale submit — pure move out of
 * useVanSale.tsx (file-size cap): queue the sale in the offline
 * outbox under the SAME clientTxId as the online attempt, so a
 * gateway-lost response that actually committed is deduplicated
 * on sync instead of issuing a second invoice. A supervisor PIN
 * makes the recorder refuse (approval is verified online only,
 * never stored).
 */
import { vanSalesApi, type VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import { vanOfflineDb } from '@/features/delivery-reps/offline/van-sales-offline.db';
import { assertNoSupervisorPinForOffline } from '@/features/delivery-reps/offline/van-offline-serializers';

export async function recordOfflineSaleFallback(
  payload: Parameters<typeof vanSalesApi.executeSale>[0],
  data: VanActiveTripResponse | undefined,
) {
  assertNoSupervisorPinForOffline(payload); // supervisor PIN is online-only
  const offRes = await vanOfflineDb.recordOfflineSale({
    tripId: payload.tripId,
    clientTxId: payload.clientTxId,
    priceProof: payload.priceProof,
    customerId: payload.customerId,
    customerName: payload.customerName,
    customerPhone: payload.customerPhone,
    items: payload.items.map((it) => ({ ...it, unitPrice: Number(it.unitPrice ?? 0) })),
    paymentMethod: payload.paymentMethod,
    paidAmount: payload.paidAmount,
    cashDiscountAmount: payload.cashDiscountAmount,
    systemCashDiscountPercent: Number(data?.cashDiscountPercent || 0),
    taxRate: Number(data?.taxRate || 0), taxMode: data?.taxMode,
    subtotal: payload.subtotal,
    discount: payload.discount,
    notes: payload.notes,
    deliveryGpsLat: payload.deliveryGpsLat,
    deliveryGpsLng: payload.deliveryGpsLng,
    gpsMissingReason: payload.gpsMissingReason,
    visitStartedAt: payload.visitStartedAt,
    deliveryProofPhoto: payload.deliveryProofPhoto,
    cartonsCount: payload.packagingBreakdown?.cartonsCount,
    packagingBreakdown: payload.packagingBreakdown,
    transferReference: payload.transferReference,
    transferReceiptUrl: payload.transferReceiptUrl,
    recipientName: payload.recipientName,
    recipientPhone: payload.recipientPhone,
    recipientRole: payload.recipientRole,
    recipientSignature: payload.recipientSignature,
  });
  const cashPaid =
    offRes.cashPaid ??
    (payload.paymentMethod === 'cash'
      ? offRes.total
      : payload.paymentMethod === 'split'
        ? Number(payload.paidAmount || 0)
        : 0);
  const creditOwed =
    offRes.creditAmount ??
    (payload.paymentMethod === 'credit'
      ? offRes.total
      : payload.paymentMethod === 'split'
        ? Math.max(0, offRes.total - cashPaid)
        : 0);
  return {
    ok: true,
    saleId: -Date.now(),
    docNo: offRes.docNo,
    total: offRes.total,
    subtotal: offRes.subtotal,
    discount: offRes.discount,
    paymentMethod: payload.paymentMethod,
    customerName: payload.customerName || 'عميل نقدي',
    itemsCount: payload.items.length,
    cashPaid,
    creditOwed,
    isOffline: true,
    stockWarning: offRes.stockWarning,
  };
}
