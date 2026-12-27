import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { activationApi } from '@/shared/api/activation';
import { DialogShell } from '@/shared/components/dialog-shell';
import { CheckIcon, CopyIcon, LockIcon, ShieldCheckIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { Button } from '@/shared/ui/button';
import { getErrorMessage } from '@/lib/errors';
import { useAuthStore } from '@/stores/auth-store';

function formatGraceDays(days: number | null | undefined): string {
  if (typeof days !== 'number' || days <= 1) return 'متبقي يوم واحد';
  if (days === 2) return 'متبقي يومان';
  if (days <= 10) return `متبقي ${days} أيام`;
  return `متبقي ${days} يوماً`;
}

export function DesktopLicenseActivationModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const activationStatus = useAuthStore((state) => state.activationStatus);
  const setAppGate = useAuthStore((state) => state.setAppGate);
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const requestCode = activationStatus?.requestCode || activationStatus?.machineId || '';

  async function handleCopy() {
    if (!requestCode) return;
    try {
      await navigator.clipboard?.writeText(requestCode);
      setCopied(true);
      toast.success('تم نسخ رمز الجهاز');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      toast.error('تعذر النسخ التلقائي، انسخ الرمز يدوياً');
    }
  }

  async function handleSubmit() {
    if (!code.trim()) {
      setError('أدخل كود التفعيل أولاً.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const updated = await activationApi.activate(code.trim());
      setAppGate('ready', updated);
      setCode('');
      onClose();
      toast.success('تم تثبيت الترخيص الدائم لهذا الجهاز بنجاح');
    } catch (err) {
      setError(getErrorMessage(err, 'تعذر التحقق من كود التفعيل. تأكد من لصق الكود بالكامل.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <DialogShell open={true} onClose={() => !submitting && onClose()} width="620px">
      <div className="standard-dialog-header" dir="rtl">
        <div>
          <h3 className="standard-dialog-title">تثبيت كود الترخيص الدائم للجهاز</h3>
          <p className="standard-dialog-subtitle">
            انسخ رمز طلب الجهاز وأرسله للإدارة، ثم الصق الكود المعتمد هنا لربط النسخة رسمياً بهذا الجهاز.
          </p>
        </div>
        <button
          type="button"
          className="standard-dialog-close-btn"
          onClick={() => !submitting && onClose()}
          aria-label="إغلاق"
        >
          <XIcon size={18} />
        </button>
      </div>
      <div className="standard-dialog-body" dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <div>
          <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#1e293b', marginBottom: '6px' }}>
            رمز طلب هذا الجهاز
          </div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '10px',
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: '10px',
              padding: '10px 12px',
            }}
          >
            <span
              dir="ltr"
              style={{
                flex: 1,
                fontFamily: 'Consolas, monospace',
                fontSize: '12.5px',
                fontWeight: 700,
                color: '#0f172a',
                wordBreak: 'break-all',
                userSelect: 'all',
              }}
            >
              {requestCode || 'غير متاح'}
            </span>
            <Button type="button" variant="secondary" disabled={!requestCode} onClick={() => void handleCopy()}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                <span>{copied ? 'تم النسخ' : 'نسخ الرمز'}</span>
              </span>
            </Button>
          </div>
        </div>

        <div>
          <div style={{ fontSize: '12.5px', fontWeight: 700, color: '#1e293b', marginBottom: '6px' }}>
            كود التفعيل المعتمد
          </div>
          <textarea
            rows={4}
            dir="ltr"
            value={code}
            onChange={(e) => {
              setError(null);
              setCode(e.target.value);
            }}
            placeholder="الصق كود التفعيل هنا..."
            style={{
              width: '100%',
              borderRadius: '10px',
              border: '1px solid #cbd5e1',
              padding: '10px 12px',
              fontFamily: 'Consolas, monospace',
              fontSize: '12.5px',
              resize: 'none',
            }}
          />
        </div>

        {error ? (
          <div
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#b91c1c',
              borderRadius: '8px',
              padding: '8px 12px',
              fontSize: '12.5px',
              fontWeight: 600,
            }}
          >
            {error}
          </div>
        ) : null}
      </div>
      <div className="standard-dialog-footer" dir="rtl">
        <Button type="button" variant="secondary" disabled={submitting} onClick={onClose}>
          إغلاق
        </Button>
        <Button type="button" variant="primary" disabled={submitting || !code.trim()} onClick={() => void handleSubmit()}>
          {submitting ? 'جاري التحقق...' : 'تفعيل وتثبيت الترخيص'}
        </Button>
      </div>
    </DialogShell>
  );
}

export function DesktopActivationGraceBanner() {
  const location = useLocation();
  const activationStatus = useAuthStore((state) => state.activationStatus);
  const [modalOpen, setModalOpen] = useState(false);

  if (location.pathname.startsWith('/pos')) return null;
  if (activationStatus?.activationMode !== 'legacy_grace') return null;

  return (
    <>
      <div
        dir="rtl"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 14px',
          borderRadius: '10px',
          fontSize: '0.82rem',
          fontWeight: 600,
          background: '#fffbeb',
          border: '1px solid #fcd34d',
          color: '#92400e',
          gap: '12px',
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <LockIcon size={15} color="#b45309" />
          <span>
            النسخة تعمل بفترة سماح انتقالية ({formatGraceDays(activationStatus.graceDaysRemaining)}) — أرسل رمز الجهاز
            للإدارة لتثبيت كود الترخيص الدائم المجاني.
          </span>
        </div>
        <Button type="button" variant="primary" onClick={() => setModalOpen(true)} style={{ padding: '5px 12px', fontSize: '12px' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <ShieldCheckIcon size={14} />
            <span>تفعيل الترخيص المجاني</span>
          </span>
        </Button>
      </div>

      <DesktopLicenseActivationModal open={modalOpen} onClose={() => setModalOpen(false)} />
    </>
  );
}

/** Optional button inside the About modal allowing desktop installs not yet formally Ed25519-licensed to enter a code anytime. */
export function DesktopLicenseManualUpgradeTrigger() {
  const activationStatus = useAuthStore((state) => state.activationStatus);
  const [modalOpen, setModalOpen] = useState(false);

  if (!activationStatus || activationStatus.deploymentMode !== 'desktop') return null;
  if (!activationStatus.requestCode && !activationStatus.machineId) return null;
  if (activationStatus.activationMode === 'licensed') {
    return (
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span style={{ color: '#64748b' }}>ترخيص الجهاز:</span>
        <span style={{ color: '#059669', fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          <ShieldCheckIcon size={14} color="#059669" />
          <span>{activationStatus.customerName ? `مرخّص (${activationStatus.customerName})` : 'مرخّص وموثّق'}</span>
        </span>
      </div>
    );
  }

  return (
    <>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
        <span style={{ color: '#64748b' }}>ترخيص الجهاز:</span>
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          style={{
            background: '#eef2ff',
            color: '#170e5e',
            border: '1px solid #c7d2fe',
            borderRadius: '6px',
            padding: '3px 10px',
            fontSize: '11.5px',
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          إدخال كود تفعيل
        </button>
      </div>
      <DesktopLicenseActivationModal open={modalOpen} onClose={() => setModalOpen(false)} />
    </>
  );
}
