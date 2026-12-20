// Collection (cash + returns) for the van sales mobile page — pure move
// of the col* state, the record-collection mutation, the submit handler,
// the collection tab, and the collection receipt modal.
// The facade calls the hook once and passes hook values as props; the
// collection tab takes the trip data, the customer list, the visit state,
// and the trip-start mutation as props, and the receipt modal takes the
// trip data as a prop.
import { useTranslation } from 'react-i18next';
import React, { useState, useRef } from 'react';
import {useMutation, type QueryClient} from '@tanstack/react-query';
import { vanSalesApi, VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import { Button } from '@/shared/ui/button';
import { ReceiptIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { vanOfflineDb } from '@/features/delivery-reps/offline/van-sales-offline.db';
import { VanCollectionTab } from '@/features/delivery-reps/components/VanCollectionTab';
import { VanCollectionReceiptModal } from '@/features/delivery-reps/components/VanCollectionReceiptModal';
import { VanCollectionReceiptData } from '@/features/delivery-reps/utils/van-collection-receipt.utils';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';

export type VanActiveVisit = {
  customerId: number;
  customerName: string;
  startedAt: number;
  startedTimeStr?: string;
  latitude?: number;
  longitude?: number;
  // P7 (RC-10): the server visit id from checkInVisit — ending the
  // visit calls checkOutVisit on it. Absent when the check-in never
  // reached the server (offline) or for a visit restored from an
  // older localStorage entry written before this field existed.
  visitId?: number;
} | null;

export interface UseVanCollectionDeps {
  session: { token: string; rep: DriverPortalUser } | null;
  queryClient: QueryClient;
  setPendingSyncCount: React.Dispatch<React.SetStateAction<number>>;
  showAlert: (type: 'success' | 'error' | 'warning' | 'info', message: string) => void;
  data: VanActiveTripResponse | undefined;
  allAvailableCustomers: any[];
  activeVisit: VanActiveVisit;
}

export function useVanCollection({ session, queryClient, setPendingSyncCount, showAlert, data, allAvailableCustomers, activeVisit }: UseVanCollectionDeps) {
  const [colCustomerId, setColCustomerId] = useState<number | ''>('');
  const [colAmount, setColAmount] = useState<string>('');
  const [colPaymentMethod, setColPaymentMethod] = useState<'cash' | 'instapay' | 'vodafone_cash' | 'bank_transfer'>('cash');
  const [colTransferRef, setColTransferRef] = useState<string>('');
  const [colSupervisorPin, setColSupervisorPin] = useState<string>('');
  const [colSubMode, setColSubMode] = useState<'collection' | 'return'>('collection');
  const [colReturnCustomerId, setColReturnCustomerId] = useState<number | ''>('');

  const [lastCollectionReceipt, setLastCollectionReceipt] = useState<VanCollectionReceiptData | null>(null);

  const [isCollectionProcessing, setIsCollectionProcessing] = useState<boolean>(false);
  const isCollectionProcessingRef = useRef<boolean>(false);

  // Stable clientTxId (same pattern as useVanSettle's
  // useStableIdempotencyKey): a retry of the SAME collection after a
  // 502/503/504 — where the server may have committed but the
  // gateway lost the response — reuses the exact clientTxId, so the
  // backend deduplicates instead of collecting twice. The key
  // resets only on success (run() clears it, including the
  // offline-queue success) or when the amount/customer/method
  // fingerprint changes; releaseOnClientError stays off so no error
  // path mints a fresh id for the same amount. GPS/PIN are excluded
  // from the fingerprint: they can legitimately differ on a retry
  // and must not rotate the id.
  const collectionIdempotency = useStableIdempotencyKey();
  const recordCollectionAttempt = async (payload: any) => {
    const recordOffline = async () => {
      const cust = allAvailableCustomers.find((c) => Number(c.id) === Number(payload.customerId));
      // The SAME clientTxId as the online attempt: if the server
      // committed but the response was lost, the sync replay is
      // deduplicated instead of collecting twice. A supervisor PIN
      // makes the recorder refuse with the online-required message
      // (approval is verified online only, never stored).
      const offRes = await vanOfflineDb.recordOfflineCollection({
        clientTxId: payload.clientTxId,
        tripId: payload.tripId,
        customerId: payload.customerId,
        customerName: cust?.name || 'العميل',
        amount: payload.amount,
        note: payload.notes,
        paymentMethod: payload.paymentMethod,
        transferReference: payload.transferReference,
        supervisorOverridePin: payload.supervisorOverridePin,
        gpsLat: payload.gpsLat,
        gpsLng: payload.gpsLng,
      } as Parameters<typeof vanOfflineDb.recordOfflineCollection>[0]);
      return {
        ok: true,
        receiptNo: offRes.docNo,
        amount: payload.amount,
        customerName: cust?.name || 'العميل',
        newBalance: Math.max(0, (cust?.balance || 0) - payload.amount),
        isOffline: true,
      };
    };
    const isActuallyOffline = typeof navigator !== 'undefined' && !navigator.onLine;
    if (isActuallyOffline) {
      return recordOffline();
    }
    try {
      return await vanSalesApi.recordCollection(payload);
    } catch (err: any) {
      const isNetworkErr =
        !err?.status ||
        err?.status === 0 ||
        err?.message?.toLowerCase().includes('failed to fetch');
      if (isNetworkErr) {
        return recordOffline();
      }
      throw err;
    }
  };

  const recordCollectionMutation = useMutation({
    networkMode: 'always',
    mutationFn: async (payload: any) =>
      collectionIdempotency.run(
        (key) => recordCollectionAttempt({ ...payload, clientTxId: `van_col_${key}` }),
        {
          scope: `van-collection:${payload.tripId}`,
          fingerprint: JSON.stringify({
            tripId: payload.tripId,
            customerId: payload.customerId,
            amount: payload.amount,
            paymentMethod: payload.paymentMethod,
            transferReference: payload.transferReference,
          }),
          releaseOnClientError: false,
        },
      ),
    onSuccess: (res: any) => {
      vanOfflineDb.getPendingCount().then(setPendingSyncCount);
      if (res?.isOffline) {
        toast.success(`تم حفظ التحصيل أوفلاين #${res.receiptNo} بمبلغ ${res.amount} ${getGlobalCurrencySymbol()} وسيتم ترحيله آلياً.`);
      } else {
        showAlert('success', `تم تسجيل تحصيل ${res.amount} ${getGlobalCurrencySymbol()} من "${res.customerName}"، الرصيد المتبقي: ${res.newBalance} ${getGlobalCurrencySymbol()}`);
      }

      const matchedCust = allAvailableCustomers.find((c) => String(c.id) === String(colCustomerId));
      const amountNum = Number(res?.amount || colAmount || 0);
      const newBalNum = Number(res?.newBalance ?? Math.max(0, Number(matchedCust?.balance || 0) - amountNum));
      const prevBalNum = Number(res?.previousBalance ?? (matchedCust?.balance != null ? Number(matchedCust.balance) : (newBalNum + amountNum)));

      setLastCollectionReceipt({
        receiptNo: res?.receiptNo || `REC-${Date.now().toString().slice(-6)}`,
        amount: amountNum,
        previousBalance: prevBalNum,
        newBalance: newBalNum,
        customerName: res?.customerName || matchedCust?.name || 'العميل',
        customerPhone: matchedCust?.phone || '',
        customerCode: matchedCust?.customerCode || '',
        customerAddress: (matchedCust as any)?.district || (matchedCust as any)?.route || (matchedCust as any)?.address || '',
        repName: data?.trip?.repName || (session?.rep as any)?.name || 'مندوب التوزيع',
        vehiclePlate: data?.assignedVehicle?.plateNumber || data?.trip?.vehiclePlate || '',
        warehouseName: data?.trip?.sourceWarehouseName || '',
        date: new Date().toISOString(),
        isOffline: Boolean(res?.isOffline),
      });

      setColAmount('');
      setColCustomerId('');
      setColPaymentMethod('cash');
      setColTransferRef('');
      setColSupervisorPin('');
      queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
      queryClient.invalidateQueries({ queryKey: ['driver-itinerary'] });
      queryClient.invalidateQueries({ queryKey: ['driver-sales-history'] });
    },
    onError: (err: any) => showAlert('error', err?.message || 'فشل تسجيل التحصيل'),
    onSettled: () => {
      isCollectionProcessingRef.current = false;
      setIsCollectionProcessing(false);
    },
  });

  // INV-VAN-COLLECTION-GUARD-CONTINUATION: the collection submit body,
  // extracted so the visit guard can pass it as handleStartVisit's
  // onSuccess continuation instead of discarding the submit. It
  // deliberately performs NO visit check of its own: the flag-OFF
  // branch calls onSuccess synchronously, before React re-renders, so
  // a re-check here would still see activeVisit === null and refuse
  // again. The caller (onSubmitCollection) owns the busy/validation/
  // visit gates; this runs only after they pass or via the visit
  // continuation.
  const submitCollection = async () => {
    if (!data?.trip) return;
    isCollectionProcessingRef.current = true;
    setIsCollectionProcessing(true);

    // No clientTxId minted here: recordCollectionMutation owns the
    // stable one (reused on a 502/503/504 retry of the same amount,
    // reset only on success/amount change).

    // INV-VAN-COLLECTION-GPS: the capture failure is surfaced, never
    // swallowed — the old `catch {}` turned a desktop geolocation
    // denial into undefined coordinates, and the active-visit
    // fallback was undefined too (a visit started with the GPS flag
    // off carries no coordinates), so the voucher was recorded with
    // no GPS and nobody was told. The error wording mirrors
    // requestGpsPosition in useVanVisit.
    const gpsRequired = session?.rep?.permissions?.require_gps_on_visit !== false;
    let gpsLat: number | undefined;
    let gpsLng: number | undefined;
    let gpsFailure: string | null = null;
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      gpsFailure = 'خدمة تحديد المواقع (GPS) غير مدعومة على هذا الجهاز أو المتصفح.';
    } else {
      try {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { timeout: 3500, enableHighAccuracy: true });
        });
        gpsLat = pos.coords.latitude;
        gpsLng = pos.coords.longitude;
      } catch (err: any) {
        if (err?.code === 1) {
          gpsFailure = 'تم رفض إذن الوصول للموقع الجغرافي في المتصفح. يرجى تفعيل إذن الموقع.';
        } else if (err?.code === 2) {
          gpsFailure = 'خدمة الـ GPS غير مفعّلة في الهاتف أو يتعذر استقبال إشارة الأقمار الصناعية.';
        } else if (err?.code === 3) {
          gpsFailure = 'انتهت مهلة التقاط الموقع الجغرافي. تأكد من تفعيل الـ GPS بالهاتف ثم أعد المحاولة.';
        } else {
          gpsFailure = 'خدمة تحديد المواقع (GPS) مقفولة أو يتعذر التقاط الإحداثيات.';
        }
      }
    }
    const finalGpsLat = gpsLat ?? activeVisit?.latitude;
    const finalGpsLng = gpsLng ?? activeVisit?.longitude;
    if (finalGpsLat == null || finalGpsLng == null) {
      if (gpsRequired) {
        // Block: the server refuses a GPS-less collection for this
        // rep anyway — refuse here, with the reason, so the rep can
        // retry (tap submit again after enabling GPS) instead of
        // watching a silent server refusal.
        showAlert('error', `${gpsFailure || 'تعذّر تحديد موقع GPS.'} لم يتم تسجيل سند التحصيل — فعّل الـ GPS ثم أعد المحاولة.`);
        isCollectionProcessingRef.current = false;
        setIsCollectionProcessing(false);
        return;
      }
      showAlert('warning', `${gpsFailure || 'تعذّر تحديد موقع GPS.'} سيُسجَّل السند بدون إحداثيات.`);
    }
    try {
      recordCollectionMutation.mutate({
        tripId: data.trip.id,
        customerId: Number(colCustomerId),
        amount: Number(colAmount),
        paymentMethod: colPaymentMethod,
        transferReference: colPaymentMethod !== 'cash' && colTransferRef.trim() ? colTransferRef.trim() : undefined,
        supervisorOverridePin: colPaymentMethod !== 'cash' && colSupervisorPin.trim() ? colSupervisorPin.trim() : undefined,
        gpsLat: finalGpsLat,
        gpsLng: finalGpsLng,
      });
    } catch (err) {
      isCollectionProcessingRef.current = false;
      setIsCollectionProcessing(false);
    }
  };

  return {
    colCustomerId,
    setColCustomerId,
    colAmount,
    setColAmount,
    colPaymentMethod,
    setColPaymentMethod,
    colTransferRef,
    setColTransferRef,
    colSupervisorPin,
    setColSupervisorPin,
    colSubMode,
    setColSubMode,
    colReturnCustomerId,
    setColReturnCustomerId,
    lastCollectionReceipt,
    setLastCollectionReceipt,
    isCollectionProcessing,
    setIsCollectionProcessing,
    isCollectionProcessingRef,
    recordCollectionMutation,
    submitCollection,
  };
}

