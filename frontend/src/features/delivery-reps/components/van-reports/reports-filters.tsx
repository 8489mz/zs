import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CustomSelect } from '@/shared/ui/custom-select';
import { AlertTriangleIcon, ChevronDownIcon, ChevronUpIcon, FilterIcon } from '@/shared/components/icons/AppIcons';
import type { VanReportFiltersMeta, VanReportPreset, VanReportQuery } from '../../api/van-reports.api';
import { PRESET_OPTIONS, formatDayKey } from './reports-format';

export interface ReportsFiltersProps {
  meta: VanReportFiltersMeta | undefined;
  query: VanReportQuery;
  onChange: (next: VanReportQuery) => void;
  rangeFrom: string | undefined;
  rangeTo: string | undefined;
  unlinkedCount: number;
  posOnTripCount: number;
}

const chipStyle = (active: boolean): React.CSSProperties => ({
  height: '32px',
  padding: '0 12px',
  borderRadius: '8px',
  fontSize: '12px',
  fontWeight: 600,
  border: active ? '1px solid #170e5e' : '1px solid #e2e8f0',
  background: active ? '#170e5e' : '#f8fafc',
  color: active ? '#ffffff' : '#334155',
  cursor: 'pointer',
  whiteSpace: 'nowrap',
  boxSizing: 'border-box',
  transition: 'none',
});

const fieldLabel: React.CSSProperties = {
  fontSize: '0.72rem',
  fontWeight: 700,
  color: '#475569',
  marginBottom: '4px',
  display: 'block',
};

