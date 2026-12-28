import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { MapPinIcon } from '@/shared/components/icons/AppIcons';
import { stripInternalTxTag } from '../../utils/van-note-display.utils';
import { formatVanTime } from '../../utils/van-clock';
import type { TripAdminDetails, VanPackagingMovement, VanTripExpense } from '../../api/van-sales.api';

interface VanTripExtrasAccordionProps {
  collections: TripAdminDetails['collections'];
  vanStock: TripAdminDetails['vanStock'];
  adminExpenses: VanTripExpense[];
  adminPackaging: VanPackagingMovement[];
  vanTimezone?: string;
  onOpenMaps: (lat: number, lng: number) => void;
}

const EXPENSE_LABELS: Record<string, string> = {
  fuel: 'وقود وبنزين',
  toll: 'كارتات وبوابات',
  maintenance: 'صيانة وإصلاح طارئ',
  food_allowance: 'بدل وجبة وإكراميات',
};

export function VanTripExtrasAccordion({
  collections,
  vanStock,
  adminExpenses,
  adminPackaging,
  vanTimezone,
  onOpenMaps,
}: VanTripExtrasAccordionProps) {
  const totalCount = collections.length + vanStock.length + adminExpenses.length + adminPackaging.length;
  if (totalCount === 0) return null;

  const parts: string[] = [];
  if (collections.length > 0) parts.push(`التحصيلات (${collections.length})`);
  if (vanStock.length > 0) parts.push(`مخزون السيارة (${vanStock.length})`);
  if (adminExpenses.length > 0) parts.push(`المصروفات (${adminExpenses.length})`);
  if (adminPackaging.length > 0) parts.push(`الفوارغ (${adminPackaging.length})`);

  return (
    <details
      style={{
        border: '1px solid #e2e8f0',
        borderRadius: '10px',
        background: '#ffffff',
        overflow: 'hidden',
      }}
    >
      <summary
        style={{
          padding: '8px 14px',
          background: '#f8fafc',
          cursor: 'pointer',
          fontSize: '12px',
          fontWeight: 700,
          color: '#334155',
          userSelect: 'none',
        }}
      >
        سجلات إضافية للرحلة: {parts.join(' · ')}
      </summary>
      <div
        className="thin-scrollbar"
        style={{
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: '10px',
          maxHeight: '220px',
          overflowY: 'auto',
          borderTop: '1px solid #e2e8f0',
        }}
      >
        {collections.length > 0 && (
          <div>
            <div style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', marginBottom: '6px' }}>
              سندات التحصيل النقدية ({collections.length})
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px', textAlign: 'right' }}>
              <tbody>
                {collections.map((c) => (
                  <tr key={c.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '5px 8px', fontFamily: 'monospace', fontWeight: 700 }}>#{c.id}</td>
                    <td style={{ padding: '5px 8px', fontWeight: 600 }}>{c.customerName}</td>
                    <td className="van-hub-num" style={{ padding: '5px 8px', fontWeight: 800, color: '#15803d' }}>
                      {c.amount.toFixed(2)} <CurrencySymbol />
                    </td>
                    <td style={{ padding: '5px 8px', color: '#64748b' }}>
                      {formatVanTime(c.createdAt, vanTimezone)}
                      {stripInternalTxTag(c.note) ? ` • ${stripInternalTxTag(c.note)}` : ''}
                    </td>
                    <td style={{ padding: '5px 8px', textAlign: 'center' }}>
                      {c.gpsLat && c.gpsLng ? (
                        <button
                          type="button"
                          onClick={() => onOpenMaps(c.gpsLat!, c.gpsLng!)}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                            background: '#f0fdf4',
                            color: '#15803d',
                            border: '1px solid #bbf7d0',
                            borderRadius: '999px',
                            padding: '1px 7px',
                            fontSize: '10.5px',
                            fontWeight: 700,
                            cursor: 'pointer',
                          }}
                        >
                          <MapPinIcon size={10} /> خريطة
                        </button>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {adminExpenses.length > 0 && (
          <div>
            <div style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', marginBottom: '6px' }}>
              مصروفات الرحلة ({adminExpenses.length})
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px', textAlign: 'right' }}>
              <tbody>
                {adminExpenses.map((e) => (
                  <tr key={e.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '5px 8px', fontWeight: 700 }}>
                      {EXPENSE_LABELS[e.expenseType] || 'مصروفات نثرية'}
                    </td>
                    <td className="van-hub-num" style={{ padding: '5px 8px', fontWeight: 800, color: '#b91c1c' }}>
                      {Number(e.amount).toFixed(2)} <CurrencySymbol />
                    </td>
                    <td style={{ padding: '5px 8px', color: '#475569' }}>{e.notes || '—'}</td>
                    <td style={{ padding: '5px 8px', color: '#64748b' }}>{formatVanTime(e.createdAt, vanTimezone)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {vanStock.length > 0 && (
          <div>
            <div style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', marginBottom: '6px' }}>
              مخزون السيارة المتبقي ({vanStock.length} صنف)
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px', textAlign: 'right' }}>
              <tbody>
                {vanStock.map((v) => (
                  <tr key={v.productId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '5px 8px', fontWeight: 700 }}>{v.productName}</td>
                    <td className="van-hub-num" style={{ padding: '5px 8px', color: '#475569' }}>
                      {v.retailPrice.toFixed(2)} <CurrencySymbol />
                    </td>
                    <td className="van-hub-num" style={{ padding: '5px 8px', fontWeight: 800 }}>
                      {v.qty} قطعة
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {adminPackaging.length > 0 && (
          <div>
            <div style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', marginBottom: '6px' }}>
              حركات الفوارغ ({adminPackaging.length})
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px', textAlign: 'right' }}>
              <tbody>
                {adminPackaging.map((p) => {
                  const rec = p as VanPackagingMovement & { qtyOut?: number; qtyIn?: number };
                  return (
                  <tr key={rec.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '5px 8px', fontWeight: 700 }}>{rec.customerName || 'حركة عامة'}</td>
                    <td style={{ padding: '5px 8px' }}>صادر: {rec.deliveredQty ?? rec.qtyOut ?? 0}</td>
                    <td style={{ padding: '5px 8px' }}>وارد: {rec.returnedQty ?? rec.qtyIn ?? 0}</td>
                    <td style={{ padding: '5px 8px', color: '#64748b' }}>{formatVanTime(rec.createdAt, vanTimezone)}</td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </details>
  );
}
