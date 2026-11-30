import { useEffect, useMemo, useState } from 'react';
import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/ui/custom-select';
import type { Product } from '@/types/domain';

export interface BulkProductAssignDialogProps {
  open: boolean;
  products: Product[];
  selectedCount: number;
  categoryNames: Record<string, string>;
  supplierNames: Record<string, string>;
  isBusy?: boolean;
  onConfirm: (payload: { categoryId?: number; supplierId?: number; clearSupplier?: boolean }) => void | Promise<void>;
  onCancel: () => void;
}

const KEEP_VALUE = '__keep__';
const CLEAR_SUPPLIER_VALUE = '__clear__';

export function BulkProductAssignDialog({
  open,
  products,
  selectedCount,
  categoryNames,
  supplierNames,
  isBusy = false,
  onConfirm,
  onCancel,
}: BulkProductAssignDialogProps) {
  const [selectedCategory, setSelectedCategory] = useState<string>(KEEP_VALUE);
  const [selectedSupplier, setSelectedSupplier] = useState<string>(KEEP_VALUE);

  useEffect(() => {
    if (open) {
      setSelectedCategory(KEEP_VALUE);
      setSelectedSupplier(KEEP_VALUE);
    }
  }, [open, selectedCount]);

  const categoryOptions = useMemo(
    () => [
      { value: KEEP_VALUE, label: '— إبقاء القسم الحالي دون تغيير —' },
      ...Object.entries(categoryNames).map(([id, name]) => ({ value: id, label: name })),
    ],
    [categoryNames],
  );

  const supplierOptions = useMemo(
    () => [
      { value: KEEP_VALUE, label: '— إبقاء المورد الحالي دون تغيير —' },
      { value: CLEAR_SUPPLIER_VALUE, label: 'إزالة المورد عن الأصناف المحددة' },
      ...Object.entries(supplierNames).map(([id, name]) => ({ value: id, label: name })),
    ],
    [supplierNames],
  );

  const hasChanges = selectedCategory !== KEEP_VALUE || selectedSupplier !== KEEP_VALUE;
  const previewNames = products.slice(0, 4).map((p) => p.name);
  const remainingCount = Math.max(0, selectedCount - previewNames.length);

  const handleSubmit = async () => {
    if (!hasChanges) return;
    await onConfirm({
      categoryId: selectedCategory !== KEEP_VALUE ? Number(selectedCategory) : undefined,
      supplierId:
        selectedSupplier !== KEEP_VALUE && selectedSupplier !== CLEAR_SUPPLIER_VALUE
          ? Number(selectedSupplier)
          : undefined,
      clearSupplier: selectedSupplier === CLEAR_SUPPLIER_VALUE ? true : undefined,
    });
  };

  return (
    <StandardDialog
      open={open}
      onClose={isBusy ? () => {} : onCancel}
      title="تغيير القسم والمورد جماعياً"
      subtitle={`تطبيق التعديل على ${selectedCount} صنف محدد دفعة واحدة`}
      width="min(560px, 95vw)"
      compact
      footerActions={
        <StandardDialogFooter
          cancelLabel="إلغاء"
          onCancel={onCancel}
          confirmLabel={`حفظ وتطبيق (${selectedCount})`}
          onConfirm={() => void handleSubmit()}
          isSubmitting={isBusy}
          loadingText="جارٍ التحديث..."
          submitDisabled={!hasChanges}
        />
      }
    >
      <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div
          style={{
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            borderRadius: '10px',
            padding: '10px 12px',
            fontSize: '0.8rem',
            color: '#475569',
            lineHeight: 1.5,
          }}
        >
          <div style={{ fontWeight: 700, color: '#0f172a', marginBottom: '2px' }}>
            الأصناف المستهدفة ({selectedCount} صنف):
          </div>
          {previewNames.length > 0 ? (
            <div style={{ fontSize: '0.76rem', color: '#64748b' }}>
              {previewNames.join('، ')}
              {remainingCount > 0 ? ` ... و ${remainingCount} أصناف أخرى` : ''}
            </div>
          ) : null}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <label style={{ fontSize: '0.82rem', fontWeight: 700, color: '#1e293b' }}>
            القسم الجديد (التصنيف)
          </label>
          <CustomSelect
            value={selectedCategory}
            onChange={setSelectedCategory}
            options={categoryOptions}
            placeholder="اختر القسم..."
          />
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <label style={{ fontSize: '0.82rem', fontWeight: 700, color: '#1e293b' }}>
            المورد الافتراضي
          </label>
          <CustomSelect
            value={selectedSupplier}
            onChange={setSelectedSupplier}
            options={supplierOptions}
            placeholder="اختر المورد..."
          />
        </div>

        <div style={{ fontSize: '0.75rem', color: '#64748b', lineHeight: 1.5 }}>
          يتم تحديث الحقول المختارة فقط دون المساس بالأسعار أو الأرصدة أو الباركودات الحالية، مع مزامنة فورية لكتالوج نقاط البيع.
        </div>
      </div>
    </StandardDialog>
  );
}
