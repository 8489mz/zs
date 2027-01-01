import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { TruckIcon } from '@/shared/components/icons/AppIcons';
import type { VanVehicleStockRecord } from '../../../api/van-sales.api';

interface VehicleSelectorCardsProps {
  vehicles: VanVehicleStockRecord[];
  selectedRepId: number | null;
  onSelect: (repId: number) => void;
}

function getVehicleStatusBadge(v: VanVehicleStockRecord): {
  label: string;
  bg: string;
  color: string;
  border: string;
} {
  if (v.pendingDeferredCount) {
    if (v.pendingDeferredCount.isOverdue) {
      const ageDays = Math.max(1, Number(v.pendingDeferredCount.deferredAgeDays || 2));
      return {
        label: `جرد معلق · متأخر ${ageDays} يوم`,
        bg: '#fee2e2',
        color: '#b91c1c',
        border: '#fca5a5',
      };
    }
    return {
      label: 'جرد معلق',
      bg: '#fef3c7',
      color: '#b45309',
      border: '#fcd34d',
    };
  }
  if (v.items.length === 0) {
    return {
      label: 'فارغة',
      bg: '#f1f5f9',
      color: '#64748b',
      border: '#cbd5e1',
    };
  }
  return {
    label: 'عهدة مفتوحة',
    bg: '#eef2ff',
    color: '#170e5e',
    border: '#c7d2fe',
  };
}

export function VehicleSelectorCards({
  vehicles,
  selectedRepId,
  onSelect,
}: VehicleSelectorCardsProps) {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))',
        gap: '10px',
      }}
    >
      {vehicles.map((v) => {
        const isActive = selectedRepId === v.repId;
        const badge = getVehicleStatusBadge(v);
        return (
          <button
            key={v.repId}
            type="button"
            onClick={() => onSelect(v.repId)}
            style={{
              textAlign: 'right',
              padding: '11px 14px',
              borderRadius: '11px',
              border: isActive ? '2px solid #170e5e' : '1px solid #e2e8f0',
              background: isActive ? '#f5f7ff' : '#ffffff',
              cursor: 'pointer',
              fontWeight: 600,
              boxSizing: 'border-box',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              boxShadow: isActive ? '0 2px 6px rgba(23, 14, 94, 0.08)' : '0 1px 2px rgba(0,0,0,0.02)',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '13.5px',
                  fontWeight: 800,
                  color: '#0f172a',
                  minWidth: 0,
                }}
              >
                <TruckIcon size={15} color={isActive ? '#170e5e' : '#64748b'} />
                <span>
                  {v.repName}
                  {v.repActive === false ? ' (مندوب موقوف)' : ''}
                  {v.vehiclePlate ? ` — عربية ${v.vehiclePlate}` : ''}
                </span>
              </span>
              <span
                style={{
                  flexShrink: 0,
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: badge.bg,
                  color: badge.color,
                  border: `1px solid ${badge.border}`,
                  whiteSpace: 'nowrap',
                }}
              >
                {badge.label}
              </span>
            </div>

            <div
              className="van-hub-num"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                fontSize: '12px',
                color: '#475569',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                <span>
                  <strong style={{ color: '#0f172a' }}>{v.items.length}</strong> صنف ·{' '}
                  <strong style={{ color: '#0f172a' }}>{v.totalQty}</strong> قطعة
                </span>
                {v.openTrip && (
                  <span
                    style={{
                      fontSize: '11px',
                      fontWeight: 700,
                      color: '#0369a1',
                      background: '#e0f2fe',
                      border: '1px solid #bae6fd',
                      borderRadius: '999px',
                      padding: '1px 7px',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    رحلة مفتوحة #{v.openTrip.tripId}
                  </span>
                )}
              </span>
              <span style={{ fontWeight: 800, color: '#170e5e' }}>
                {v.totalRetailValue.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}{' '}
                <CurrencySymbol />
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
