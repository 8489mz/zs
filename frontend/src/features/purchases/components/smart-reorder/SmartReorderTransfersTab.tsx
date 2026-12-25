import { useState } from 'react';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { toast } from '@/shared/components/system-alert';
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  PackageIcon,
  PrinterIcon,
  TruckIcon,
} from '@/shared/components/icons/AppIcons';
import {
  purchasesApi,
  type WarehouseTripItemDto,
  type WarehouseTripPlanDto,
} from '@/features/purchases/api/purchases.api';

interface SmartReorderTransfersTabProps {
  trips: WarehouseTripPlanDto[];
  reserveWarehousesCount: number;
  onTransferExecuted: () => void;
}

interface PrintedPickList {
  docNo: string;
  fromName: string;
  toName: string;
  carrierName?: string;
  items: Array<{
    productId: number;
    productName: string;
    barcode: string;
    qty: number;
    reason: 'urgent' | 'co_load';
    cartonName?: string;
    cartonsCount?: number;
  }>;
}

function formatRunway(days: number | null, hours: number | null): string {
  if (days === null) return '—';
  if (days <= 0) return 'نفد';
  if (days < 2 && hours !== null) return `${hours} ساعة`;
  return `${days} يوم`;
}

export function SmartReorderTransfersTab({
  trips,
  reserveWarehousesCount,
  onTransferExecuted,
}: SmartReorderTransfersTabProps) {
  const [qtyOverrides, setQtyOverrides] = useState<Record<string, number>>({});
  const [carrierByTrip, setCarrierByTrip] = useState<Record<string, string>>({});
  const [busyTripKey, setBusyTripKey] = useState<string | null>(null);
  const [printedPickList, setPrintedPickList] = useState<PrintedPickList | null>(null);

  const itemKey = (trip: WarehouseTripPlanDto, item: WarehouseTripItemDto) =>
    `${trip.sourceWarehouseId}__${trip.targetShopLocationId}__${item.productId}`;

  const getQty = (trip: WarehouseTripPlanDto, item: WarehouseTripItemDto): number => {
    const k = itemKey(trip, item);
    return qtyOverrides[k] !== undefined ? qtyOverrides[k] : item.suggestedQty;
  };

  const adjustQty = (trip: WarehouseTripPlanDto, item: WarehouseTripItemDto, delta: number) => {
    const k = itemKey(trip, item);
    const current = getQty(trip, item);
    const next = Math.max(0, Math.min(item.sourceAvailQty, current + delta));
    setQtyOverrides((prev) => ({ ...prev, [k]: next }));
  };

  const setExactQty = (trip: WarehouseTripPlanDto, item: WarehouseTripItemDto, raw: string) => {
    const parsed = parseInt(raw, 10);
    const next = Number.isFinite(parsed) ? Math.max(0, Math.min(item.sourceAvailQty, parsed)) : 0;
    setQtyOverrides((prev) => ({ ...prev, [itemKey(trip, item)]: next }));
  };

  const handleExecuteTrip = async (trip: WarehouseTripPlanDto) => {
    const tripKey = `${trip.sourceWarehouseId}__${trip.targetShopLocationId}`;
    const combined = [...trip.urgentItems, ...trip.coLoadItems];
    const itemsToTransfer = combined
      .map((item) => ({ item, qty: getQty(trip, item) }))
      .filter((entry) => entry.qty > 0);

    if (itemsToTransfer.length === 0) {
      toast.warning('يرجى تحديد كمية أكبر من صفر لصنف واحد على الأقل.');
      return;
    }

    setBusyTripKey(tripKey);
    try {
      const carrierName = (carrierByTrip[tripKey] || '').trim();
      const res = await purchasesApi.executeInternalReplenishment({
        fromLocationId: trip.sourceWarehouseId,
        toLocationId: trip.targetShopLocationId,
        items: itemsToTransfer.map((e) => ({ productId: e.item.productId, qty: e.qty })),
        note: `إذن إمداد أرفف ذكي (${trip.sourceWarehouseName} -> ${trip.targetShopLocationName})`,
        ...(carrierName ? { carrierName } : {}),
      });

      toast.success(`تم اعتماد إذن التحويل رقم #${res.docNo} بنجاح (${res.itemsCount} صنف / ${res.totalQty} وحدة).`);
      setPrintedPickList({
        docNo: res.docNo,
        fromName: trip.sourceWarehouseName,
        toName: trip.targetShopLocationName,
        carrierName: carrierName || undefined,
        items: itemsToTransfer.map((e) => ({
          productId: e.item.productId,
          productName: e.item.productName,
          barcode: e.item.barcode,
          qty: e.qty,
          reason: e.item.reason,
          cartonName: e.item.cartonName,
          cartonsCount:
            e.item.cartonMultiplier && e.item.cartonMultiplier > 1
              ? Math.ceil(e.qty / e.item.cartonMultiplier)
              : e.item.cartonsCount,
        })),
      });
      onTransferExecuted();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر اعتماد إذن التحويل المخزني.');
    } finally {
      setBusyTripKey(null);
    }
  };

  if (reserveWarehousesCount === 0) {
    return (
      <div
        style={{
          padding: '48px 20px',
          textAlign: 'center',
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '16px',
          marginTop: '16px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '10px' }}>
          <PackageIcon size={40} color="#64748b" />
        </div>
        <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', margin: '0 0 6px' }}>
          لا توجد مخازن احتياطية إضافية للتزويد الداخلي
        </h3>
        <p style={{ color: '#64748b', fontSize: '13px', maxWidth: '520px', margin: '0 auto' }}>
          تعمل المنشأة حالياً بموقع مخزني واحد فقط. عند إضافة مخزن داخلي أو خارجي احتياطي ستظهر هنا كشوف التحميل الذكية تلقائياً، ويمكنك متابعة النواقص من تبويب «طلبات الشراء من الموردين».
        </p>
      </div>
    );
  }

  if (trips.length === 0) {
    return (
      <div
        style={{
          padding: '48px 20px',
          textAlign: 'center',
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '16px',
          marginTop: '16px',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '10px' }}>
          <CheckCircleIcon size={42} color="#16a34a" />
        </div>
        <h3 style={{ fontSize: '16px', fontWeight: 700, color: '#0f172a', margin: '0 0 6px' }}>
          أرصدة صالة المحل مغطّاة بالكامل
        </h3>
        <p style={{ color: '#64748b', fontSize: '13px', maxWidth: '520px', margin: '0 auto' }}>
          لا توجد أصناف عاجلة تحتاج سحباً من المخازن الاحتياطية إلى المحل حالياً.
        </p>
      </div>
    );
  }

  const renderRows = (trip: WarehouseTripPlanDto, items: WarehouseTripItemDto[]) =>
    items.map((item) => {
      const qty = getQty(trip, item);
      const isUrgent = item.reason === 'urgent';
      return (
        <tr key={`${item.productId}-${item.reason}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
          <td style={{ padding: '10px 14px' }}>
            <span
              style={{
                display: 'inline-block',
                fontSize: '11px',
                fontWeight: 600,
                padding: '3px 8px',
                borderRadius: '6px',
                background: isUrgent ? '#fef2f2' : '#fffbeb',
                color: isUrgent ? '#b91c1c' : '#92400e',
                border: `1px solid ${isUrgent ? '#fecaca' : '#fde68a'}`,
                whiteSpace: 'nowrap',
              }}
            >
              {isUrgent ? 'عاجل (سحب فوري)' : 'بالمرة من نفس المخزن'}
            </span>
          </td>
          <td style={{ padding: '10px 14px' }}>
            <div style={{ fontWeight: 600, color: '#0f172a' }}>{item.productName}</div>
            <div style={{ fontSize: '11px', color: '#64748b' }}>
              {item.barcode ? `باركود: ${item.barcode}` : `كود #${item.productId}`}
              {item.isSplitAcrossWarehouses ? ' · مقسّم بين مخزنين' : ''}
            </div>
          </td>
          <td style={{ padding: '10px 14px', textAlign: 'center', fontWeight: 700, color: item.shopAvailQty <= 0 ? '#dc2626' : '#0f172a' }}>
            {item.shopAvailQty}
          </td>
          <td style={{ padding: '10px 14px', textAlign: 'center', color: '#475569' }}>
            <div><strong>{item.dailyVelocity}</strong> / يوم</div>
            <div style={{ fontSize: '11px', color: isUrgent ? '#dc2626' : '#92400e', fontWeight: 600 }}>
              يكفي: {formatRunway(item.shopDaysOfCover, item.shopHoursOfCover)}
            </div>
          </td>
          <td style={{ padding: '10px 14px', textAlign: 'center', fontWeight: 700, color: '#047857' }}>
            {item.sourceAvailQty}
          </td>
          <td style={{ padding: '10px 14px', textAlign: 'center' }}>
            {/* Strict RTL Stepper Standard: [+] (الكمية) [-] */}
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              <button
                type="button"
                aria-label={`زيادة كمية ${item.productName}`}
                onClick={() => adjustQty(trip, item, 1)}
                style={{
                  width: '28px',
                  height: '28px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  background: '#f8fafc',
                  color: '#0f172a',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                +
              </button>
              <input inputMode="decimal"
                type="number"
                min={0}
                max={item.sourceAvailQty}
                value={qty}
                onChange={(e) => setExactQty(trip, item, e.target.value)}
                style={{
                  width: '62px',
                  height: '28px',
                  textAlign: 'center',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  fontWeight: 700,
                  fontSize: '13px',
                  color: '#0f172a',
                  background: '#ffffff',
                }}
              />
              <button
                type="button"
                aria-label={`إنقاص كمية ${item.productName}`}
                onClick={() => adjustQty(trip, item, -1)}
                style={{
                  width: '28px',
                  height: '28px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  background: '#f8fafc',
                  color: '#0f172a',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                -
              </button>
            </div>
            {item.cartonsCount && item.cartonName ? (
              <div style={{ fontSize: '10.5px', color: '#475569', marginTop: '2px' }}>
                {item.cartonsCount} {item.cartonName}
              </div>
            ) : null}
          </td>
          <td style={{ padding: '10px 14px', textAlign: 'center', color: '#475569', fontWeight: 600 }}>
            {item.coversDays !== null ? `${item.coversDays} يوم` : '—'}
          </td>
        </tr>
      );
    });

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', marginTop: '16px' }}>
      {trips.map((trip) => {
        const tripKey = `${trip.sourceWarehouseId}__${trip.targetShopLocationId}`;
        const isBusy = busyTripKey === tripKey;
        const activeQtySum = [...trip.urgentItems, ...trip.coLoadItems].reduce(
          (sum, it) => sum + getQty(trip, it),
          0,
        );

        return (
          <section
            key={tripKey}
            className="workspace-panel"
            style={{
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '16px',
              overflow: 'hidden',
              boxShadow: '0 2px 5px rgba(0,0,0,0.03)',
            }}
          >
            <div
              style={{
                background: '#f8fafc',
                padding: '14px 20px',
                borderBottom: '1px solid #e2e8f0',
                display: 'flex',
                flexWrap: 'wrap',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: '12px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <div
                  style={{
                    width: '38px',
                    height: '38px',
                    borderRadius: '10px',
                    background: '#eef2ff',
                    color: '#170e5e',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  <TruckIcon size={19} />
                </div>
                <div>
                  <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 700, color: '#0f172a' }}>
                    {trip.sourceWarehouseName} ← {trip.targetShopLocationName}
                  </h4>
                  <div style={{ display: 'flex', gap: '12px', fontSize: '12px', color: '#64748b', marginTop: '3px', flexWrap: 'wrap' }}>
                    <span style={{ color: '#b91c1c', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <AlertTriangleIcon size={13} color="#dc2626" />
                      <span>{trip.urgentItems.length} صنف عاجل</span>
                    </span>
                    {trip.coLoadItems.length > 0 ? (
                      <span style={{ color: '#92400e', fontWeight: 600 }}>
                        + {trip.coLoadItems.length} بالمرة من نفس المخزن (Co-Load)
                      </span>
                    ) : null}
                    <span>إجمالي الكمية: <strong>{activeQtySum}</strong> وحدة</span>
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <input
                  type="text"
                  placeholder="اسم الناقل / السائق (اختياري)..."
                  value={carrierByTrip[tripKey] || ''}
                  onChange={(e) => setCarrierByTrip((prev) => ({ ...prev, [tripKey]: e.target.value }))}
                  style={{
                    height: '36px',
                    padding: '0 10px',
                    borderRadius: '8px',
                    border: '1px solid #cbd5e1',
                    fontSize: '12.5px',
                    background: '#ffffff',
                    minWidth: '185px',
                  }}
                />
                <Button
                  type="button"
                  variant="primary"
                  disabled={isBusy || activeQtySum <= 0}
                  onClick={() => void handleExecuteTrip(trip)}
                >
                  {isBusy ? 'جاري الاعتماد...' : 'اعتماد إذن التحويل وطباعة كشف التحميل'}
                </Button>
              </div>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', textAlign: 'right' }}>
                <thead>
                  <tr style={{ background: '#ffffff', borderBottom: '1px solid #f1f5f9', color: '#475569' }}>
                    <th style={{ padding: '10px 14px' }}>الأولوية</th>
                    <th style={{ padding: '10px 14px' }}>الصنف</th>
                    <th style={{ padding: '10px 14px', textAlign: 'center' }}>رصيد المحل</th>
                    <th style={{ padding: '10px 14px', textAlign: 'center' }}>السحب والكفاية</th>
                    <th style={{ padding: '10px 14px', textAlign: 'center' }}>متاح بالمخزن</th>
                    <th style={{ padding: '10px 14px', textAlign: 'center' }}>الكمية المقترحة</th>
                    <th style={{ padding: '10px 14px', textAlign: 'center' }}>التغطية بعد السحب</th>
                  </tr>
                </thead>
                <tbody>
                  {renderRows(trip, trip.urgentItems)}
                  {renderRows(trip, trip.coLoadItems)}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}

      {/* Printable Pick List Modal */}
      <StandardDialog
        open={Boolean(printedPickList)}
        onClose={() => setPrintedPickList(null)}
        title={printedPickList ? `كشف تحميل وإذن تحويل #${printedPickList.docNo}` : 'كشف التحميل'}
        subtitle={
          printedPickList
            ? `من: ${printedPickList.fromName} ← إلى: ${printedPickList.toName}${printedPickList.carrierName ? ` | الناقل: ${printedPickList.carrierName}` : ''}`
            : undefined
        }
        width="760px"
        compact
        footerActions={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', width: '100%' }}>
            <Button type="button" variant="secondary" onClick={() => setPrintedPickList(null)}>
              إغلاق
            </Button>
            <Button type="button" variant="primary" onClick={() => window.print()}>
              <PrinterIcon size={15} />
              <span>طباعة كشف التحميل</span>
            </Button>
          </div>
        }
      >
        {printedPickList ? (
          <div style={{ maxHeight: '300px', overflowY: 'auto' }} className="thin-scrollbar">
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '13px', textAlign: 'right' }}>
              <thead>
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                  <th style={{ padding: '8px 10px' }}>الصنف</th>
                  <th style={{ padding: '8px 10px' }}>التصنيف</th>
                  <th style={{ padding: '8px 10px', textAlign: 'center' }}>الكمية</th>
                </tr>
              </thead>
              <tbody>
                {printedPickList.items.map((it) => (
                  <tr key={`${it.productId}-${it.reason}`} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '8px 10px', fontWeight: 600 }}>
                      {it.productName}
                      {it.barcode ? <div style={{ fontSize: '11px', color: '#64748b' }}>{it.barcode}</div> : null}
                    </td>
                    <td style={{ padding: '8px 10px', fontSize: '12px', color: it.reason === 'urgent' ? '#b91c1c' : '#92400e' }}>
                      {it.reason === 'urgent' ? 'عاجل' : 'بالمرة (Co-Load)'}
                    </td>
                    <td style={{ padding: '8px 10px', textAlign: 'center', fontWeight: 700 }}>
                      {it.qty}
                      {it.cartonsCount && it.cartonName ? ` (${it.cartonsCount} ${it.cartonName})` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </StandardDialog>
    </div>
  );
}
