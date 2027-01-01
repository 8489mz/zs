import { AlertTriangleIcon, InfoIcon } from '@/shared/components/icons/AppIcons';
import { VehicleSelectorCards } from './vehicle-stock/VehicleSelectorCards';
import { VehicleStockToolbar } from './vehicle-stock/VehicleStockToolbar';
import { VehicleStockTable } from './vehicle-stock/VehicleStockTable';
import { VehicleStockStickyFooter } from './vehicle-stock/VehicleStockStickyFooter';
import { VehicleStockConfirmDialog } from './vehicle-stock/VehicleStockConfirmDialog';
import { useVehicleStockController } from './vehicle-stock/useVehicleStockController';

/**
 * INV-VAN-SUPERVISOR-VEHICLE-STOCK: vehicle custody stock, morning
 * count resolution, and partial/full return to warehouse inside
 * إدارة الفان ← التشغيل اليومي ← مخزن السيارة والجرد.
 */
export function VehicleStockPanel({
  onLoadMore,
  onReviewPendingApprovals,
}: {
  onLoadMore: (repId: number) => void;
  onReviewPendingApprovals?: (target: 'returns' | 'damaged_swaps') => void;
}) {
  const ctrl = useVehicleStockController();
  const pendingReturnsCount = ctrl.selected?.pendingApprovals?.returns ?? 0;
  const pendingSwapsCount = ctrl.selected?.pendingApprovals?.swaps ?? 0;
  const pendingApprovalsTotal = pendingReturnsCount + pendingSwapsCount;
  const pendingApprovalsLabel = [
    pendingReturnsCount > 0 ? `${pendingReturnsCount} مرتجع ميداني` : null,
    pendingSwapsCount > 0 ? `${pendingSwapsCount} استبدال تالف` : null,
  ]
    .filter(Boolean)
    .join(' و');

  if (ctrl.isLoading) {
    return <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>جاري تحميل مخازن السيارات...</div>;
  }
  if (ctrl.isError) {
    return (
      <div style={{ padding: '24px', textAlign: 'center', color: '#b91c1c' }}>
        <p>تعذر جلب مخزون السيارات الحالي — تأكد من الاتصال وحاول مجدداً.</p>
        <button
          type="button"
          onClick={() => ctrl.refetch()}
          style={{
            padding: '8px 16px',
            borderRadius: '8px',
            border: '1px solid #cbd5e1',
            background: '#ffffff',
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          إعادة المحاولة
        </button>
      </div>
    );
  }
  if (ctrl.vehicles.length === 0) {
    return (
      <div style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>
        لا يوجد مناديب فان مسجلين حالياً — أضف المندوب وعربيته أولاً من بيانات المناديب.
      </div>
    );
  }

  return (
    <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      <VehicleSelectorCards
        vehicles={ctrl.vehicles}
        selectedRepId={ctrl.selected?.repId ?? null}
        onSelect={ctrl.pickVehicle}
      />

      {ctrl.selected && (
        <>
          {pendingApprovalsTotal > 0 && (
            <div
              role="alert"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '10px',
                padding: '10px 14px',
                borderRadius: '10px',
                background: '#fef2f2',
                border: '1px solid #fecaca',
                color: '#991b1b',
                fontSize: '12.5px',
                fontWeight: 700,
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                <AlertTriangleIcon size={16} color="#dc2626" style={{ flexShrink: 0 }} />
                <span>
                  يوجد {pendingApprovalsLabel} بانتظار الاعتماد على هذا المندوب — يرجى مراجعتها أولاً قبل إرجاع بضاعة السيارة إلى المخزن.
                </span>
              </span>
              {onReviewPendingApprovals && (
                <button
                  type="button"
                  onClick={() => onReviewPendingApprovals(pendingReturnsCount > 0 ? 'returns' : 'damaged_swaps')}
                  style={{
                    height: '32px',
                    padding: '0 13px',
                    borderRadius: '8px',
                    border: '1px solid #b91c1c',
                    background: '#ffffff',
                    color: '#991b1b',
                    fontSize: '12px',
                    fontWeight: 700,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                  }}
                >
                  مراجعة المرتجعات والتالف ({pendingApprovalsTotal})
                </button>
              )}
            </div>
          )}

          {ctrl.deferred && (() => {
            const isOverdue = Boolean(ctrl.deferred.isOverdue);
            const ageDays = Math.max(1, Number(ctrl.deferred.deferredAgeDays || 0));
            const thresholdDays = Math.max(1, Number(ctrl.deferred.alertThresholdDays || 2));
            return (
              <div
                role="alert"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  padding: '10px 14px',
                  borderRadius: '10px',
                  background: isOverdue ? '#fef2f2' : '#fffbeb',
                  border: isOverdue ? '1px solid #fca5a5' : '1px solid #fcd34d',
                  color: isOverdue ? '#991b1b' : '#92400e',
                  fontSize: '12.5px',
                  fontWeight: 700,
                }}
              >
                <AlertTriangleIcon size={17} color={isOverdue ? '#dc2626' : '#d97706'} style={{ flexShrink: 0 }} />
                <span>
                  {isOverdue
                    ? `يوجد جرد صباحي معلق ومتأخر منذ ${ageDays} يوم على هذه السيارة (الحد المعتاد ${thresholdDays} يوم — رحلة #${ctrl.deferred.tripId}) — يُنصح بإنهاء الجرد اليوم لضبط العهدة. يشمل الجرد التراكمي كافة الأصناف الحالية على السيارة (${ctrl.summary.totalItems} صنف).`
                    : `يوجد جرد صباحي معلق على هذه السيارة (رحلة #${ctrl.deferred.tripId}) — يشمل الجرد التراكمي كافة الأصناف الحالية على السيارة (${ctrl.summary.totalItems} صنف). عدّ البضاعة الفعلية أولاً ثم اختر مصيرها من الشريط السفلي؛ يتعطل التحميل الإضافي لحين إنهاء الجرد.`}
                </span>
              </div>
            );
          })()}

          {ctrl.deferred && ctrl.mode === 'return' && ctrl.summary.uncountedItems > 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: '10px',
                padding: '9px 14px',
                borderRadius: '10px',
                background: '#eef2ff',
                border: '1px solid #c7d2fe',
                color: '#1e1b4b',
                fontSize: '12px',
                fontWeight: 600,
              }}
            >
              <span>
                قبل اعتماد الإرجاع، يلزم استكمال عدّ {ctrl.summary.uncountedItems} صنف في وضع «جرد» أو مطابقة الكل للدفتري أولاً.
              </span>
              <button
                type="button"
                onClick={ctrl.handleMatchAllToBook}
                style={{
                  height: '30px',
                  padding: '0 12px',
                  borderRadius: '7px',
                  border: '1px solid #86efac',
                  background: '#f0fdf4',
                  color: '#166534',
                  fontSize: '12px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                مطابقة الكل للدفتري
              </button>
            </div>
          )}

          {!ctrl.deferred && ctrl.mode === 'count' && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                padding: '9px 14px',
                borderRadius: '10px',
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
                color: '#334155',
                fontSize: '12px',
                fontWeight: 600,
              }}
            >
              <InfoIcon size={15} color="#170e5e" style={{ flexShrink: 0 }} />
              <span>
                وضع المراجعة والمطابقة الميدانية (لا يوجد جرد صباحي معلق على هذه السيارة). لحفظ جرد مستقل دون إرجاع يلزم دعم مخصص في الخادم؛ ويمكنك الإرجاع للمخزن مباشرة من وضع «إرجاع للمخزن».
              </span>
            </div>
          )}

          <VehicleStockToolbar
            mode={ctrl.mode}
            onModeChange={ctrl.setMode}
            search={ctrl.itemSearch}
            onSearchChange={ctrl.setItemSearch}
            filter={ctrl.filter}
            onFilterChange={ctrl.setFilter}
            hasDeferredCount={Boolean(ctrl.deferred)}
            hasItems={ctrl.allRows.length > 0}
            diffCount={ctrl.summary.diffItems}
            returnCount={ctrl.summary.totalReturnItems}
            onMatchAllToBook={ctrl.handleMatchAllToBook}
            onLoadMore={() => onLoadMore(ctrl.selected!.repId)}
          />

          <VehicleStockTable
            mode={ctrl.mode}
            rows={ctrl.visibleRows}
            totalRowsCount={ctrl.allRows.length}
            hasDeferredCount={Boolean(ctrl.deferred)}
            onCountedChange={ctrl.onCountedChange}
            onReturnQtyChange={ctrl.onReturnQtyChange}
            onFillRowReturnAll={ctrl.handleFillRowReturnAll}
          />

          <VehicleStockStickyFooter
            summary={ctrl.summary}
            hasDeferredCount={Boolean(ctrl.deferred)}
            submitting={ctrl.submitting}
            onExecuteChoice={ctrl.handleRequestAction}
          />

          <VehicleStockConfirmDialog
            open={Boolean(ctrl.confirmChoice)}
            choice={ctrl.confirmChoice}
            selected={ctrl.selected}
            summary={ctrl.summary}
            warehouses={ctrl.warehouses}
            warehousesError={ctrl.warehousesError}
            warehouseId={ctrl.warehouseId}
            onWarehouseChange={ctrl.setWarehouseId}
            password={ctrl.password}
            onPasswordChange={ctrl.setPassword}
            submitting={ctrl.submitting}
            onCancel={() => ctrl.setConfirmChoice(null)}
            onConfirm={ctrl.handleConfirmExecution}
          />
        </>
      )}
    </div>
  );
}
