import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/ui/custom-select';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import type { DriverWarehouse, VanVehicleStockRecord } from '../../../api/van-sales.api';
import { formatQty, type VehicleStockActionChoice, type VehicleStockSummary } from './vehicle-stock-types';

interface VehicleStockConfirmDialogProps {
  open: boolean;
  choice: VehicleStockActionChoice | null;
  selected: VanVehicleStockRecord;
  summary: VehicleStockSummary;
  warehouses: DriverWarehouse[];
  warehousesError: boolean;
  warehouseId: number | null;
  onWarehouseChange: (id: number) => void;
  password: string;
  onPasswordChange: (val: string) => void;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

const CHOICE_TITLES: Record<VehicleStockActionChoice, string> = {
  keep: 'تأكيد إبقاء الكل في العربية',
  return_part: 'تأكيد إرجاع أصناف محددة للمخزن',
  return_all: 'تأكيد إرجاع كامل البضاعة للمخزن',
};

export function VehicleStockConfirmDialog({
  open,
  choice,
  selected,
  summary,
  warehouses,
  warehousesError,
  warehouseId,
  onWarehouseChange,
  password,
  onPasswordChange,
  submitting,
  onCancel,
  onConfirm,
}: VehicleStockConfirmDialogProps) {
  if (!choice) return null;

  const isDeferred = Boolean(selected.pendingDeferredCount);
  const needsDirectReturnFields = !isDeferred && (choice === 'return_part' || choice === 'return_all');
  const deferredWarehouseName =
    warehouses.find((w) => w.id === selected.pendingDeferredCount?.sourceWarehouseId)?.name ||
    'المخزن المصدر للرحلة';
  const selectedWarehouseName =
    warehouses.find((w) => w.id === warehouseId)?.name || 'لم يتم تحديد مخزن بعد';

  const returnQtyForDisplay =
    choice === 'return_all'
      ? summary.totalReturnQty || summary.totalBookQty
      : choice === 'return_part'
        ? summary.totalReturnQty
        : 0;
  const remainingQtyForDisplay =
    choice === 'return_all'
      ? 0
      : choice === 'keep'
        ? isDeferred
          ? summary.totalRemainingQty + summary.totalReturnQty
          : summary.totalBookQty
        : summary.totalRemainingQty;

  return (
    <StandardDialog
      open={open}
      onClose={onCancel}
      compact
      maxWidth="520px"
      title={CHOICE_TITLES[choice]}
      subtitle={`سيارة ${selected.repName}${selected.vehiclePlate ? ` (${selected.vehiclePlate})` : ''}`}
      footerActions={
        <StandardDialogFooter
          cancelLabel="تراجع"
          onCancel={onCancel}
          confirmLabel={submitting ? 'جاري التنفيذ...' : isDeferred ? 'تأكيد الجرد والتنفيذ' : 'تأكيد التنفيذ'}
          onConfirm={onConfirm}
          submitDisabled={submitting}
          isSubmitting={submitting}
        />
      }
    >
      <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {choice === 'return_all' && !isDeferred && selected.openTrip && selected.items.length > 0 && (
          <p
            role="alert"
            style={{
              fontSize: '12.5px',
              fontWeight: 700,
              color: '#92400e',
              background: '#fffbeb',
              border: '1px solid #fcd34d',
              borderRadius: '9px',
              padding: '9px 11px',
              lineHeight: 1.7,
              margin: 0,
            }}
          >
            تنبيه: الرحلة مفتوحة والمندوب في الشارع — قبل إرجاع الكل تأكد أن جهاز المندوب متصل بالإنترنت وتمت
            مزامنة كل معاملات الأوفلاين، لأن أي بيع أو مرتجع لسه ما اتزامنش مش ظاهر في بضاعة العربية هنا،
            والإرجاع هيفرّغ رصيد العربية الدفتري كله للمخزن.
          </p>
        )}

        {/* Totals Recap */}
        <div
          className="van-hub-num"
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
            gap: '8px',
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: '10px',
            padding: '10px 12px',
            fontSize: '12.5px',
          }}
        >
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '11px' }}>عدد الأصناف</span>
            <strong style={{ color: '#0f172a' }}>{summary.totalItems} صنف</strong>
          </div>
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '11px' }}>المخزن المستلم</span>
            <strong style={{ color: '#0f172a' }}>
              {choice === 'keep' ? 'لا يوجد إرجاع' : isDeferred ? deferredWarehouseName : selectedWarehouseName}
            </strong>
          </div>
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '11px' }}>إجمالي الراجع للمخزن</span>
            <strong style={{ color: returnQtyForDisplay > 0 ? '#b45309' : '#475569' }}>
              {formatQty(returnQtyForDisplay)} قطعة
              {summary.totalReturnValue > 0 && choice !== 'keep' ? (
                <span>
                  {' '}
                  ({summary.totalReturnValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}{' '}
                  <CurrencySymbol />)
                </span>
              ) : null}
            </strong>
          </div>
          <div>
            <span style={{ color: '#64748b', display: 'block', fontSize: '11px' }}>المتبقي في العربية</span>
            <strong style={{ color: '#170e5e' }}>{formatQty(remainingQtyForDisplay)} قطعة</strong>
          </div>
          {isDeferred && (
            <div style={{ gridColumn: '1 / -1', borderTop: '1px solid #e2e8f0', paddingTop: '6px' }}>
              <span style={{ color: '#64748b', fontSize: '11.5px' }}>حالة الجرد: </span>
              <strong style={{ color: summary.diffItems > 0 ? '#dc2626' : '#15803d', fontSize: '12px' }}>
                {summary.diffItems === 0
                  ? 'جميع الأصناف مطابقة للرصيد الدفتري'
                  : `يوجد فروق في ${summary.diffItems} صنف (عجز: ${summary.deficitItems} · زيادة: ${summary.surplusItems})`}
              </strong>
            </div>
          )}
        </div>

        {/* Warehouse + Supervisor Password for Direct Returns */}
        {needsDirectReturnFields && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                المخزن المستلم للبضاعة <span style={{ color: '#dc2626' }}>*</span>
              </label>
              {warehousesError && (
                <div style={{ fontSize: '11.5px', color: '#b91c1c', marginBottom: '4px' }}>
                  تعذر جلب قائمة المخازن — حدّث الصفحة وحاول مرة أخرى.
                </div>
              )}
              <CustomSelect
                value={warehouseId ? String(warehouseId) : ''}
                onChange={(val) => onWarehouseChange(Number(val))}
                options={warehouses.map((w) => ({
                  value: String(w.id),
                  label: w.name,
                }))}
                placeholder="اختر المخزن المستلم..."
              />
            </div>

            <div>
              <label
                htmlFor="vehicle-stock-supervisor-password"
                style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}
              >
                كلمة مرور المشرف <span style={{ color: '#dc2626' }}>*</span>
              </label>
              <input
                id="vehicle-stock-supervisor-password"
                type="password"
                autoComplete="new-password"
                data-lpignore="true"
                data-1p-ignore="true"
                data-form-type="other"
                placeholder="ادخل كلمة مرور المشرف للتأكيد"
                value={password}
                onChange={(e) => onPasswordChange(e.target.value)}
                style={{
                  width: '100%',
                  height: '36px',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  padding: '0 10px',
                  fontSize: '13px',
                  boxSizing: 'border-box',
                }}
              />
            </div>
          </div>
        )}
      </div>
    </StandardDialog>
  );
}