export interface CollectionTabProps {
  collection: ReturnType<typeof useVanCollection>;
  data: VanActiveTripResponse | undefined;
  allAvailableCustomers: any[];
  activeVisit: VanActiveVisit;
  handleStartVisit: (customerId: number, customerName: string, onSuccess?: () => void) => Promise<void>;
  session: { token: string; rep: DriverPortalUser } | null;
  startTripMutation: { mutate: (...args: any[]) => void; isPending: boolean };
  showAlert: (type: 'success' | 'error' | 'warning' | 'info', message: string) => void;
}

export const CollectionTab: React.FC<CollectionTabProps> = ({
  collection,
  data,
  allAvailableCustomers,
  activeVisit,
  handleStartVisit,
  session,
  startTripMutation,
  showAlert,
}) => {
  const { t: __t } = useTranslation();
  const {
    colCustomerId,
    setColCustomerId,
    colAmount,
    setColAmount,
    colPaymentMethod,
    setColPaymentMethod,
    colTransferRef,
    setColTransferRef,
    colSupervisorPin,
    setColSupervisorPin,
    colSubMode,
    colReturnCustomerId,
    isCollectionProcessing,
    isCollectionProcessingRef,
    recordCollectionMutation,
    submitCollection,
  } = collection;
  return (
    <>
            {/* TAB CONTENT: COLLECTION */}
              {data?.hasActiveTrip ? (
                <VanCollectionTab
                  tripId={data.trip!.id}
                  customers={allAvailableCustomers}
                  colCustomerId={colCustomerId}
                  onColCustomerChange={setColCustomerId}
                  colAmount={colAmount}
                  onColAmountChange={setColAmount}
                  colPaymentMethod={colPaymentMethod}
                  onColPaymentMethodChange={setColPaymentMethod}
                  colTransferRef={colTransferRef}
                  onColTransferRefChange={setColTransferRef}
                  colSupervisorPin={colSupervisorPin}
                  onColSupervisorPinChange={setColSupervisorPin}
                  initialSubMode={colSubMode}
                  initialReturnCustomerId={colReturnCustomerId}
                  onSubmitCollection={async () => {
                    if (isCollectionProcessingRef.current || recordCollectionMutation.isPending) {
                      return;
                    }
                    // R10-P0-3 / C6(b): a negative collection must never
                    // leave the UI. Number('-100') is -100 (truthy), so
                    // the old `!Number(colAmount)` check passed it and
                    // the submit reached the server (which refuses 400 /
                    // 422) — and the offline queue — instead of being
                    // refused here with a reason. The remaining balance
                    // is the max: the server caps a collection at the
                    // customer's total debt, so an amount above it is
                    // refused here too, naming both amounts.
                    const colAmountNum = Number(colAmount);
                    if (!colCustomerId || !Number.isFinite(colAmountNum) || colAmountNum <= 0) {
                      showAlert('error', __t('delivery_reps.van_sales_mobile_page.s174', __t('delivery_reps.van_sales_mobile_page.s174', "يرجى اختيار العميل وإدخال مبلغ تحصيل أكبر من صفر")));
                      return;
                    }
                    const colCustomer = allAvailableCustomers.find((c) => Number(c.id) === Number(colCustomerId));
                    const colCustomerBalance = Number(colCustomer?.balance || 0);
                    if (colCustomerBalance > 0 && colAmountNum > colCustomerBalance) {
                      showAlert('error', `المبلغ (${colAmountNum} ج.م) يتجاوز المديونية الحالية (${colCustomerBalance} ج.م) — لا يمكن إثبات تحصيل أكبر من الدين`);
                      return;
                    }
                    if (colCustomerId && (!activeVisit || activeVisit.customerId !== Number(colCustomerId))) {
                      const cust = allAvailableCustomers.find((c) => c.id === Number(colCustomerId));
                      // INV-VAN-COLLECTION-GUARD-CONTINUATION: the submit
                      // is passed as handleStartVisit's onSuccess — the
                      // old code started the visit and discarded the
                      // submit, so the first attempt after every sale
                      // (which auto-ends the visit) never recorded.
                      // The GPS warning shows only when GPS is actually
                      // mandatory for this rep (flag !== false).
                      if (session?.rep?.permissions?.require_gps_on_visit !== false) {
                        showAlert('warning', `يلزم تفعيل الـ GPS وبدء زيارة العميل "${cust?.name || ''}" أولاً لتسجيل سند التحصيل.`);
                      }
                      if (cust) {
                        handleStartVisit(Number(colCustomerId), cust.name, () => {
                          void submitCollection();
                        });
                      }
                      return;
                    }

                    await submitCollection();
                  }}
                  isSubmitting={isCollectionProcessing || recordCollectionMutation.isPending}
                  onReturnSuccess={(docNo, amount) => {
                    showAlert('success', `تم رفع إذن المرتجع #${docNo} بقيمة ${amount.toFixed(2)} ${getGlobalCurrencySymbol()} للإدارة بنجاح`);
                  }}
                />
              ) : (
                <div style={{ backgroundColor: '#ffffff', borderRadius: '16px', border: '1px solid #e2e8f0', padding: '36px 20px', textAlign: 'center' }}>
                  <div style={{ width: '56px', height: '56px', backgroundColor: '#ecfdf5', borderRadius: '14px', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 12px' }}>
                    <ReceiptIcon size={28} color="#059669" />
                  </div>
                  <h3 style={{ fontSize: '16px', fontWeight: 800, color: '#0f172a', margin: '0 0 6px' }}>{__t('delivery_reps.van_sales_mobile_page.s175', __t('delivery_reps.van_sales_mobile_page.s175', "تحصيل المديونيات والمرتجعات"))}</h3>
                  <p style={{ fontSize: '12.5px', color: '#64748b', margin: '0 auto 16px', maxWidth: '380px', lineHeight: 1.5 }}>
                    {__t('delivery_reps.van_sales_mobile_page.s176', __t('delivery_reps.van_sales_mobile_page.s176', "لبدء تسجيل سندات القبض والتحصيل النقدي من العملاء، يرجى بدء رحلة التوزيع أولاً."))}
                  </p>
                  <Button
                    variant="primary"
                    onClick={() => startTripMutation.mutate()}
                    disabled={startTripMutation.isPending}
                    style={{ backgroundColor: '#170e5e', color: '#ffffff', fontSize: '12.5px', fontWeight: 800 }}
                  >
                    {startTripMutation.isPending ? __t('delivery_reps.van_sales_mobile_page.s177', __t('delivery_reps.van_sales_mobile_page.s177', "جاري بدء الرحلة...")) : __t('delivery_reps.van_sales_mobile_page.s178', __t('delivery_reps.van_sales_mobile_page.s178', "بدء رحلة التوزيع الآن"))}
                  </Button>
                </div>
              )}
    </>
  );
};

export interface CollectionReceiptModalProps {
  collection: ReturnType<typeof useVanCollection>;
  data: VanActiveTripResponse | undefined;
}

export const CollectionReceiptModal: React.FC<CollectionReceiptModalProps> = ({ collection, data }) => {
  const { t: __t } = useTranslation();
  const { lastCollectionReceipt, setLastCollectionReceipt } = collection;
  return (
    <>
      {/* Field Collection Receipt Modal */}
      {lastCollectionReceipt && (
        <VanCollectionReceiptModal
          receipt={lastCollectionReceipt}
          onClose={() => setLastCollectionReceipt(null)}
          storeName={data?.trip?.sourceWarehouseName || __t('delivery_reps.van_sales_mobile_page.s184', __t('delivery_reps.van_sales_mobile_page.s184', "إدارة التوزيع والتحصيل الميداني"))}
        />
      )}
    </>
  );
};
