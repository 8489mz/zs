import { vanOfflineDb } from '@/features/delivery-reps/offline/van-sales-offline.db';
import { useTranslation } from 'react-i18next';
import { useState, useMemo, useRef, useEffect } from 'react';
import {
  TruckIcon,
  RefreshCwIcon,
} from '@/shared/components/icons/AppIcons';
import { VanSalesLogin } from '../components/VanSalesLogin';
import { DriverNewLoadRequisitionView } from '../components/DriverNewLoadRequisitionView';
import { ActiveVisitBanner, ItineraryTab, GpsMandatoryModal, useVanVisit } from '@/features/delivery-reps/pages/van-sales-mobile/useVanVisit';
import { useVanTrip, KpiStrip } from '@/features/delivery-reps/pages/van-sales-mobile/useVanTrip';
import { TargetMetricsCard } from '@/features/delivery-reps/components/TargetMetricsCard';
import { useVanShell } from '@/features/delivery-reps/pages/van-sales-mobile/useVanShell';
import { CockpitTab, FleetTab, useVanCockpit } from '@/features/delivery-reps/pages/van-sales-mobile/useVanCockpit';
import { SaleTab, PreSalesTab, SalesHistoryTab, SaleCheckoutModal, SalesReceiptModal, useVanSale } from '@/features/delivery-reps/pages/van-sales-mobile/useVanSale';
import { InventoryTab, RequisitionsTab, TransferModal, DamagedSwapModal, useVanInventory } from '@/features/delivery-reps/pages/van-sales-mobile/useVanInventory';
import { CollectionTab, CollectionReceiptModal, useVanCollection } from '@/features/delivery-reps/pages/van-sales-mobile/useVanCollection';
import { SettleTab, SettlementReceiptModal, TripExpenseModal, TripPackagingModal, useVanSettle } from '@/features/delivery-reps/pages/van-sales-mobile/useVanSettle';
import { TopNav, BottomNav } from '@/features/delivery-reps/pages/van-sales-mobile/VanMobileNav';
import { VanFailedOutboxBanner } from '@/features/delivery-reps/components/VanFailedOutboxBanner';
import { VanApkDownloadBanner } from '../components/VanApkDownloadBanner';
import { useHasAnyPermission } from '@/shared/hooks/use-permission';
import { isVanRepShell } from '@/lib/van-rep-shell';
import { appBuildId } from '@/lib/build-id';
import { systemConfirm } from '@/shared/components/system-alert';
import { installVanRepKeyboardGuard, installVanRepNoSelect, handleVanRepBackStep, hasVanRepInternalBack, installVanRepSwipeBack, installVanRepOpenScrollGuard } from '../utils/van-rep-device-guards';

declare global {
  interface Window {
    __zsVanBack?: () => boolean;
  }
}

export default function VanSalesMobilePage() {
  const shell = useVanShell();
  // INV-VAN-ACTIVE-VISIT-SESSION-SCOPED: the portal body remounts
  // per session identity. Logout -> another rep/tenant login on the
  // same phone must start from clean hook state (active visit, cart,
  // selected customers) — live 2026-12-26 Peter's open visit banner
  // rode into the trial tenant's portal because the page stayed
  // mounted across the switch and only storage was wiped.
  const identityKey = shell.session?.rep
    ? `${shell.session.rep.tenantId}:${shell.session.rep.id}`
    : 'anon';
  return <VanSalesMobilePortal key={identityKey} shell={shell} />;
}

