import { useTranslation } from 'react-i18next';
import { Button } from '@/shared/ui/button';
import { SearchToolbar } from '@/shared/components/search-toolbar';
import { QueryFeedback } from '@/shared/components/query-feedback';
import { PaginationControls } from '@/shared/components/pagination-controls';
import { formatCurrency } from '@/lib/format';
import { PurchasesTable } from '@/features/purchases/components/PurchasesTable';
import type { Purchase } from '@/types/domain';
import type { PurchasesListSummary } from '@/features/purchases/api/purchases.api';

interface Props {
  search: string;
  setSearch: (value: string) => void;
  activeFilterLabel: string;
  totalItems: number;
  rangeStart: number;
  rangeEnd: number;
  summary: PurchasesListSummary | null | undefined;
  selectedPurchase: Purchase | null;
  viewFilter: 'all' | 'cash' | 'credit' | 'cancelled';
  setViewFilter: (value: 'all' | 'cash' | 'credit' | 'cancelled') => void;
  resetPurchasesView: () => void;
  exportPurchasesCsv: () => Promise<void> | void;
  printPurchasesRegister: () => Promise<void> | void;
  purchasesQuery: { purchasesQuery: { isLoading: boolean; isError: boolean; error: unknown } };
  rows: Purchase[];
  selectedPurchaseId: string;
  setSelectedPurchaseId: (value: string) => void;
  canEditInvoices: boolean;
  canPrint: boolean;
  setPurchaseToEdit: (value: Purchase | null) => void;
  setPurchaseToAmend: (value: Purchase | null) => void;
  setPurchaseToCancel: (value: Purchase | null) => void;
  pagination: { page?: number; totalPages?: number; pageSize?: number } | null | undefined;
  page: number;
  pageSize: number;
  setPage: (value: number) => void;
  setPageSize: (value: number) => void;
}

export function PurchasesRegisterCard(props: Props) {
  const { t } = useTranslation();
  const queryState = props.purchasesQuery.purchasesQuery;
  const selectedLabel = props.selectedPurchase ? (props.selectedPurchase.docNo || props.selectedPurchase.id) : null;

  return (
    <section className="document-prototype-section workspace-panel purchases-register-card">
      <div className="section-header-compact-row">
        <h3 className="document-prototype-section-title">{t('purchases.purchases_workspace.purchases_register_card.s0', "سجل فواتير الشراء")}</h3>
        {selectedLabel ? (
          <div className="section-header-actions-group">
            <span className="nav-pill" style={{ fontSize: '11px', padding: '2px 8px' }}>{t('purchases.purchases_workspace.purchases_register_card.s1', "المحدد:")} {selectedLabel}</span>
          </div>
        ) : null}
      </div>
      <p className="muted small section-header-subtitle">
        {t('purchases.purchases_workspace.purchases_register_card.s2', "راجع الفواتير بسرعة، فلتر النتائج، وافتح التفاصيل من نفس المكان.")}
      </p>
      <SearchToolbar
        search={props.search}
        onSearchChange={props.setSearch}
        searchPlaceholder={t('purchases.purchases_workspace.purchases_register_card.s3', "ابحث بالرقم أو المورد أو الحالة")}
        title={t('purchases.purchases_workspace.purchases_register_card.s4', "البحث والتصفية")}
        description={t('purchases.purchases_workspace.purchases_register_card.s5', "ابدأ بالبحث، ثم اختر نوع الفواتير المطلوب عرضه.")}
        actions={<span className="nav-pill">{props.activeFilterLabel}</span>}
        meta={
          <div className="purchases-register-meta-grid">
            <span className="toolbar-meta-pill">{t('purchases.purchases_workspace.purchases_register_card.s6', "النتائج:")} {props.totalItems}</span>
            <span className="toolbar-meta-pill">{t('purchases.purchases_workspace.purchases_register_card.s7', "الإجمالي:")} {formatCurrency(props.summary?.totalAmount || 0)}</span>
            <span className="toolbar-meta-pill">{t('purchases.purchases_workspace.purchases_register_card.s8', "المعروض:")} {props.rangeStart}-{props.rangeEnd}</span>
          </div>
        }
        className="purchases-register-toolbar"
        onReset={props.resetPurchasesView}
        resetLabel={t('purchases.purchases_workspace.purchases_register_card.s9', "تفريغ")}
      >
        <div className="filter-chip-row toolbar-chip-row purchases-filter-row">
          <Button variant={props.viewFilter === 'all' ? 'primary' : 'secondary'} onClick={() => props.setViewFilter('all')}>{t('purchases.purchases_workspace.purchases_register_card.s10', "الكل")}</Button>
          <Button variant={props.viewFilter === 'cash' ? 'primary' : 'secondary'} onClick={() => props.setViewFilter('cash')}>{t('purchases.purchases_workspace.purchases_register_card.s11', "نقدي")}</Button>
          <Button variant={props.viewFilter === 'credit' ? 'primary' : 'secondary'} onClick={() => props.setViewFilter('credit')}>{t('purchases.purchases_workspace.purchases_register_card.s12', "آجل")}</Button>
          <Button variant={props.viewFilter === 'cancelled' ? 'primary' : 'secondary'} onClick={() => props.setViewFilter('cancelled')}>{t('purchases.purchases_workspace.purchases_register_card.s13', "ملغاة")}</Button>
        </div>
      </SearchToolbar>

      <QueryFeedback
        isLoading={queryState.isLoading}
        isError={queryState.isError}
        error={queryState.error}
        isEmpty={!props.rows.length && !queryState.isLoading}
        loadingText={t('purchases.purchases_workspace.purchases_register_card.s14', "جاري تحميل فواتير الشراء...")}
        emptyTitle={t('purchases.purchases_workspace.purchases_register_card.s15', "لا توجد فواتير شراء مطابقة")}
        emptyHint={t('purchases.purchases_workspace.purchases_register_card.s16', "أضف أول فاتورة من نموذج الإنشاء أو غيّر البحث الحالي.")}
      >
        <PurchasesTable
          rows={props.rows}
          selectedId={props.selectedPurchaseId}
          onSelect={(purchase) => props.setSelectedPurchaseId(purchase.id)}
          onEdit={props.canEditInvoices ? (purchase) => { props.setSelectedPurchaseId(purchase.id); props.setPurchaseToEdit(purchase); } : undefined}
          onAmend={props.canEditInvoices ? (purchase) => { props.setSelectedPurchaseId(purchase.id); props.setPurchaseToAmend(purchase); } : undefined}
          onCancel={props.canEditInvoices ? (purchase) => props.setPurchaseToCancel(purchase) : undefined}
          onPrint={props.canPrint ? undefined : undefined}
        />

        <PaginationControls
          page={props.pagination?.page || props.page}
          totalPages={props.pagination?.totalPages || 1}
          pageSize={props.pagination?.pageSize || props.pageSize}
          pageSizeOptions={[15, 25, 50, 100]}
          totalItems={props.totalItems}
          rangeStart={props.rangeStart}
          rangeEnd={props.rangeEnd}
          onPageChange={props.setPage}
          onPageSizeChange={(nextPageSize) => {
            props.setPageSize(nextPageSize);
            props.setPage(1);
          }}
          itemLabel={t('purchases.purchases_workspace.purchases_register_card.s17', "فاتورة")}
        />
      </QueryFeedback>
    </section>
  );
}
