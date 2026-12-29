import { DecimalTextInput } from '@/shared/ui/decimal-input';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { formatQty, type VehicleStockMode, type VehicleStockRowView } from './vehicle-stock-types';

interface VehicleStockTableProps {
  mode: VehicleStockMode;
  rows: VehicleStockRowView[];
  totalRowsCount: number;
  hasDeferredCount: boolean;
  onCountedChange: (productId: number, value: string) => void;
  onReturnQtyChange: (productId: number, value: string) => void;
  onFillRowReturnAll: (productId: number, maxQty: number) => void;
}

const inputStyle: React.CSSProperties = {
  width: '86px',
  height: '32px',
  borderRadius: '7px',
  border: '1px solid #cbd5e1',
  padding: '0 8px',
  fontSize: '13px',
  fontWeight: 700,
  textAlign: 'center',
  boxSizing: 'border-box',
  background: '#ffffff',
};

function renderDiffBadge(diff: number | null) {
  if (diff === null) {
    return <span style={{ color: '#94a3b8', fontSize: '11.5px', fontWeight: 600 }}>لم يُعدّ</span>;
  }
  if (Math.abs(diff) < 1e-9) {
    return (
      <span
        style={{
          display: 'inline-block',
          padding: '2px 8px',
          borderRadius: '999px',
          fontSize: '11.5px',
          fontWeight: 700,
          background: '#dcfce7',
          color: '#15803d',
          border: '1px solid #bbf7d0',
          whiteSpace: 'nowrap',
        }}
      >
        مطابق (0)
      </span>
    );
  }
  if (diff < 0) {
    return (
      <span
        className="van-hub-num"
        style={{
          display: 'inline-block',
          padding: '2px 8px',
          borderRadius: '999px',
          fontSize: '11.5px',
          fontWeight: 700,
          background: '#fee2e2',
          color: '#b91c1c',
          border: '1px solid #fecaca',
          whiteSpace: 'nowrap',
        }}
      >
        عجز ({formatQty(diff)})
      </span>
    );
  }
  return (
    <span
      className="van-hub-num"
      style={{
        display: 'inline-block',
        padding: '2px 8px',
        borderRadius: '999px',
        fontSize: '11.5px',
        fontWeight: 700,
        background: '#ffedd5',
        color: '#c2410c',
        border: '1px solid #fed7aa',
        whiteSpace: 'nowrap',
      }}
    >
      زيادة (+{formatQty(diff)})
    </span>
  );
}