function VanSalesMobilePortal({ shell }: { shell: ReturnType<typeof useVanShell> }) {
  const { t: __t } = useTranslation();
  const {
    queryClient,
    session,
    setSession,
    viewMode,
    setViewMode,
    isOnline,
    pendingSyncCount,
    setPendingSyncCount,
    failedOutboxItems,
    retryingTxId,
    handleRetryFailedOutboxItem,
    handleResolveQuarantinedDuplicate,
    isSyncing,
    setIsSyncing,
    handleLogout,
    alert,
    showAlert,
  } = shell;

  // INV-VAN-ERP-LINK-GATED & INV-VANREP-SHELL-1: hide the ERP console link
  // for non-supervisors AND always inside the dedicated Van Rep APK shell.
  const canAccessVanAdmin = useHasAnyPermission('deliveryRepsAdmin') && !isVanRepShell();

  const [activeTab, setActiveTab] = useState<'cockpit' | 'itinerary' | 'inventory' | 'sale' | 'pre-sales' | 'sales-history' | 'collection' | 'fleet' | 'settle' | 'requisitions'>('cockpit');
  // Owner device rules: double-tap keyboard, no text selection, and
  // Android hardware back stays in-app (modal -> previous tab).
  const tabHistoryRef = useRef<string[]>([]);
  const prevTabRef = useRef(activeTab);
  const backPopRef = useRef(false);
  useEffect(() => {
    if (prevTabRef.current !== activeTab) {
      if (!backPopRef.current) tabHistoryRef.current.push(prevTabRef.current);
      backPopRef.current = false;
      prevTabRef.current = activeTab;
    }
  }, [activeTab]);
  useEffect(() => {
    const offKeyboard = installVanRepKeyboardGuard();
    const offSelect = installVanRepNoSelect();
    const back = () => handleVanRepBackStep(document, tabHistoryRef.current, (tab) => {
      backPopRef.current = true;
      setActiveTab(tab as typeof activeTab);
    });
    window.__zsVanBack = back;
    // Arrow only when a back step exists: dialog, internal view, or
    // a previous tab — never a dead arrow at the root.
    const offSwipe = installVanRepSwipeBack(() => { back(); }, document, () =>
      hasVanRepInternalBack() ||
      tabHistoryRef.current.length > 0 ||
      !!document.querySelector('.standard-dialog-container, [role="dialog"]'));
    const offOpenScroll = installVanRepOpenScrollGuard();
    const onHardwareBack = () => { back(); };
    window.addEventListener('hardwareBackButton', onHardwareBack);
    return () => {
      offKeyboard();
      offSelect();
      offSwipe();
      offOpenScroll();
      window.removeEventListener('hardwareBackButton', onHardwareBack);
      if (window.__zsVanBack === back) delete window.__zsVanBack;
    };
  }, []);
  const { showFleetInCockpit, setShowFleetInCockpit } = useVanCockpit();

  const {
    data, isLoading, refetch,
    myRequisitions, fetchMyRequisitions, itinerary, isItineraryLoading, refetchItinerary,
    fuelLogs, refetchFuelLogs, maintenanceAlerts, peerTransfers, refetchTransfers, peerReps,
    tripExpensesList, tripPackagingList, refetchTripExpenses, refetchTripPackaging,
    isGlobalRefreshing, handleManualSync, handleGlobalRefresh,
    isTargetMetricsExpanded, setIsTargetMetricsExpanded,
    startTripMutation, totalInventoryValue, vehicle,
  } = useVanTrip({ session, setSession, isOnline, queryClient, showAlert, setIsSyncing, setPendingSyncCount, setActiveTab });

  // INV-VAN-REFRESH-LANDS-ROUTE: خط السير is the rep home. A fresh
  // mount/refresh starts on cockpit, which used to remap to فاتورة
  // بيع whenever a trip was open — the rep landed on the invoice
  // instead of his route list. It remaps to itinerary now.
  const currentTab = useMemo(() => {
    if (data?.hasActiveTrip && activeTab === 'cockpit') return 'itinerary';
    return activeTab;
  }, [data?.hasActiveTrip, activeTab]);
  // Tapping خط السير (top or bottom nav) remounts the route list:
  // inside a customer hub it returns to the full list with search
  // and filters reset, instead of being a no-op on the same tab.
  const [routeResetKey, setRouteResetKey] = useState(0);
  const handleRouteTabTap = () => setRouteResetKey((k) => k + 1);
  // INV-VAN-MID-VISIT-SWITCH-GUARD: the switch guard in useVanVisit
  // names and clears the cart — the sale hook that owns it is
  // created below, so the ref is kept fresh after every render and
  // the guard reads it at switch time.
  const switchCartRef = useRef<{ getItemCount: () => number; clear: () => void }>({ getItemCount: () => 0, clear: () => {} });
  const visit = useVanVisit({ session, data, switchCart: switchCartRef });
  const { activeVisit, handleStartVisit, handleEndVisit, awaitPendingCheckIn } = visit;
  const sale = useVanSale({
    session,
    queryClient,
    setPendingSyncCount,
    showAlert,
    data,
    itinerary,
    activeVisit,
    handleEndVisit,
  });
  const {
    selectedCustomerId,
    setSelectedCustomerId,
    setNewCustomerName,
    cart,
    setCart,
    addToCart,
    updateCartQty,
    setCartQty,
    allAvailableCustomers,
    cartTotal,
  } = sale;
  // INV-VAN-MID-VISIT-SWITCH-GUARD: keep the switch-guard cart ref
  // fresh after every render (no dep array — the count must track
  // the live cart, and the guard only reads it on a user switch,
  // after effects have run).
  useEffect(() => {
    switchCartRef.current = { getItemCount: () => cart.length, clear: () => setCart([]) };
  });
  // Customer-tagged load: itinerary badge opens the pre-order draft
  // in the normal sale cart (edit add/remove, then issue/print).
  // Only the CURRENT trip's tagged load (else the single latest
  // dispatched one) opens — stale tags from settled trips never
  // merge in, and an existing cart is replaced only after confirm.
  const cartRef = useRef(cart);
  cartRef.current = cart;
  const priceOrderLinesRef = useRef(sale.priceOrderLines);
  priceOrderLinesRef.current = sale.priceOrderLines;
  useEffect(() => {
    const onOpenPreorder = async (e: Event) => {
      const customerId = Number((e as CustomEvent).detail?.customerId || 0);
      if (!customerId) return;
      try {
        const reqs = await fetchMyRequisitions();
        const dispatched = (reqs || []).filter(
          (r: any) => r.status === 'dispatched' && Number(r.customerId) === customerId,
        );
        const currentTripId = Number((data as any)?.trip?.id || 0);
        const onCurrentTrip = currentTripId ? dispatched.filter((r: any) => Number(r.tripId) === currentTripId) : [];
        const tagged = onCurrentTrip.length
          ? onCurrentTrip
          : [...dispatched].sort((a: any, b: any) => Number(b.id) - Number(a.id)).slice(0, 1);
        const items = tagged.flatMap((r: any) => (r.approvedItems?.length ? r.approvedItems : r.requestedItems) || []);
        if (!items.length) {
          showAlert('error', 'لا يوجد تحميل مخصص لهذا العميل ضمن الرحلة الحالية.');
          return;
        }
        if (cartRef.current.length > 0) {
          const ok = await systemConfirm({
            title: 'استبدال سلة البيع الحالية',
            message: `تحتوي السلة على ${cartRef.current.length} صنف. سيؤدي فتح طلب العميل إلى استبدال أصناف السلة الحالية بأصناف الطلب. هل تريد المتابعة؟`,
            confirmText: 'استبدال السلة',
            cancelText: 'إلغاء',
          });
          if (!ok) return;
        }
        // Preserve unit + qty exactly: requisition qty is BASE units
        // with a cartons/pieces breakdown. A whole-cartons line opens
        // in its packaging unit; anything else opens in the base unit
        // at the exact base qty (weight fractions included) — never
        // rounded, never multiplied by a default sale unit.
        const lines: any[] = [];
        for (const it of items) {
          const stock: any = (data?.inventory || []).find((s: any) => Number(s.productId) === Number(it.productId));
          if (!stock) continue;
          const baseQty = Number(it.qty || 0);
          if (!(baseQty > 0)) continue;
          const cartons = Number(it.cartons || 0);
          const pieces = Number(it.pieces || 0);
          const mult = Number(it.cartonMultiplier || 0);
          const packUnit =
            cartons > 0 && pieces === 0 && mult > 1
              ? (stock.availableUnits || []).find(
                  (u: any) =>
                    Number(u.multiplier) === mult && (!it.packagingUnitName || u.name === it.packagingUnitName),
                )
              : undefined;
          const unitMult = packUnit ? mult : 1;
          const qty = packUnit ? cartons : baseQty;
          const existing = lines.find((l) => l.productId === stock.productId && l.unitMultiplier === unitMult);
          if (existing) {
            existing.qty += qty;
            continue;
          }
          lines.push({
            productId: stock.productId,
            name: stock.productName,
            qty,
            unitPrice: 0,
            maxQty: stock.qty,
            unitId: packUnit?.id,
            unitName: packUnit?.name || it.unitName || 'قطعة',
            unitMultiplier: unitMult,
            availableUnits: stock.availableUnits,
            costPrice: Number(stock.costPrice || 0) * unitMult,
            isBonus: false,
          });
        }
        if (!lines.length) {
          showAlert('error', 'أصناف الطلب المحدد غير متوفرة في رصيد سيارة الرحلة الحالية.');
          return;
        }
        setSelectedCustomerId(customerId);
        setCart(priceOrderLinesRef.current(lines, customerId));
        setActiveTab('sale');
        showAlert('success', 'تم فتح طلب العميل المحمل — يمكنك مراجعة الأصناف ثم إصدار الفاتورة وطباعتها.');
      } catch {
        showAlert('error', 'تعذر فتح طلب العميل المحمل — يرجى المحاولة مرة أخرى.');
      }
    };
    window.addEventListener('van-open-customer-preorder', onOpenPreorder);
    return () => window.removeEventListener('van-open-customer-preorder', onOpenPreorder);
  });

  // App-update purge: a supervisor PIN stored by an older build is
  // removed on the first mount of the new build (and on login).
  useEffect(() => {
    void vanOfflineDb.purgeLegacySupervisorPins?.().catch(() => undefined);
  }, []);
  const inv = useVanInventory({ data });
  const { setInventorySubMode } = inv;
  const collection = useVanCollection({ session, queryClient, setPendingSyncCount, showAlert, data, allAvailableCustomers, activeVisit });
  const { setColCustomerId, setColSubMode, setColReturnCustomerId } = collection;
  const settle = useVanSettle({
    session,
    queryClient,
    showAlert,
    data,
    setActiveTab,
    handleEndVisit,
  });

  if (!session) {
    return <VanSalesLogin onLoginSuccess={(sess) => { setSession(sess); queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] }); }} />;
  }

  if (viewMode === 'new-requisition') {
    return (
      <DriverNewLoadRequisitionView
        onBack={() => setViewMode('dashboard')}
        onRequisitionSubmitted={(docNo: string) => {
          showAlert('success', `تم إرسال طلب إذن التحميل #${docNo} للمشرف بنجاح!`);
          setViewMode('dashboard');
          refetch();
          queryClient.invalidateQueries({ queryKey: ['driver-my-requisitions'] });
        }}
      />
    );
  }

  return (
    <div className="van-mobile-root" style={{ minHeight: '100dvh', backgroundColor: '#f8fafc', paddingBottom: 'calc(96px + env(safe-area-inset-bottom, 0px))', fontFamily: 'inherit', overflowX: 'clip' }} dir="rtl">
      {/* Responsive Styles for Mobile vs Desktop */}
      <style>{`
        @media (max-width: 767px) {
          .van-mobile-root button, .van-mobile-root a {
            max-width: 100% !important;
            white-space: normal !important;
            overflow-wrap: anywhere !important;
            word-break: break-word !important;
            height: auto !important;
            min-height: 32px;
            line-height: 1.35 !important;
            flex-shrink: 1 !important;
            min-width: 0 !important;
          }
          .van-mobile-root button span { white-space: normal !important; overflow-wrap: anywhere !important; }
        }
        @media (max-width: 640px) {
          .van-erp-link { display: none !important; }
        }
        @media (max-width: 767px) {
          .van-top-nav-tabs { display: none !important; }
          .van-bottom-nav { display: flex !important; }
        }
        @media (min-width: 768px) {
          .van-top-nav-tabs { display: flex !important; }
          .van-bottom-nav { display: none !important; }
        }
        @keyframes vanSpin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>

      {/* Top Header - Clean Enterprise SaaS White Header */}
      <header
        style={{
          backgroundColor: '#ffffff',
          color: '#0f172a',
          paddingTop: 'calc(8px + env(safe-area-inset-top, 0px))',
          paddingRight: 'max(14px, env(safe-area-inset-right, 0px))',
          paddingBottom: '8px',
          paddingLeft: 'max(14px, env(safe-area-inset-left, 0px))',
          borderBottom: '1px solid #e2e8f0',
          boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          position: 'sticky',
          top: 0,
          zIndex: 40,
          WebkitFontSmoothing: 'antialiased',
          MozOsxFontSmoothing: 'grayscale',
          transform: 'translateZ(0)',
          WebkitTransform: 'translateZ(0)',
          backfaceVisibility: 'hidden',
          WebkitBackfaceVisibility: 'hidden',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
          <div style={{ width: '28px', height: '28px', borderRadius: '8px', backgroundColor: '#f1f5f9', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <TruckIcon size={14} color="#170e5e" />
          </div>
          <div style={{ minWidth: 0, flex: 1 }}>
            <h1
              style={{
                margin: 0,
                fontSize: '13px',
                fontWeight: 800,
                color: '#0f172a',
                lineHeight: 1.3,
                WebkitFontSmoothing: 'antialiased',
                textRendering: 'optimizeLegibility',
              }}
            >
              {__t('delivery_reps.van_sales_mobile_page.s0', __t('delivery_reps.van_sales_mobile_page.s0', "مبيعات وتوزيع الفان"))}
            </h1>
            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '2px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '10px', color: '#64748b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {session.rep?.fullName || session.rep?.name || __t('delivery_reps.van_sales_mobile_page.s1', __t('delivery_reps.van_sales_mobile_page.s1', "المندوب"))} • {vehicle?.plate ? `سيارة [${vehicle.plate}]` : __t('delivery_reps.van_sales_mobile_page.s2', __t('delivery_reps.van_sales_mobile_page.s2', "الميدان"))}
              </span>
              <span
                onClick={() => window.location.reload()}
                title={__t('delivery_reps.van_sales_mobile_page.s3', __t('delivery_reps.van_sales_mobile_page.s3', "رقم إصدار البيلد - انقر للتحديث الفوري"))}
                style={{
                  backgroundColor: '#f1f5f9',
                  border: '1px solid #e2e8f0',
                  color: '#475569',
                  borderRadius: '4px',
                  padding: '0 4px',
                  fontSize: '9px',
                  fontFamily: 'monospace',
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                }}
              >
                {appBuildId()}
              </span>
            </div>
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
          {canAccessVanAdmin && (
            <a
              href="/inventory/van-sales"
              title={__t('delivery_reps.van_sales_mobile_page.s4', __t('delivery_reps.van_sales_mobile_page.s4', "الانتقال إلى لوحة إدارة المشرف والأسطول المركزية"))}
              className="van-erp-link"
              style={{
                backgroundColor: '#f8fafc',
                border: '1px solid #e2e8f0',
                color: '#170e5e',
                borderRadius: '6px',
                padding: '0 6px',
                height: '26px',
                fontSize: '10px',
                textDecoration: 'none',
                fontWeight: 700,
                display: 'inline-flex',
                alignItems: 'center',
                gap: '3px',
                whiteSpace: 'nowrap',
              }}
            >
              {__t('delivery_reps.van_sales_mobile_page.s5', __t('delivery_reps.van_sales_mobile_page.s5', "لوحة الإدارة (ERP)"))}
            </a>
          )}
          <button
            type="button"
            onClick={handleGlobalRefresh}
            disabled={isGlobalRefreshing}
            title={__t('delivery_reps.van_sales_mobile_page.s6', __t('delivery_reps.van_sales_mobile_page.s6', "تحديث البيانات"))}
            style={{
              backgroundColor: '#f8fafc',
              border: '1px solid #e2e8f0',
              color: '#0f172a',
              borderRadius: '6px',
              height: '26px',
              padding: '0 6px',
              fontSize: '10px',
              cursor: isGlobalRefreshing ? 'not-allowed' : 'pointer',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '3px',
              opacity: isGlobalRefreshing ? 0.7 : 1,
            }}
          >
            <RefreshCwIcon
              size={11}
              color="#170e5e"
              style={{ animation: isGlobalRefreshing ? 'vanSpin 0.8s linear infinite' : 'none' }}
            />
            <span>{isGlobalRefreshing ? __t('delivery_reps.van_sales_mobile_page.s7', __t('delivery_reps.van_sales_mobile_page.s7', "جاري...")) : __t('delivery_reps.van_sales_mobile_page.s8', __t('delivery_reps.van_sales_mobile_page.s8', "تحديث"))}</span>
          </button>
          <button
            type="button"
            onClick={handleLogout}
            title={__t('delivery_reps.van_sales_mobile_page.s9', __t('delivery_reps.van_sales_mobile_page.s9', "تسجيل الخروج"))}
            style={{
              backgroundColor: '#f8fafc',
              border: '1px solid #e2e8f0',
              color: '#475569',
              borderRadius: '6px',
              height: '26px',
              padding: '0 6px',
              fontSize: '10px',
              cursor: 'pointer',
              fontWeight: 700,
              display: 'inline-flex',
              alignItems: 'center',
            }}
          >
            {__t('delivery_reps.van_sales_mobile_page.s10', __t('delivery_reps.van_sales_mobile_page.s10', "خروج"))}
          </button>
        </div>
      </header>

      <VanApkDownloadBanner />

      {/* Offline & Sync Status Banner */}
      {(!isOnline || pendingSyncCount > 0) && (
        <div
          style={{
            backgroundColor: !isOnline ? '#fffbeb' : '#eff6ff',
            borderBottom: `1px solid ${!isOnline ? '#fde68a' : '#bfdbfe'}`,
            padding: '8px 16px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            fontSize: '12px',
            fontWeight: 700,
            color: !isOnline ? '#b45309' : '#1e40af',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span
              style={{
                width: '8px',
                height: '8px',
                borderRadius: '50%',
                backgroundColor: !isOnline ? '#f59e0b' : '#3b82f6',
                display: 'inline-block',
              }}
            />
            <span>
              {!isOnline
                ? __t('delivery_reps.van_sales_mobile_page.s11', __t('delivery_reps.van_sales_mobile_page.s11', "وضع عدم الاتصال (أوفلاين) • فواتيرك تُحفظ محلياً وتُطبع فوراً"))
                : `تم الاتصال بالإنترنت • يوجد ${pendingSyncCount} عمليات جاهزة للمزامنة`}
            </span>
            {pendingSyncCount > 0 && (
              <span
                style={{
                  backgroundColor: !isOnline ? '#fef3c7' : '#dbeafe',
                  color: !isOnline ? '#92400e' : '#1e3a8a',
                  padding: '2px 8px',
                  borderRadius: '12px',
                  fontSize: '11px',
                  fontWeight: 800,
                }}
              >
                {pendingSyncCount} {__t('delivery_reps.van_sales_mobile_page.s12', __t('delivery_reps.van_sales_mobile_page.s12', "معلقة"))}
              </span>
            )}
          </div>
          {isOnline && pendingSyncCount > 0 && (
            <button
              type="button"
              onClick={handleManualSync}
              disabled={isSyncing}
              style={{
                backgroundColor: '#170e5e',
                color: '#ffffff',
                border: 'none',
                borderRadius: '6px',
                padding: '4px 10px',
                fontSize: '11px',
                fontWeight: 800,
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                gap: '4px',
              }}
            >
              <RefreshCwIcon size={12} color="#ffffff" style={{ animation: isSyncing ? 'spin 1s linear infinite' : 'none' }} />
              {isSyncing ? __t('delivery_reps.van_sales_mobile_page.s13', __t('delivery_reps.van_sales_mobile_page.s13', "جاري المزامنة...")) : __t('delivery_reps.van_sales_mobile_page.s14', __t('delivery_reps.van_sales_mobile_page.s14', "مزامنة الآن"))}
            </button>
          )}
        </div>
      )}

      {/* Quarantined / Failed Offline Outbox Banner */}
      <VanFailedOutboxBanner
        items={failedOutboxItems}
        customers={allAvailableCustomers}
        isOnline={isOnline}
        retryingTxId={retryingTxId}
        onRetryItem={handleRetryFailedOutboxItem}
        onResolveDuplicate={handleResolveQuarantinedDuplicate}
      />

      {/* Alert Banner */}
      {alert && (
        <div
          role="alert"
          style={{
            // INV-VAN-CHECKOUT-ERROR-VISIBLE: fixed above every modal
            // (checkout z-index included) — an in-flow banner hid the
            // sale error behind the checkout sheet and the button
            // silently returned from «جاري الإصدار».
            position: 'fixed',
            top: 0,
            left: 0,
            right: 0,
            zIndex: 20000,
            backgroundColor:
              alert.type === 'success'
                ? '#10b981'
                : alert.type === 'warning'
                ? '#f59e0b'
                : alert.type === 'info'
                ? '#3b82f6'
                : '#ef4444',
            color: '#ffffff',
            padding: '10px 16px',
            fontSize: '12.5px',
            fontWeight: 700,
            textAlign: 'center',
          }}
        >
          {alert.message}
        </div>
      )}

      {/* Active Customer Visit Running Timer Banner */}
      <ActiveVisitBanner
        visit={visit}
        currentTab={currentTab}
        setActiveTab={setActiveTab}
        setSelectedCustomerId={setSelectedCustomerId}
      />

      {/* Main Container */}
      <main style={{ padding: '8px 10px calc(92px + env(safe-area-inset-bottom, 0px))', maxWidth: '1280px', width: '100%', margin: '0 auto', boxSizing: 'border-box', minWidth: 0 }}>
        {isLoading ? (
          <div style={{ textAlign: 'center', padding: '60px 0', color: '#94a3b8', fontWeight: 700 }}>{__t('delivery_reps.van_sales_mobile_page.s52', __t('delivery_reps.van_sales_mobile_page.s52', "جاري تحميل بيانات رحلة الفان..."))}</div>
        ) : (
          <>
            <KpiStrip data={data} />
            <TopNav
              currentTab={currentTab}
              setActiveTab={setActiveTab}
              onRouteTabTap={handleRouteTabTap}
              data={data}
              itinerary={itinerary}
              maintenanceAlerts={maintenanceAlerts}
              cart={cart}
            />

            {!data?.hasActiveTrip && currentTab === 'cockpit' && (
              <CockpitTab
                showFleetInCockpit={showFleetInCockpit}
                setShowFleetInCockpit={setShowFleetInCockpit}
                data={data}
                fuelLogs={fuelLogs}
                itinerary={itinerary}
                maintenanceAlerts={maintenanceAlerts}
                myRequisitions={myRequisitions}
                refetch={refetch}
                refetchFuelLogs={refetchFuelLogs}
                startTripMutation={startTripMutation}
                totalInventoryValue={totalInventoryValue}
                vehicle={vehicle}
                setViewMode={setViewMode}
                setActiveTab={setActiveTab}
                setInventorySubMode={setInventorySubMode}
              />
            )}
            {currentTab === 'itinerary' && (
              <ItineraryTab
                routeResetKey={routeResetKey}
                visit={visit}
                data={data}
                itinerary={itinerary}
                isItineraryLoading={isItineraryLoading}
                refetchItinerary={refetchItinerary}
                queryClient={queryClient}
                allAvailableCustomers={allAvailableCustomers}
                setSelectedCustomerId={setSelectedCustomerId}
                setNewCustomerName={setNewCustomerName}
                setColCustomerId={setColCustomerId}
                setColSubMode={setColSubMode}
                setColReturnCustomerId={setColReturnCustomerId}
                setActiveTab={setActiveTab}
              />
            )}
            {currentTab === 'inventory' && (
              <InventoryTab
                inv={inv}
                data={data}
                myRequisitions={myRequisitions}
                peerTransfers={peerTransfers}
                cart={cart}
                cartTotal={cartTotal}
                addToCart={addToCart}
                updateCartQty={updateCartQty}
                setCartQty={setCartQty}
                setActiveTab={setActiveTab}
                queryClient={queryClient}
                setViewMode={setViewMode}
                showAlert={showAlert}
              />
            )}

            {currentTab === 'fleet' && (
              <FleetTab
                vehicle={vehicle}
                data={data}
                maintenanceAlerts={maintenanceAlerts}
                fuelLogs={fuelLogs}
                refetch={refetch}
                refetchFuelLogs={refetchFuelLogs}
                setActiveTab={setActiveTab}
              />
            )}
            {currentTab === 'requisitions' && (
              <RequisitionsTab
                inv={inv}
                myRequisitions={myRequisitions}
                setActiveTab={setActiveTab}
                queryClient={queryClient}
                setViewMode={setViewMode}
                showAlert={showAlert}
              />
            )}
            {currentTab === 'sale' && (
              <SaleTab
                sale={sale}
                data={data}
                startTripMutation={startTripMutation}
                activeVisit={activeVisit}
                handleStartVisit={handleStartVisit}
                session={session}
                showAlert={showAlert}
                setActiveTab={setActiveTab}
              />
            )}
            {currentTab === 'pre-sales' && data?.vanFeatures?.preSales === true && (
              <PreSalesTab sale={sale} activeVisit={activeVisit} handleStartVisit={handleStartVisit} session={session} />
            )}
            {currentTab === 'pre-sales' && data?.vanFeatures?.preSales !== true && (
              <div dir="rtl" style={{ padding: '16px', borderRadius: '12px', border: '1px solid #e2e8f0', backgroundColor: '#f8fafc', fontSize: '13px', fontWeight: 700, color: '#334155' }}>
                البيع المسبق (Pre-Sales) غير مفعّل لهذه الشركة حالياً — يتم البيع والتسليم من سيارة المندوب مباشرة.
              </div>
            )}
            {currentTab === 'sales-history' && (
              <SalesHistoryTab sale={sale} data={data} setActiveTab={setActiveTab} />
            )}
            {currentTab === 'collection' && (
              <CollectionTab
                collection={collection}
                data={data}
                allAvailableCustomers={allAvailableCustomers}
                activeVisit={activeVisit}
                handleStartVisit={handleStartVisit}
                session={session}
                startTripMutation={startTripMutation}
                showAlert={showAlert}
              />
            )}
            {currentTab === 'settle' && (
              <>
                <SettleTab
                  settle={settle}
                  data={data}
                  tripExpensesList={tripExpensesList}
                  tripPackagingList={tripPackagingList}
                  activeVisit={activeVisit}
                  showAlert={showAlert}
                />
                {/* Targets card: اليومية only, at the very bottom, collapsed by default. */}
                <TargetMetricsCard data={data} isTargetMetricsExpanded={isTargetMetricsExpanded} setIsTargetMetricsExpanded={setIsTargetMetricsExpanded} />
              </>
            )}
          </>
        )}
      </main>

      <TransferModal
        inv={inv}
        data={data}
        peerReps={peerReps}
        peerTransfers={peerTransfers}
        refetch={refetch}
        refetchTransfers={refetchTransfers}
      />
      <SaleCheckoutModal
        sale={sale}
        data={data}
        session={session}
        activeVisit={activeVisit}
        awaitPendingCheckIn={awaitPendingCheckIn}
      />
      <SalesReceiptModal sale={sale} data={data} />
      <CollectionReceiptModal collection={collection} data={data} />
      <SettlementReceiptModal settle={settle} data={data} />
      <TripExpenseModal settle={settle} data={data} refetch={refetch} refetchTripExpenses={refetchTripExpenses} />
      <TripPackagingModal settle={settle} data={data} allAvailableCustomers={allAvailableCustomers} selectedCustomerId={selectedCustomerId} activeVisit={activeVisit} refetch={refetch} refetchTripPackaging={refetchTripPackaging} />
      <DamagedSwapModal
        inv={inv}
        data={data}
        allAvailableCustomers={allAvailableCustomers}
        selectedCustomerId={selectedCustomerId}
        activeVisit={activeVisit}
        refetch={refetch}
      />
      <GpsMandatoryModal visit={visit} />

      <BottomNav
        currentTab={currentTab}
        setActiveTab={setActiveTab}
        onRouteTabTap={handleRouteTabTap}
        data={data}
        itinerary={itinerary}
        maintenanceAlerts={maintenanceAlerts}
        cart={cart}
      />
    </div>
  );
}
