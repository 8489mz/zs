// Visit tracking for the van sales mobile page — pure move of the
// active-visit state, the GPS-gated start and end visit handlers, the
// active-visit banner, the itinerary tab, and the mandatory GPS modal.
// The facade calls the hook once and passes hook values as props; the
// itinerary tab takes the trip data and the sale and collection setters
// as props, and the banner takes the tab router values as props.
import { captureVanGps, type VanGpsMissingReason } from '@/features/delivery-reps/utils/van-gps-cache';
import { useVanGpsWarmup } from '@/features/delivery-reps/utils/van-gps-warmup';
import { useTranslation } from 'react-i18next';
import React, { useState, useEffect, useRef } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { vanSalesApi, VanActiveTripResponse, VanCustomerItineraryItem } from '@/features/delivery-reps/api/van-sales.api';
import { DriverPortalUser } from '@/shared/api/delivery-reps.api';
import { ClockIcon, ReceiptIcon } from '@/shared/components/icons/AppIcons';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { VanItineraryTab } from '@/features/delivery-reps/components/VanItineraryTab';
import { VanGpsMandatoryModal } from '@/features/delivery-reps/components/VanGpsMandatoryModal';
import { correctedNow, resolveVanTimezone } from '@/features/delivery-reps/utils/van-clock';

export type VanMobileTabKey = 'cockpit' | 'itinerary' | 'inventory' | 'sale' | 'pre-sales' | 'sales-history' | 'collection' | 'fleet' | 'settle' | 'requisitions';

export interface UseVanVisitDeps {
  session: { token: string; rep: DriverPortalUser } | null;
  data: VanActiveTripResponse | undefined;
  // INV-VAN-MID-VISIT-SWITCH-GUARD: the cart the switch guard names
  // and clears. A ref, because the sale hook that owns the cart is
  // created after this hook — the page keeps .current fresh, and the
  // guard reads it at switch time.
  switchCart?: { current: { getItemCount: () => number; clear: () => void } };
}

export interface VanActiveVisit {
  customerId: number;
  customerName: string;
  startedAt: number;
  startedTimeStr?: string;
  latitude?: number;
  longitude?: number;
  // P7 (RC-10): the server visit id from checkInVisit — ending the
  // visit calls checkOutVisit on it. Absent when the check-in never
  // reached the server (offline).
  visitId?: number;
  // INV-VAN-ACTIVE-VISIT-SESSION-SCOPED: the visit belongs to ONE
  // tenant+rep. Live 2026-12-26: Peter's open visit (Emad tenant)
  // banner appeared for the trial rep in a different tenant after
  // logout/login on the same phone — the stored visit carried no
  // scope and restored for whoever opened the portal next.
  tenantId: string;
  repId: number;
}

/** Restore the stored visit ONLY for its own tenant+rep. A foreign
 * or legacy unscoped entry is wiped, never adopted — adopting it
 * leaks one client's customer into another rep's portal. */
function readScopedActiveVisit(
  session: UseVanVisitDeps['session'],
): VanActiveVisit | null {
  try {
    const saved = localStorage.getItem('zs_van_active_visit');
    if (!saved) return null;
    const parsed = JSON.parse(saved);
    if (
      !session?.rep ||
      parsed?.tenantId !== session.rep.tenantId ||
      Number(parsed?.repId) !== Number(session.rep.id)
    ) {
      localStorage.removeItem('zs_van_active_visit');
      return null;
    }
    return parsed as VanActiveVisit;
  } catch {
    return null;
  }
}