const dateInput: React.CSSProperties = {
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

export function ReportsFilters({ meta, query, onChange, rangeFrom, rangeTo, unlinkedCount, posOnTripCount }: ReportsFiltersProps) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const [showExtra, setShowExtra] = useState(false);
  const extraActive = Boolean(query.vehicleId || query.branchId);

  const namedOptions = (rows: Array<{ id: number; name: string }> | undefined, allLabel: string) => [
    { value: '', label: allLabel },
    ...(rows || []).map((row) => ({ value: String(row.id), label: row.name })),
  ];

  return (
    <div
      className="van-reports-no-print"
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '12px',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        boxSizing: 'border-box',
        minWidth: 0,
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
          {PRESET_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              style={chipStyle(query.preset === option.value)}
              onClick={() => onChange({ ...query, preset: option.value as VanReportPreset })}
            >
              {t(`delivery_reps.van_reports.preset_${option.value}`, option.label)}
            </button>
          ))}
        </div>
        {rangeFrom && rangeTo && (
          <span
            className="van-hub-num"
            style={{
              fontSize: '12px',
              color: '#475569',
              fontWeight: 600,
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              borderRadius: '8px',
              padding: '4px 10px',
              whiteSpace: 'nowrap',
            }}
          >
            {t('delivery_reps.van_reports.range_label', 'الفترة')}: {formatDayKey(rangeFrom, isEn)} — {formatDayKey(rangeTo, isEn)}
          </span>
        )}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', alignItems: 'flex-end' }}>
        {query.preset === 'custom' && (
          <>
            <div style={{ width: '165px', flex: '0 1 165px' }}>
              <label style={fieldLabel}>{t('delivery_reps.van_reports.from_date', 'من تاريخ')}</label>
              <input
                type="date"
                style={dateInput}
                value={query.fromDate || ''}
                onChange={(event) => onChange({ ...query, fromDate: event.target.value || undefined })}
              />
            </div>
            <div style={{ width: '165px', flex: '0 1 165px' }}>
              <label style={fieldLabel}>{t('delivery_reps.van_reports.to_date', 'إلى تاريخ')}</label>
              <input
                type="date"
                style={dateInput}
                value={query.toDate || ''}
                onChange={(event) => onChange({ ...query, toDate: event.target.value || undefined })}
              />
            </div>
          </>
        )}
        <div style={{ width: '220px', flex: '0 1 220px', minWidth: '170px' }}>
          <label style={fieldLabel}>{t('delivery_reps.van_reports.rep', 'المندوب')}</label>
          <CustomSelect
            style={selectStyle}
            value={query.repId ? String(query.repId) : ''}
            onChange={(value) => onChange({ ...query, repId: value ? Number(value) : undefined })}
            options={namedOptions(meta?.reps, t('delivery_reps.van_reports.all_reps', 'كل المناديب'))}
          />
        </div>
        {meta?.showWarehouseFilter && (
          <div style={{ width: '210px', flex: '0 1 210px', minWidth: '170px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.warehouse', 'المخزن')}</label>
            <CustomSelect
              style={selectStyle}
              value={query.warehouseId ? String(query.warehouseId) : ''}
              onChange={(value) => onChange({ ...query, warehouseId: value ? Number(value) : undefined })}
              options={namedOptions(meta.warehouses, t('delivery_reps.van_reports.all_warehouses', 'كل المخازن'))}
            />
          </div>
        )}
        <button
          type="button"
          style={{
            ...chipStyle(showExtra || extraActive),
            height: '40px',
            minHeight: '40px',
            padding: '0 14px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            justifyContent: 'center',
            flexShrink: 0,
          }}
          onClick={() => setShowExtra((open) => !open)}
        >
          <FilterIcon size={14} />
          {t('delivery_reps.van_reports.extra_filters', 'فلاتر إضافية')}
          {extraActive && <span style={{ background: '#f59e0b', color: '#ffffff', borderRadius: '10px', padding: '0 6px', fontSize: '10.5px' }}>!</span>}
          {showExtra ? <ChevronUpIcon size={14} /> : <ChevronDownIcon size={14} />}
        </button>
      </div>

      {showExtra && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', paddingTop: '6px', borderTop: '1px solid #f1f5f9' }}>
          <div style={{ width: '210px', flex: '0 1 210px', minWidth: '170px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.vehicle', 'السيارة')}</label>
            <CustomSelect
              style={selectStyle}
              value={query.vehicleId ? String(query.vehicleId) : ''}
              onChange={(value) => onChange({ ...query, vehicleId: value ? Number(value) : undefined })}
              options={namedOptions(meta?.vehicles, t('delivery_reps.van_reports.all_vehicles', 'كل السيارات'))}
            />
          </div>
          <div style={{ width: '210px', flex: '0 1 210px', minWidth: '170px' }}>
            <label style={fieldLabel}>{t('delivery_reps.van_reports.branch', 'الفرع')}</label>
            <CustomSelect
              style={selectStyle}
              value={query.branchId ? String(query.branchId) : ''}
              onChange={(value) => onChange({ ...query, branchId: value ? Number(value) : undefined })}
              options={namedOptions(meta?.branches, t('delivery_reps.van_reports.all_branches', 'كل الفروع'))}
            />
          </div>
        </div>
      )}

      {(unlinkedCount > 0 || posOnTripCount > 0) && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {unlinkedCount > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#fef3c7', color: '#92400e', border: '1px solid #fde68a', borderRadius: '8px', padding: '4px 10px', fontSize: '12px', fontWeight: 700 }}>
              <AlertTriangleIcon size={14} />
              {t('delivery_reps.van_reports.unlinked_badge', 'مستندات غير مرتبطة برحلة')}: {unlinkedCount}
            </span>
          )}
          {posOnTripCount > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', background: '#e0e7ff', color: '#3730a3', border: '1px solid #c7d2fe', borderRadius: '8px', padding: '4px 10px', fontSize: '12px', fontWeight: 700 }}>
              <AlertTriangleIcon size={14} />
              {t('delivery_reps.van_reports.pos_on_trip_badge', 'فواتير نقطة بيع أثناء رحلة مفتوحة')}: {posOnTripCount}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
