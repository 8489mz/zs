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
  width: '92px',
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
        العربية فارغة حالياً — لا توجد بضاعة مسجلة على السيارة.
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

  return (
    <div
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '12px',
        overflowX: 'auto',
      }}
    >
      <table
        style={{
          width: '100%',
          minWidth: mode === 'browse' ? '520px' : '680px',
          borderCollapse: 'collapse',
          textAlign: 'right',
          fontSize: '12.5px',
        }}
      >
        <thead>
          <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
            <th style={{ padding: '10px 14px', fontWeight: 700 }}>الصنف والوحدة</th>
            <th style={{ padding: '10px 12px', fontWeight: 700, textAlign: 'center', width: '130px' }}>
              {mode === 'return' && hasDeferredCount ? 'الرصيد الفعلي' : 'الرصيد الدفتري'}
            </th>
            {mode === 'count' && (
              <>
                <th style={{ padding: '10px 12px', fontWeight: 700, textAlign: 'center', width: '140px' }}>
                  المعدود الفعلي
                </th>
                <th style={{ padding: '10px 12px', fontWeight: 700, textAlign: 'center', width: '130px' }}>
                  الفرق
                </th>
              </>
            )}
            {mode === 'return' && (
              <>
                <th style={{ padding: '10px 12px', fontWeight: 700, textAlign: 'center', width: '185px' }}>
                  كمية الإرجاع
                </th>
                <th style={{ padding: '10px 12px', fontWeight: 700, textAlign: 'center', width: '130px' }}>
                  المتبقي في العربية
                </th>
              </>
            )}
            <th style={{ padding: '10px 14px', fontWeight: 700, textAlign: 'center', width: '130px' }}>
              {mode === 'return' ? 'قيمة الراجع' : 'القيمة'}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const maxReturnQty = row.countedNum !== null ? row.countedNum : row.bookQty;
            const diffBadge =
              row.diff === null ? (
                <span style={{ color: '#94a3b8', fontSize: '12px' }}>—</span>
              ) : Math.abs(row.diff) < 1e-9 ? (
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
                  }}
                >
                  مطابق (0)
                </span>
              ) : row.diff < 0 ? (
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
                  }}
                >
                  عجز ({formatQty(row.diff)})
                </span>
              ) : (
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
                  }}
                >
                  زيادة (+{formatQty(row.diff)})
                </span>
              );

            return (
              <tr
                key={row.productId}
                style={{
                  borderBottom: '1px solid #f1f5f9',
                  background: row.isOverReturn ? '#fef2f2' : row.hasReturn ? '#f8fafc' : '#ffffff',
                }}
              >
                <td style={{ padding: '9px 14px' }}>
                  <div style={{ fontWeight: 700, color: '#0f172a' }}>{row.productName}</div>
                  <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px', display: 'flex', gap: '8px' }}>
                    <span>الوحدة: {row.unitName}</span>
                    {row.barcode ? <span className="van-hub-num">باركود: {row.barcode}</span> : null}
                  </div>
                </td>

                <td className="van-hub-num" style={{ padding: '9px 12px', textAlign: 'center', fontWeight: 800, color: '#1e293b' }}>
                  {formatQty(mode === 'return' ? maxReturnQty : row.bookQty)}{' '}
                  <span style={{ fontSize: '11px', fontWeight: 600, color: '#64748b' }}>{row.unitName}</span>
                </td>

                {mode === 'count' && (
                  <>
                    <td style={{ padding: '9px 12px', textAlign: 'center' }}>
                      <DecimalTextInput
                        value={row.countedDraft}
                        onValueChange={(val) => onCountedChange(row.productId, val)}
                        placeholder="المعدود"
                        aria-label={`المعدود ${row.productName}`}
                        style={inputStyle}
                        errorStyle={{ textAlign: 'center' }}
                      />
                    </td>
                    <td style={{ padding: '9px 12px', textAlign: 'center' }}>{diffBadge}</td>
                  </>
                )}

                {mode === 'return' && (
                  <>
                    <td style={{ padding: '9px 12px', textAlign: 'center' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', justifyContent: 'center' }}>
                        <DecimalTextInput
                          value={row.returnDraft}
                          onValueChange={(val) => onReturnQtyChange(row.productId, val)}
                          placeholder="0"
                          aria-label={`يرجع ${row.productName}`}
                          style={{
                            ...inputStyle,
                            width: '82px',
                            borderColor: row.isOverReturn ? '#dc2626' : row.hasReturn ? '#170e5e' : '#cbd5e1',
                          }}
                          errorStyle={{ textAlign: 'center' }}
                        />
                        <button
                          type="button"
                          onClick={() => onFillRowReturnAll(row.productId, maxReturnQty)}
                          style={{
                            height: '32px',
                            padding: '0 8px',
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
                      {row.isOverReturn && (
                        <div style={{ fontSize: '10.5px', color: '#dc2626', fontWeight: 700, marginTop: '3px' }}>
                          الحد الأقصى {formatQty(maxReturnQty)}
                        </div>
                      )}
                    </td>
                    <td
                      className="van-hub-num"
                      style={{
                        padding: '9px 12px',
                        textAlign: 'center',
                        fontWeight: 800,
                        color: row.remainingQty === 0 ? '#64748b' : '#170e5e',
                      }}
                    >
                      {formatQty(row.remainingQty)}
                    </td>
                  </>
                )}

                <td className="van-hub-num" style={{ padding: '9px 14px', textAlign: 'center', fontWeight: 700, color: '#0f172a', whiteSpace: 'nowrap' }}>
                  {(mode === 'return' ? row.returnValue : row.bookValue).toLocaleString('en-US', {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })}{' '}
                  <CurrencySymbol />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
