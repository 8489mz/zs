import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import { Button } from '@/shared/ui/button';
import { CalendarIcon, RefreshCwIcon } from '@/shared/components/icons/AppIcons';

export interface RoutesKpiDateFiltersProps {
  dateFrom: string;
  setDateFrom: Dispatch<SetStateAction<string>>;
  dateTo: string;
  setDateTo: Dispatch<SetStateAction<string>>;
  isRefreshing: boolean;
  handleManualRefresh: () => Promise<void>;
}

const dateInputStyle: React.CSSProperties = {
  width: '148px',
  minWidth: '138px',
  height: '34px',
  padding: '0 10px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '12.5px',
  color: '#0f172a',
  background: '#ffffff',
  boxSizing: 'border-box',
  flexShrink: 0,
};

export function RoutesKpiDateFilters({
  dateFrom,
  setDateFrom,
  dateTo,
  setDateTo,
  isRefreshing,
  handleManualRefresh,
}: RoutesKpiDateFiltersProps) {
  const { t: __t } = useTranslation();
  return (
    <div
      style={{
        background: '#ffffff',
        borderRadius: '12px',
        padding: '10px 14px',
        border: '1px solid #e2e8f0',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '10px',
        boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', whiteSpace: 'nowrap' }}>
          <CalendarIcon size={14} color="#64748b" />
          <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
            {__t('delivery_reps.van_routes_kpi_admin_tab.s0', 'الفترة:')}
          </span>
        </div>
        <input
          type="date"
          aria-label="من تاريخ"
          value={dateFrom}
          onChange={(e) => setDateFrom(e.target.value)}
          style={dateInputStyle}
        />
        <span style={{ fontSize: '12px', color: '#64748b', fontWeight: 600, whiteSpace: 'nowrap' }}>
          {__t('delivery_reps.van_routes_kpi_admin_tab.s1', 'إلى')}
        </span>
        <input
          type="date"
          aria-label="إلى تاريخ"
          value={dateTo}
          onChange={(e) => setDateTo(e.target.value)}
          style={dateInputStyle}
        />
        {(dateFrom || dateTo) && (
          <Button
            variant="secondary"
            style={{ height: '34px', fontSize: '12px', padding: '0 10px', whiteSpace: 'nowrap' }}
            onClick={() => {
              setDateFrom('');
              setDateTo('');
            }}
          >
            {__t('delivery_reps.van_routes_kpi_admin_tab.s2', 'إلغاء الفلتر')}
          </Button>
        )}
      </div>

      <Button
        variant="secondary"
        disabled={isRefreshing}
        style={{
          height: '34px',
          padding: '0 12px',
          fontSize: '12.5px',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '6px',
          cursor: isRefreshing ? 'wait' : 'pointer',
          opacity: isRefreshing ? 0.75 : 1,
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
        onClick={handleManualRefresh}
        title={__t('delivery_reps.van_routes_kpi_admin_tab.s3', 'تحديث بيانات خطوط السير والرقابة من السيرفر')}
      >
        <RefreshCwIcon
          size={13}
          className={isRefreshing ? 'spin-animation' : undefined}
          style={isRefreshing ? { animation: 'spin 0.75s linear infinite' } : undefined}
        />
        {isRefreshing
          ? __t('delivery_reps.van_routes_kpi_admin_tab.s4', 'جارٍ التحديث...')
          : __t('delivery_reps.van_routes_kpi_admin_tab.s5', 'تحديث البيانات')}
      </Button>
    </div>
  );
}
