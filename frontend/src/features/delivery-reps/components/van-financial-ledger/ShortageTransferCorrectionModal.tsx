import { useMemo, useState } from 'react';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { formatCurrency, todayLocalDateKey } from '@/lib/format';
import { DecimalTextInput, parseDecimalInput } from '@/shared/ui/decimal-input';
import { useStableIdempotencyKey } from '@/shared/hooks/use-stable-idempotency-key';

interface ShortageTransferCorrectionModalProps {
  open: boolean;
  onClose: () => void;
  item: {
    id: number;
    repName: string;
    tripId: number | null;
    amount: number;
    correctableTransferRemaining: number;
    status: string;
  };
  cashCollections: Array<{ id: number; customerId: number | null; customerName: string; amount: number; createdAt: string }>;
  cashSales: Array<{ id: number; docNo: string; customerId: number | null; customerName: string; total: number; createdAt: string }>;
  isSubmitting: boolean;
  onSubmit: (vars: {
    payload: {
      amount: number;
      transferChannel: 'instapay' | 'wallet' | 'bank_transfer' | 'owner_personal' | 'clearing';
      transferReference: string;
      transferDate?: string;
      linkedCustomerPaymentId?: number;
      linkedSaleId?: number;
      linkedCustomerId?: number;
      evidenceUrl?: string;
      evidenceBase64?: string;
      evidenceFilename?: string;
      evidenceMimeType?: string;
      allowDuplicateEvidenceWithReason?: boolean;
      priorYearCreditAccountCode?: '7100' | '3200';
      reason: string;
    };
    idempotencyKey: string;
  }) => Promise<any>;
}

