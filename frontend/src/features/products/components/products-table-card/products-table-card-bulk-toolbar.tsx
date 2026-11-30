import { Button } from '@/shared/ui/button';
import { ArchiveIcon, BarcodeIcon, CheckShieldIcon, FolderIcon, PrinterIcon } from '@/shared/components/icons/AppIcons';
import type { useTranslation } from 'react-i18next';
import type { ProductViewFilter } from '@/features/products/api/products.api';

export interface ProductsTableCardBulkToolbarProps {
  selectedIds: string[];
  viewFilter?: ProductViewFilter;
  t: ReturnType<typeof useTranslation>['t'];
  onBulkPrintBarcodes?: () => void;
  onBulkArchive?: () => void;
  onBulkAssign?: () => void;
  onBulkGenerateBarcodes?: () => void;
  isBulkGeneratingBarcodes?: boolean;
  __t: ReturnType<typeof useTranslation>['t'];
  onClearSelection: () => void;
  onBulkDelete: () => void;
  canDelete: boolean;
}

export function ProductsTableCardBulkToolbar({
  selectedIds,
  viewFilter = 'all',
  t,
  onBulkPrintBarcodes,
  onBulkArchive,
  onBulkAssign,
  onBulkGenerateBarcodes,
  isBulkGeneratingBarcodes = false,
  __t,
  onClearSelection,
  onBulkDelete,
  canDelete,
}: ProductsTableCardBulkToolbarProps) {
  const isArchivedView = viewFilter === 'archived';

  return (
    <>
    {selectedIds.length ? (
      <div className="bulk-toolbar">
        <div className="bulk-toolbar-meta">
          <strong>{t('products.selected_active', 'تحديد نشط:')} {selectedIds.length}</strong>
          <span className="muted small">
            {isArchivedView
              ? 'يمكنك إعادة تنشيط الأصناف المحددة أو تعديل قسمها أو حذف الصفرية منها دفعة واحدة.'
              : 'يمكنك أرشفة المحدد أو تغيير القسم/المورد أو توليد الباركود أو الطباعة أو الحذف دفعة واحدة.'}
          </span>
        </div>
        <div className="actions compact-actions" style={{ flexWrap: 'wrap' }}>
          {onBulkArchive && (
            <Button
              variant="secondary"
              onClick={onBulkArchive}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontWeight: 700,
                color: isArchivedView ? '#166534' : '#b45309',
                borderColor: isArchivedView ? '#bbf7d0' : '#fde68a',
                background: isArchivedView ? '#f0fdf4' : '#fffbeb',
              }}
              title={isArchivedView ? 'إعادة تنشيط الأصناف المحددة وإعادتها للعمل' : 'أرشفة وتعطيل الأصناف المحددة مع الحفاظ على سجلها التاريخي'}
            >
              {isArchivedView ? <CheckShieldIcon size={14} /> : <ArchiveIcon size={14} />}
              <span>{isArchivedView ? `تنشيط المحدد (${selectedIds.length})` : `أرشفة المحدد (${selectedIds.length})`}</span>
            </Button>
          )}
          {onBulkAssign && (
            <Button
              variant="secondary"
              onClick={onBulkAssign}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}
              title="نقل الأصناف المحددة إلى قسم آخر أو تعيين مورد لها دفعة واحدة"
            >
              <FolderIcon size={14} />
              <span>القسم / المورد</span>
            </Button>
          )}
          {onBulkGenerateBarcodes && !isArchivedView && (
            <Button
              variant="secondary"
              onClick={onBulkGenerateBarcodes}
              disabled={isBulkGeneratingBarcodes}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}
              title="توليد باركود تلقائي فريد للأصناف المحددة التي لا تحتوي على باركود"
            >
              <BarcodeIcon size={14} />
              <span>{isBulkGeneratingBarcodes ? 'جارٍ التوليد...' : 'توليد باركود'}</span>
            </Button>
          )}
          {onBulkPrintBarcodes && (
            <Button
              variant="secondary"
              onClick={onBulkPrintBarcodes}
              style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}
              title={__t('products.products_table_card.s8', "طباعة ملصقات الباركود واستيكرات الرفوف التموينية للأصناف المحددة")}
            >
              <PrinterIcon size={14} />
              <span>{t('products.print_barcodes_shelf', 'طباعة الباركود والرف')} ({selectedIds.length})</span>
            </Button>
          )}
          <Button variant="secondary" onClick={onClearSelection}>{t('products.clear_selection', 'مسح التحديد')}</Button>
          <Button variant="danger" onClick={onBulkDelete} disabled={!canDelete}>{t('products.delete_selected', 'حذف المحدد')}</Button>
        </div>
      </div>
    ) : null}
    </>
  );
}