export function VehicleStockTable({
  mode,
  rows,
  totalRowsCount,
  hasDeferredCount,
  onCountedChange,
  onReturnQtyChange,
  onFillRowReturnAll,
}: VehicleStockTableProps) {
  if (totalRowsCount === 0) {
    return (
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '12px',
          padding: '44px 20px',
          textAlign: 'center',
          color: '#64748b',
          fontSize: '13px',
          fontWeight: 600,
        }}
      >
        السيارة فارغة حالياً — لا توجد بضاعة مسجلة عليها.
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div
        style={{
          background: '#ffffff',
          border: '1px solid #e2e8f0',
          borderRadius: '12px',
          padding: '40px 20px',
          textAlign: 'center',
          color: '#64748b',
          fontSize: '13px',
          fontWeight: 600,
        }}
      >
        لا توجد أصناف مطابقة للبحث أو الفلتر المحدد.
      </div>
    );
  }

  // Responsive card grid: 3 compact cards/row in browse mode and 2 operational cards/row
  // in count/return modes so product name, quantity, value, and controls sit directly next
  // to each other with zero horizontal eye-travel across wide monitors.
  const gridTemplateColumns =
    mode === 'browse'
      ? 'repeat(auto-fill, minmax(320px, 1fr))'
      : 'repeat(auto-fill, minmax(460px, 1fr))';

  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns,
        gap: '10px',
        minWidth: 0,
      }}
    >
      {rows.map((row) => {
        const maxReturnQty = row.countedNum !== null ? row.countedNum : row.bookQty;
        const borderColor = row.isOverReturn
          ? '#fca5a5'
          : row.hasReturn
            ? '#a5b4fc'
            : row.hasDiff
              ? '#fdba74'
              : '#e2e8f0';
        const cardBg = row.isOverReturn ? '#fef2f2' : row.hasReturn ? '#f8faff' : '#ffffff';

        return (
          <div
            key={row.productId}
            style={{
              background: cardBg,
              border: `1px solid ${borderColor}`,
              borderRadius: '11px',
              padding: '11px 13px',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
              boxShadow: '0 1px 2px rgba(15, 23, 42, 0.03)',
              minWidth: 0,
              boxSizing: 'border-box',
            }}
          >
            {/* Header: Product Name + Qty Pill right beside it */}
            <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px' }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: '13.5px', fontWeight: 800, color: '#0f172a', lineHeight: 1.35 }}>
                  {row.productName}
                </div>
                <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px', display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <span>الوحدة: {row.unitName}</span>
                  {row.barcode ? <span className="van-hub-num">باركود: {row.barcode}</span> : null}
                </div>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '3px', flexShrink: 0 }}>
                <span
                  className="van-hub-num"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '3px 9px',
                    borderRadius: '999px',
                    background: '#eef2ff',
                    border: '1px solid #c7d2fe',
                    color: '#170e5e',
                    fontSize: '12px',
                    fontWeight: 800,
                    whiteSpace: 'nowrap',
                  }}
                >
                  {mode === 'return' && hasDeferredCount ? 'الفعلي: ' : ''}
                  {formatQty(mode === 'return' ? maxReturnQty : row.bookQty)} {row.unitName}
                </span>
                <span
                  className="van-hub-num"
                  style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap' }}
                >
                  {(mode === 'return' ? row.returnValue : row.bookValue).toLocaleString('en-US', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{' '}
                  <CurrencySymbol />
                </span>
              </div>
            </div>

            {/* Count Mode Controls Strip */}
            {mode === 'count' && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '8px',
                  paddingTop: '8px',
                  borderTop: '1px solid #f1f5f9',
                }}
              >
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#475569', whiteSpace: 'nowrap' }}>
                    المعدود الفعلي:
                  </span>
                  <DecimalTextInput
                    value={row.countedDraft}
                    onValueChange={(val) => onCountedChange(row.productId, val)}
                    placeholder="المعدود"
                    aria-label={`المعدود ${row.productName}`}
                    style={inputStyle}
                    errorStyle={{ textAlign: 'center' }}
                  />
                </div>
                <div>{renderDiffBadge(row.diff)}</div>
              </div>
            )}

            {/* Return Mode Controls Strip */}
            {mode === 'return' && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: '8px',
                  paddingTop: '8px',
                  borderTop: '1px solid #f1f5f9',
                }}
              >
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '12px', fontWeight: 700, color: '#475569', whiteSpace: 'nowrap' }}>
                    كمية الإرجاع:
                  </span>
                  <DecimalTextInput
                    value={row.returnDraft}
                    onValueChange={(val) => onReturnQtyChange(row.productId, val)}
                    placeholder="0"
                    aria-label={`يرجع ${row.productName}`}
                    style={{
                      ...inputStyle,
                      width: '80px',
                      borderColor: row.isOverReturn ? '#dc2626' : row.hasReturn ? '#170e5e' : '#cbd5e1',
                    }}
                    errorStyle={{ textAlign: 'center' }}
                  />
                  <button
                    type="button"
                    onClick={() => onFillRowReturnAll(row.productId, maxReturnQty)}
                    style={{
                      height: '32px',
                      padding: '0 10px',
                      borderRadius: '7px',
                      border: '1px solid #cbd5e1',
                      background: '#f8fafc',
                      color: '#1e293b',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    الكل
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {row.isOverReturn ? (
                    <span style={{ fontSize: '11px', color: '#dc2626', fontWeight: 700 }}>
                      الحد الأقصى {formatQty(maxReturnQty)}
                    </span>
                  ) : (
                    <span
                      className="van-hub-num"
                      style={{
                        fontSize: '12px',
                        fontWeight: 700,
                        color: row.remainingQty === 0 ? '#64748b' : '#170e5e',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      المتبقي: <strong>{formatQty(row.remainingQty)}</strong>
                    </span>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
