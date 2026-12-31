import { useEffect, useRef } from 'react';
import { AlertTriangleIcon, ChevronDownIcon, ChevronUpIcon, FileTextIcon } from '@/shared/components/icons/AppIcons';
import type { VanDiscountOtpListItem, VanDiscountOtpSaleDetails } from '../../api/van-sales.api';

export interface VanDiscountOtpHistoryItemProps {
  item: VanDiscountOtpListItem;
  expanded: boolean;
  isRevoking: boolean;
  onToggleExpand: (id: number) => void;
  onRevoke: (id: number) => void;
}

const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace';

const STATUS_BADGE: Record<'active' | 'consumed' | 'revoked' | 'expired', { label: string; bg: string; color: string }> = {
  active: { label: 'نشط', bg: '#dcfce7', color: '#166534' },
  consumed: { label: 'مُستخدم', bg: '#e0e7ff', color: '#1e3a8a' },
  revoked: { label: 'مُلغى', bg: '#fee2e2', color: '#991b1b' },
  expired: { label: 'منتهي', bg: '#f1f5f9', color: '#64748b' },
};

const SCOPE_LABELS: Record<VanDiscountOtpSaleDetails['discountScope'], string> = {
  line: 'خصم على أصناف محددة',
  invoice: 'خصم على إجمالي الفاتورة',
  mixed: 'خصم أصناف + خصم فاتورة',
  price_override: 'تخفيض مباشر لسعر الوحدة',
  below_cost: 'بيع أقل من سعر التكلفة',
  none: 'موافقة خصم استثنائية',
};

const PAYMENT_LABELS: Record<string, string> = {
  cash: 'نقدي',
  credit: 'آجل',
  split: 'مقسّم (نقدي + آجل)',
  card: 'بطاقة بنكية',
  instapay: 'إنستاباي / تحويل',
  vodafone_cash: 'محفظة إلكترونية',
  wallet: 'محفظة إلكترونية',
};

function formatShortDateTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('ar-EG-u-nu-latn', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatMoney(val: number): string {
  return Number(val || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatPct(val: number): string {
  return `${Number(val || 0).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}%`;
}

export function VanDiscountOtpHistoryItem({
  item,
  expanded,
  isRevoking,
  onToggleExpand,
  onRevoke,
}: VanDiscountOtpHistoryItemProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const badge = STATUS_BADGE[item.status] || STATUS_BADGE.expired;
  const sale = item.saleDetails || null;
  const hasDetails = item.status === 'consumed' || Boolean(sale) || Boolean(item.consumedDocNo);
  const displayRep = item.consumedRepName || item.repName;

  useEffect(() => {
    if (expanded) {
      rowRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  }, [expanded]);

  const summaryDiscountPct = sale ? (sale.repDiscount > 0 ? sale.repDiscountPercent : sale.discountPercent) : 0;
  const summaryDiscountAmt = sale ? (sale.repDiscount > 0 ? sale.repDiscount : sale.totalDiscount) : 0;

  return (
    <div
      ref={rowRef}
      data-testid={`otp-history-row-${item.id}`}
      style={{
        flexShrink: 0,
        borderRadius: '8px',
        border: item.status === 'active' ? '1px solid #bbf7d0' : expanded ? '1px solid #c7d2fe' : '1px solid #e2e8f0',
        backgroundColor: item.status === 'active' ? '#f0fdf4' : '#ffffff',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: '8px 10px',
          fontSize: '12px',
        }}
      >
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span dir="ltr" style={{ fontWeight: 800, color: '#0f172a', fontFamily: MONO_FONT }}>
              ••••{item.codeHint}
            </span>
            <span
              style={{
                backgroundColor: badge.bg,
                color: badge.color,
                borderRadius: '999px',
                padding: '2px 8px',
                fontSize: '11px',
                fontWeight: 700,
              }}
            >
              {badge.label}
            </span>
            <span style={{ color: '#334155', fontWeight: 600 }}>
              {displayRep ? `المندوب: ${displayRep}` : 'أي مندوب'}
            </span>
            {sale && (
              <span style={{ color: '#0f172a', fontWeight: 700 }}>
                • العميل: {sale.customerName}
              </span>
            )}
            {sale && summaryDiscountAmt > 0 && (
              <span
                style={{
                  backgroundColor: '#fef3c7',
                  color: '#92400e',
                  borderRadius: '999px',
                  padding: '2px 8px',
                  fontSize: '11px',
                  fontWeight: 700,
                }}
              >
                خصم {formatPct(summaryDiscountPct)} ({formatMoney(summaryDiscountAmt)} ج.م)
              </span>
            )}
            {sale?.hasBelowCostItem && (
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '3px',
                  backgroundColor: '#fee2e2',
                  color: '#991b1b',
                  borderRadius: '999px',
                  padding: '2px 7px',
                  fontSize: '10.5px',
                  fontWeight: 700,
                }}
              >
                <AlertTriangleIcon size={11} color="#991b1b" />
                أقل من التكلفة
              </span>
            )}
          </div>

          <div style={{ color: '#64748b', fontSize: '11px', marginTop: '3px', display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
            <span>بواسطة {item.createdByName}</span>
            {item.consumedDocNo ? (
              <span>• فاتورة {item.consumedDocNo}</span>
            ) : (
              <span>• ينتهي {formatShortDateTime(item.expiresAt)}</span>
            )}
            {item.consumedAt && <span>• {formatShortDateTime(item.consumedAt)}</span>}
            {sale && sale.itemsCount > 0 && <span>• {sale.itemsCount} أصناف</span>}
            {item.reason && <span>• {item.reason}</span>}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
          {item.status === 'active' && (
            <button
              type="button"
              disabled={isRevoking}
              onClick={() => onRevoke(item.id)}
              style={{
                padding: '4px 10px',
                borderRadius: '7px',
                border: '1px solid #fca5a5',
                backgroundColor: '#ffffff',
                color: '#991b1b',
                fontSize: '11.5px',
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              {isRevoking ? '...' : 'إلغاء'}
            </button>
          )}
          {hasDetails && (
            <button
              type="button"
              aria-expanded={expanded}
              data-testid={`otp-details-toggle-${item.id}`}
              onClick={() => onToggleExpand(item.id)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '4px 9px',
                borderRadius: '7px',
                border: '1px solid #cbd5e1',
                backgroundColor: expanded ? '#170e5e' : '#f8fafc',
                color: expanded ? '#ffffff' : '#1e293b',
                fontSize: '11.5px',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <span>تفاصيل</span>
              {expanded ? <ChevronUpIcon size={13} color="#ffffff" /> : <ChevronDownIcon size={13} color="#475569" />}
            </button>
          )}
        </div>
      </div>

      {expanded && hasDetails && (
        <div
          data-testid={`otp-details-panel-${item.id}`}
          style={{
            borderTop: '1px solid #e2e8f0',
            backgroundColor: '#f8fafc',
            padding: '8px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          {sale ? (
            <>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '11.5px', color: '#334155' }}>
                  <span>الدفع: <strong>{PAYMENT_LABELS[sale.paymentType] || sale.paymentType}</strong></span>
                  <span>• النطاق: <strong>{SCOPE_LABELS[sale.discountScope]}</strong></span>
                </div>
                {sale.docNo && (
                  <a
                    href={`/sales?search=${encodeURIComponent(sale.docNo)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{
                      display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11px', fontWeight: 700,
                      color: '#170e5e', textDecoration: 'none', padding: '2px 8px', borderRadius: '6px',
                      border: '1px solid #cbd5e1', backgroundColor: '#ffffff',
                    }}
                  >
                    <FileTextIcon size={12} color="#170e5e" />
                    <span>فتح الفاتورة {sale.docNo}</span>
                  </a>
                )}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px' }}>
                <div style={{ backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '7px', padding: '5px 8px' }}>
                  <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>قبل الخصم</div>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', marginTop: '1px' }}>{formatMoney(sale.subtotal)} ج.م</div>
                </div>
                <div style={{ backgroundColor: '#ffffff', border: '1px solid #fde68a', borderRadius: '7px', padding: '5px 8px' }}>
                  <div style={{ fontSize: '10.5px', color: '#92400e', fontWeight: 600 }}>خصم المندوب</div>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#92400e', marginTop: '1px' }}>
                    {formatPct(sale.repDiscountPercent)} ({formatMoney(sale.repDiscount)} ج.م)
                  </div>
                </div>
                <div style={{ backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '7px', padding: '5px 8px' }}>
                  <div style={{ fontSize: '10.5px', color: '#64748b', fontWeight: 600 }}>إجمالي الخصم</div>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#1e293b', marginTop: '1px' }}>
                    {formatPct(sale.discountPercent)} ({formatMoney(sale.totalDiscount)} ج.م)
                  </div>
                </div>
                <div style={{ backgroundColor: '#ffffff', border: '1px solid #bbf7d0', borderRadius: '7px', padding: '5px 8px' }}>
                  <div style={{ fontSize: '10.5px', color: '#166534', fontWeight: 600 }}>صافي الفاتورة</div>
                  <div style={{ fontSize: '12px', fontWeight: 800, color: '#166534', marginTop: '1px' }}>{formatMoney(sale.total)} ج.م</div>
                </div>
              </div>

              {sale.systemCashDiscount > 0.005 && (
                <div style={{ fontSize: '11px', color: '#475569', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '6px', padding: '4px 8px' }}>
                  ملاحظة: إجمالي الخصم يشمل خصم الكاش الآلي للنظام ({formatMoney(sale.systemCashDiscount)} ج.م) بالإضافة إلى خصم المندوب ({formatMoney(sale.repDiscount)} ج.م).
                </div>
              )}

              {sale.items.length > 0 && (
                <div style={{ border: '1px solid #e2e8f0', borderRadius: '7px', backgroundColor: '#ffffff', overflow: 'hidden' }}>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' }}>
                    <thead>
                      <tr style={{ backgroundColor: '#f1f5f9', color: '#475569', textAlign: 'right' }}>
                        <th style={{ padding: '5px 8px', fontWeight: 700 }}>الصنف</th>
                        <th style={{ padding: '5px 8px', fontWeight: 700, whiteSpace: 'nowrap' }}>الكمية</th>
                        <th style={{ padding: '5px 8px', fontWeight: 700, whiteSpace: 'nowrap' }}>السعر</th>
                        <th style={{ padding: '5px 8px', fontWeight: 700, whiteSpace: 'nowrap' }}>الخصم الممنوح</th>
                        <th style={{ padding: '5px 8px', fontWeight: 700, whiteSpace: 'nowrap' }}>الصافي</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sale.items.map((line, idx) => (
                        <tr key={`${item.id}-${idx}`} style={{ borderTop: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '5px 8px', color: '#0f172a', fontWeight: 600 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
                              <span>{line.productName}</span>
                              {line.isBonus && (
                                <span style={{ backgroundColor: '#e0f2fe', color: '#0369a1', borderRadius: '999px', padding: '1px 6px', fontSize: '10px', fontWeight: 700 }}>
                                  بونص
                                </span>
                              )}
                              {line.belowCost && (
                                <span style={{ backgroundColor: '#fee2e2', color: '#991b1b', borderRadius: '999px', padding: '1px 6px', fontSize: '10px', fontWeight: 700 }}>
                                  أقل من التكلفة
                                </span>
                              )}
                            </div>
                          </td>
                          <td style={{ padding: '5px 8px', color: '#334155', whiteSpace: 'nowrap' }}>
                            {line.qty} {line.unitName}
                          </td>
                          <td style={{ padding: '5px 8px', color: '#334155', whiteSpace: 'nowrap' }}>
                            {formatMoney(line.unitPrice)}
                          </td>
                          <td style={{ padding: '5px 8px', whiteSpace: 'nowrap', color: line.totalDiscount > 0 ? '#92400e' : '#94a3b8', fontWeight: line.totalDiscount > 0 ? 700 : 500 }}>
                            {line.totalDiscount > 0 ? (
                              <>
                                {formatPct(line.discountPercent)} ({formatMoney(line.totalDiscount)} ج.م)
                                {line.lineDiscount === 0 && line.allocatedDiscount > 0 && (
                                  <span style={{ color: '#64748b', fontWeight: 500, fontSize: '10.5px', marginRight: '4px' }}>
                                    (من خصم الفاتورة)
                                  </span>
                                )}
                              </>
                            ) : (
                              '—'
                            )}
                          </td>
                          <td style={{ padding: '5px 8px', color: '#0f172a', fontWeight: 700, whiteSpace: 'nowrap' }}>
                            {formatMoney(line.netLineTotal)} ج.م
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {sale.priceCutAmount > 0.005 && (
                <div style={{ fontSize: '11px', color: '#92400e' }}>
                  يشمل تخفيضاً مباشراً على سعر الوحدة بإجمالي {formatMoney(sale.priceCutAmount)} ج.م ضمن إجمالي الخصم.
                </div>
              )}
            </>
          ) : (
            <div style={{ fontSize: '11.5px', color: '#475569' }}>
              تم استخدام الكود في الفاتورة {item.consumedDocNo || '—'} بواسطة {displayRep || 'المندوب'} بتاريخ {formatShortDateTime(item.consumedAt)} — اعتمد الكود: {item.createdByName}.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
