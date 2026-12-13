import { useTranslation } from 'react-i18next';
import { CustomSelect } from '@/shared/ui/custom-select';

interface SmartReorderFiltersProps {
  daysAnalysis: number;
  setDaysAnalysis: (v: number) => void;
  targetCoverageDays: number;
  setTargetCoverageDays: (v: number) => void;
  stockTargetCoverDays?: number;
  setStockTargetCoverDays?: (v: number) => void;
  defaultLeadTimeDays: number;
  setDefaultLeadTimeDays: (v: number) => void;
  urgencyFilter: 'all' | 'needs_reorder' | 'out_of_stock' | 'critical' | 'warning';
  setUrgencyFilter: (v: 'all' | 'needs_reorder' | 'out_of_stock' | 'critical' | 'warning') => void;
  search: string;
  setSearch: (v: string) => void;
  activeTab?: 'transfers' | 'purchases';
  includeUntrackedZeroStock?: boolean;
  setIncludeUntrackedZeroStock?: (v: boolean) => void;
  excludedUntrackedZeroCount?: number;
}

const DAYS_ANALYSIS_OPTIONS = [
  { value: 7, label: 'آخر 7 أيام (سريع)' },
  { value: 14, label: 'آخر 14 يوماً (موصى به)' },
  { value: 30, label: 'آخر 30 يوماً' },
  { value: 60, label: 'آخر 60 يوماً' },
  { value: 90, label: 'آخر 90 يوماً' },
];

const STOCK_COVER_OPTIONS = [
  { value: 2, label: 'يومان' },
  { value: 3, label: '3 أيام' },
  { value: 4, label: '4 أيام (موصى به)' },
  { value: 7, label: '7 أيام (أسبوع)' },
  { value: 14, label: '14 يوماً' },
];

const TARGET_COVERAGE_OPTIONS = [
  { value: 14, label: '14 يوماً' },
  { value: 30, label: '30 يوماً (شهر كامل)' },
  { value: 45, label: '45 يوماً' },
  { value: 60, label: '60 يوماً' },
];

const LEAD_TIME_OPTIONS = [
  { value: 2, label: '2 أيام' },
  { value: 3, label: '3 أيام (افتراضي)' },
  { value: 5, label: '5 أيام' },
  { value: 7, label: '7 أيام' },
  { value: 14, label: '14 يوماً' },
];

const URGENCY_OPTIONS = [
  { value: 'needs_reorder', label: 'يحتاج إعادة طلب فقط' },
  { value: 'out_of_stock', label: 'نافد المخزون فقط' },
  { value: 'critical', label: 'حرج ووشيك النفاد' },
  { value: 'warning', label: 'تحذيري فقط' },
  { value: 'all', label: 'جميع الأصناف' },
];

export function SmartReorderFilters({
  daysAnalysis,
  setDaysAnalysis,
  targetCoverageDays,
  setTargetCoverageDays,
  stockTargetCoverDays = 4,
  setStockTargetCoverDays,
  defaultLeadTimeDays,
  setDefaultLeadTimeDays,
  urgencyFilter,
  setUrgencyFilter,
  search,
  setSearch,
  activeTab = 'purchases',
  includeUntrackedZeroStock = false,
  setIncludeUntrackedZeroStock,
  excludedUntrackedZeroCount = 0,
}: SmartReorderFiltersProps) {
  const { t } = useTranslation();
  return (
    <section
      className="workspace-panel"
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '14px',
        padding: '20px',
        marginTop: '16px',
        boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '20px', alignItems: 'flex-end', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'flex-end' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '160px' }}>
            <label style={{ fontSize: '12px', fontWeight: 600, color: '#475569' }}>
              {t('purchases.smart_reorder.smart_reorder_filters.s0', 'فترة تحليل المبيعات:')}
            </label>
            <CustomSelect
              value={daysAnalysis}
              onChange={(val) => setDaysAnalysis(Number(val))}
              options={DAYS_ANALYSIS_OPTIONS}
              searchable={false}
            />
          </div>

          {activeTab === 'transfers' && setStockTargetCoverDays ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '160px' }}>
              <label style={{ fontSize: '12px', fontWeight: 600, color: '#475569' }}>تغطية المحل المستهدفة:</label>
              <CustomSelect
                value={stockTargetCoverDays}
                onChange={(val) => setStockTargetCoverDays(Number(val))}
                options={STOCK_COVER_OPTIONS}
                searchable={false}
              />
            </div>
          ) : (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '160px' }}>
                <label style={{ fontSize: '12px', fontWeight: 600, color: '#475569' }}>
                  {t('purchases.smart_reorder.smart_reorder_filters.s1', 'أيام التغطية المستهدفة:')}
                </label>
                <CustomSelect
                  value={targetCoverageDays}
                  onChange={(val) => setTargetCoverageDays(Number(val))}
                  options={TARGET_COVERAGE_OPTIONS}
                  searchable={false}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '150px' }}>
                <label style={{ fontSize: '12px', fontWeight: 600, color: '#475569' }}>
                  {t('purchases.smart_reorder.smart_reorder_filters.s2', 'فترة التوريد الافتراضية:')}
                </label>
                <CustomSelect
                  value={defaultLeadTimeDays}
                  onChange={(val) => setDefaultLeadTimeDays(Number(val))}
                  options={LEAD_TIME_OPTIONS}
                  searchable={false}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '180px' }}>
                <label style={{ fontSize: '12px', fontWeight: 600, color: '#475569' }}>
                  {t('purchases.smart_reorder.smart_reorder_filters.s3', 'مستوى الإلحاح:')}
                </label>
                <CustomSelect
                  value={urgencyFilter}
                  onChange={(val) => setUrgencyFilter(val as any)}
                  options={URGENCY_OPTIONS}
                  searchable={false}
                />
              </div>
            </>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '260px' }}>
          <label style={{ fontSize: '12px', fontWeight: 600, color: '#475569' }}>
            {t('purchases.smart_reorder.smart_reorder_filters.s4', 'بحث سريع بالصنف أو الباركود:')}
          </label>
          <input
            type="text"
            placeholder={t('purchases.smart_reorder.smart_reorder_filters.s5', 'ابحث بالاسم أو الباركود...')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{
              padding: '8px 14px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '13px',
              outline: 'none',
              backgroundColor: '#ffffff',
            }}
          />
        </div>
      </div>

      {setIncludeUntrackedZeroStock ? (
        <div
          style={{
            marginTop: '14px',
            paddingTop: '12px',
            borderTop: '1px solid #f1f5f9',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '10px',
          }}
        >
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '8px',
              fontSize: '13px',
              fontWeight: 600,
              color: '#334155',
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <input
              type="checkbox"
              checked={includeUntrackedZeroStock}
              onChange={(e) => setIncludeUntrackedZeroStock(e.target.checked)}
              style={{ width: '16px', height: '16px', accentColor: '#170e5e', cursor: 'pointer' }}
            />
            <span>إظهار الأصناف الصفرية/غير المجرودة</span>
            {excludedUntrackedZeroCount > 0 && !includeUntrackedZeroStock ? (
              <span
                style={{
                  fontSize: '11.5px',
                  fontWeight: 600,
                  color: '#475569',
                  background: '#f1f5f9',
                  border: '1px solid #e2e8f0',
                  borderRadius: '999px',
                  padding: '2px 8px',
                }}
              >
                {excludedUntrackedZeroCount} مستبعدة افتراضياً
              </span>
            ) : null}
          </label>
        </div>
      ) : null}
    </section>
  );
}
