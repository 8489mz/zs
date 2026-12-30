import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { CustomSelect } from '@/shared/ui/custom-select';
import { CopyIcon, ShieldCheckIcon, ClockIcon, CheckIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { vanSalesApi } from '../../api/van-sales.api';

export interface VanDiscountOtpDialogProps {
  open: boolean;
  onClose: () => void;
  reps: Array<{ id: number; name: string }>;
}

const TTL_OPTIONS = [
  { value: '15', label: '15 دقيقة (موصى به)' },
  { value: '30', label: '30 دقيقة' },
  { value: '60', label: '60 دقيقة' },
];

const STATUS_BADGE: Record<'active' | 'consumed' | 'revoked' | 'expired', { label: string; bg: string; color: string }> = {
  active: { label: 'نشط', bg: '#dcfce7', color: '#166534' },
  consumed: { label: 'مُستخدم', bg: '#e0e7ff', color: '#1e3a8a' },
  revoked: { label: 'مُلغى', bg: '#fee2e2', color: '#991b1b' },
  expired: { label: 'منتهي', bg: '#f1f5f9', color: '#64748b' },
};

const LABEL_STYLE = { display: 'block', fontSize: '12px', fontWeight: 700, color: '#1e293b', marginBottom: '4px' } as const;
const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, monospace';

function formatOtpCode(code: string): string {
  const clean = String(code || '').replace(/\s+/g, '');
  return clean.length === 6 ? `${clean.slice(0, 3)} ${clean.slice(3)}` : clean;
}

function formatShortTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleTimeString('ar-EG-u-nu-latn', { hour: '2-digit', minute: '2-digit' });
}

