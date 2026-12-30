import { useState } from 'react';
import type { OfflineOutboxItem } from '@/features/delivery-reps/offline/van-offline-outbox';
import { AlertTriangleIcon, RefreshCwIcon } from '@/shared/components/icons/AppIcons';

const TYPE_LABELS: Record<OfflineOutboxItem['type'], string> = {
  sale: 'فاتورة بيع',
  collection: 'تحصيل نقدي',
  return: 'مرتجع ميداني',
  load_requisition: 'إذن تحميل',
};

function formatOfflineWhen(iso?: string): string {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  try {
    return dt.toLocaleString('ar-EG-u-nu-latn', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso.slice(0, 16).replace('T', ' ');
  }
}

function formatItemSummary(
  item: OfflineOutboxItem,
  customerNameById?: Map<number, string>,
): string {
  const payload = (item.payload || {}) as Record<string, unknown>;
  const parts: string[] = [];
  const directName =
    typeof payload.customerName === 'string' && payload.customerName.trim()
      ? payload.customerName.trim()
      : '';
  const customerIdNum = Number(payload.customerId);
  const resolvedName =
    directName ||
    (Number.isFinite(customerIdNum) && customerIdNum > 0
      ? customerNameById?.get(customerIdNum) || ''
      : '');
  if (resolvedName) {
    parts.push(`العميل: ${resolvedName}`);
  }
  const amountCandidate = payload.total ?? payload.amount ?? payload.totalAmount ?? payload.paidAmount;
  const amountNum = Number(amountCandidate);
  if (Number.isFinite(amountNum) && amountNum > 0) {
    parts.push(
      `${amountNum.toLocaleString('ar-EG-u-nu-latn', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`,
    );
  }
  const when = formatOfflineWhen(
    typeof payload.offlineCreatedAt === 'string' && payload.offlineCreatedAt
      ? payload.offlineCreatedAt
      : item.createdAt,
  );
  if (when) {
    parts.push(`وقت الأوفلاين: ${when}`);
  }
  return parts.join(' • ');
}

export interface VanFailedOutboxBannerProps {
  items: OfflineOutboxItem[];
  customers?: Array<{ id: number | string; name?: string }>;
  isOnline: boolean;
  retryingTxId: string | null;
  onRetryItem: (clientTxId: string) => void | Promise<void>;
  // INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION: rep declaration to close
  // a proven-duplicate collection or post it as a real second payment.
  onResolveDuplicate?: (
    item: OfflineOutboxItem,
    supervisorPassword: string,
    reason: string,
    mode: 'close_duplicate' | 'post_second',
  ) => void | Promise<void>;
}

export function VanFailedOutboxBanner({
  items,
  customers,
  isOnline,
  retryingTxId,
  onRetryItem,
  onResolveDuplicate,
}: VanFailedOutboxBannerProps) {
  const [resolveTxId, setResolveTxId] = useState<string | null>(null);
  const [resolveReason, setResolveReason] = useState('');
  const [resolveMode, setResolveMode] = useState<'close_duplicate' | 'post_second'>('close_duplicate');
  if (!items || items.length === 0) return null;

  const customerNameById = new Map<number, string>();
  for (const cust of customers || []) {
    const idNum = Number(cust?.id);
    if (Number.isFinite(idNum) && idNum > 0 && cust?.name) {
      customerNameById.set(idNum, String(cust.name).trim());
    }
  }

  return (
    <section
      dir="rtl"
      aria-label="عمليات أوفلاين متعثرة تحتاج مراجعة"
      style={{
        margin: '8px auto 0',
        width: 'min(calc(100% - 20px), 1260px)',
        backgroundColor: '#ffffff',
        border: '1px solid #fecaca',
        borderInlineStart: '4px solid #dc2626',
        borderRadius: '12px',
        padding: '10px 12px',
        boxShadow: '0 1px 3px rgba(15, 23, 42, 0.04)',
        boxSizing: 'border-box',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          marginBottom: '8px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <span
            style={{
              width: '28px',
              height: '28px',
              borderRadius: '8px',
              backgroundColor: '#fee2e2',
              color: '#dc2626',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <AlertTriangleIcon size={15} color="#dc2626" />
          </span>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '12.5px', fontWeight: 800, color: '#991b1b', lineHeight: 1.3 }}>
              {`توجد ${items.length} عملية أوفلاين متعثّرة محجورة قبل التسوية`}
            </div>
            <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
              لا يمكن إغلاق أو تصفية الرحلة قبل إعادة محاولة هذه العمليات أو مراجعة الإدارة. التحصيل الأوفلاين على رحلة مقفولة: افتح رحلة جديدة للمندوب ثم إعادة المحاولة، وهيترحّل على الرحلة المفتوحة.
            </div>
          </div>
        </div>
        <span
          style={{
            backgroundColor: '#fee2e2',
            color: '#991b1b',
            borderRadius: '999px',
            padding: '2px 9px',
            fontSize: '11px',
            fontWeight: 800,
            whiteSpace: 'nowrap',
          }}
        >
          {`${items.length} متعثّرة`}
        </span>
      </div>

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          maxHeight: '210px',
          overflowY: 'auto',
        }}
      >
        {items.map((item) => {
          const isItemRetrying = retryingTxId === item.clientTxId;
          const summary = formatItemSummary(item, customerNameById);
          const errorText = item.lastError || item.errorMessage || 'تعذر ترحيل العملية إلى الخادم';
          const typeLabel = TYPE_LABELS[item.type] || item.type;

          return (
            <div
              key={item.clientTxId}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '8px 10px',
                backgroundColor: '#fffafa',
                border: '1px solid #fee2e2',
                borderRadius: '8px',
                flexWrap: 'wrap',
              }}
            >
              <div style={{ minWidth: 0, flex: '1 1 200px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                  <span
                    style={{
                      backgroundColor: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#b91c1c',
                      borderRadius: '6px',
                      padding: '1px 6px',
                      fontSize: '10.5px',
                      fontWeight: 800,
                    }}
                  >
                    {typeLabel}
                  </span>
                  <span style={{ fontSize: '12px', fontWeight: 800, color: '#0f172a', fontFamily: 'monospace' }}>
                    {item.docNo || item.clientTxId}
                  </span>
                  {summary && (
                    <span style={{ fontSize: '11px', fontWeight: 600, color: '#475569' }}>
                      {summary}
                    </span>
                  )}
                </div>
                <div
                  style={{
                    fontSize: '11px',
                    color: '#991b1b',
                    marginTop: '3px',
                    lineHeight: 1.4,
                    wordBreak: 'break-word',
                  }}
                >
                  {errorText}
                </div>
              </div>

              {onResolveDuplicate &&
                item.type === 'collection' &&
                String(errorText).includes('يوجد تحصيل مسجل بالفعل') && (
                  <button
                    type="button"
                    disabled={!isOnline || isItemRetrying}
                    onClick={() => {
                      const closing = resolveTxId === item.clientTxId && resolveMode === 'close_duplicate';
                      setResolveMode('close_duplicate');
                      setResolveTxId(closing ? null : item.clientTxId);
                    }}
                    style={{
                      backgroundColor: '#ffffff',
                      color: '#991b1b',
                      border: '1px solid #dc2626',
                      borderRadius: '7px',
                      padding: '6px 12px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: !isOnline || isItemRetrying ? 'not-allowed' : 'pointer',
                      opacity: !isOnline || isItemRetrying ? 0.6 : 1,
                      flexShrink: 0,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    دي نفس الدفعة المسجلة (تخطّي للمراجعة)
                  </button>
                )}
              {onResolveDuplicate &&
                item.type === 'collection' &&
                String(errorText).includes('يوجد تحصيل مسجل بالفعل') && (
                  <button
                    type="button"
                    disabled={!isOnline || isItemRetrying}
                    onClick={() => {
                      const closing = resolveTxId === item.clientTxId && resolveMode === 'post_second';
                      setResolveMode('post_second');
                      setResolveTxId(closing ? null : item.clientTxId);
                    }}
                    style={{
                      backgroundColor: '#ffffff',
                      color: '#170e5e',
                      border: '1px solid #170e5e',
                      borderRadius: '7px',
                      padding: '6px 12px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: !isOnline || isItemRetrying ? 'not-allowed' : 'pointer',
                      opacity: !isOnline || isItemRetrying ? 0.6 : 1,
                      flexShrink: 0,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    لا، دي دفعة تانية حقيقية
                  </button>
                )}
              <button
                type="button"
                disabled={!isOnline || isItemRetrying}
                onClick={() => void onRetryItem(item.clientTxId)}
                style={{
                  backgroundColor: '#170e5e',
                  color: '#ffffff',
                  border: 'none',
                  borderRadius: '7px',
                  padding: '6px 12px',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  cursor: !isOnline || isItemRetrying ? 'not-allowed' : 'pointer',
                  opacity: !isOnline || isItemRetrying ? 0.6 : 1,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                }}
              >
                <RefreshCwIcon
                  size={12}
                  color="#ffffff"
                  style={{ animation: isItemRetrying ? 'vanSpin 0.8s linear infinite' : 'none' }}
                />
                <span>{isItemRetrying ? 'جاري المحاولة...' : 'إعادة المحاولة'}</span>
              </button>
              {onResolveDuplicate && resolveTxId === item.clientTxId && (
                <div style={{ flex: '1 1 100%', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ fontSize: '11px', color: '#475569' }}>
                    {resolveMode === 'close_duplicate'
                      ? 'هتتقفل فورًا وتروح لمراجعة الإدارة بعدين، والسيرفر هيتأكد إن التحصيل مسجل بالفعل — مش هيترحّل أي مبلغ جديد وتقدر تقفّل ورديتك.'
                      : 'المبلغ هيترحّل فورًا كدفعة ثانية على الرحلة المفتوحة ويزيد الكاش اللي في عهدتك، والإدارة هتراجع بعدين.'}
                  </div>
                  <input
                    type="text"
                    placeholder="سبب (اختياري)"
                    value={resolveReason}
                    onChange={(e) => setResolveReason(e.target.value)}
                    style={{ padding: '8px', borderRadius: '7px', border: '1px solid #cbd5e1', fontSize: '13px' }}
                  />
                  <button
                    type="button"
                    disabled={!isOnline || isItemRetrying}
                    onClick={async () => {
                      await onResolveDuplicate(item, '', resolveReason.trim(), resolveMode);
                      setResolveReason('');
                      setResolveTxId(null);
                    }}
                    style={{
                      backgroundColor: resolveMode === 'close_duplicate' ? '#991b1b' : '#170e5e',
                      color: '#ffffff',
                      border: 'none',
                      borderRadius: '7px',
                      padding: '8px 12px',
                      fontSize: '12px',
                      fontWeight: 700,
                      cursor: !isOnline || isItemRetrying ? 'not-allowed' : 'pointer',
                      opacity: !isOnline || isItemRetrying ? 0.6 : 1,
                    }}
                  >
                    {isItemRetrying
                      ? 'جاري التنفيذ...'
                      : resolveMode === 'close_duplicate'
                        ? 'تأكيد: دي نفس الدفعة المسجلة (تخطّي للمراجعة)'
                        : 'تأكيد: دي دفعة تانية حقيقية (ترحيلها الآن)'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
