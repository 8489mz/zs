import { CheckCircleIcon, PlusCircleIcon, SearchIcon } from '@/shared/components/icons/AppIcons';
import type { VehicleStockFilter, VehicleStockMode } from './vehicle-stock-types';

interface VehicleStockToolbarProps {
  mode: VehicleStockMode;
  onModeChange: (mode: VehicleStockMode) => void;
  search: string;
  onSearchChange: (value: string) => void;
  filter: VehicleStockFilter;
  onFilterChange: (filter: VehicleStockFilter) => void;
  hasDeferredCount: boolean;
  hasItems: boolean;
  diffCount: number;
  returnCount: number;
  onMatchAllToBook: () => void;
  onLoadMore: () => void;
}

export function VehicleStockToolbar({
  mode,
  onModeChange,
  search,
  onSearchChange,
  filter,
  onFilterChange,
  hasDeferredCount,
  hasItems,
  diffCount,
  returnCount,
  onMatchAllToBook,
  onLoadMore,
}: VehicleStockToolbarProps) {
  const modeOptions: Array<{ key: VehicleStockMode; label: string }> = [
    { key: 'browse', label: 'تصفح' },
    { key: 'count', label: 'جرد' },
    { key: 'return', label: 'إرجاع للمخزن' },
  ];

  const filterOptions: Array<{ key: VehicleStockFilter; label: string; badge?: number }> = [
    { key: 'all', label: 'الكل' },
    { key: 'diff', label: 'به فرق', badge: diffCount > 0 ? diffCount : undefined },
    { key: 'return', label: 'محدد للإرجاع', badge: returnCount > 0 ? returnCount : undefined },
  ];

  return (
    <div
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '10px 14px',
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '12px',
      }}
    >
      {/* Search + Row Filter */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flex: '1 1 320px', flexWrap: 'wrap', minWidth: 0 }}>
        <div style={{ position: 'relative', flex: '1 1 200px', minWidth: '170px', maxWidth: '300px' }}>
          <SearchIcon
            size={15}
            style={{
              position: 'absolute',
              right: '10px',
              top: '50%',
              transform: 'translateY(-50%)',
              color: '#94a3b8',
              pointerEvents: 'none',
            }}
          />
          <input
            type="text"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="بحث سريع بالصنف أو الباركود..."
            aria-label="بحث سريع بالصنف أو الباركود"
            style={{
              width: '100%',
              height: '34px',
              padding: '0 32px 0 10px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '12.5px',
              color: '#0f172a',
              boxSizing: 'border-box',
            }}
          />
        </div>

        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            background: '#f1f5f9',
            padding: '3px',
            borderRadius: '8px',
          }}
        >
          {filterOptions.map((opt) => {
            const active = filter === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => onFilterChange(opt.key)}
                style={{
                  height: '28px',
                  padding: '0 10px',
                  borderRadius: '6px',
                  border: active ? '1px solid #cbd5e1' : '1px solid transparent',
                  background: active ? '#ffffff' : 'transparent',
                  color: active ? '#0f172a' : '#475569',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  whiteSpace: 'nowrap',
                  transition: 'none',
                }}
              >
                <span>{opt.label}</span>
                {opt.badge !== undefined && (
                  <span
                    className="van-hub-num"
                    style={{
                      fontSize: '11px',
                      fontWeight: 700,
                      padding: '0 5px',
                      borderRadius: '999px',
                      background: opt.key === 'diff' ? '#fee2e2' : '#dbeafe',
                      color: opt.key === 'diff' ? '#b91c1c' : '#1d4ed8',
                    }}
                  >
                    {opt.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Mode Switcher + Quick Actions */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <div
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            padding: '3px',
            borderRadius: '9px',
          }}
        >
          {modeOptions.map((opt) => {
            const active = mode === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => onModeChange(opt.key)}
                style={{
                  height: '30px',
                  padding: '0 12px',
                  borderRadius: '7px',
                  border: active ? '1px solid #170e5e' : '1px solid transparent',
                  background: active ? '#170e5e' : 'transparent',
                  color: active ? '#ffffff' : '#334155',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'none',
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {mode === 'count' && hasItems && (
          <button
            type="button"
            onClick={onMatchAllToBook}
            style={{
              height: '34px',
              padding: '0 11px',
              borderRadius: '8px',
              border: '1px solid #86efac',
              background: '#f0fdf4',
              color: '#166534',
              fontSize: '12px',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              whiteSpace: 'nowrap',
            }}
          >
            <CheckCircleIcon size={14} />
            مطابقة الكل للدفتري
          </button>
        )}

        <button
          type="button"
          disabled={hasDeferredCount}
          title={hasDeferredCount ? 'يتعذر التحميل قبل إنهاء الجرد الصباحي المعلق' : 'إنشاء إذن تحميل إضافي لهذه السيارة'}
          onClick={onLoadMore}
          style={{
            height: '34px',
            padding: '0 12px',
            borderRadius: '8px',
            border: hasDeferredCount ? '1px solid #cbd5e1' : '1px solid #170e5e',
            background: hasDeferredCount ? '#f1f5f9' : '#170e5e',
            color: hasDeferredCount ? '#94a3b8' : '#ffffff',
            fontSize: '12.5px',
            fontWeight: 700,
            cursor: hasDeferredCount ? 'not-allowed' : 'pointer',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            whiteSpace: 'nowrap',
          }}
        >
          <PlusCircleIcon size={14} />
          تحميل إضافي على العربية
        </button>
      </div>
    </div>
  );
}
