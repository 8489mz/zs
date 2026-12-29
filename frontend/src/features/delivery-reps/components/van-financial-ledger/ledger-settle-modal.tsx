import { useTranslation } from 'react-i18next';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/shared/ui/button';
import { StandardDialog } from '@/shared/components/StandardDialog';
import type { VanRepFinancialSettlementItem } from '../../api/van-sales.api';
import type { useLedgerMutations } from './use-ledger-mutations';

export interface LedgerSettleModalProps {
  setSettleMethod: Dispatch<SetStateAction<'cash' | 'waiver'>>;
  setSettleModalItem: Dispatch<SetStateAction<VanRepFinancialSettlementItem | null>>;
  setSettleNotes: Dispatch<SetStateAction<string>>;
  settleMethod: 'cash' | 'waiver';
  settleModalItem: VanRepFinancialSettlementItem | null;
  settleMutation: ReturnType<typeof useLedgerMutations>['settleMutation'];
  settleNotes: string;
}

export function LedgerSettleModal({
  setSettleMethod,
  setSettleModalItem,
  setSettleNotes,
  settleMethod,
  settleModalItem,
  settleMutation,
  settleNotes,
}: LedgerSettleModalProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [waiverReasonCode, setWaiverReasonCode] = useState('approved_company_loss');
  const [evidenceUrl, setEvidenceUrl] = useState('');
  const [soloAck, setSoloAck] = useState(false);

  if (!settleModalItem) return null;

  const isShortage = ['cash_shortage', 'stock_shortage'].includes(settleModalItem.entryType);
  const trimmedReason = settleNotes.trim();
  const reasonTooShort = settleMethod === 'waiver' && trimmedReason.length < 6;

  return (
    <StandardDialog
      isOpen={Boolean(settleModalItem)}
      onClose={() => {
        setSettleModalItem(null);
      }}
      compact
      title={
        settleMethod === 'cash'
          ? t('delivery_reps.van_financial_ledger_admin_tab.s69', 'إثبات سداد نقدي وتوريد للخزينة')
          : t('delivery_reps.van_financial_ledger_admin_tab.s70', 'تسوية وإعفاء إداري معتمد')
      }
      subtitle={`المندوب: ${settleModalItem.repName} | المبلغ: ${Number(settleModalItem.amount).toFixed(2)} ج.م`}
      width="540px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '6px 0' }} dir="rtl">
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            onClick={() => setSettleMethod('cash')}
            style={{
              flex: 1,
              height: '36px',
              borderRadius: '7px',
              border: settleMethod === 'cash' ? '1.5px solid #16a34a' : '1px solid #cbd5e1',
              backgroundColor: settleMethod === 'cash' ? '#f0fdf4' : '#f8fafc',
              color: settleMethod === 'cash' ? '#15803d' : '#475569',
              fontWeight: 600,
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            {t('delivery_reps.van_financial_ledger_admin_tab.s71', 'سداد نقدي بالخزينة (سند قبض)')}
          </button>
          <button
            type="button"
            onClick={() => setSettleMethod('waiver')}
            style={{
              flex: 1,
              height: '36px',
              borderRadius: '7px',
              border: settleMethod === 'waiver' ? '1.5px solid #170e5e' : '1px solid #cbd5e1',
              backgroundColor: settleMethod === 'waiver' ? '#eef2ff' : '#f8fafc',
              color: settleMethod === 'waiver' ? '#170e5e' : '#475569',
              fontWeight: 600,
              fontSize: '12px',
              cursor: 'pointer',
            }}
          >
            {t('delivery_reps.van_financial_ledger_admin_tab.s72', 'إعفاء / تسوية إدارية')}
          </button>
        </div>

        <div
          style={{
            backgroundColor: settleMethod === 'cash' ? '#f0fdf4' : '#fffbeb',
            border: `1px solid ${settleMethod === 'cash' ? '#bbf7d0' : '#fde68a'}`,
            borderRadius: '8px',
            padding: '10px 12px',
            fontSize: '12px',
            color: settleMethod === 'cash' ? '#166534' : '#92400e',
            lineHeight: 1.5,
          }}
        >
          {settleMethod === 'cash' ? (
            <div>
              {t('delivery_reps.van_financial_ledger_admin_tab.s73', 'سيتم تسجيل استلام مبلغ')}{' '}
              <strong>
                {Number(settleModalItem.amount).toFixed(2)} {t('delivery_reps.van_financial_ledger_admin_tab.s74', 'ج.م')}
              </strong>{' '}
              {t(
                'delivery_reps.van_financial_ledger_admin_tab.s75',
                'نقداً من المندوب في الخزينة الرئيسية، وتوليد رقم سند قبض رسمي وتصفير هذا العجز نهائياً.',
              )}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div>
                <strong>تنبيه محاسبي:</strong> الإعفاء الإداري ينقل العجز من عهدة المندوب (1160) إلى <strong>حساب الخسائر (7200)</strong> ولا يدخل أموالاً للخزينة أو البنك. إذا كان المبلغ قد وصل تحويلًا إلكترونياً وسُجّل كاش بالغلط، لا تقم بالإعفاء بل استخدم مسار <strong>تصحيح التحويل</strong> من ملف العجز.
              </div>
              {isShortage && (
                <div>
                  <button
                    type="button"
                    onClick={() => {
                      const targetId = settleModalItem.id;
                      setSettleModalItem(null);
                      navigate(`/delivery-reps/shortages/${targetId}`);
                    }}
                    style={{
                      border: '1px solid #170e5e',
                      backgroundColor: '#ffffff',
                      color: '#170e5e',
                      borderRadius: '6px',
                      padding: '4px 10px',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    فتح ملف العجز #{settleModalItem.id} للتصحيح كتحويل أو التعليق للمراجعة
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {settleMethod === 'waiver' && (
          <div>
            <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
              تصنيف سبب الإعفاء:
            </label>
            <select
              value={waiverReasonCode}
              onChange={(e) => setWaiverReasonCode(e.target.value)}
              style={{
                width: '100%',
                height: '34px',
                borderRadius: '6px',
                border: '1px solid #cbd5e1',
                padding: '0 8px',
                fontSize: '12px',
                backgroundColor: '#ffffff',
              }}
            >
              <option value="approved_company_loss">خسارة معتمدة بقرار إداري (إعفاء نهائي)</option>
              <option value="damaged_goods">تلف أو فاقد بضاعة أثناء النقل</option>
              <option value="customer_dispute">نزاع تسعير أو خصم عميل معتمد</option>
              <option value="collection_error_pending_proof">خطأ تحصيل (بدون إثبات تحويل حالياً)</option>
              <option value="other">سبب إداري آخر</option>
            </select>
          </div>
        )}

        <div>
          <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 800, color: '#0f172a', marginBottom: '4px' }}>
            {t('delivery_reps.van_financial_ledger_admin_tab.s77', 'ملاحظات ومبررات التسوية:')}
            {settleMethod === 'waiver' && <span style={{ color: '#dc2626' }}> *</span>}
          </label>
          <textarea
            value={settleNotes}
            onChange={(e) => setSettleNotes(e.target.value)}
            placeholder={
              settleMethod === 'cash'
                ? t('delivery_reps.van_financial_ledger_admin_tab.s78', 'مثال: تم التوريد نقداً لأمين الخزينة...')
                : t('delivery_reps.van_financial_ledger_admin_tab.s79', 'اكتب سبباً تفصيلياً واضحاً (6 أحرف على الأقل)...')
            }
            rows={2}
            style={{
              width: '100%',
              borderRadius: '6px',
              border: '1px solid #cbd5e1',
              padding: '8px 10px',
              fontSize: '12px',
              boxSizing: 'border-box',
              fontFamily: 'inherit',
            }}
          />
          {reasonTooShort && (
            <div style={{ fontSize: '11px', color: '#dc2626', marginTop: '3px' }}>
              سبب الإعفاء التفصيلي إلزامي (6 أحرف على الأقل — لا يُقبل سبب مختصر من كلمة واحدة).
            </div>
          )}
        </div>

        {settleMethod === 'waiver' && (
          <>
            <div>
              <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                رابط مستند أو دليل مرفق (اختياري):
              </label>
              <input
                type="text"
                value={evidenceUrl}
                onChange={(e) => setEvidenceUrl(e.target.value)}
                placeholder="https://... (اختياري)"
                style={{
                  width: '100%',
                  height: '32px',
                  borderRadius: '6px',
                  border: '1px solid #cbd5e1',
                  padding: '0 8px',
                  fontSize: '12px',
                  boxSizing: 'border-box',
                }}
              />
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: '#334155', cursor: 'pointer' }}>
              <input type="checkbox" checked={soloAck} onChange={(e) => setSoloAck(e.target.checked)} />
              <span>أقر بتسجيل هذا الإعفاء كخسارة على المنشأة وإخطار سجل التدقيق ورادار المالك.</span>
            </label>
          </>
        )}

        <div style={{ display: 'flex', gap: '8px', marginTop: '4px' }}>
          <Button
            variant="primary"
            onClick={() =>
              settleMutation.mutate({
                id: settleModalItem.id,
                method: settleMethod,
                notes: trimmedReason || undefined,
                reason: settleMethod === 'waiver' ? trimmedReason || undefined : undefined,
                waiverReasonCode: settleMethod === 'waiver' ? waiverReasonCode : undefined,
                evidenceUrl: settleMethod === 'waiver' ? evidenceUrl.trim() || undefined : undefined,
                soloOverrideAcknowledged: settleMethod === 'waiver' ? soloAck : undefined,
              })
            }
            disabled={settleMutation.isPending || reasonTooShort}
            style={{
              flex: 1,
              height: '36px',
              backgroundColor: settleMethod === 'cash' ? '#16a34a' : '#170e5e',
              fontSize: '12.5px',
              fontWeight: 800,
            }}
          >
            {settleMutation.isPending
              ? t('delivery_reps.van_financial_ledger_admin_tab.s80', 'جاري الحفظ...')
              : settleMethod === 'cash'
                ? t('delivery_reps.van_financial_ledger_admin_tab.s81', 'تأكيد استلام النقدية وإصدار السند')
                : t('delivery_reps.van_financial_ledger_admin_tab.s82', 'اعتماد الإعفاء والتسوية')}
          </Button>
          <Button variant="secondary" onClick={() => setSettleModalItem(null)} style={{ height: '36px' }}>
            {t('delivery_reps.van_financial_ledger_admin_tab.s83', 'إلغاء')}
          </Button>
        </div>
      </div>
    </StandardDialog>
  );
}