export function ShortageTransferCorrectionModal({
  open,
  onClose,
  item,
  cashCollections,
  cashSales,
  isSubmitting,
  onSubmit,
}: ShortageTransferCorrectionModalProps) {
  const maxAmount = Number(item.correctableTransferRemaining || item.amount || 0);
  const [amount, setAmount] = useState(() => String(maxAmount));
  const [transferChannel, setTransferChannel] = useState<
    'instapay' | 'wallet' | 'bank_transfer' | 'owner_personal' | 'clearing'
  >('instapay');
  const [transferReference, setTransferReference] = useState('');
  const [transferDate, setTransferDate] = useState(() => todayLocalDateKey());
  const [linkedDoc, setLinkedDoc] = useState('');
  const [evidenceUrl, setEvidenceUrl] = useState('');
  const [evidenceBase64, setEvidenceBase64] = useState('');
  const [evidenceFilename, setEvidenceFilename] = useState('');
  const [evidenceMimeType, setEvidenceMimeType] = useState('');
  const [allowDuplicateEvidence, setAllowDuplicateEvidence] = useState(false);
  const [priorYearCode, setPriorYearCode] = useState<'7100' | '3200'>('7100');
  const [reason, setReason] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const idempotency = useStableIdempotencyKey();

  const parsedAmount = parseDecimalInput(amount);
  const numericAmount = parsedAmount.ok && parsedAmount.value !== null ? parsedAmount.value : 0;

  const debitAccountPreview = useMemo(() => {
    if (transferChannel === 'owner_personal') return '3150 - جاري الشريك / حساب شخصي للمالك (لا يمس كشف حساب البنك)';
    if (transferChannel === 'clearing') return '1125 - محافظ إلكترونية وتحويلات تحت التسوية';
    return '1120 - البنك / التحويلات الإلكترونية (+ سطر خزينة مطابق للتوازن)';
  }, [transferChannel]);

  const handleFileChange = (file: File | null) => {
    if (!file) {
      setEvidenceBase64('');
      setEvidenceFilename('');
      setEvidenceMimeType('');
      return;
    }
    if (file.size > 3 * 1024 * 1024) {
      setErrorMsg('حجم ملف الإثبات يتجاوز 3 ميجابايت — يرجى ضغط الصورة أو استخدام رابط.');
      return;
    }
    setErrorMsg('');
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      setEvidenceBase64(result);
      setEvidenceFilename(file.name);
      setEvidenceMimeType(file.type || 'image/jpeg');
    };
    reader.readAsDataURL(file);
  };

  const handleConfirm = async () => {
    setErrorMsg('');
    if (!(numericAmount > 0) || numericAmount > maxAmount + 0.01) {
      setErrorMsg(`المبلغ يجب أن يكون أكبر من صفر وألا يتجاوز ${formatCurrency(maxAmount)}.`);
      return;
    }
    if (transferReference.trim().length < 3) {
      setErrorMsg('مرجع التحويل (رقم العملية) إلزامي لمنع احتساب نفس التحويل مرتين.');
      return;
    }
    if (reason.trim().length < 5) {
      setErrorMsg('يرجى كتابة سبب التصحيح بوضوح (5 أحرف على الأقل).');
      return;
    }

    let linkedCustomerPaymentId: number | undefined;
    let linkedSaleId: number | undefined;
    let linkedCustomerId: number | undefined;
    if (linkedDoc.startsWith('cp:')) {
      const cpId = Number(linkedDoc.slice(3));
      linkedCustomerPaymentId = cpId;
      const found = cashCollections.find((c) => c.id === cpId);
      if (found?.customerId) linkedCustomerId = found.customerId;
    } else if (linkedDoc.startsWith('sale:')) {
      const sId = Number(linkedDoc.slice(5));
      linkedSaleId = sId;
      const found = cashSales.find((s) => s.id === sId);
      if (found?.customerId) linkedCustomerId = found.customerId;
    }

    const payload = {
      amount: numericAmount,
      transferChannel,
      transferReference: transferReference.trim(),
      transferDate: transferDate || undefined,
      linkedCustomerPaymentId,
      linkedSaleId,
      linkedCustomerId,
      evidenceUrl: evidenceUrl.trim() || undefined,
      evidenceBase64: evidenceBase64 || undefined,
      evidenceFilename: evidenceFilename || undefined,
      evidenceMimeType: evidenceMimeType || undefined,
      allowDuplicateEvidenceWithReason: allowDuplicateEvidence || undefined,
      priorYearCreditAccountCode: priorYearCode,
      reason: reason.trim(),
    };

    try {
      await idempotency.run(
        (key) => onSubmit({ payload, idempotencyKey: key }),
        {
          scope: `van:shortage-transfer-correction:${item.id}`,
          fingerprint: JSON.stringify({
            id: item.id,
            amount: payload.amount,
            ref: payload.transferReference,
            channel: payload.transferChannel,
          }),
        },
      );
      toast.success('تم تصحيح العجز كتحويل إلكتروني مُثبت وترحيل القيود المحاسبية بنجاح.');
      onClose();
    } catch (err: any) {
      const msg = err?.message || 'تعذر تنفيذ التصحيح المحاسبي للتحويل.';
      setErrorMsg(msg);
      toast.error(msg);
    }
  };

  return (
    <StandardDialog
      open={open}
      onClose={() => {
        if (!isSubmitting) onClose();
      }}
      compact
      maxWidth="920px"
      title={`تصحيح عجز #${item.id}: المبلغ وصل تحويلًا إلكترونياً`}
      subtitle={`المندوب: ${item.repName}${item.tripId ? ` • رحلة #${item.tripId}` : ''} • المتاح للتصحيح: ${formatCurrency(maxAmount)}`}
      footerActions={
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', width: '100%' }}>
          <Button type="button" variant="secondary" onClick={onClose} disabled={isSubmitting}>
            إلغاء
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={isSubmitting}
            onClick={handleConfirm}
            style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', fontWeight: 700 }}
          >
            {isSubmitting ? 'جاري الترحيل المحاسبي...' : 'اعتماد التصحيح وترحيل القيود'}
          </Button>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
        {errorMsg && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: '8px',
              backgroundColor: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#991b1b',
              fontSize: '12.5px',
              fontWeight: 700,
            }}
          >
            {errorMsg}
          </div>
        )}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '14px' }}>
          {/* Column 1: Transfer Data */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                  مبلغ التحويل <span style={{ color: '#dc2626' }}>*</span>
                </label>
                <DecimalTextInput
                  aria-label="مبلغ التحويل"
                  step="0.01"
                  value={amount}
                  onValueChange={(next) => setAmount(next)}
                  style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 10px', fontSize: '13px', boxSizing: 'border-box' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                  تاريخ وصول التحويل
                </label>
                <input
                  type="date"
                  value={transferDate}
                  onChange={(e) => setTransferDate(e.target.value)}
                  style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 10px', fontSize: '13px', boxSizing: 'border-box' }}
                />
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                جهة ومكان وصول التحويل الفعلي <span style={{ color: '#dc2626' }}>*</span>
              </label>
              <select
                value={transferChannel}
                onChange={(e) =>
                  setTransferChannel(
                    e.target.value as 'instapay' | 'wallet' | 'bank_transfer' | 'owner_personal' | 'clearing',
                  )
                }
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 10px', fontSize: '12.5px', backgroundColor: '#ffffff' }}
              >
                <option value="instapay">إنستاباي — حساب الشركة (1120)</option>
                <option value="wallet">محفظة إلكترونية — حساب الشركة (1120)</option>
                <option value="bank_transfer">تحويل بنكي مباشر — بنك الشركة (1120)</option>
                <option value="owner_personal">حساب شخصي لصاحب الشغل (3150 - جاري الشريك / لا يمس البنك)</option>
                <option value="clearing">محفظة عمل مستقلة / تحويلات تحت التسوية (1125)</option>
              </select>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                مرجع التحويل (رقم العملية البنكية / إنستاباي) <span style={{ color: '#dc2626' }}>*</span>
              </label>
              <input
                type="text"
                value={transferReference}
                onChange={(e) => setTransferReference(e.target.value)}
                placeholder="مثال: IPN-261226-984321 (يُفحص تلقائياً لمنع التكرار)"
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 10px', fontSize: '12.5px', boxSizing: 'border-box' }}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                ربط بالتحصيل أو الفاتورة الأصلية التي سُجّلت كاش (اختياري)
              </label>
              <select
                value={linkedDoc}
                onChange={(e) => setLinkedDoc(e.target.value)}
                style={{ width: '100%', height: '34px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 10px', fontSize: '12px', backgroundColor: '#ffffff' }}
              >
                <option value="">— بدون ربط بمستند مفرد (تحويل مجمّع / عام على الرحلة) —</option>
                {cashCollections.map((c) => (
                  <option key={`cp:${c.id}`} value={`cp:${c.id}`}>
                    تحصيل كاش #{c.id} — {c.customerName} — {formatCurrency(c.amount)}
                  </option>
                ))}
                {cashSales.map((s) => (
                  <option key={`sale:${s.id}`} value={`sale:${s.id}`}>
                    فاتورة كاش {s.docNo} — {s.customerName} — {formatCurrency(s.total)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Column 2: Evidence + Reason + Live Accounting Preview */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                إثبات التحويل (صورة رسالة التحويل / كشف حساب)
              </label>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <input
                  type="file"
                  accept="image/*,application/pdf"
                  onChange={(e) => handleFileChange(e.target.files?.[0] || null)}
                  style={{ flex: 1, fontSize: '12px' }}
                />
                {evidenceFilename && (
                  <span style={{ fontSize: '11px', color: '#15803d', fontWeight: 700 }}>{evidenceFilename}</span>
                )}
              </div>
              <input
                type="text"
                value={evidenceUrl}
                onChange={(e) => setEvidenceUrl(e.target.value)}
                placeholder="أو الصق رابط ملف الإثبات (اختياري عند رفع صورة)"
                style={{ width: '100%', height: '32px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 10px', fontSize: '12px', marginTop: '6px', boxSizing: 'border-box' }}
              />
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: '#475569', marginTop: '5px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={allowDuplicateEvidence}
                  onChange={(e) => setAllowDuplicateEvidence(e.target.checked)}
                />
                <span>كشف حساب مجمّع لأكثر من عملية (السماح بمرفق مشترك)</span>
              </label>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' }}>
                سبب التصحيح <span style={{ color: '#dc2626' }}>*</span>
              </label>
              <textarea
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="مثال: ثبت ورود تحويل إنستاباي من العميل بنفس المبلغ وسجّله المندوب كاش بالخطأ..."
                style={{ width: '100%', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '7px 10px', fontSize: '12.5px', boxSizing: 'border-box', fontFamily: 'inherit' }}
              />
            </div>

            {item.status === 'waived' && (
              <div>
                <label style={{ display: 'block', fontSize: '11.5px', fontWeight: 700, color: '#475569', marginBottom: '4px' }}>
                  في حال كانت السنة المالية للإعفاء مقفلة:
                </label>
                <select
                  value={priorYearCode}
                  onChange={(e) => setPriorYearCode(e.target.value as '7100' | '3200')}
                  style={{ width: '100%', height: '32px', border: '1px solid #cbd5e1', borderRadius: '7px', padding: '0 8px', fontSize: '12px', backgroundColor: '#ffffff' }}
                >
                  <option value="7100">7100 - إيرادات استرداد خسائر سنوات سابقة (موصى به)</option>
                  <option value="3200">3200 - الأرباح المحتجزة / تسويات سنوات سابقة (للمبالغ الجوهرية)</option>
                </select>
              </div>
            )}

            {/* Live Accounting Impact Preview */}
            <div
              style={{
                padding: '10px 12px',
                borderRadius: '8px',
                backgroundColor: '#f8fafc',
                border: '1px solid #e2e8f0',
                fontSize: '11.5px',
                color: '#334155',
                lineHeight: 1.55,
              }}
            >
              <div style={{ fontWeight: 800, color: '#170e5e', marginBottom: '4px' }}>
                معاينة الأثر المحاسبي (بتاريخ اليوم — بدون حذف القيود القديمة):
              </div>
              {item.status === 'waived' && (
                <div>
                  1) <strong>قيد عكس الإعفاء:</strong> مدين 1160 عهدة المندوب ({formatCurrency(numericAmount || 0)}) / دائن 7200 خسائر التسوية (أو {priorYearCode} إذا كانت السنة مقفلة).
                </div>
              )}
              <div>
                {item.status === 'waived' ? '2) ' : '1) '}
                <strong>قيد إثبات التحويل:</strong> مدين {debitAccountPreview} ({formatCurrency(numericAmount || 0)}) / دائن 1160 عهدة المندوب.
              </div>
            </div>
          </div>
        </div>
      </div>
    </StandardDialog>
  );
}