export function useVanVisit({ session, data, switchCart }: UseVanVisitDeps) {
  const { t: __t } = useTranslation();
  // Active Customer Visit Tracking
  const [activeVisit, setActiveVisit] = useState<VanActiveVisit | null>(() =>
    readScopedActiveVisit(session),
  );

  const [visitDurationSecs, setVisitDurationSecs] = useState<number>(() => {
    const restored = readScopedActiveVisit(session);
    return restored
      ? Math.max(0, Math.floor((Date.now() - restored.startedAt) / 1000))
      : 0;
  });

  // INV-VAN-ACTIVE-VISIT-SESSION-SCOPED: if the session identity
  // changes under a mounted portal (logout -> another rep/tenant
  // login), a visit from the previous identity must vanish with it
  // — in state AND storage — never ride into the next portal.
  const sessionTenantId = session?.rep?.tenantId;
  const sessionRepId = session?.rep?.id;
  useEffect(() => {
    if (
      activeVisit &&
      (activeVisit.tenantId !== sessionTenantId ||
        Number(activeVisit.repId) !== Number(sessionRepId))
    ) {
      setActiveVisit(null);
      try { localStorage.removeItem('zs_van_active_visit'); } catch {}
    }
  }, [activeVisit, sessionTenantId, sessionRepId]);

  // GPS Mandatory Check State for Store Visits
  const [isCheckingGps, setIsCheckingGps] = useState<boolean>(false);
  const [gpsBlockedModalOpen, setGpsBlockedModalOpen] = useState<boolean>(false);
  const [gpsBlockedInfo, setGpsBlockedInfo] = useState<{
    customerId: number;
    customerName: string;
    errorMessage?: string;
    reason?: VanGpsMissingReason;
    onSuccess?: () => void;
  } | null>(null);
  const isCheckingGpsRef = useRef(false);
  useVanGpsWarmup(Boolean(data?.trip?.id));

  // Ticker for active visit
  useEffect(() => {
    if (!activeVisit) {
      setVisitDurationSecs(0);
      return;
    }
    const updateDuration = () => {
      setVisitDurationSecs(Math.max(0, Math.floor((Date.now() - activeVisit.startedAt) / 1000)));
    };
    updateDuration();
    const interval = setInterval(updateDuration, 1000);
    return () => clearInterval(interval);
  }, [activeVisit]);

  const requestGpsPosition = async (): Promise<{ latitude: number; longitude: number }> => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      throw new Error('خدمة تحديد المواقع (GPS) غير مدعومة على هذا الجهاز أو المتصفح.');
    }
    const res = await captureVanGps({
      highAccuracyTimeoutMs: 26_000,
      coarseTimeoutMs: 4000,
      freshCacheMs: 120_000,
    });
    if (res.lat != null && res.lng != null) {
      return { latitude: res.lat, longitude: res.lng };
    }
    let msg = 'خدمة تحديد المواقع (GPS) مقفولة أو يتعذر التقاط الإحداثيات.';
    if (res.missingReason === 'denied') {
      msg = 'تم رفض إذن الوصول للموقع الجغرافي. يرجى تفعيل إذن الموقع للتطبيق أو المتصفح.';
    } else if (res.missingReason === 'unavailable') {
      msg = 'خدمة الـ GPS غير مفعّلة في الهاتف أو يتعذر استقبال إشارة الأقمار الصناعية.';
    } else if (res.missingReason === 'timeout') {
      msg = 'لم يصل موقع الجهاز خلال المهلة. لو خدمة الموقع مفتوحة، قف عند باب المحل أو في مكان مكشوف نصف دقيقة ثم أعد المحاولة.';
    }
    throw Object.assign(new Error(msg), { gpsReason: res.missingReason });
  };

  // INV-VAN-MID-VISIT-SWITCH-GUARD: the check-in is fire-and-forget,
  // so a server refusal surfaces here, not at the call site. A 409
  // means another visit is still open on the server — the server
  // refuses instead of auto-closing it, so the open row stays the
  // supervisor-visible "left open" signal. The local visit stays
  // (offline-style, no server id); the rep can still sell, and the
  // old visit stays open until it is closed server-side. Any other
  // failure stays silent, as before (offline check-in).
  const pendingCheckInRef = useRef<Promise<any> | null>(null);
  const attachServerVisit = (customerId: number, promise: Promise<any>) => {
    pendingCheckInRef.current = promise;
    promise
      .then((res: any) => {
        // P7: keep the server visit id — ending the visit calls
        // checkOutVisit on it (server stamps check-out + dwell).
        // The check-in is fire-and-forget, so a missing id just
        // means there is no server visit to close.
        if (res?.visitId) {
          setActiveVisit((prev) => {
            if (!prev || prev.customerId !== customerId) return prev;
            const withId = { ...prev, visitId: Number(res.visitId) };
            try { localStorage.setItem('zs_van_active_visit', JSON.stringify(withId)); } catch {}
            return withId;
          });
        }
      })
      .catch((err: any) => {
        if (err?.code === 'VAN_VISIT_ALREADY_OPEN') {
          toast.error(err?.message || 'توجد زيارة مفتوحة لم تُغلق بعد — أغلقها أولاً قبل بدء زيارة جديدة');
        }
        // Any other failure stays silent, as before (offline check-in).
      });
  };

  // INV-VAN-HUB-SALE-SINGLE-VISIT-START: a second start for the
  // SAME customer while the first is still capturing GPS (double
  // tap, or a caller chaining off the first onSuccess) must queue
  // its continuation, never vanish into the GPS lock — that silent
  // drop left the rep on the route list after the GPS toast.
  const pendingVisitStartRef = useRef<{ customerId: number; callbacks: Array<() => void> } | null>(null);
  const handleStartVisit = async (
    customerId: number,
    customerName: string,
    onSuccess?: () => void,
  ) => {
    const pending = pendingVisitStartRef.current;
    if (pending && pending.customerId === customerId) {
      if (onSuccess) pending.callbacks.push(onSuccess);
      return;
    }
    const entry = { customerId, callbacks: [] as Array<() => void> };
    pendingVisitStartRef.current = entry;
    let started = false;
    try {
      await startVisitOnce(customerId, customerName, () => {
        started = true;
        onSuccess?.();
      });
      // Queued continuations run only when the visit really
      // started — a GPS-blocked start keeps them for the retry,
      // whose own onSuccess is the modal's stored one.
      if (started) for (const cb of entry.callbacks.splice(0)) cb();
    } finally {
      if (pendingVisitStartRef.current === entry) pendingVisitStartRef.current = null;
    }
  };

  const startVisitOnce = async (
    customerId: number,
    customerName: string,
    onSuccess?: () => void,
  ) => {
    if (activeVisit && activeVisit.customerId === customerId) {
      onSuccess?.();
      return;
    }

    // INV-VAN-MID-VISIT-SWITCH-GUARD: picking another customer
    // mid-visit used to silently overwrite the localStorage entry —
    // the old server visit stayed open with its id lost, unclosable
    // from this device, and the cart survived into the new
    // customer's invoice. A switch now names the old customer, the
    // elapsed time and the cart clearing, ends the old visit first
    // (its server check-out is awaited, so the new check-in never
    // races it), and only then starts the new visit with an empty
    // cart. Cancelling changes nothing.
    if (activeVisit && activeVisit.customerId !== customerId) {
      const cartCount = switchCart?.current?.getItemCount() ?? 0;
      const confirmed = await systemConfirm({
        title: __t('delivery_reps.van_sales_mobile_page.s197', __t('delivery_reps.van_sales_mobile_page.s197', "تبديل العميل أثناء زيارة جارية")),
        message: `أنت الآن في زيارة "${activeVisit.customerName}" (المدة المنقضية: ${formatDuration(visitDurationSecs)}). بدء زيارة "${customerName}" سيُنهي زيارة "${activeVisit.customerName}" أولاً${cartCount > 0 ? ` ويمسح السلة الحالية (${cartCount} ${cartCount === 1 ? 'صنف' : 'أصناف'})` : ' ويمسح السلة الحالية'} — لا يمكن فوترة أصناف العميل الأول للعميل الثاني.`,
        confirmText: __t('delivery_reps.van_sales_mobile_page.s198', __t('delivery_reps.van_sales_mobile_page.s198', "إنهاء الزيارة وبدء زيارة جديدة")),
        cancelText: __t('delivery_reps.van_sales_mobile_page.s199', __t('delivery_reps.van_sales_mobile_page.s199', "البقاء في الزيارة الحالية")),
      });
      if (!confirmed) return;
      await handleEndVisit();
      switchCart?.current?.clear();
    }

    // INV-VAN-GPS-FLAG-OFF-VISIT: when the admin has explicitly switched
    // GPS off for this rep (require_gps_on_visit === false), the visit
    // starts without coordinates — no GPS capture, no mandatory dialog.
    // A missing flag stays mandatory (today's behaviour); only an
    // explicit OFF opts out, and the admin toggle remains the only
    // control (no supervisor-PIN override). The visit object carries no
    // coordinates, so the submit re-gates see a valid activeVisit and the
    // backend check-in (which honours the flag) proceeds without them.
    if (session?.rep?.permissions?.require_gps_on_visit === false) {
      const now = Date.now();
      const nowStr = correctedNow().toLocaleTimeString('ar-EG-u-nu-latn', { timeZone: resolveVanTimezone(), hour: '2-digit', minute: '2-digit' });
      const visitData: VanActiveVisit = {
        customerId,
        customerName,
        startedAt: now,
        startedTimeStr: nowStr,
        tenantId: session?.rep?.tenantId ?? '',
        repId: Number(session?.rep?.id ?? 0),
      };
      setActiveVisit(visitData);
      try {
        localStorage.setItem('zs_van_active_visit', JSON.stringify(visitData));
      } catch {}

      attachServerVisit(customerId, vanSalesApi.checkInVisit({
        tripId: data?.trip?.id,
        customerId,
        customerName,
      }));

      toast.success(`تم بدء الزيارة: "${customerName}" (${nowStr})`);
      setGpsBlockedModalOpen(false);
      setGpsBlockedInfo(null);
      onSuccess?.();
      return;
    }

    // The lock can take up to 30 seconds: repeated taps must not start
    // a second check-in.
    if (isCheckingGpsRef.current) return;
    isCheckingGpsRef.current = true;
    setIsCheckingGps(true);
    const waitNotice = setTimeout(() => toast.info('جاري تحديد موقعك، قد يستغرق نصف دقيقة...'), 1500);
    try {
      const coords = await requestGpsPosition();
      const now = Date.now();
      const nowStr = correctedNow().toLocaleTimeString('ar-EG-u-nu-latn', { timeZone: resolveVanTimezone(), hour: '2-digit', minute: '2-digit' });
      const visitData: VanActiveVisit = {
        customerId,
        customerName,
        startedAt: now,
        startedTimeStr: nowStr,
        latitude: coords.latitude,
        longitude: coords.longitude,
        tenantId: session?.rep?.tenantId ?? '',
        repId: Number(session?.rep?.id ?? 0),
      };
      setActiveVisit(visitData);
      try {
        localStorage.setItem('zs_van_active_visit', JSON.stringify(visitData));
      } catch {}

      attachServerVisit(customerId, vanSalesApi.checkInVisit({
        tripId: data?.trip?.id,
        customerId,
        customerName,
        latitude: coords.latitude,
        longitude: coords.longitude,
      }));
      if (data?.trip?.id) {
        void vanSalesApi.recordBreadcrumb({ tripId: data.trip.id, latitude: coords.latitude, longitude: coords.longitude }).catch(() => {});
      }
      toast.success(`تم التقاط إحداثيات GPS وبدأت الزيارة: "${customerName}" (${nowStr})`);
      setGpsBlockedModalOpen(false);
      setGpsBlockedInfo(null);
      onSuccess?.();
    } catch (err: any) {
      const errMsg = err?.message || 'خدمة الـ GPS غير مفعلة على الهاتف.';
      setGpsBlockedInfo({
        customerId,
        customerName,
        errorMessage: errMsg,
        reason: err?.gpsReason,
        onSuccess,
      });
      setGpsBlockedModalOpen(true);
      toast.warning('لم تبدأ الزيارة: يلزم التقاط موقعك لتوثيق التواجد');
    } finally {
      clearTimeout(waitNotice);
      isCheckingGpsRef.current = false;
      setIsCheckingGps(false);
    }
  };

  const handleRetryGpsCheck = () => {
    if (!gpsBlockedInfo) return;
    void handleStartVisit(gpsBlockedInfo.customerId, gpsBlockedInfo.customerName, gpsBlockedInfo.onSuccess);
  };

  const awaitPendingCheckIn = async (maxWaitMs = 1200): Promise<void> => {
    const pending = pendingCheckInRef.current;
    if (!pending) return;
    await Promise.race([
      pending.then(() => undefined).catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
    ]);
  };

  const handleEndVisit = async (): Promise<boolean> => {
    // P7 (RC-10): the server owns the visit end — capture the id
    // BEFORE clearing local state, then close the visit server-side
    // (it stamps check_out_at + dwell_time_seconds; no client time
    // is sent). No server visit (offline check-in, or a visit
    // restored from an older localStorage entry without an id) means
    // there is nothing to close. A repeated call is harmless: the
    // backend re-stamps the same visit instead of erroring.
    // INV-VAN-MID-VISIT-SWITCH-GUARD: resolves true when the server
    // visit is closed (or there was none to close) and false when
    // the check-out failed — the mid-visit switch awaits it, so the
    // new check-in never races the old check-out into a 409.
    // Fire-and-forget callers keep ignoring the result.
    // Direct-sale race: await pending check-in so server visit
    // id/duration are not lost when sale ends the visit fast.
    let visitId = activeVisit?.visitId;
    if (!visitId && pendingCheckInRef.current) {
      try {
        const res: any = await pendingCheckInRef.current;
        if (res?.visitId) visitId = Number(res.visitId);
      } catch { /* offline check-in */ }
    }
    pendingCheckInRef.current = null;
    setActiveVisit(null);
    try {
      localStorage.removeItem('zs_van_active_visit');
    } catch {}
    if (!visitId) return true;
    try {
      await vanSalesApi.checkOutVisit(visitId);
      return true;
    } catch {
      toast.warning('تعذّر إغلاق الزيارة على الخادم — ستظل مفتوحة حتى إعادة المحاولة');
      return false;
    }
  };

  const formatDuration = (totalSecs: number) => {
    const hrs = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const secs = totalSecs % 60;
    if (hrs > 0) {
      return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    }
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  };

  return {
    activeVisit,
    setActiveVisit,
    visitDurationSecs,
    isCheckingGps,
    setIsCheckingGps,
    gpsBlockedModalOpen,
    setGpsBlockedModalOpen,
    gpsBlockedInfo,
    setGpsBlockedInfo,
    requestGpsPosition,
    handleStartVisit,
    handleRetryGpsCheck,
    handleEndVisit,
    awaitPendingCheckIn,
    formatDuration,
  };
}

