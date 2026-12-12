import { useState } from 'react';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { RefreshCwIcon, SendIcon } from '@/shared/components/icons/AppIcons';
import { ownerAlertsApi, type OwnerAlertDeliveryDto } from '@/features/settings/api/owner-alerts.api';

interface OwnerAlertsLogCardProps {
  deliveries: OwnerAlertDeliveryDto[];
  canSendTest: boolean;
  onRefresh: () => void;
}

const EVENT_LABELS: Record<string, string> = {
  sale_cancelled: 'إلغاء فاتورة بيع',
  return_above_threshold: 'مرتجع فوق الحد',
  manual_discount_above_pct: 'خصم يدوي / تعديل سعر',
  sale_below_cost: 'بيع تحت التكلفة',
  negative_stock_adjustment: 'تسوية مخزون سالبة / تالف',
  shift_shortage: 'عجز وردية كاشير',
  shift_close_digest: 'ملخص إقفال الوردية (Z-Report)',
  shift_velocity_spike: 'تكرار مريب بالوردية (Velocity)',
  security_tamper: 'تنبيه أمان وتعديل إعدادات',
  preset_applied: 'وضع المراقبة الصامتة',
  test_alert: 'تنبيه تجريبي',
  daily_digest: 'الملخص التنفيذي اليومي',
  morning_brief: 'موجز السيولة الصباحي',
  weekly_pulse: 'نبض الأسبوع',
  late_shift_open: 'تأخر فتح الوردية',
  zero_sale_gap: 'سكون الكاشير',
};

const STATUS_STYLE: Record<string, { bg: string; color: string; text: string }> = {
  sent: { bg: '#ecfdf5', color: '#047857', text: 'تم الإرسال' },
  pending: { bg: '#eff6ff', color: '#1d4ed8', text: 'في الطابور' },
  processing: { bg: '#fef3c7', color: '#92400e', text: 'جاري الإرسال' },
  dead_letter: { bg: '#fef2f2', color: '#b91c1c', text: 'فشل بعد المحاولات' },
  failed_permanent: { bg: '#fef2f2', color: '#b91c1c', text: 'فشل دائم' },
};

export function OwnerAlertsLogCard({ deliveries, canSendTest, onRefresh }: OwnerAlertsLogCardProps) {
  const [sending, setSending] = useState(false);

  const handleSendTest = async () => {
    setSending(true);
    try {
      await ownerAlertsApi.sendTestAlert('اختبار ربط رادار المالك من لوحة الإعدادات');
      toast.success('تمت إضافة التنبيه التجريبي إلى طابور الإرسال (يصلك خلال ثوانٍ).');
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر إرسال التنبيه التجريبي');
    } finally {
      setSending(false);
    }
  };

  return (
    <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '14px', padding: '20px', boxShadow: '0 1px 3px rgba(0,0,0,0.03)' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '14px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <span style={{ width: '3px', height: '16px', background: '#170e5e', borderRadius: '2px', display: 'inline-block' }} />
          <div>
            <h3 style={{ margin: 0, fontSize: '0.96rem', fontWeight: 700, color: '#0f172a' }}>
              سجل تسليم تنبيهات تليجرام (Outbox)
            </h3>
            <p style={{ margin: '2px 0 0', fontSize: '0.78rem', color: '#64748b' }}>
              آخر 20 رسالة — تُعالج بالخلفية كل 5 ثوانٍ مع إعادة محاولة تلقائية دون أي تأثير على سرعة الكاشير.
            </p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <Button type="button" variant="secondary" onClick={onRefresh}>
            <RefreshCwIcon size={14} />
            <span>تحديث</span>
          </Button>
          <Button type="button" variant="primary" disabled={!canSendTest || sending} onClick={handleSendTest}>
            <SendIcon size={14} />
            <span>{sending ? 'جاري الإرسال...' : 'إرسال تنبيه تجريبي'}</span>
          </Button>
        </div>
      </div>

      {deliveries.length === 0 ? (
        <div style={{ padding: '18px', textAlign: 'center', background: '#f8fafc', borderRadius: '10px', color: '#64748b', fontSize: '0.82rem' }}>
          لا توجد تنبيهات مسجّلة في طابور الإرسال بعد.
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr>
                <th>نوع التنبيه</th>
                <th>الحالة</th>
                <th>المحاولات</th>
                <th>الوقت</th>
                <th>ملاحظة / خطأ</th>
              </tr>
            </thead>
            <tbody>
              {deliveries.map((row) => {
                const st = STATUS_STYLE[row.status] || { bg: '#f1f5f9', color: '#475569', text: row.status };
                return (
                  <tr key={row.id}>
                    <td style={{ fontWeight: 600 }}>{EVENT_LABELS[row.eventType] || row.eventType}</td>
                    <td>
                      <span style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '0.73rem', fontWeight: 700, background: st.bg, color: st.color }}>
                        {st.text}
                      </span>
                    </td>
                    <td>{row.attempts}</td>
                    <td style={{ fontSize: '0.78rem', color: '#64748b' }}>
                      {new Date(row.sentAt || row.createdAt).toLocaleString('ar-EG')}
                    </td>
                    <td style={{ fontSize: '0.76rem', color: row.lastError ? '#b91c1c' : '#94a3b8' }}>
                      {row.lastError || '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
