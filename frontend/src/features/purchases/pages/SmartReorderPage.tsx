import { useTranslation } from 'react-i18next';
import { useState, useMemo } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { PageHeader } from '@/shared/components/page-header';
import { Button } from '@/shared/ui/button';
import {
  purchasesApi,
  ReorderItemSuggestion,
  SupplierReorderGroup,
  GenerateDraftOrdersPayload,
} from '@/features/purchases/api/purchases.api';
import { CheckCircleIcon, InfoIcon, TruckIcon, ShoppingCartIcon } from '@/shared/components/icons/AppIcons';
import { SmartReorderStats } from '../components/smart-reorder/SmartReorderStats';
import { SmartReorderFilters } from '../components/smart-reorder/SmartReorderFilters';
import { SmartReorderSupplierGroupCard } from '../components/smart-reorder/SmartReorderSupplierGroupCard';
import { SmartReorderConfirmModal } from '../components/smart-reorder/SmartReorderConfirmModal';
import { SmartReorderSuccessModal } from '../components/smart-reorder/SmartReorderSuccessModal';
import { SmartReorderTransfersTab } from '../components/smart-reorder/SmartReorderTransfersTab';
import { PurchasesNavTabs } from '../components/PurchasesNavTabs';

export function SmartReorderPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  // Active tab: Internal warehouse pickup plans vs External supplier purchase orders
  const [activeTab, setActiveTab] = useState<'transfers' | 'purchases'>('transfers');

  // Filters state (aligned with unified engine defaults: 14d velocity, 4d shop cover)
  const [daysAnalysis, setDaysAnalysis] = useState<number>(14);
  const [targetCoverageDays, setTargetCoverageDays] = useState<number>(30);
  const [stockTargetCoverDays, setStockTargetCoverDays] = useState<number>(4);
  const [defaultLeadTimeDays, setDefaultLeadTimeDays] = useState<number>(3);
  const [urgencyFilter, setUrgencyFilter] = useState<'all' | 'needs_reorder' | 'out_of_stock' | 'critical' | 'warning'>('needs_reorder');
  const [search, setSearch] = useState<string>('');
  const [includeUntrackedZeroStock, setIncludeUntrackedZeroStock] = useState<boolean>(false);

  // Overridden quantities & selection states (purchases tab)
  const [customQuantities, setCustomQuantities] = useState<Record<number, number>>({});
  const [selectedProductIds, setSelectedProductIds] = useState<Record<number, boolean>>({});

  // Modals state
  const [showConfirmModal, setShowConfirmModal] = useState<boolean>(false);
  const [targetSupplierForOrder, setTargetSupplierForOrder] = useState<SupplierReorderGroup | null>(null);
  const [batchNote, setBatchNote] = useState<string>('مسودة أمر شراء - مقترح إعادة الطلب الذكي');
  const [createdOrdersResult, setCreatedOrdersResult] = useState<{
    orders: Array<{
      id: number;
      docNo?: string;
      orderNumber?: string;
      supplierId: number;
      supplierName?: string;
      total: number;
      itemsCount: number;
    }>;
    skippedAlreadyInDraftCount: number;
  } | null>(null);

  // Fetch unified suggestions (internal trips + external supplier POs)
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: [
      'purchases',
      'reorder-suggestions',
      daysAnalysis,
      targetCoverageDays,
      stockTargetCoverDays,
      defaultLeadTimeDays,
      urgencyFilter,
      search,
      includeUntrackedZeroStock,
    ],
    queryFn: () =>
      purchasesApi.getReorderSuggestions({
        daysAnalysis,
        targetCoverageDays,
        stockTargetCoverDays,
        defaultLeadTimeDays,
        urgencyFilter,
        search,
        includeUntrackedZeroStock,
      }),
  });

  const summary = data?.summary;
  const supplierGroups = data?.supplierGroups || [];
  const warehouseTrips = data?.warehouseTrips || [];
  const reserveWarehousesCount = data?.reserveWarehouses?.length ?? 0;
  const isUntrackedInventoryMode = Boolean(data?.untrackedInventoryMode ?? summary?.untrackedInventoryMode);
  const excludedUntrackedZeroCount = summary?.excludedUntrackedZeroCount ?? 0;

  const handleToggleIncludeUntracked = (nextValue: boolean) => {
    setIncludeUntrackedZeroStock(nextValue);
    if (nextValue && activeTab === 'transfers' && warehouseTrips.length === 0) {
      setActiveTab('purchases');
    }
  };

  const getEffectiveQty = (item: ReorderItemSuggestion): number => {
    if (customQuantities[item.productId] !== undefined) {
      return customQuantities[item.productId];
    }
    return item.suggestedQty;
  };

  // Never silently auto-select items that have no supplier assigned
  const isItemSelected = (item: ReorderItemSuggestion): boolean => {
    if (!item.supplierId) return false;
    if (selectedProductIds[item.productId] !== undefined) {
      return selectedProductIds[item.productId];
    }
    return item.needsReorder;
  };

  const handleToggleItem = (productId: number, currentSelected: boolean) => {
    setSelectedProductIds((prev) => ({
      ...prev,
      [productId]: !currentSelected,
    }));
  };

  const handleToggleSupplier = (group: SupplierReorderGroup, currentAllSelected: boolean) => {
    if (!group.supplierId) return;
    const nextState = !currentAllSelected;
    setSelectedProductIds((prev) => {
      const updated = { ...prev };
      group.items.forEach((item) => {
        updated[item.productId] = nextState;
      });
      return updated;
    });
  };

  const handleQuantityChange = (productId: number, val: string) => {
    const parsed = parseInt(val, 10);
    setCustomQuantities((prev) => ({
      ...prev,
      [productId]: isNaN(parsed) || parsed < 0 ? 0 : parsed,
    }));
  };

  // Generate draft POs mutation (writes to `purchase_orders` table with Draft Quench)
  const generateMutation = useMutation({
    mutationFn: (payload: GenerateDraftOrdersPayload) => purchasesApi.generateDraftOrders(payload),
    onSuccess: (result) => {
      setCreatedOrdersResult({
        orders: result.orders || result.createdOrders || [],
        skippedAlreadyInDraftCount: result.skippedAlreadyInDraftCount ?? 0,
      });
      setShowConfirmModal(false);
      queryClient.invalidateQueries({ queryKey: ['purchases'] });
    },
  });

  const selectedOrdersPayload = useMemo<GenerateDraftOrdersPayload>(() => {
    const groupsToProcess = targetSupplierForOrder ? [targetSupplierForOrder] : supplierGroups;
    const orders: GenerateDraftOrdersPayload['orders'] = [];

    groupsToProcess.forEach((group) => {
      if (!group.supplierId) return;
      const selectedItems = group.items.filter((item) => isItemSelected(item));
      if (selectedItems.length === 0) return;

      orders.push({
        supplierId: group.supplierId,
        note: batchNote,
        notes: batchNote,
        items: selectedItems.map((item) => ({
          productId: item.productId,
          qty: getEffectiveQty(item),
          quantity: getEffectiveQty(item),
          name: item.name,
          productName: item.name,
          cost: item.costPrice,
          costPrice: item.costPrice,
        })),
      });
    });

    return { orders, notes: batchNote };
  }, [supplierGroups, targetSupplierForOrder, selectedProductIds, customQuantities, batchNote]);

  const totalSelectedItemsCount = useMemo(
    () => selectedOrdersPayload.orders.reduce((acc, ord) => acc + ord.items.length, 0),
    [selectedOrdersPayload],
  );

  const totalSelectedCost = useMemo(
    () =>
      selectedOrdersPayload.orders.reduce((acc, ord) => {
        const ordSum = ord.items.reduce(
          (sum, item) => sum + (item.qty || item.quantity || 0) * (item.cost || item.costPrice || 0),
          0,
        );
        return acc + ordSum;
      }, 0),
    [selectedOrdersPayload],
  );

  const handleOpenSupplierConfirm = (group: SupplierReorderGroup) => {
    setTargetSupplierForOrder(group);
    setShowConfirmModal(true);
  };

  const handleOpenAllConfirm = () => {
    setTargetSupplierForOrder(null);
    setShowConfirmModal(true);
  };

  const handleExecuteGenerate = () => {
    if (selectedOrdersPayload.orders.length === 0) return;
    generateMutation.mutate(selectedOrdersPayload);
  };

  const tabButtonStyle = (isActive: boolean) => ({
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    padding: '9px 18px',
    borderRadius: '10px',
    border: `1px solid ${isActive ? '#170e5e' : '#e2e8f0'}`,
    background: isActive ? '#170e5e' : '#f8fafc',
    color: isActive ? '#ffffff' : '#334155',
    fontSize: '13px',
    fontWeight: 600,
    cursor: 'pointer',
    boxSizing: 'border-box' as const,
  });

  return (
    <div className="page-stack page-shell purchases-workspace smart-reorder-workspace" dir="rtl">
      <main className="document-prototype-column" style={{ paddingBottom: '32px' }}>
        <PageHeader
          title={t('purchases.smart_reorder_page.s0', 'مركز الإمداد وإعادة الطلب الذكي')}
          description={t(
            'purchases.smart_reorder_page.s1',
            'توجيه السحب الداخلي من المخازن للمحل (كشوف التحميل + Smart Co-Load) وتوليد مسودات أوامر الشراء للموردين بنفس معادلات رادار المالك.',
          )}
          badge={
            <span className="nav-pill">
              {summary?.outOfStockCount ? `${summary.outOfStockCount} صنف نافد` : `${summary?.totalMonitoredProducts || 0} صنف مراقب`}
            </span>
          }
          actions={
            <div className="actions compact-actions">
              {activeTab === 'purchases' ? (
                <Button
                  variant="primary"
                  onClick={handleOpenAllConfirm}
                  disabled={isLoading || totalSelectedItemsCount === 0 || generateMutation.isPending}
                >
                  {t('purchases.smart_reorder_page.s2', 'توليد أوامر شراء لجميع المحددين (')}{totalSelectedItemsCount})
                </Button>
              ) : null}
              <Button variant="secondary" onClick={() => void refetch()} disabled={isLoading}>
                {t('purchases.smart_reorder_page.s3', 'تحديث التحليل')}
              </Button>
              <Link to="/purchases/orders">
                <Button variant="secondary">سجل أوامر الشراء (PO)</Button>
              </Link>
            </div>
          }
        />

        <PurchasesNavTabs currentTab="reorder" />

        {isUntrackedInventoryMode ? (
          <section
            role="status"
            aria-label="وضع الجرد غير المفعل أو البيع بالسالب"
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: '12px',
              background: '#eff6ff',
              border: '1px solid #bfdbfe',
              borderRadius: '12px',
              padding: '14px 18px',
              marginTop: '14px',
              color: '#1e3a8a',
            }}
          >
            <div style={{ marginTop: '2px', flexShrink: 0 }}>
              <InfoIcon size={18} color="#1d4ed8" />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <strong style={{ fontSize: '13.5px', fontWeight: 700, color: '#1e3a8a' }}>
                المنشأة تعمل حالياً بدون أرصدة مخزنية مسجلة (وضع البيع بالسالب / غير المجرود)
              </strong>
              <p style={{ margin: 0, fontSize: '12.5px', lineHeight: 1.6, color: '#334155' }}>
                لا توجد أصناف برصيد تشغيلي موجب أو قواعد إعادة طلب أو حدود دنيا نشطة، لذلك تم استبعاد الأصناف الصفرية
                تلقائياً من النواقص وتنبيهات تليجرام. ستعمل التنبيهات والإمداد الذكي تلقائياً بمجرد إدخال أرصدة أول المدة أو
                فواتير المشتريات أو حدود الطلب، ويمكنك تفعيل خيار «إظهار الأصناف الصفرية/غير المجرودة» للمراجعة اليدوية.
              </p>
            </div>
          </section>
        ) : null}

        {/* Unified 2-Tab Bar (Zero Tab-Flicker Standard: uniform fontWeight 600, no transitions) */}
        <div
          role="tablist"
          aria-label="أقسام الإمداد وإعادة الطلب"
          style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '14px', marginBottom: '12px' }}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'transfers'}
            onClick={() => setActiveTab('transfers')}
            style={tabButtonStyle(activeTab === 'transfers')}
          >
            <TruckIcon size={15} />
            <span>التزويد الداخلي وكشوف التحميل (المخازن ← المحل)</span>
            <span
              style={{
                padding: '1px 7px',
                borderRadius: '999px',
                fontSize: '11.5px',
                background: activeTab === 'transfers' ? 'rgba(255,255,255,0.2)' : '#e2e8f0',
                color: activeTab === 'transfers' ? '#ffffff' : '#0f172a',
              }}
            >
              {warehouseTrips.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'purchases'}
            onClick={() => setActiveTab('purchases')}
            style={tabButtonStyle(activeTab === 'purchases')}
          >
            <ShoppingCartIcon size={15} />
            <span>طلبات الشراء من الموردين (نقص إجمالي)</span>
            <span
              style={{
                padding: '1px 7px',
                borderRadius: '999px',
                fontSize: '11.5px',
                background: activeTab === 'purchases' ? 'rgba(255,255,255,0.2)' : '#e2e8f0',
                color: activeTab === 'purchases' ? '#ffffff' : '#0f172a',
              }}
            >
              {summary?.needsReorderCount ?? 0}
            </span>
          </button>
        </div>

        <SmartReorderStats summary={summary} />

        <SmartReorderFilters
          daysAnalysis={daysAnalysis}
          setDaysAnalysis={setDaysAnalysis}
          targetCoverageDays={targetCoverageDays}
          setTargetCoverageDays={setTargetCoverageDays}
          stockTargetCoverDays={stockTargetCoverDays}
          setStockTargetCoverDays={setStockTargetCoverDays}
          defaultLeadTimeDays={defaultLeadTimeDays}
          setDefaultLeadTimeDays={setDefaultLeadTimeDays}
          urgencyFilter={urgencyFilter}
          setUrgencyFilter={setUrgencyFilter}
          search={search}
          setSearch={setSearch}
          activeTab={activeTab}
          includeUntrackedZeroStock={includeUntrackedZeroStock}
          setIncludeUntrackedZeroStock={handleToggleIncludeUntracked}
          excludedUntrackedZeroCount={excludedUntrackedZeroCount}
        />

        {isLoading ? (
          <div style={{ padding: '60px', textAlign: 'center', color: '#64748b' }}>
            <div style={{ fontSize: '16px', fontWeight: 600 }}>
              {t('purchases.smart_reorder_page.s5', 'جاري تحليل معدلات الاستهلاك وتوزيع المخازن...')}
            </div>
          </div>
        ) : isError ? (
          <div style={{ padding: '40px', background: '#fef2f2', border: '1px solid #fecaca', borderRadius: '12px', margin: '20px 0', color: '#dc2626' }}>
            <strong>{t('purchases.smart_reorder_page.s6', 'تعذر جلب مقترحات إعادة الطلب:')}</strong>{' '}
            {(error as any)?.message || t('purchases.smart_reorder_page.s7', 'خطأ غير معروف')}
          </div>
        ) : activeTab === 'transfers' ? (
          <SmartReorderTransfersTab
            trips={warehouseTrips}
            reserveWarehousesCount={reserveWarehousesCount}
            onTransferExecuted={() => void refetch()}
          />
        ) : supplierGroups.length === 0 ? (
          <div
            style={{
              padding: '60px 20px',
              textAlign: 'center',
              background: '#ffffff',
              border: '1px solid #e2e8f0',
              borderRadius: '16px',
              marginTop: '20px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '12px' }}>
              <CheckCircleIcon size={44} color="#16a34a" />
            </div>
            <h3 style={{ fontSize: '18px', fontWeight: 700, color: '#1e293b', marginBottom: '8px' }}>
              {isUntrackedInventoryMode && !includeUntrackedZeroStock
                ? 'لا توجد نواقص مسجلة في وضع البيع بالسالب'
                : t('purchases.smart_reorder_page.s8', 'المخزون في حالة ممتازة ومستقرة!')}
            </h3>
            <p style={{ color: '#64748b', fontSize: '14px', maxWidth: '500px', margin: '0 auto' }}>
              {isUntrackedInventoryMode && !includeUntrackedZeroStock
                ? 'تم إخفاء الأصناف الصفرية وغير المجرودة تلقائياً. يمكنك تفعيل خيار «إظهار الأصناف الصفرية/غير المجرودة» لمراجعتها يدوياً، أو إدخال أرصدة أول المدة وفواتير المشتريات لتفعيل التتبع الآلي.'
                : t(
                    'purchases.smart_reorder_page.s9',
                    'لا توجد أصناف توشك على النفاد وفق إعدادات التحليل الحالية. يمكنك تغيير فلتر مستوى الإلحاح إلى "جميع الأصناف" إذا أردت معاينة باقي المنتجات.',
                  )}
            </p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '24px', marginTop: '20px' }}>
            {supplierGroups.map((group) => (
              <SmartReorderSupplierGroupCard
                key={group.supplierId || 'unassigned'}
                group={group}
                isItemSelected={isItemSelected}
                getEffectiveQty={getEffectiveQty}
                handleToggleSupplier={handleToggleSupplier}
                handleToggleItem={handleToggleItem}
                handleQuantityChange={handleQuantityChange}
                handleOpenSupplierConfirm={handleOpenSupplierConfirm}
                isGeneratePending={generateMutation.isPending}
              />
            ))}
          </div>
        )}

        <SmartReorderConfirmModal
          open={showConfirmModal}
          onClose={() => setShowConfirmModal(false)}
          ordersCount={selectedOrdersPayload.orders.length}
          totalItemsCount={totalSelectedItemsCount}
          totalCost={totalSelectedCost}
          batchNote={batchNote}
          setBatchNote={setBatchNote}
          isPending={generateMutation.isPending}
          isError={generateMutation.isError}
          errorMessage={(generateMutation.error as any)?.message}
          onExecute={handleExecuteGenerate}
        />

        <SmartReorderSuccessModal
          orders={createdOrdersResult ? createdOrdersResult.orders : null}
          skippedAlreadyInDraftCount={createdOrdersResult?.skippedAlreadyInDraftCount ?? 0}
          onClose={() => setCreatedOrdersResult(null)}
        />
      </main>
    </div>
  );
}
