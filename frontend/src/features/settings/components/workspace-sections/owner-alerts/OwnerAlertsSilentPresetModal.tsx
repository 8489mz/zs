import { useEffect, useState } from 'react';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { EyeOffIcon, LockIcon, RotateCcwIcon } from '@/shared/components/icons/AppIcons';
import { ownerAlertsApi, type SilentPresetPreviewResponse } from '@/features/settings/api/owner-alerts.api';

interface OwnerAlertsSilentPresetModalProps {
  open: boolean;
  onClose: () => void;
  currencySymbol: string;
  onApplied: () => void;
}

const INPUT_STYLE = {
  width: '92px',
  height: '32px',
  padding: '0 8px',
  borderRadius: '6px',
  border: '1px solid #cbd5e1',
  textAlign: 'center' as const,
  fontWeight: 700,
  fontSize: '0.82rem',
};

export function OwnerAlertsSilentPresetModal({
  open,
  onClose,
  currencySymbol,
  onApplied,
}: OwnerAlertsSilentPresetModalProps) {
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState<SilentPresetPreviewResponse | null>(null);
  const [discountHardCapPct, setDiscountHardCapPct] = useState(40);
  const [cashRefundHardCap, setCashRefundHardCap] = useState(2000);
  const [manualDiscountAlertPct, setManualDiscountAlertPct] = useState(10);
  const [returnAlertThreshold, setReturnAlertThreshold] = useState(200);
  const [grantPerms, setGrantPerms] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    ownerAlertsApi
      .previewSilentPreset()
      .then((res) => {
        setPreview(res);
        setDiscountHardCapPct(res.recommended.discountHardCapPct);
        setCashRefundHardCap(res.recommended.cashRefundHardCap);
        setManualDiscountAlertPct(res.recommended.manualDiscountAlertPct);
        setReturnAlertThreshold(res.recommended.returnAlertThreshold);
        setGrantPerms(false);
      })
      .catch((err) => {
        toast.error(err instanceof Error ? err.message : 'تعذر تحميل معاينة وضع المراقبة الصامتة');
        onClose();
      })
      .finally(() => setLoading(false));
  }, [open, onClose]);

  const handleApply = async () => {
    setSubmitting(true);
    try {
      const res = await ownerAlertsApi.applySilentPreset({
        discountHardCapPct,
        cashRefundHardCap,
        manualDiscountAlertPct,
        returnAlertThreshold,
        grantSafeCashierOperationalPerms: grantPerms,
      });
      toast.success(
        res.updatedCashiersCount > 0
          ? `تم تفعيل وضع المراقبة الصامتة وتحديث صلاحيات التشغيل لـ ${res.updatedCashiersCount} كاشير.`
          : 'تم تفعيل وضع المراقبة الصامتة وحفظ لقطة الاستعادة بنجاح.',
      );
      onApplied();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر تفعيل وضع المراقبة الصامتة');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevert = async () => {
    setSubmitting(true);
    try {
      await ownerAlertsApi.revertSilentPreset();
      toast.success('تمت استعادة حدود الكاشير السابقة بنجاح.');
      onApplied();
      onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'تعذر استعادة الإعدادات السابقة');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <StandardDialog
      open={open}
      onClose={onClose}
      title="وضع المراقبة الصامتة (Silent Monitoring Preset)"
      subtitle="يفصل حد المنع عن حد التنبيه ليبقى الكاشير سلساً مع تنبيه فوري صامت للمالك على تليجرام."
      width="min(760px, 95vw)"
      minHeight="440px"
      loading={loading}
      compact
      footerActions={
        <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', width: '100%' }}>
          {preview?.canRevert && (
            <Button type="button" variant="secondary" disabled={submitting} onClick={handleRevert}>
              <RotateCcwIcon size={14} />
              <span>استعادة الحدود السابقة</span>
            </Button>
          )}
          <Button type="button" variant="secondary" onClick={onClose}>
            إلغاء
          </Button>
          <Button type="button" variant="primary" disabled={submitting || !preview?.canApply} onClick={handleApply}>
            <EyeOffIcon size={15} />
            <span>{submitting ? 'جاري التطبيق...' : 'تفعيل وضع المراقبة الصامتة'}</span>
          </Button>
        </div>
      }
    >
      {preview && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {!preview.canApply && (
            <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', fontSize: '0.8rem', fontWeight: 600 }}>
              يجب ربط حساب تليجرام نشط واحد على الأقل قبل تفعيل وضع المراقبة الصامتة.
            </div>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
            <div style={{ padding: '12px', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0' }}>
              <div style={{ fontWeight: 700, fontSize: '0.84rem', color: '#0f172a', marginBottom: '8px' }}>
                حدود المنع في الكاشير (Hard Caps)
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', fontSize: '0.8rem' }}>
                <span>سقف الخصم/السعر بدون PIN (%)</span>
                <input inputMode="decimal" type="number" min={10} max={50} style={INPUT_STYLE} value={discountHardCapPct} onChange={(e) => setDiscountHardCapPct(Number(e.target.value || 40))} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem' }}>
                <span>سقف المرتجع النقدي بدون PIN ({currencySymbol})</span>
                <input inputMode="decimal" type="number" min={200} max={100000} step={100} style={INPUT_STYLE} value={cashRefundHardCap} onChange={(e) => setCashRefundHardCap(Number(e.target.value || 2000))} />
              </div>
            </div>

            <div style={{ padding: '12px', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0' }}>
              <div style={{ fontWeight: 700, fontSize: '0.84rem', color: '#170e5e', marginBottom: '8px' }}>
                حدود التنبيه الصامت على تليجرام (Soft Alerts)
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', fontSize: '0.8rem' }}>
                <span>تنبيه خصم/تعديل سعر من (%)</span>
                <input inputMode="decimal" type="number" min={1} max={50} style={INPUT_STYLE} value={manualDiscountAlertPct} onChange={(e) => setManualDiscountAlertPct(Number(e.target.value || 10))} />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem' }}>
                <span>تنبيه مرتجع مبيعات من ({currencySymbol})</span>
                <input inputMode="decimal" type="number" min={0} max={50000} step={50} style={INPUT_STYLE} value={returnAlertThreshold} onChange={(e) => setReturnAlertThreshold(Number(e.target.value || 200))} />
              </div>
            </div>
          </div>

          <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '10px 12px', borderRadius: '10px', border: '1px solid #cbd5e1', background: '#ffffff', cursor: 'pointer', fontSize: '0.8rem' }}>
            <input type="checkbox" checked={grantPerms} onChange={(e) => setGrantPerms(e.target.checked)} style={{ marginTop: '3px', accentColor: '#170e5e' }} />
            <span>
              <strong>اختياري:</strong> منح الكاشيرات النشطين ({preview.activeCashiersCount}) صلاحيات التشغيل (الخصم، تعديل السعر، المرتجعات) دون المساس بصلاحيات الإدارة أو المحاسبة أو تعديل الفواتير.
            </span>
          </label>

          <div style={{ padding: '10px 12px', borderRadius: '10px', background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: '0.78rem', color: '#334155' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 700, color: '#0f172a', marginBottom: '4px' }}>
              <LockIcon size={14} color="#170e5e" />
              <span>الحماية الثابتة (تبقى مقفولة دائماً):</span>
            </div>
            <ul style={{ margin: 0, paddingInlineStart: '18px', lineHeight: 1.6 }}>
              {preview.recommended.lockedProtections.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </StandardDialog>
  );
}