export interface ActiveVisitBannerProps {
  visit: ReturnType<typeof useVanVisit>;
  currentTab: VanMobileTabKey;
  setActiveTab: React.Dispatch<React.SetStateAction<VanMobileTabKey>>;
  setSelectedCustomerId: React.Dispatch<React.SetStateAction<number | ''>>;
}

export const ActiveVisitBanner: React.FC<ActiveVisitBannerProps> = ({
  visit,
  currentTab,
  setActiveTab,
  setSelectedCustomerId,
}) => {
  const { t: __t } = useTranslation();
  const { activeVisit, visitDurationSecs, formatDuration, handleEndVisit } = visit;
  return (
    <>
      {activeVisit && (
        <div
          dir="rtl"
          style={{
            backgroundColor: '#ffffff',
            color: '#0f172a',
            padding: '4px 10px',
            borderBottom: '1px solid #e2e8f0',
            boxShadow: '0 1px 3px rgba(15, 23, 42, 0.03)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'nowrap',
            gap: '8px',
            position: 'sticky',
            top: 0,
            zIndex: 85,
          }}
        >
          {/* Customer info & Duration */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, flex: 1 }}>
            <div
              style={{
                width: '24px',
                height: '24px',
                minWidth: '24px',
                borderRadius: '6px',
                backgroundColor: '#f8fafc',
                border: '1px solid #e2e8f0',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <ClockIcon size={12} color="#170e5e" />
            </div>
            <div style={{ minWidth: 0, flex: 1, overflow: 'hidden' }}>
              <div
                style={{
                  fontSize: '11.5px',
                  fontWeight: 800,
                  color: '#0f172a',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  lineHeight: 1.2,
                }}
                title={activeVisit.customerName}
              >
                {activeVisit.customerName}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px', fontSize: '9.5px', color: '#64748b', whiteSpace: 'nowrap' }}>
                <span style={{ color: '#0f172a', fontWeight: 700 }}>
                  {__t('delivery_reps.van_sales_mobile_page.s15', __t('delivery_reps.van_sales_mobile_page.s15', "المدة:"))} {formatDuration(visitDurationSecs)}
                </span>
                <span>•</span>
                <span>{activeVisit.startedTimeStr || __t('delivery_reps.van_sales_mobile_page.s16', __t('delivery_reps.van_sales_mobile_page.s16', "الآن"))}</span>
              </div>
            </div>
          </div>

          {/* Action buttons on single line - Compact Premium */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
            {currentTab !== 'sale' && (
              <button
                type="button"
                onClick={() => {
                  setSelectedCustomerId(activeVisit.customerId);
                  setActiveTab('sale');
                }}
                style={{
                  height: '24px',
                  backgroundColor: '#170e5e',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '5px',
                  padding: '0 6px',
                  fontSize: '10px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '3px',
                  whiteSpace: 'nowrap',
                  boxShadow: '0 1px 2px rgba(23, 14, 94, 0.1)',
                }}
              >
                <ReceiptIcon size={11} color="#ffffff" />
                <span>{__t('delivery_reps.van_sales_mobile_page.s17', __t('delivery_reps.van_sales_mobile_page.s17', "+ فاتورة"))}</span>
              </button>
            )}
            <button
              type="button"
              onClick={async () => {
                const confirmed = await systemConfirm({
                  title: __t('delivery_reps.van_sales_mobile_page.s18', __t('delivery_reps.van_sales_mobile_page.s18', "إنهاء الزيارة الميدانية")),
                  message: `هل تود إنهاء زيارة "${activeVisit.customerName}" الآن؟ (المدة المنقضية: ${formatDuration(visitDurationSecs)})`,
                  confirmText: __t('delivery_reps.van_sales_mobile_page.s19', __t('delivery_reps.van_sales_mobile_page.s19', "إنهاء الزيارة")),
                  cancelText: __t('delivery_reps.van_sales_mobile_page.s20', __t('delivery_reps.van_sales_mobile_page.s20', "استمرار الزيارة")),
                });
                if (confirmed) {
                  const mins = Math.max(1, Math.round((Date.now() - activeVisit.startedAt) / 60000));
                  toast.info(`تم إنهاء زيارة "${activeVisit.customerName}" (${mins} دقيقة)`);
                  handleEndVisit();
                }
              }}
              style={{
                height: '24px',
                backgroundColor: '#f8fafc',
                border: '1px solid #e2e8f0',
                color: '#475569',
                borderRadius: '5px',
                padding: '0 6px',
                fontSize: '10px',
                fontWeight: 700,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              {__t('delivery_reps.van_sales_mobile_page.s21', __t('delivery_reps.van_sales_mobile_page.s21', "إنهاء الزيارة"))}
            </button>
          </div>
        </div>
      )}
    </>
  );
};

export interface ItineraryTabProps {
  routeResetKey?: number;
  visit: ReturnType<typeof useVanVisit>;
  data: VanActiveTripResponse | undefined;
  itinerary: VanCustomerItineraryItem[];
  isItineraryLoading: boolean;
  refetchItinerary: () => void;
  queryClient: QueryClient;
  allAvailableCustomers: any[];
  setSelectedCustomerId: React.Dispatch<React.SetStateAction<number | ''>>;
  setNewCustomerName: React.Dispatch<React.SetStateAction<string>>;
  setColCustomerId: React.Dispatch<React.SetStateAction<number | ''>>;
  setColSubMode: React.Dispatch<React.SetStateAction<'collection' | 'return'>>;
  setColReturnCustomerId: React.Dispatch<React.SetStateAction<number | ''>>;
  setActiveTab: React.Dispatch<React.SetStateAction<VanMobileTabKey>>;
}

export const ItineraryTab: React.FC<ItineraryTabProps> = ({
  routeResetKey,
  visit,
  data,
  itinerary,
  isItineraryLoading,
  refetchItinerary,
  queryClient,
  allAvailableCustomers,
  setSelectedCustomerId,
  setNewCustomerName,
  setColCustomerId,
  setColSubMode,
  setColReturnCustomerId,
  setActiveTab,
}) => {
  const { t: __t } = useTranslation();
  const { activeVisit, handleStartVisit, handleEndVisit } = visit;
  return (
    <>
            {/* TAB CONTENT: ITINERARY (Works before & during active trip) */}
              <VanItineraryTab
                key={routeResetKey ?? 0}
                itinerary={itinerary}
                tripId={data?.trip?.id}
                isLoading={isItineraryLoading}
                activeVisit={activeVisit}
                onStartVisit={handleStartVisit}
                onEndVisit={handleEndVisit}
                inventory={data?.inventory || []}
                allAvailableCustomers={allAvailableCustomers}
                onSelectCustomerForSale={(customerId) => {
                  const cust = allAvailableCustomers.find((c) => c.id === customerId);
                  const proceedToSale = () => {
                    setSelectedCustomerId(customerId);
                    setNewCustomerName('');
                    if (data?.hasActiveTrip) {
                      setActiveTab('sale');
                    } else {
                      toast.info(__t('delivery_reps.van_sales_mobile_page.s124', __t('delivery_reps.van_sales_mobile_page.s124', "يرجى بدء رحلة التوزيع أولاً لإصدار فاتورة بيع")));
                    }
                  };
                  if (cust && (!activeVisit || activeVisit.customerId !== customerId)) {
                    handleStartVisit(customerId, cust.name, proceedToSale);
                  } else {
                    proceedToSale();
                  }
                }}
                onSelectCustomerForReturn={(customerId) => {
                  const cust = allAvailableCustomers.find((c) => c.id === customerId);
                  const proceedToReturn = () => {
                    setColSubMode('return');
                    setColReturnCustomerId(customerId);
                    setColCustomerId(customerId);
                    if (data?.hasActiveTrip) {
                      setActiveTab('collection');
                    } else {
                      toast.info(__t('delivery_reps.van_sales_mobile_page.s125', __t('delivery_reps.van_sales_mobile_page.s125', "يرجى بدء رحلة التوزيع أولاً لتسجيل مرتجع بضاعة")));
                    }
                  };
                  if (cust && (!activeVisit || activeVisit.customerId !== customerId)) {
                    handleStartVisit(customerId, cust.name, proceedToReturn);
                  } else {
                    proceedToReturn();
                  }
                }}
                onSelectCustomerForCollection={(customerId) => {
                  const cust = allAvailableCustomers.find((c) => c.id === customerId);
                  const proceedToCollection = () => {
                    setColSubMode('collection');
                    setColCustomerId(customerId);
                    if (data?.hasActiveTrip) {
                      setActiveTab('collection');
                    } else {
                      toast.info(__t('delivery_reps.van_sales_mobile_page.s126', __t('delivery_reps.van_sales_mobile_page.s126', "يرجى بدء رحلة التوزيع أولاً لتسجيل سند تحصيل")));
                    }
                  };
                  if (cust && (!activeVisit || activeVisit.customerId !== customerId)) {
                    handleStartVisit(customerId, cust.name, proceedToCollection);
                  } else {
                    proceedToCollection();
                  }
                }}
                onRefreshItinerary={() => {
                  refetchItinerary();
                  queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] });
                }}
              />
    </>
  );
};

export interface GpsMandatoryModalProps {
  visit: ReturnType<typeof useVanVisit>;
}

export const GpsMandatoryModal: React.FC<GpsMandatoryModalProps> = ({ visit }) => {
  const {
    gpsBlockedModalOpen,
    setGpsBlockedModalOpen,
    gpsBlockedInfo,
    setGpsBlockedInfo,
    isCheckingGps,
    handleRetryGpsCheck,
  } = visit;
  return (
    <>
      {/* Mandatory Store Visit GPS Geolocation Modal */}
      <VanGpsMandatoryModal
        open={gpsBlockedModalOpen}
        onClose={() => {
          setGpsBlockedModalOpen(false);
          setGpsBlockedInfo(null);
        }}
        customerName={gpsBlockedInfo?.customerName}
        errorMessage={gpsBlockedInfo?.errorMessage}
        reason={gpsBlockedInfo?.reason}
        isChecking={isCheckingGps}
        onRetry={handleRetryGpsCheck}
      />
    </>
  );
};
