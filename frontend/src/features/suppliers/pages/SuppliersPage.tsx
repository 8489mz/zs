import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/shared/ui/button';
import { PageHeader } from '@/shared/components/page-header';
import { ActionConfirmDialog } from '@/shared/components/action-confirm-dialog';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { StatsGrid } from '@/shared/components/stats-grid';
import { formatCurrency } from '@/lib/format';
import { openQuickPartyDialog } from '@/shared/lib/quick-party-dialog';
import { SupplierForm } from '@/features/suppliers/components/SupplierForm';
import { SupplierEditorCard, type SupplierEditorTab } from '@/features/suppliers/components/SupplierEditorCard';
import { SuppliersRegisterCard } from '@/features/suppliers/pages/suppliers-page/SuppliersRegisterCard';
import { useSuppliersPageController } from '@/features/suppliers/pages/suppliers-page/useSuppliersPageController';
import type { Supplier } from '@/types/domain';

export function SuppliersPage() {
  const { t: __t } = useTranslation();
  const { t } = useTranslation();
  const controller = useSuppliersPageController();
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [supplierModalTab, setSupplierModalTab] = useState<SupplierEditorTab>('details');

  function openSupplierModal(supplier: Supplier, tab: SupplierEditorTab = 'details') {
    setSupplierModalTab(tab);
    controller.setSelectedSupplier(supplier);
  }

  const stats = [
    { key: 'suppliers', label: t('suppliers.count', 'عدد الموردين'), value: controller.summary?.totalSuppliers || 0 },
    { key: 'balance', label: t('suppliers.total_balances', 'إجمالي الأرصدة'), value: formatCurrency(controller.totalBalance) },
    { key: 'notes', label: t('suppliers.with_notes', 'عليهم ملاحظات'), value: controller.withNotes },
    { key: 'matched', label: t('suppliers.matched', 'مطابقون للبحث'), value: controller.summary?.totalSuppliers || 0 },
  ] as const;

  return (
    <div className="page-stack page-shell suppliers-page">
      <main className="document-prototype-column" style={{ paddingBottom: '32px' }}>
        <PageHeader
          title={t('sidebar.suppliers', 'الموردون')}
          description={t('suppliers_page.description', 'إدارة سجل الموردين، جدولة المستحقات والدفعات، وكشوف الحسابات والأرصدة من شاشة واحدة.')}
          badge={<span className="nav-pill">{controller.summary?.totalSuppliers || 0} {t('suppliers_page.supplier_unit', 'مورد')}</span>}
          actions={
            <div className="actions compact-actions">
              <Button variant="primary" onClick={() => setIsCreateOpen(true)}>{t('suppliers.new_supplier', '+ مورد جديد')}</Button>
              <Button
                variant="secondary"
                onClick={() => openQuickPartyDialog({ tab: 'suppliers', supplierSubTab: 'schedule' })}
                title="فتح نافذة السداد والجدولة السريعة (Ctrl+Alt+D)"
              >
                {t('suppliers.quick_schedule_btn', 'الدفع والجدولة السريعة')}
              </Button>
              <Button variant="secondary" onClick={controller.resetSuppliersView}>{t('common.reset', 'إعادة ضبط')}</Button>
              <Button variant="secondary" onClick={controller.exportSuppliersCsv} disabled={!controller.summary?.totalSuppliers}>{t('common.export', 'تصدير')}</Button>
              <Button variant="secondary" onClick={() => void controller.copySuppliersSummary()} disabled={!controller.summary?.totalSuppliers}>{t('common.copy', 'نسخ')}</Button>
              <Button variant="secondary" onClick={controller.printSuppliersRegister} disabled={!controller.summary?.totalSuppliers || !controller.canPrint}>{t('common.print', 'طباعة')}</Button>
            </div>
          }
        />
        <StatsGrid items={stats} />

        <SuppliersRegisterCard
          {...controller}
          setSelectedSupplier={(supplier) => {
            setSupplierModalTab('details');
            controller.setSelectedSupplier(supplier);
          }}
          onOpenStatement={(supplier) => openSupplierModal(supplier, 'statement')}
          onOpenSupplier={openSupplierModal}
          onOpenCreate={() => setIsCreateOpen(true)}
        />

        {/* Modal for Creating Supplier */}
        <StandardDialog
          open={isCreateOpen}
          onClose={() => setIsCreateOpen(false)}
          compact
          title={t('suppliers_page.add_new_title', 'إضافة مورد جديد')}
          subtitle={t('suppliers_page.add_new_sub', 'تسجيل بيانات المورد وتفاصيل الحساب والرصيد الافتتاحي في النظام')}
          width="min(760px, 95vw)"
          minHeight="auto"
        >
          <SupplierForm onSuccess={() => setIsCreateOpen(false)} />
        </StandardDialog>

        {/* Modal for Editing & Scheduling Supplier */}
        <StandardDialog
          open={Boolean(controller.selectedSupplier)}
          onClose={() => controller.setSelectedSupplier(null)}
          compact
          title={controller.selectedSupplier ? `ملف المورد: ${controller.selectedSupplier.name}` : ''}
          subtitle={__t('suppliers.modal.edit_subtitle', "إدارة البيانات الأساسية، السداد وجدولة المستحقات، فواتير الخدمات، وكشف الحساب")}
          width="min(1120px, 96vw)"
          minHeight="min(620px, 88vh)"
        >
          <SupplierEditorCard
            key={`${controller.selectedSupplier?.id || 'none'}-${supplierModalTab}`}
            supplier={controller.selectedSupplier || undefined}
            initialTab={supplierModalTab}
            onSaved={() => controller.setSelectedSupplier(null)}
            canDelete={controller.canDelete}
            onRequestDelete={() => controller.selectedSupplier && controller.setSupplierToDelete(controller.selectedSupplier)}
          />
        </StandardDialog>

        <ActionConfirmDialog
          open={Boolean(controller.supplierToDelete)}
          title={__t('suppliers.suppliers_page.s2', "تأكيد حذف المورد")}
          description={controller.supplierToDelete ? `سيتم حذف المورد "${controller.supplierToDelete.name}". إذا كان مرتبطاً بأصناف نشطة فسيُرفض الحذف مع توضيح السبب.` : ''}
          confirmLabel={__t('suppliers.suppliers_page.s3', "نعم، حذف المورد")}
          isBusy={controller.deleteMutation.isPending}
          onCancel={() => controller.setSupplierToDelete(null)}
          onConfirm={async () => {
            if (!controller.supplierToDelete) return;
            await controller.deleteMutation.mutateAsync(controller.supplierToDelete.id);
            controller.setSelectedIds((current: string[]) => current.filter((id) => id !== String(controller.supplierToDelete?.id)));
            if (controller.selectedSupplier?.id === controller.supplierToDelete.id) {
              controller.setSelectedSupplier(null);
            }
          }}
        />

        <ActionConfirmDialog
          open={controller.bulkDeleteOpen}
          title={__t('suppliers.suppliers_page.s4', "تأكيد حذف الموردين المحددين")}
          description={controller.selectedSuppliers.length ? `سيتم حذف ${controller.selectedSuppliers.length} موردين. أي مورد مرتبط بأصناف أو حركات قائمة سيُستثنى مع عرض السبب.` : __t('suppliers.suppliers_page.s5', "لا يوجد موردون محددون.")}
          confirmLabel={__t('suppliers.suppliers_page.s6', "نعم، حذف المحدد")}
          isBusy={controller.bulkDeleteMutation.isPending}
          onCancel={() => controller.setBulkDeleteOpen(false)}
          onConfirm={async () => {
            if (!controller.selectedIds.length) return;
            await controller.bulkDeleteMutation.mutateAsync(controller.selectedIds);
          }}
        />
      </main>
    </div>
  );
}
