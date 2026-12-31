import { DecimalTextInput, parseDecimalInput } from '@/shared/ui/decimal-input';
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { toast, systemConfirm } from '@/shared/components/system-alert';
import { PackageIcon, CheckCircleIcon, AlertTriangleIcon } from '@/shared/components/icons/AppIcons';
import { vanSalesApi, type TripAdminDetails } from '../api/van-sales.api';
import { AdminSettleOfflineSyncConfirm } from './AdminSettleOfflineSyncConfirm';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';

interface AdminSettleTripModalProps {
  tripId: number | null;
  onClose: () => void;
  onSettled?: () => void;
}

export function AdminSettleTripModal({ tripId, onClose, onSettled }: AdminSettleTripModalProps) {
  const queryClient = useQueryClient();
  const idempotency = useStableIdempotencyKey();
  const [countedCash, setCountedCash] = useState<string>('');
  const [perDayCash, setPerDayCash] = useState<Record<string, string>>({});
  const [countedStockMap, setCountedStockMap] = useState<Record<number, string>>({});
  const [unloadRemaining, setUnloadRemaining] = useState<boolean>(false);
  const [nightStockApproved, setNightStockApproved] = useState<boolean>(true);
  const [chargeStockVarianceToRep, setChargeStockVarianceToRep] = useState<boolean>(false);
  const [endOdometer, setEndOdometer] = useState<string>('');
  const [cashDestination, setCashDestination] = useState<'main_treasury' | 'own_shift'>('main_treasury');
  const [notes, setNotes] = useState<string>('');
  const [validationError, setValidationError] = useState<string>('');
  const [offlineSyncConfirmed, setOfflineSyncConfirmed] = useState<boolean>(false);

  const { data: details, isLoading } = useQuery<TripAdminDetails>({
    queryKey: ['van-trip-admin-details', tripId],
    queryFn: () => vanSalesApi.getTripDetails(tripId!),
    enabled: Boolean(tripId),
    staleTime: 0,
  });

  useEffect(() => {
    setOfflineSyncConfirmed(false);
  }, [tripId]);

  const activeDays = useMemo(
    () => (details?.dayBuckets || []).filter((d) => d.hasActivity),
    [details?.dayBuckets],
  );
  const perDayMode = activeDays.length > 1;
  const vanStock = useMemo(() => details?.vanStock || [], [details?.vanStock]);
  const expectedCash = useMemo(() => {
    if (!details) return 0;
    if (details.expectedCash != null) return Number(details.expectedCash);
    return Math.max(0, Number(details.trip.cashCollected || 0) - Number(details.totalExpenses || 0));
  }, [details]);

  useEffect(() => {
    if (!tripId || !details) return;
    setValidationError('');
    setUnloadRemaining(false);
    setNightStockApproved(true);
    setChargeStockVarianceToRep(false);
    setCountedStockMap({});
    setCashDestination('main_treasury');
    setNotes('');
    setEndOdometer(
      details.trip.endOdometer != null && details.trip.endOdometer > 0
        ? String(details.trip.endOdometer)
        : (details.trip.startOdometer ?? 0) > 0
          ? String(details.trip.startOdometer)
          : '',
    );

    // Pre-fill per-day breakdown from rep submission if available, otherwise from due buckets.
    if (activeDays.length > 1) {
      let submitted: Array<{ businessDay: string; countedCash: number }> = [];
      const rawSubmitted = details.trip.submittedPerDayCash;
      if (Array.isArray(rawSubmitted)) {
        submitted = rawSubmitted;
      } else if (typeof rawSubmitted === 'string' && rawSubmitted.trim()) {
        try {
          const parsed = JSON.parse(rawSubmitted);
          if (Array.isArray(parsed)) submitted = parsed;
        } catch {
          submitted = [];
        }
      }
      const submittedByDay = new Map(submitted.map((r) => [String(r.businessDay), Number(r.countedCash || 0)]));
      const nextPerDay: Record<string, string> = {};
      let sum = 0;
      for (const d of activeDays) {
        const val = submittedByDay.has(d.businessDay) ? submittedByDay.get(d.businessDay)! : Math.max(0, Number(d.due || 0));
        nextPerDay[d.businessDay] = val.toFixed(2);
        sum += val;
      }
      setPerDayCash(nextPerDay);
      setCountedCash(sum.toFixed(2));
    } else {
      setPerDayCash({});
      setCountedCash(Math.max(0, expectedCash).toFixed(2));
    }
  }, [tripId, details, activeDays, expectedCash]);

  const handlePerDayChange = (dayKey: string, val: string) => {
    setPerDayCash((prev) => {
      const next = { ...prev, [dayKey]: val };
      const sum = activeDays.reduce((acc, d) => {
        const parsedDay = parseDecimalInput(next[d.businessDay] ?? '');
        const n = parsedDay.ok && parsedDay.value != null ? parsedDay.value : NaN;
        return acc + (Number.isFinite(n) ? n : 0);
      }, 0);
      setCountedCash(sum.toFixed(2));
      return next;
    });
    if (validationError) setValidationError('');
  };

  const handleFillMatchCash = () => {
    if (perDayMode) {
      const next: Record<string, string> = {};
      let sum = 0;
      for (const d of activeDays) {
        const v = Math.max(0, Number(d.due || 0));
        next[d.businessDay] = v.toFixed(2);
        sum += v;
      }
      setPerDayCash(next);
      setCountedCash(sum.toFixed(2));
    } else {
      setCountedCash(Math.max(0, expectedCash).toFixed(2));
    }
    if (validationError) setValidationError('');
  };

  const handleMatchAllStock = () => {
    const next: Record<number, string> = {};
    for (const item of vanStock) {
      next[item.productId] = String(item.qty);
    }
    setCountedStockMap(next);
    if (validationError) setValidationError('');
  };

  const stockSummary = useMemo(() => {
    let countedItems = 0;
    let shortageCount = 0;
    let shortageCost = 0;
    // INV-VAN-SETTLE-COUNT-CEILING: an overage inside the ceiling
    // still settles, but only after the supervisor explicitly
    // re-confirms it below; a count above the ceiling is refused
    // by the server with 422 and is blocked here first.
    const overageItems: Array<{ productName: string; systemQty: number; countedQty: number }> = [];
    const implausibleItems: Array<{ productName: string; systemQty: number; countedQty: number; ceilingQty: number }> = [];
    for (const item of vanStock) {
      const raw = countedStockMap[item.productId];
      if (raw !== undefined && raw !== '' && !Number.isNaN(Number(raw))) {
        countedItems += 1;
        const c = Number(raw);
        if (c < item.qty) {
          shortageCount += 1;
          shortageCost += (item.qty - c) * Number(item.costPrice || 0);
        } else if (c > item.qty) {
          overageItems.push({ productName: item.productName, systemQty: item.qty, countedQty: c });
        }
        if (
          item.ceilingQty !== undefined &&
          item.ceilingQty !== null &&
          Number.isFinite(c) &&
          c > Number(item.ceilingQty)
        ) {
          implausibleItems.push({
            productName: item.productName,
            systemQty: item.qty,
            countedQty: c,
            ceilingQty: Number(item.ceilingQty),
          });
        }
      }
    }
    return { countedItems, shortageCount, shortageCost, overageItems, implausibleItems };
  }, [vanStock, countedStockMap]);

  const parsedCountedCash = parseDecimalInput(countedCash);
  const countedNum = parsedCountedCash.ok && parsedCountedCash.value != null ? parsedCountedCash.value : NaN;
  const cashVariance = Number.isFinite(countedNum) ? countedNum - expectedCash : 0;

  const settleMutation = useMutation({
    mutationFn: async () => {
      if (!tripId || !details) throw new Error('بيانات الرحلة غير متاحة');
      const parsedCashResult = parseDecimalInput(countedCash);
      const parsedCash = parsedCashResult.ok && parsedCashResult.value != null ? parsedCashResult.value : NaN;
      if (!Number.isFinite(parsedCash) || parsedCash < 0) {
        throw new Error('يرجى إدخال قيمة صحيحة للنقدية المعدودة');
      }
      const perDayPayload = perDayMode
        ? activeDays.map((d) => ({
            businessDay: d.businessDay,
            countedCash: (() => { const p = parseDecimalInput(perDayCash[d.businessDay] || '0'); return p.ok && p.value != null ? p.value : NaN; })(),
          }))
        : undefined;
      const countedStockPayload = vanStock.map((item) => ({
        productId: item.productId,
        countedQty: (() => { const p = parseDecimalInput(countedStockMap[item.productId] ?? ''); return p.ok && p.value != null ? p.value : NaN; })(),
      }));
      const parsedOdometerResult = endOdometer.trim() !== '' ? parseDecimalInput(endOdometer) : null;
      const parsedOdometer = parsedOdometerResult?.ok && parsedOdometerResult.value != null ? parsedOdometerResult.value : undefined;
      const body = {
        repId: details.trip.repId,
        countedCash: parsedCash,
        perDayCash: perDayPayload,
        unloadRemainingToWarehouse: unloadRemaining,
        countedStock: countedStockPayload,
        nightStockApproved: !unloadRemaining && vanStock.length > 0 ? nightStockApproved : undefined,
        nightStockNotes:
          !unloadRemaining && vanStock.length > 0 && nightStockApproved
            ? 'تم الإبقاء على البضاعة المتبقية في سيارة التوزيع لليوم التالي'
            : undefined,
        endOdometer: parsedOdometer != null && Number.isFinite(parsedOdometer) ? parsedOdometer : undefined,
        chargeStockVarianceToRep: stockSummary.shortageCount > 0 ? chargeStockVarianceToRep : false,
        cashDestination: details.actorOpenShift ? cashDestination : 'main_treasury',
        notes: notes.trim() || undefined,
      };
      return idempotency.run((key) => vanSalesApi.settleTripAdmin(tripId, body, key), {
        scope: `van-trip:admin-settle:${tripId}`,
        fingerprint: JSON.stringify(body),
      });
    },
    onSuccess: async () => {
      toast.success(`تمت تسوية وإغلاق الرحلة #${tripId} بنجاح`);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['van-sales-admin-trips'] }),
        queryClient.invalidateQueries({ queryKey: ['van-trip-admin-details', tripId] }),
        queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] }),
        queryClient.invalidateQueries({ queryKey: ['van-reports-overview'] }),
        queryClient.invalidateQueries({ queryKey: ['van-reports-tab'] }),
      ]);
      onSettled?.();
      onClose();
    },
    onError: (err: any) => {
      const msg = err?.message || 'تعذرت تسوية الرحلة؛ يرجى مراجعة البيانات والوردية المفتوحة';
      setValidationError(msg);
      toast.error(msg);
    },
  });

  const handleConfirmSettle = async () => {
    if (!details) return;
    if (!offlineSyncConfirmed) {
      setValidationError(
        'لا يمكن التسوية قبل التأكيد: ضع علامة على تأكيد أن جهاز المندوب متصل بالإنترنت وتمت مزامنة كل المعاملات غير المتصلة (الأوفلاين)',
      );
      return;
    }
    const parsedCashResult = parseDecimalInput(countedCash);
    const parsedCash = parsedCashResult.ok && parsedCashResult.value != null ? parsedCashResult.value : NaN;
    if (countedCash.trim() === '' || !Number.isFinite(parsedCash) || parsedCash < 0) {
      setValidationError('يرجى إدخال قيمة صحيحة للنقدية المستلمة من المندوب');
      return;
    }
    if (vanStock.length > 0) {
      const uncounted = vanStock.filter((item) => {
        const raw = countedStockMap[item.productId];
        return raw === undefined || raw === '' || Number.isNaN(Number(raw)) || Number(raw) < 0;
      });
      if (uncounted.length > 0) {
        setValidationError(`يرجى إتمام جرد كافة أصناف السيارة (${uncounted.length} صنف متبقٍ) أو الضغط على «مطابقة الكل دفترياً»`);
        return;
      }
      // INV-VAN-SETTLE-COUNT-CEILING: a counted qty above the
      // physical ceiling (opening van qty + qty loaded on this
      // trip) is refused by the server with 422 — block it here
      // first, naming the items, so the supervisor corrects the
      // count instead of submitting phantom units to be booked.
      if (stockSummary.implausibleItems.length > 0) {
        setValidationError(
          `العدد يتجاوز السقف المادي للسيارة (الرصيد الافتتاحي + المحمّل في الرحلة) — راجع العدّ الفعلي قبل التصفية: ${stockSummary.implausibleItems
            .map((it) => `${it.productName} (السقف ${it.ceilingQty})`)
            .join('، ')}`,
        );
        return;
      }
      if (!unloadRemaining && !nightStockApproved) {
        setValidationError('عند عدم تفريغ البضاعة للمستودع يجب تفعيل «إبقاء البضاعة المتبقية في السيارة لليوم التالي»');
        return;
      }
    }
    // INV-VAN-SETTLE-COUNT-CEILING: an overage inside the ceiling
    // still settles, but only after the supervisor explicitly
    // re-confirms the found units here. No PIN is asked: the
    // supervisor PIN for trip settlement was cancelled by user
    // order, so the re-confirm is this explicit confirmation, not
    // a password. No numeric tolerance is invented — any overage
    // needs the second confirmation.
    if (stockSummary.overageItems.length > 0) {
      const confirmed = await systemConfirm({
        title: 'تأكيد زيادة جرد السيارة',
        message: `يوجد زيادة عن الرصيد الدفتري في ${stockSummary.overageItems.length} صنف وستُقيَّد كزيادة جرد. يرجى تأكيد مراجعة العدّ الفعلي قبل التسوية.`,
        impactItems: stockSummary.overageItems.map(
          (it) => `${it.productName}: دفتري ${it.systemQty} — معدود ${it.countedQty} (+${it.countedQty - it.systemQty})`,
        ),
        confirmText: 'تأكيد الزيادة والتصفية',
        cancelText: 'مراجعة العدّ',
        variant: 'warning',
      });
      if (!confirmed) return;
    }
    setValidationError('');
    settleMutation.mutate();
  };

  return (
    <StandardDialog
      open={Boolean(tripId)}
      onClose={onClose}
      compact
      maxWidth="960px"
      minHeight="min(540px, 85vh)"
      title={`تسوية وإغلاق رحلة التوزيع #${tripId ?? ''}`}
      subtitle={
        details?.trip
          ? `المندوب: ${details.trip.repName} • المركبة: ${details.trip.vehiclePlate || 'بدون لوحة'} • المستودع: ${details.trip.sourceWarehouseName || '—'}`
          : 'جاري تحميل بيانات التسوية وجرد السيارة...'
      }
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', gap: '10px' }} dir="rtl">
          <div style={{ fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
            {details && !isLoading
              ? `الفارق النقدي: ${cashVariance === 0 ? 'مطابق (0.00)' : cashVariance < 0 ? `عجز ${cashVariance.toFixed(2)}` : `زيادة +${cashVariance.toFixed(2)}`}`
              : '—'}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <Button variant="secondary" onClick={onClose} disabled={settleMutation.isPending}>
              إلغاء
            </Button>
            <Button
              variant="primary"
              onClick={handleConfirmSettle}
              // INV-VAN-SETTLE-COUNT-CEILING (R10-P0-12): the Confirm
              // button is disabled while any counted qty is above
              // the physical ceiling — the server refuses with 422,
              // so the button must not look clickable until the
              // count is corrected. The click handler keeps the
              // same check as a backstop. A cash shortage alone
              // never disables Confirm — the shortage settles as a
              // pending custody charge.
              disabled={isLoading || !details || settleMutation.isPending || stockSummary.implausibleItems.length > 0}
              style={{ backgroundColor: '#170e5e', color: '#ffffff', fontWeight: 800 }}
            >
              {settleMutation.isPending ? 'جاري التسوية والإغلاق...' : 'تأكيد التسوية وإغلاق الرحلة'}
            </Button>
          </div>
        </div>
      }
    >
      {isLoading || !details ? (
        <div style={{ minHeight: '300px', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontWeight: 700 }} dir="rtl">
          جاري تحميل أرصدة الرحلة وجرد السيارة المتبقي...
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} dir="rtl">
          {/* KPI Strip */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '8px' }}>
            <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '7px 10px' }}>
              <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>إجمالي المبيعات</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a' }}>
                {details.trip.salesAmount.toFixed(2)} <CurrencySymbol />
              </div>
            </div>
            <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '7px 10px' }}>
              <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>النقدي المحصّل</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#15803d' }}>
                {details.trip.cashCollected.toFixed(2)} <CurrencySymbol />
              </div>
            </div>
            <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '7px 10px' }}>
              <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 600 }}>مصروفات الرحلة</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#b45309' }}>
                {Number(details.totalExpenses || 0).toFixed(2)} <CurrencySymbol />
              </div>
            </div>
            <div style={{ background: '#eef2ff', border: '1px solid #c7d2fe', borderRadius: '8px', padding: '7px 10px' }}>
              <div style={{ fontSize: '11px', color: '#170e5e', fontWeight: 700 }}>صافي الكاش المتوقع</div>
              <div style={{ fontSize: '14px', fontWeight: 800, color: '#170e5e' }}>
                {expectedCash.toFixed(2)} <CurrencySymbol />
              </div>
            </div>
          </div>

          {/* Electronic Channels Breakdown (Read-Only Per-Channel Audit Strip) */}
          {details.electronicBreakdown && details.electronicBreakdown.totalElectronic > 0 && (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
                gap: '6px',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                padding: '6px 10px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11.5px' }}>
                <span style={{ color: '#475569', fontWeight: 600 }}>إنستاباي</span>
                <strong style={{ color: '#1d4ed8', fontWeight: 700 }}>{details.electronicBreakdown.instapayTotal.toFixed(2)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11.5px' }}>
                <span style={{ color: '#475569', fontWeight: 600 }}>محافظ إلكترونية</span>
                <strong style={{ color: '#7c3aed', fontWeight: 700 }}>{details.electronicBreakdown.walletTotal.toFixed(2)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11.5px' }}>
                <span style={{ color: '#475569', fontWeight: 600 }}>تحويل بنكي</span>
                <strong style={{ color: '#0f766e', fontWeight: 700 }}>{details.electronicBreakdown.bankTransferTotal.toFixed(2)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11.5px' }}>
                <span style={{ color: '#475569', fontWeight: 600 }}>بطاقات POS</span>
                <strong style={{ color: '#334155', fontWeight: 700 }}>{details.electronicBreakdown.cardTotal.toFixed(2)}</strong>
              </div>
            </div>
          )}

          {/* Neon hardening: cancelled invoices on this trip stay
              visible at settlement with their items, so the goods
              are counted back on the van before closing. */}
          {(details.sales || []).filter((sale: any) => sale.status === 'cancelled').length > 0 && (
            <div
              style={{
                background: '#fffbeb',
                border: '1px solid #fde68a',
                color: '#92400e',
                borderRadius: '8px',
                padding: '8px 10px',
                fontSize: '12px',
                fontWeight: 700,
                display: 'flex',
                flexDirection: 'column',
                gap: '4px',
              }}
            >
              <span>
                تنبيه: {(details.sales || []).filter((sale: any) => sale.status === 'cancelled').length} فاتورة ملغية
                على الرحلة دي — اتأكد إن بضاعتها رجعت العربية قبل الإغلاق:
              </span>
              {(details.sales || [])
                .filter((sale: any) => sale.status === 'cancelled')
                .map((sale: any) => (
                  <span key={sale.id} style={{ fontWeight: 600 }}>
                    {sale.docNo} — {sale.customerName} — {Number(sale.total || 0).toFixed(2)}
                    {sale.items?.length
                      ? ` — الأصناف: ${sale.items.map((item: any) => `${item.name} ×${item.qty}`).join('، ')}`
                      : ''}
                    {sale.cancelReason ? ` — السبب: ${sale.cancelReason}` : ''}
                  </span>
                ))}
            </div>
          )}

          {validationError && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                background: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#991b1b',
                borderRadius: '8px',
                padding: '7px 10px',
                fontSize: '12px',
                fontWeight: 700,
              }}
            >
              <AlertTriangleIcon size={15} color="#dc2626" />
              <span>{validationError}</span>
            </div>
          )}

          <AdminSettleOfflineSyncConfirm
            checked={offlineSyncConfirmed}
            onChange={(checked) => {
              setOfflineSyncConfirmed(checked);
              if (checked && validationError) setValidationError('');
            }}
          />

          {/* Balanced 2-Column Body (Zero Outer Scroll) */}
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.15fr)', gap: '12px', alignItems: 'start' }}>
            {/* Column 1: Cash Counting + Daily Split + Odometer + Notes */}
            <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>استلام ومطابقة النقدية</span>
                <button
                  type="button"
                  onClick={handleFillMatchCash}
                  style={{
                    background: '#f1f5f9',
                    border: '1px solid #cbd5e1',
                    borderRadius: '6px',
                    padding: '3px 8px',
                    fontSize: '11px',
                    fontWeight: 700,
                    color: '#170e5e',
                    cursor: 'pointer',
                  }}
                >
                  مطابقة المتوقع ({expectedCash.toFixed(2)})
                </button>
              </div>

              {perDayMode && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '140px', overflowY: 'auto' }} className="thin-scrollbar">
                  {activeDays.map((day) => (
                    <div key={day.businessDay} style={{ display: 'flex', alignItems: 'center', gap: '6px', background: '#f8fafc', padding: '5px 8px', borderRadius: '6px', border: '1px solid #e2e8f0' }}>
                      <span style={{ fontSize: '11.5px', fontWeight: 700, color: '#334155', minWidth: '82px' }}>{day.businessDay}</span>
                      <span style={{ fontSize: '11px', color: '#64748b', minWidth: '78px' }}>مستحق: {Number(day.due || 0).toFixed(2)}</span>
                      <DecimalTextInput
                        aria-label={`كاش يوم ${day.businessDay}`}
                        showErrorMessage={false}
                        step="0.01"
                        min="0"
                        value={perDayCash[day.businessDay] ?? ''}
                        onValueChange={(val) => handlePerDayChange(day.businessDay, val)}
                        style={{ flex: 1, minWidth: 0, height: '30px', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '0 8px', fontSize: '12.5px', fontWeight: 700, boxSizing: 'border-box' }}
                      />
                    </div>
                  ))}
                </div>
              )}

              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  إجمالي النقدية المعدودة المستلمة
                </label>
                <DecimalTextInput
                  aria-label="إجمالي النقدية المعدودة"
                  step="0.01"
                  min="0"
                  value={countedCash}
                  readOnly={perDayMode}
                  onValueChange={(val) => {
                    setCountedCash(val);
                    if (validationError) setValidationError('');
                  }}
                  style={{
                    width: '100%',
                    height: '34px',
                    border: '1.5px solid #cbd5e1',
                    borderRadius: '7px',
                    padding: '0 10px',
                    fontSize: '13.5px',
                    fontWeight: 800,
                    background: perDayMode ? '#f8fafc' : '#ffffff',
                    boxSizing: 'border-box',
                  }}
                />
              </div>

              {/* Cash Remittance Destination Selector */}
              <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '7px 9px' }}>
                <div style={{ fontSize: '11px', fontWeight: 700, color: '#475569', marginBottom: '5px' }}>
                  وجهة استلام نقدية المندوب
                </div>
                {details.actorOpenShift ? (
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px' }}>
                    <button
                      type="button"
                      onClick={() => setCashDestination('main_treasury')}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: cashDestination === 'main_treasury' ? '1px solid #170e5e' : '1px solid #cbd5e1',
                        background: cashDestination === 'main_treasury' ? '#170e5e' : '#ffffff',
                        color: cashDestination === 'main_treasury' ? '#ffffff' : '#334155',
                        fontSize: '11.5px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        boxSizing: 'border-box',
                      }}
                    >
                      الخزينة الرئيسية (1111)
                    </button>
                    <button
                      type="button"
                      onClick={() => setCashDestination('own_shift')}
                      style={{
                        padding: '6px 8px',
                        borderRadius: '6px',
                        border: cashDestination === 'own_shift' ? '1px solid #170e5e' : '1px solid #cbd5e1',
                        background: cashDestination === 'own_shift' ? '#170e5e' : '#ffffff',
                        color: cashDestination === 'own_shift' ? '#ffffff' : '#334155',
                        fontSize: '11.5px',
                        fontWeight: 600,
                        cursor: 'pointer',
                        boxSizing: 'border-box',
                      }}
                    >
                      درج ورديتي ({details.actorOpenShift.docNo})
                    </button>
                  </div>
                ) : (
                  <div style={{ fontSize: '11.5px', fontWeight: 600, color: '#170e5e' }}>
                    الخزينة الرئيسية (1111) — استلام مباشر دون مساس بأدراج الكاشير
                  </div>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr', gap: '8px' }}>
                <div>
                  <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                    عداد الكيلومترات النهائي
                  </label>
                  <DecimalTextInput
                    aria-label="عداد الكيلومترات النهائي"
                    min={details.trip.startOdometer || 0}
                    value={endOdometer}
                    onValueChange={setEndOdometer}
                    placeholder={`البداية: ${details.trip.startOdometer}`}
                    style={{ width: '100%', height: '32px', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '0 8px', fontSize: '12.5px', boxSizing: 'border-box' }}
                  />
                </div>
                <div>
                  <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                    ملاحظات الإغلاق
                  </label>
                  <input
                    type="text"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="ملاحظة اختيارية..."
                    style={{ width: '100%', height: '32px', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '0 8px', fontSize: '12.5px', boxSizing: 'border-box' }}
                  />
                </div>
              </div>
            </div>

            {/* Column 2: Physical Van Stock Audit & Unload Options */}
            <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <PackageIcon size={15} color="#170e5e" />
                  <span style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a' }}>
                    جرد البضاعة المتبقية بالسيارة ({vanStock.length} صنف)
                  </span>
                </div>
                {vanStock.length > 0 && (
                  <button
                    type="button"
                    onClick={handleMatchAllStock}
                    style={{
                      background: '#eef2ff',
                      border: '1px solid #c7d2fe',
                      borderRadius: '6px',
                      padding: '3px 8px',
                      fontSize: '11px',
                      fontWeight: 700,
                      color: '#170e5e',
                      cursor: 'pointer',
                    }}
                  >
                    مطابقة الكل دفترياً
                  </button>
                )}
              </div>

              {stockSummary.implausibleItems.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    background: '#dc2626',
                    border: '1px solid #b91c1c',
                    color: '#ffffff',
                    borderRadius: '8px',
                    padding: '7px 10px',
                    fontSize: '12px',
                    fontWeight: 800,
                  }}
                >
                  <AlertTriangleIcon size={15} color="#ffffff" />
                  <span>
                    العدد يتجاوز السقف المادي للسيارة (الرصيد الافتتاحي + المحمّل في الرحلة) — راجع العدّ الفعلي؛ لا يمكن التصفية بهذا العدد: {stockSummary.implausibleItems.map((it) => `${it.productName} (السقف ${it.ceilingQty})`).join('، ')}
                  </span>
                </div>
              )}

              {vanStock.length === 0 ? (
                <div style={{ minHeight: '160px', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '6px', background: '#f8fafc', borderRadius: '8px', border: '1px dashed #cbd5e1', color: '#15803d', fontSize: '12px', fontWeight: 700 }}>
                  <CheckCircleIcon size={20} color="#15803d" />
                  <span>لا توجد بضاعة متبقية في السيارة (الرصيد صفر)</span>
                </div>
              ) : (
                <>
                  <div style={{ maxHeight: '185px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '5px' }} className="thin-scrollbar">
                    {vanStock.map((item) => {
                      const raw = countedStockMap[item.productId];
                      const hasVal = raw !== undefined && raw !== '';
                      const curVal = hasVal ? Number(raw) : item.qty;
                      const isShort = hasVal && curVal < item.qty;
                      const isOver = hasVal && curVal > item.qty;
                      // INV-VAN-SETTLE-COUNT-CEILING: above the
                      // physical ceiling the count is refused by the
                      // server — the row turns blocking red here so
                      // the supervisor corrects it instead of
                      // submitting phantom units.
                      const isImplausible =
                        hasVal &&
                        item.ceilingQty !== undefined &&
                        item.ceilingQty !== null &&
                        Number.isFinite(curVal) &&
                        curVal > Number(item.ceilingQty);
                      return (
                        <div
                          key={item.productId}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '8px',
                            padding: '5px 8px',
                            borderRadius: '7px',
                            background: isImplausible ? '#fef2f2' : isShort ? '#fef2f2' : isOver ? '#eff6ff' : '#f8fafc',
                            border: `1px solid ${isImplausible ? '#dc2626' : isShort ? '#fecaca' : isOver ? '#bfdbfe' : '#e2e8f0'}`,
                          }}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: '13px', fontWeight: 700, color: '#0f172a', lineHeight: 1.35, overflowWrap: 'anywhere' }}>
                              {item.productName}
                            </div>
                            <div style={{ fontSize: '10.5px', color: '#64748b' }}>
                              دفتري: {item.qty}
                              {item.ceilingQty !== undefined && item.ceilingQty !== null && (
                                <span style={{ color: isImplausible ? '#b91c1c' : '#64748b', fontWeight: isImplausible ? 800 : 400 }}>
                                  {' '}• الحد الأقصى: <b>{Number(item.ceilingQty)}</b>
                                </span>
                              )}
                            </div>
                            {isImplausible && (
                              <div style={{ fontSize: '10.5px', color: '#b91c1c', fontWeight: 800, marginTop: '2px' }}>
                                العدد يتجاوز السقف المادي للسيارة — راجع العدّ الفعلي؛ لا يمكن التصفية بهذا العدد.
                              </div>
                            )}
                          </div>
                          {/* Strict RTL Stepper Standard: [+] right, qty middle, [-] left */}
                          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
                            <button
                              type="button"
                              onClick={() =>
                                setCountedStockMap((prev) => ({
                                  ...prev,
                                  [item.productId]: String((hasVal ? curVal : item.qty) + 1),
                                }))
                              }
                              style={{ width: '26px', height: '26px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontWeight: 800, cursor: 'pointer' }}
                            >
                              +
                            </button>
                            <DecimalTextInput
                              aria-label={`المعدود ${item.productName}`}
                              showErrorMessage={false}
                              className="van-settle-count-qty"
                              min="0"
                              value={raw ?? ''}
                              placeholder={String(item.qty)}
                              onValueChange={(val) =>
                                setCountedStockMap((prev) => ({ ...prev, [item.productId]: val }))
                              }
                              style={{ width: '64px', flex: '0 0 64px', height: '26px', textAlign: 'center', border: '1px solid #cbd5e1', borderRadius: '6px', fontSize: '12px', fontWeight: 700, boxSizing: 'border-box' }}
                            />
                            <button
                              type="button"
                              onClick={() =>
                                setCountedStockMap((prev) => ({
                                  ...prev,
                                  [item.productId]: String(Math.max(0, (hasVal ? curVal : item.qty) - 1)),
                                }))
                              }
                              style={{ width: '26px', height: '26px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', fontWeight: 800, cursor: 'pointer' }}
                            >
                              -
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '12px', fontWeight: 700, color: '#1e293b', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={unloadRemaining}
                      onChange={(e) => setUnloadRemaining(e.target.checked)}
                      style={{ accentColor: '#170e5e' }}
                    />
                    <span>تفريغ البضاعة المتبقية وإعادتها للمستودع تلقائياً</span>
                  </label>

                  {!unloadRemaining && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '11.5px', fontWeight: 700, color: '#92400e', background: '#fffbeb', padding: '6px 8px', borderRadius: '6px', border: '1px solid #fde68a', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={nightStockApproved}
                        onChange={(e) => setNightStockApproved(e.target.checked)}
                        style={{ accentColor: '#170e5e' }}
                      />
                      <span>إبقاء البضاعة المتبقية في السيارة لليوم التالي</span>
                    </label>
                  )}

                  {stockSummary.shortageCount > 0 && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: '7px', fontSize: '11.5px', fontWeight: 700, color: '#991b1b', background: '#fef2f2', padding: '6px 8px', borderRadius: '6px', border: '1px solid #fecaca', cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={chargeStockVarianceToRep}
                        onChange={(e) => setChargeStockVarianceToRep(e.target.checked)}
                        style={{ accentColor: '#dc2626' }}
                      />
                      <span>
                        تحميل تكلفة العجز المخزني ({stockSummary.shortageCount} صنف — {stockSummary.shortageCost.toFixed(2)} ج.م) على عهدة المندوب
                      </span>
                    </label>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </StandardDialog>
  );
}
