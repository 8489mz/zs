import { useEffect, useMemo, useState } from 'react';
import { Button } from '@/shared/ui/button';
import { DialogShell } from '@/shared/components/dialog-shell';
import { AlertTriangleIcon, CheckCircleIcon, FileTextIcon, ShieldAlertIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrency } from '@/lib/format';
import { systemConfirm } from '@/shared/components/system-alert';
import { currencyMoneyDigits, roundMoneyValue } from '@/shared/utils/money';
import { getGlobalSystemCurrency } from '@/lib/currencies';
import type { Product } from '@/types/domain';

export interface BulkProductArchiveDialogProps {
  open: boolean;
  mode: 'archive' | 'activate';
  products: Product[];
  selectedCount: number;
  canAdjustInventory: boolean;
  isBusy?: boolean;
  onConfirm: (options: { zeroStock?: boolean; skipStocked?: boolean }) => void | Promise<void>;
  onCancel: () => void;
}

type BulkStockAction = 'keep' | 'skip' | 'zero';

/**
 * Bulk Product Archive / Activate Confirmation Dialog
 * Mirrors the financial safety gates of ProductArchiveConfirmDialog for multi-select actions.
 */
export function BulkProductArchiveDialog({
  open,
  mode,
  products,
  selectedCount,
  canAdjustInventory,
  isBusy = false,
  onConfirm,
  onCancel,
}: BulkProductArchiveDialogProps) {
  const [stockAction, setStockAction] = useState<BulkStockAction>('keep');

  useEffect(() => {
    if (open) {
      setStockAction('keep');
    }
  }, [open, mode, selectedCount]);

  const stats = useMemo(() => {
    const digits = currencyMoneyDigits(getGlobalSystemCurrency());
    let zeroCount = 0;
    let stockedCount = 0;
    let negativeCount = 0;
    let totalPositiveQty = 0;
    let totalCost = 0;

    for (const product of products) {
      const qty = Number(product.stock || 0);
      if (Math.abs(qty) <= 0.0001) {
        zeroCount += 1;
      } else if (qty > 0) {
        stockedCount += 1;
        totalPositiveQty += qty;
        const unitCost = Number(product.costPrice || 0);
        if (unitCost > 0) {
          totalCost += qty * unitCost;
        }
      } else {
        negativeCount += 1;
      }
    }

    return {
      zeroCount,
      stockedCount,
      negativeCount,
      nonZeroCount: stockedCount + negativeCount,
      totalPositiveQty: Number(totalPositiveQty.toFixed(3)),
      totalCost: roundMoneyValue(totalCost, digits),
    };
  }, [products]);

  if (!open || selectedCount <= 0) return null;

  const isActivating = mode === 'activate';
  const hasNonZeroStock = !isActivating && stats.nonZeroCount > 0;
  const previewNames = products.slice(0, 4).map((p) => p.name);
  const remainingCount = Math.max(0, selectedCount - previewNames.length);

  const handleExecute = async () => {
    if (isActivating || !hasNonZeroStock) {
      await onConfirm({ zeroStock: false, skipStocked: false });
      return;
    }

    if (stockAction === 'skip') {
      await onConfirm({ zeroStock: false, skipStocked: true });
      return;
    }

    if (stockAction === 'zero') {
      if (!canAdjustInventory) return;
      const needsHighValueGate = stats.totalPositiveQty >= 1000 || stats.totalCost >= 5000 || stats.nonZeroCount >= 5;
      if (needsHighValueGate) {
        const confirmed = await systemConfirm({
          title: 'تأكيد تصفير أرصدة أصناف متعددة',
          badge: 'تسوية محاسبية جماعية نهائية',
          message: `أنت على وشك تصفير وشطب أرصدة ${stats.nonZeroCount} صنف (بإجمالي ${stats.totalPositiveQty} قطعة${stats.totalCost > 0 ? ` وتكلفة دفترية ${formatCurrency(stats.totalCost)}` : ''}) وإثباتها كعجز/تسوية جرد في الدفاتر المحاسبية. هل تؤكد تنفيذ هذه التسوية نهائياً؟`,
          impactItems: [
            `سيتم إصدار أذون تسوية مخزنية رسمية لعدد ${stats.nonZeroCount} صنف`,
            stats.totalCost > 0
              ? `سيتم تخفيض حساب المخزون الدفتري بنحو ${formatCurrency(stats.totalCost)}`
              : 'سيتم تصفير الأرصدة المخزنية للأصناف المحددة إلى 0',
            `سيتم أرشفة جميع الـ ${selectedCount} صنف وحجبها فوراً من الكاشير ونقاط البيع`,
          ],
          confirmText: `نعم، صفّر الأرصدة وأرشف (${selectedCount})`,
          cancelText: 'تراجع',
          variant: 'warning',
          confirmVariant: 'danger',
        });
        if (!confirmed) return;
      }
      await onConfirm({ zeroStock: true, skipStocked: false });
      return;
    }

    await onConfirm({ zeroStock: false, skipStocked: false });
  };

  return (
    <DialogShell
      open={open}
      onClose={isBusy ? () => {} : onCancel}
      width="min(620px, 95vw)"
      zIndex={10000}
    >
      <div
        dir="rtl"
        style={{
          background: '#ffffff',
          borderRadius: '14px',
          padding: '20px 20px 16px',
          boxSizing: 'border-box',
          boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 8px 10px -6px rgba(0, 0, 0, 0.1)',
        }}
      >
        {/* Header Icon + Title */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
          <div
            style={{
              width: '44px',
              height: '44px',
              borderRadius: '12px',
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              backgroundColor: isActivating ? '#ecfdf5' : '#fffbeb',
              border: `1px solid ${isActivating ? '#a7f3d0' : '#fde68a'}`,
            }}
          >
            {isActivating ? (
              <CheckCircleIcon size={24} color="#059669" />
            ) : (
              <AlertTriangleIcon size={24} color="#d97706" strokeWidth={2.2} />
            )}
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <h3 style={{ margin: 0, fontSize: '1.08rem', fontWeight: 800, color: '#0f172a' }}>
              {isActivating
                ? `تأكيد تنشيط ${selectedCount} صنف دفعة واحدة`
                : `تأكيد أرشفة وتعطيل ${selectedCount} صنف دفعة واحدة`}
            </h3>
            <div style={{ fontSize: '0.78rem', color: '#64748b', marginTop: '2px' }}>
              {isActivating
                ? 'سيتم إعادة الأصناف المحددة إلى دليل الأصناف النشطة ونقاط البيع (مع التحقق من عدم تعارض الأسماء والباركود).'
                : 'الأرشفة تحجب الأصناف فوراً من البيع والشراء مع الحفاظ الكامل على الفواتير والتقارير التاريخية.'}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '0.83rem' }}>
          {/* Selection Summary Box */}
          <div
            style={{
              background: isActivating ? '#f0fdf4' : '#f8fafc',
              border: `1px solid ${isActivating ? '#bbf7d0' : '#e2e8f0'}`,
              borderRadius: '10px',
              padding: '10px 12px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', fontSize: '0.78rem', color: '#334155' }}>
              <span>
                إجمالي المحدد: <strong style={{ color: '#0f172a' }}>{selectedCount} صنف</strong>
              </span>
              {!isActivating && (
                <>
                  <span>
                    رصيدها صفر: <strong style={{ color: '#059669' }}>{stats.zeroCount}</strong>
                  </span>
                  {stats.stockedCount > 0 && (
                    <span>
                      بها رصيد موجب:{' '}
                      <strong style={{ color: '#b45309' }}>
                        {stats.stockedCount} ({stats.totalPositiveQty} قطعة
                        {stats.totalCost > 0 ? ` · ${formatCurrency(stats.totalCost)}` : ''})
                      </strong>
                    </span>
                  )}
                  {stats.negativeCount > 0 && (
                    <span>
                      رصيد سالب: <strong style={{ color: '#dc2626' }}>{stats.negativeCount}</strong>
                    </span>
                  )}
                </>
              )}
            </div>

            {previewNames.length > 0 && (
              <div style={{ fontSize: '0.75rem', color: '#64748b', lineHeight: 1.45 }}>
                {previewNames.join('، ')}
                {remainingCount > 0 ? ` ... و ${remainingCount} أصناف أخرى` : ''}
              </div>
            )}
          </div>

          {/* Stock Handling Strategy (only when archiving and some selected items have stock != 0) */}
          {hasNonZeroStock ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ fontSize: '0.8rem', fontWeight: 800, color: '#334155' }}>
                يوجد {stats.nonZeroCount} صنف ضمن التحديد له رصيد غير صفري — اختر آلية التنفيذ:
              </div>

              {/* Option 1: Keep Stock (Safest Default for Bulk) */}
              <div
                onClick={() => setStockAction('keep')}
                style={{
                  border: `2px solid ${stockAction === 'keep' ? '#170e5e' : '#e2e8f0'}`,
                  background: stockAction === 'keep' ? '#f8fafc' : '#ffffff',
                  borderRadius: '10px',
                  padding: '9px 12px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                }}
              >
                <input
                  type="radio"
                  name="bulkArchiveStockOption"
                  checked={stockAction === 'keep'}
                  onChange={() => setStockAction('keep')}
                  style={{ cursor: 'pointer', marginTop: '3px' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 800, color: '#0f172a', fontSize: '0.84rem' }}>
                      أرشفة الجميع مع إبقاء الأرصدة الدفترية
                    </span>
                    <span
                      style={{
                        background: '#e0f2fe',
                        color: '#0369a1',
                        border: '1px solid #bae6fd',
                        borderRadius: '6px',
                        padding: '1px 6px',
                        fontSize: '0.68rem',
                        fontWeight: 700,
                      }}
                    >
                      الأكثر أماناً للجماعي
                    </span>
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '2px', lineHeight: 1.4 }}>
                    حظر البيع والشراء لجميع الأصناف المحددة دون إصدار أي قيود شطب مخزني أو تعديل في الأرصدة الدفترية.
                  </div>
                </div>
              </div>

              {/* Option 2: Skip Stocked, Archive Zero-Stock Only */}
              <div
                onClick={() => {
                  if (stats.zeroCount > 0) setStockAction('skip');
                }}
                style={{
                  border: `2px solid ${stockAction === 'skip' ? '#059669' : '#e2e8f0'}`,
                  background: stockAction === 'skip' ? '#f0fdf4' : stats.zeroCount === 0 ? '#f8fafc' : '#ffffff',
                  opacity: stats.zeroCount === 0 ? 0.6 : 1,
                  borderRadius: '10px',
                  padding: '9px 12px',
                  cursor: stats.zeroCount > 0 ? 'pointer' : 'not-allowed',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                }}
              >
                <input
                  type="radio"
                  name="bulkArchiveStockOption"
                  checked={stockAction === 'skip'}
                  disabled={stats.zeroCount === 0}
                  onChange={() => setStockAction('skip')}
                  style={{ cursor: stats.zeroCount > 0 ? 'pointer' : 'not-allowed', marginTop: '3px' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ fontWeight: 800, color: '#0f172a', fontSize: '0.84rem' }}>
                    أرشفة الأصناف الصفرية فقط ({stats.zeroCount}) وتخطي ذات الرصيد ({stats.nonZeroCount})
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '2px', lineHeight: 1.4 }}>
                    {stats.zeroCount > 0
                      ? 'مثالي لتنظيف الكتالوج بأمان مع إبقاء الأصناف التي ما زال لها رصيد نشطة لحين جردها.'
                      : 'لا توجد أصناف برصيد صفري ضمن التحديد الحالي.'}
                  </div>
                </div>
              </div>

              {/* Option 3: Zero Stock & Archive */}
              <div
                onClick={() => {
                  if (canAdjustInventory) setStockAction('zero');
                }}
                style={{
                  border: `2px solid ${stockAction === 'zero' ? '#b45309' : '#e2e8f0'}`,
                  background: stockAction === 'zero' ? '#fffbeb' : !canAdjustInventory ? '#f8fafc' : '#ffffff',
                  opacity: canAdjustInventory ? 1 : 0.6,
                  borderRadius: '10px',
                  padding: '9px 12px',
                  cursor: canAdjustInventory ? 'pointer' : 'not-allowed',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                }}
              >
                <input
                  type="radio"
                  name="bulkArchiveStockOption"
                  checked={stockAction === 'zero'}
                  disabled={!canAdjustInventory}
                  onChange={() => setStockAction('zero')}
                  style={{ cursor: canAdjustInventory ? 'pointer' : 'not-allowed', marginTop: '3px' }}
                />
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 800, color: '#0f172a', fontSize: '0.84rem' }}>
                      أرشفة الجميع مع تصفير الأرصدة آلياً (قيد تسوية جرد)
                    </span>
                    {!canAdjustInventory && (
                      <span
                        style={{
                          background: '#fee2e2',
                          color: '#b91c1c',
                          borderRadius: '6px',
                          padding: '1px 6px',
                          fontSize: '0.68rem',
                          fontWeight: 700,
                        }}
                      >
                        يتطلب صلاحية تسوية المخزون
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: '0.75rem', color: '#64748b', marginTop: '2px', lineHeight: 1.4 }}>
                    شطب الأرصدة المتبقية ({stats.totalPositiveQty} قطعة
                    {stats.totalCost > 0 ? ` بقيمة ${formatCurrency(stats.totalCost)}` : ''}) بقيود تسوية مخزنية رسمية وتصفيرها إلى 0.
                  </div>
                </div>
              </div>

              {stockAction === 'zero' ? (
                <div
                  style={{
                    background: '#fef3c7',
                    border: '1px solid #fde68a',
                    borderRadius: '8px',
                    padding: '8px 12px',
                    color: '#92400e',
                    fontSize: '0.75rem',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                  }}
                >
                  <FileTextIcon size={15} color="#b45309" />
                  <span>
                    تنبيه رقابي: تصفير الأرصدة يولّد قيود تسوية مخزنية ومحاسبية رسمية لكل صنف له رصيد ولا يمكن التراجع عنها يدوياً.
                  </span>
                </div>
              ) : (
                <div
                  style={{
                    background: '#f0fdf4',
                    border: '1px solid #bbf7d0',
                    borderRadius: '8px',
                    padding: '8px 12px',
                    color: '#166534',
                    fontSize: '0.75rem',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                  }}
                >
                  <ShieldAlertIcon size={15} color="#059669" />
                  <span>أي صنف عليه كميات محجوزة في طلبيات معلقة سيتم تخطيه تلقائياً وعرض تقرير مفصل بالنتيجة.</span>
                </div>
              )}
            </div>
          ) : (
            <ul style={{ margin: 0, paddingInlineStart: '18px', color: '#475569', fontSize: '0.79rem', lineHeight: 1.65 }}>
              {isActivating ? (
                <>
                  <li>ستعود الأصناف المحددة فوراً لدليل الأصناف النشطة ونقاط البيع (POS).</li>
                  <li>في حال تعارض اسم أو باركود صنف مع صنف نشط آخر، سيتم تخطيه وإظهار السبب بوضوح.</li>
                </>
              ) : (
                <>
                  <li>جميع الأصناف المحددة رصيدها المخزني صفري (0)، وسيتم إخفاؤها فوراً من نقاط البيع والطلبات الجديدة.</li>
                  <li>تظل كافة الفواتير والتقارير وحركات كارت الصنف التاريخية محفوظة بنسبة 100%.</li>
                  <li>يمكنك استعادة أي صنف أو تنشيطها جماعياً في أي وقت من تبويب <strong>«المؤرشفة»</strong>.</li>
                </>
              )}
            </ul>
          )}
        </div>

        {/* Footer */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: '10px',
            marginTop: '16px',
            paddingTop: '12px',
            borderTop: '1px solid #f1f5f9',
          }}
        >
          <Button variant="secondary" type="button" onClick={onCancel} disabled={isBusy}>
            تراجع
          </Button>
          <Button
            variant="primary"
            type="button"
            onClick={() => void handleExecute()}
            disabled={isBusy || (hasNonZeroStock && stockAction === 'zero' && !canAdjustInventory)}
            style={{
              fontWeight: 700,
              background: isActivating ? '#059669' : stockAction === 'zero' && hasNonZeroStock ? '#d97706' : '#170e5e',
              borderColor: isActivating ? '#059669' : stockAction === 'zero' && hasNonZeroStock ? '#b45309' : '#170e5e',
              color: '#ffffff',
            }}
          >
            {isBusy
              ? 'جارٍ التنفيذ...'
              : isActivating
                ? `تأكيد تنشيط المحدد (${selectedCount})`
                : hasNonZeroStock && stockAction === 'skip'
                  ? `أرشفة الصفرية فقط (${stats.zeroCount})`
                  : hasNonZeroStock && stockAction === 'zero'
                    ? `تصفير الأرصدة وأرشفة (${selectedCount})`
                    : `تأكيد أرشفة المحدد (${selectedCount})`}
          </Button>
        </div>
      </div>
    </DialogShell>
  );
}
