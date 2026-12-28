import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { formatQty, type VehicleStockActionChoice, type VehicleStockSummary } from './vehicle-stock-types';

interface VehicleStockStickyFooterProps {
  summary: VehicleStockSummary;
  hasDeferredCount: boolean;
  submitting: boolean;
  onExecuteChoice: (choice: VehicleStockActionChoice) => void;
}

export function VehicleStockStickyFooter({
  summary,
  hasDeferredCount,
  submitting,
  onExecuteChoice,
}: VehicleStockStickyFooterProps) {
  if (summary.totalItems === 0) return null;

  return (
    <div
      style={{
        position: 'sticky',
        bottom: '8px',
        zIndex: 20,
        background: '#ffffff',
        border: '1px solid #cbd5e1',
        borderRadius: '12px',
        padding: '12px 16px',
        boxShadow: '0 -4px 16px rgba(15, 23, 42, 0.08)',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '12px',
      }}
    >
      {/* Live Summary Metrics */}
      <div
        className="van-hub-num"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '14px',
          fontSize: '12.5px',
          color: '#334155',
        }}
      >
        <div>
          <span style={{ color: '#64748b' }}>الأصناف: </span>
          <strong style={{ color: '#0f172a' }}>{summary.totalItems}</strong>
          {hasDeferredCount && (
            <span style={{ color: summary.uncountedItems > 0 ? '#b45309' : '#15803d', fontSize: '11.5px', fontWeight: 700 }}>
              {' '}
              (معدود {summary.countedItems}/{summary.totalItems})
            </span>
          )}
        </div>

        <div>
          <span style={{ color: '#64748b' }}>الفروق: </span>
          <strong style={{ color: summary.diffItems > 0 ? '#dc2626' : '#15803d' }}>
            {summary.diffItems === 0 ? 'مطابق' : `${summary.diffItems} صنف`}
          </strong>
        </div>

        <div>
          <span style={{ color: '#64748b' }}>الراجع: </span>
          <strong style={{ color: summary.totalReturnQty > 0 ? '#b45309' : '#475569' }}>
            {formatQty(summary.totalReturnQty)} قطعة
          </strong>
          {summary.totalReturnValue > 0 && (
            <span style={{ fontSize: '11.5px', color: '#64748b' }}>
              {' '}
              ({summary.totalReturnValue.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}{' '}
              <CurrencySymbol />)
            </span>
          )}
        </div>

        <div>
          <span style={{ color: '#64748b' }}>المتبقي: </span>
          <strong style={{ color: '#170e5e' }}>{formatQty(summary.totalRemainingQty)} قطعة</strong>
        </div>
      </div>

      {/* Three Decision Action Buttons */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
        <button
          type="button"
          disabled={submitting}
          onClick={() => onExecuteChoice('keep')}
          style={{
            height: '36px',
            padding: '0 13px',
            borderRadius: '8px',
            border: '1px solid #cbd5e1',
            background: '#f8fafc',
            color: '#1e293b',
            fontSize: '12.5px',
            fontWeight: 700,
            cursor: submitting ? 'not-allowed' : 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          إبقاء الكل في العربية
        </button>

        <button
          type="button"
          disabled={submitting}
          onClick={() => onExecuteChoice('return_part')}
          style={{
            height: '36px',
            padding: '0 14px',
            borderRadius: '8px',
            border: '1px solid #170e5e',
            background: '#eef2ff',
            color: '#170e5e',
            fontSize: '12.5px',
            fontWeight: 700,
            cursor: submitting ? 'not-allowed' : 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          إرجاع محدد للمخزن
        </button>

        <button
          type="button"
          disabled={submitting}
          onClick={() => onExecuteChoice('return_all')}
          style={{
            height: '36px',
            padding: '0 14px',
            borderRadius: '8px',
            border: '1px solid #170e5e',
            background: '#170e5e',
            color: '#ffffff',
            fontSize: '12.5px',
            fontWeight: 700,
            cursor: submitting ? 'not-allowed' : 'pointer',
            whiteSpace: 'nowrap',
          }}
        >
          إرجاع الكل للمخزن
        </button>
      </div>
    </div>
  );
}