export function VanDiscountOtpDialog({ open, onClose, reps }: VanDiscountOtpDialogProps) {
  const queryClient = useQueryClient();
  const [selectedRepId, setSelectedRepId] = useState<string>('all');
  const [ttlMinutes, setTtlMinutes] = useState<string>('15');
  const [reason, setReason] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [revokingId, setRevokingId] = useState<number | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [generatedOtp, setGeneratedOtp] = useState<{
    id: number;
    code: string;
    repName: string | null;
    ttlMinutes: number;
    expiresAt: string;
  } | null>(null);

  const listQuery = useQuery({
    queryKey: ['van-discount-approval-otps'],
    queryFn: () => vanSalesApi.listDiscountApprovalOtps(25),
    enabled: open,
  });

  const repOptions = [{ value: 'all', label: 'أي مندوب في المنشأة' }, ...reps.map((r) => ({ value: String(r.id), label: r.name }))];

  const handleGenerate = async () => {
    setIsGenerating(true);
    setCopiedCode(false);
    try {
      const res = await vanSalesApi.generateDiscountApprovalOtp({
        repId: selectedRepId !== 'all' ? Number(selectedRepId) : undefined,
        ttlMinutes: Number(ttlMinutes) || 15,
        reason: reason.trim() || undefined,
      });
      setGeneratedOtp({
        id: res.otp.id,
        code: res.otp.code,
        repName: res.otp.repName,
        ttlMinutes: res.otp.ttlMinutes,
        expiresAt: res.otp.expiresAt,
      });
      setReason('');
      toast.success('تم توليد كود الموافقة لمرة واحدة (OTP) بنجاح');
      await queryClient.invalidateQueries({ queryKey: ['van-discount-approval-otps'] });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'تعذر توليد كود الموافقة');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleCopyCode = async () => {
    if (!generatedOtp?.code) return;
    try {
      await navigator.clipboard.writeText(generatedOtp.code);
      setCopiedCode(true);
      toast.success('تم نسخ الكود — أمْلِه للمندوب بالتليفون');
    } catch {
      toast.error('تعذر النسخ التلقائي — انقل الأرقام يدوياً');
    }
  };

  const handleRevoke = async (id: number) => {
    setRevokingId(id);
    try {
      await vanSalesApi.revokeDiscountApprovalOtp(id);
      if (generatedOtp?.id === id) setGeneratedOtp(null);
      toast.success('تم إلغاء كود الموافقة بنجاح');
      await queryClient.invalidateQueries({ queryKey: ['van-discount-approval-otps'] });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'تعذر إلغاء الكود');
    } finally {
      setRevokingId(null);
    }
  };

  const items = listQuery.data?.items || [];

  return (
    <StandardDialog
      open={open}
      onClose={onClose}
      title="توليد كود موافقة خصم لمرة واحدة (OTP)"
      subtitle="كود من 6 أرقام يعمل على فاتورة واحدة فقط ثم يُلغى تلقائياً — بدون مشاركة باسورد أو رمز ثابت"
      width="min(880px, 95vw)"
      minHeight="min(460px, 80vh)"
      compact
    >
      <div dir="rtl" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1.15fr)', gap: '14px', alignItems: 'start' }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '10px', padding: '12px' }}>
          <div>
            <label style={LABEL_STYLE}>المندوب المستفيد (اختياري)</label>
            <CustomSelect value={selectedRepId} onChange={setSelectedRepId} options={repOptions} placeholder="أي مندوب في المنشأة" />
          </div>

          <div>
            <label style={LABEL_STYLE}>مدة الصلاحية</label>
            <CustomSelect value={ttlMinutes} onChange={setTtlMinutes} options={TTL_OPTIONS} placeholder="15 دقيقة" />
          </div>

          <div>
            <label style={LABEL_STYLE}>السبب أو اسم العميل (اختياري للتوثيق)</label>
            <input
              type="text"
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="مثال: خصم جملة خاص لعميل ماركت النيل"
              style={{ width: '100%', height: '36px', padding: '6px 10px', fontSize: '12.5px', border: '1px solid #cbd5e1', borderRadius: '8px', backgroundColor: '#ffffff', boxSizing: 'border-box' }}
            />
          </div>

          <button
            type="button"
            disabled={isGenerating}
            onClick={() => void handleGenerate()}
            style={{
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '7px',
              width: '100%', height: '38px', backgroundColor: '#170e5e', color: '#ffffff',
              border: 'none', borderRadius: '8px', fontSize: '13px', fontWeight: 700,
              cursor: isGenerating ? 'not-allowed' : 'pointer', opacity: isGenerating ? 0.7 : 1,
            }}
          >
            <ShieldCheckIcon size={16} color="#ffffff" />
            {isGenerating ? 'جارٍ التوليد...' : 'توليد كود لمرة واحدة (6 أرقام)'}
          </button>

          {generatedOtp && (
            <div data-testid="generated-discount-otp-box" style={{ backgroundColor: '#ffffff', border: '1.5px solid #170e5e', borderRadius: '10px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '6px', textAlign: 'center' }}>
              <div style={{ fontSize: '11.5px', fontWeight: 700, color: '#475569' }}>
                كود الموافقة الصالح لمرة واحدة {generatedOtp.repName ? `— للمندوب ${generatedOtp.repName}` : '(لأي مندوب)'}
              </div>
              <div dir="ltr" style={{ fontSize: '26px', fontWeight: 800, letterSpacing: '4px', color: '#170e5e', fontFamily: MONO_FONT }}>
                {formatOtpCode(generatedOtp.code)}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
                <button
                  type="button"
                  onClick={() => void handleCopyCode()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', padding: '5px 12px', borderRadius: '7px', border: '1px solid #cbd5e1', backgroundColor: '#f8fafc', color: '#0f172a', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}
                >
                  {copiedCode ? <CheckIcon size={14} color="#166534" /> : <CopyIcon size={14} color="#170e5e" />}
                  {copiedCode ? 'تم النسخ' : 'نسخ الكود'}
                </button>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '11.5px', color: '#64748b', fontWeight: 600 }}>
                  <ClockIcon size={13} color="#64748b" />
                  ينتهي {formatShortTime(generatedOtp.expiresAt)}
                </span>
              </div>
              <div style={{ fontSize: '11px', color: '#64748b' }}>
                الكود لا يُعرض مرة أخرى بعد إغلاق النافذة ويُستهلك تلقائياً على فاتورة واحدة فقط.
              </div>
            </div>
          )}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', border: '1px solid #e2e8f0', borderRadius: '10px', backgroundColor: '#ffffff', overflow: 'hidden' }}>
          <div style={{ padding: '9px 12px', backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0', fontSize: '12.5px', fontWeight: 800, color: '#0f172a', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <span>سجل الأكواد الأخيرة ({items.length})</span>
            <span style={{ fontSize: '11px', fontWeight: 600, color: '#64748b' }}>مشفّرة ولا يظهر منها إلا آخر رقمين</span>
          </div>

          <div className="thin-scrollbar" style={{ height: '285px', maxHeight: '285px', overflowY: 'auto', padding: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {listQuery.isLoading ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#64748b', fontSize: '12.5px' }}>
                جارٍ تحميل سجل الأكواد...
              </div>
            ) : items.length === 0 ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', color: '#64748b', fontSize: '12.5px', textAlign: 'center', padding: '16px' }}>
                لا توجد أكواد موافقة خصم صادرة بعد — اضغط «توليد كود لمرة واحدة» عند الحاجة.
              </div>
            ) : (
              items.map((item) => {
                const badge = STATUS_BADGE[item.status] || STATUS_BADGE.expired;
                return (
                  <div
                    key={item.id}
                    style={{
                      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
                      padding: '8px 10px', borderRadius: '8px', fontSize: '12px',
                      border: item.status === 'active' ? '1px solid #bbf7d0' : '1px solid #e2e8f0',
                      backgroundColor: item.status === 'active' ? '#f0fdf4' : '#ffffff',
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span dir="ltr" style={{ fontWeight: 800, color: '#0f172a', fontFamily: MONO_FONT }}>••••{item.codeHint}</span>
                        <span style={{ backgroundColor: badge.bg, color: badge.color, borderRadius: '999px', padding: '2px 8px', fontSize: '11px', fontWeight: 700 }}>{badge.label}</span>
                        <span style={{ color: '#475569', fontWeight: 600 }}>{item.repName ? `المندوب: ${item.repName}` : 'أي مندوب'}</span>
                      </div>
                      <div style={{ color: '#64748b', fontSize: '11px', marginTop: '3px' }}>
                        بواسطة {item.createdByName}
                        {item.consumedDocNo ? ` • اُستخدم في فاتورة ${item.consumedDocNo}` : ` • ينتهي ${formatShortTime(item.expiresAt)}`}
                        {item.reason ? ` • ${item.reason}` : ''}
                      </div>
                    </div>
                    {item.status === 'active' && (
                      <button
                        type="button"
                        disabled={revokingId === item.id}
                        onClick={() => void handleRevoke(item.id)}
                        style={{ padding: '4px 10px', borderRadius: '7px', border: '1px solid #fca5a5', backgroundColor: '#ffffff', color: '#991b1b', fontSize: '11.5px', fontWeight: 700, cursor: 'pointer', flexShrink: 0 }}
                      >
                        {revokingId === item.id ? '...' : 'إلغاء'}
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </StandardDialog>
  );
}
