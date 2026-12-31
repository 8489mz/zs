import { useTranslation } from 'react-i18next';
import { CustomSelect } from '@/shared/ui/custom-select';
import type { VanReportFiltersMeta, VanReportTabKey } from '../../api/van-reports.api';
import {
  PAYMENT_CHANNEL_LABELS,
  PAYMENT_TYPE_LABELS,
  REFUND_METHOD_LABELS,
  RETURN_REASON_LABELS,
  RETURN_STATUS_LABELS,
  VISIT_RESULT_LABELS,
} from './reports-format';

export interface InnerFilters {
  route: string;
  search: string;
  paymentType: string;
  paymentChannel: string;
  status: string;
  refundMethod: string;
  result: string;
  reason: string;
}

const fieldLabel: React.CSSProperties = {
  fontSize: '0.72rem',
  fontWeight: 700,
  color: '#475569',
  marginBottom: '4px',
  display: 'block',
};

const searchInput: React.CSSProperties = {
  height: '40px',
  minHeight: '40px',
  padding: '0 10px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '12.5px',
  color: '#0f172a',
  background: '#ffffff',
  boxSizing: 'border-box',
  width: '100%',
};

const selectStyle: React.CSSProperties = { height: '40px' };

export interface TabInnerFiltersProps {
  meta: VanReportFiltersMeta | undefined;
  activeTab: VanReportTabKey;
  filters: InnerFilters;
  onChange: (patch: Partial<InnerFilters>) => void;
}

export function TabInnerFilters({ meta, activeTab, filters, onChange: setFilter }: TabInnerFiltersProps) {
  const { t } = useTranslation();
  const labelOptions = (map: Record<string, string>, allLabel: string) => [
    { value: '', label: allLabel },
    ...Object.entries(map).map(([value, label]) => ({ value, label })),
  ];
  const routeOptions = [
    { value: '', label: t('delivery_reps.van_reports.all_routes', 'كل خطوط السير') },
    ...(meta?.routes || []).map((route) => ({ value: route, label: route })),
  ];

  return (
    <div
      className="van-reports-no-print"
      style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end', marginBottom: '12px' }}
    >
      {(activeTab === 'sales' || activeTab === 'items' || activeTab === 'collections' || activeTab === 'returns') && (
        <div style={{ width: '220px', flex: '0 1 220px', minWidth: '170px' }}>
          <label style={fieldLabel}>{activeTab === 'items' ? t('delivery_reps.van_reports.search_item', 'بحث بالصنف') : t('delivery_reps.van_reports.search_customer', 'بحث بالعميل')}</label>
          <input
            style={searchInput}
            value={filters.search}
            onChange={(event) => setFilter({ search: event.target.value })}
            placeholder={activeTab === 'items' ? t('delivery_reps.van_reports.search_item_placeholder', 'اسم الصنف...') : t('delivery_reps.van_reports.search_customer_placeholder', 'اسم العميل...')}
          />
        </div>
      )}
      {activeTab === 'sales' && (
        <>
          <div style={{ width: '190px', flex: '0 1 190px', minWidth: '160px' }}>
            <label
              style={fieldLabel}
              title={t('delivery_reps.van_reports.route_current_hint', 'حسب خط السير الحالي للعميل')}
            >
              {t('delivery_reps.van_reports.col_route', 'خط السير')}
            </label>
            <CustomSelect style={selectStyle} value={filters.route} onChange={(value) => setFilter({ route: value })} options={routeOptions} />
          </div>
          <div style={{ width: '180px', flex: '0 1 180px', minWidth: '150px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_payment_type', 'نوع الدفع')}</label>
            <CustomSelect
              style={selectStyle}
              value={filters.paymentType}
              onChange={(value) => setFilter({ paymentType: value })}
              options={labelOptions(PAYMENT_TYPE_LABELS, t('delivery_reps.van_reports.all_payment_types', 'كل أنواع الدفع'))}
            />
          </div>
        </>
      )}
      {activeTab === 'collections' && (
        <div style={{ width: '190px', flex: '0 1 190px', minWidth: '160px' }}>
          <label style={fieldLabel}>{t('delivery_reps.van_reports.col_channel', 'قناة الدفع')}</label>
          <CustomSelect
            style={selectStyle}
            value={filters.paymentChannel}
            onChange={(value) => setFilter({ paymentChannel: value })}
            options={labelOptions(PAYMENT_CHANNEL_LABELS, t('delivery_reps.van_reports.all_channels', 'كل القنوات'))}
          />
        </div>
      )}
      {activeTab === 'returns' && (
        <>
          <div style={{ width: '175px', flex: '0 1 175px', minWidth: '150px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_status', 'الحالة')}</label>
            <CustomSelect
              style={selectStyle}
              value={filters.status}
              onChange={(value) => setFilter({ status: value })}
              options={labelOptions(RETURN_STATUS_LABELS, t('delivery_reps.van_reports.all_statuses', 'كل الحالات'))}
            />
          </div>
          <div style={{ width: '185px', flex: '0 1 185px', minWidth: '155px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_refund_method', 'طريقة الرد')}</label>
            <CustomSelect
              style={selectStyle}
              value={filters.refundMethod}
              onChange={(value) => setFilter({ refundMethod: value })}
              options={labelOptions(REFUND_METHOD_LABELS, t('delivery_reps.van_reports.all_refund_methods', 'كل طرق الرد'))}
            />
          </div>
          <div style={{ width: '185px', flex: '0 1 185px', minWidth: '155px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_reason', 'السبب')}</label>
            <CustomSelect
              style={selectStyle}
              value={filters.reason}
              onChange={(value) => setFilter({ reason: value })}
              options={labelOptions(RETURN_REASON_LABELS, t('delivery_reps.van_reports.all_reasons', 'كل الأسباب'))}
            />
          </div>
        </>
      )}
      {activeTab === 'visits' && (
        <>
          <div style={{ width: '190px', flex: '0 1 190px', minWidth: '160px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_route', 'خط السير')}</label>
            <CustomSelect style={selectStyle} value={filters.route} onChange={(value) => setFilter({ route: value })} options={routeOptions} />
          </div>
          <div style={{ width: '180px', flex: '0 1 180px', minWidth: '150px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_result', 'النتيجة')}</label>
            <CustomSelect
              style={selectStyle}
              value={filters.result}
              onChange={(value) => setFilter({ result: value })}
              options={labelOptions(VISIT_RESULT_LABELS, t('delivery_reps.van_reports.all_results', 'كل النتائج'))}
            />
          </div>
          <div style={{ width: '210px', flex: '0 1 210px', minWidth: '170px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.col_reason', 'السبب')}</label>
            <input
              style={searchInput}
              value={filters.reason}
              onChange={(event) => setFilter({ reason: event.target.value })}
              placeholder={t('delivery_reps.van_reports.reason_placeholder', 'سبب الزيارة السلبية...')}
            />
          </div>
        </>
      )}
    </div>
  );
}
