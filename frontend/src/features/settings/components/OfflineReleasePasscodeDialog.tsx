import { useEffect, useState } from 'react';
import type { OfflineRelease } from '@/features/settings/api/settings.api';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { Field } from '@/shared/ui/field';
import { AlertTriangleIcon, RefreshCwIcon, ShieldCheckIcon } from '@/shared/components/icons/AppIcons';

const PASSCODE_BASE32_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateStrongClientPasscode(version: string): string {
  const clean = String(version || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase();
  const bytes = new Uint8Array(16);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let chars = '';
  for (let i = 0; i < 16; i++) {
    chars += PASSCODE_BASE32_ALPHABET[bytes[i] & 31];
  }
  return `ZS-${clean || '100'}-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}-${chars.slice(12, 16)}`;
}

interface OfflineReleasePasscodeDialogProps {
  release: OfflineRelease | null;
  isSaving: boolean;
  errorMessage: string;
  onClose: () => void;
  onSubmit: (passcode: string) => void;
}

export function OfflineReleasePasscodeDialog({
  release,
  isSaving,
  errorMessage,
  onClose,
  onSubmit,
}: OfflineReleasePasscodeDialogProps) {
  const [value, setValue] = useState('');

  useEffect(() => {
    setValue(release?.passcode || '');
  }, [release]);

  if (!release) return null;

  const isPublishedWithHash = release.hasPublishedHash;

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      title={`إدارة كود التفعيل — v${release.version}`}
      subtitle={
        isPublishedWithHash
          ? 'هذا الإصدار منشور على GitHub ببصمة مشفرة (scrypt-v1).'
          : 'تعيين أو تحديث كود التفعيل وحساب البصمة المشفرة (scrypt-v1) تلقائياً.'
      }
      width="min(540px, 95vw)"
      compact
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', width: '100%' }}>
          <Button type="button" variant="secondary" onClick={onClose} disabled={isSaving}>
            إلغاء
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={isSaving || !value.trim()}
            onClick={() => onSubmit(value.trim())}
          >
            {isSaving ? 'جاري الحفظ...' : isPublishedWithHash ? 'التحقق وحفظ الكود' : 'حفظ الكود وتحديث البصمة'}
          </Button>
        </div>
      }
    >
      <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {isPublishedWithHash ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: '10px',
              padding: '10px 12px',
              borderRadius: '10px',
              background: '#fffbeb',
              border: '1px solid #fcd34d',
              color: '#92400e',
              fontSize: '12.5px',
              lineHeight: 1.6,
            }}
          >
            <AlertTriangleIcon size={17} color="#d97706" style={{ flexShrink: 0, marginTop: '2px' }} />
            <div>
              <strong>تنبيه منع عدم التطابق مع GitHub:</strong> هذا الإصدار منشور بالفعل ببصمة مشفرة{' '}
              <code dir="ltr">scrypt-v1</code> في ملف <code>manifest</code> العام على GitHub. إذا أدخلت الكود الأصلي
              المطابق (من ملف <code>passcode-{release.version}.txt</code>) فسيُحفظ هنا للنسخ الفوري دون المساس
              بالبصمة. أما إدخال كود مختلف فسيُرفض تلقائياً لمنع تعطل التحديث عند العملاء.
            </div>
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              padding: '9px 12px',
              borderRadius: '10px',
              background: '#f0fdf4',
              border: '1px solid #bbf7d0',
              color: '#166534',
              fontSize: '12.5px',
            }}
          >
            <ShieldCheckIcon size={16} color="#16a34a" style={{ flexShrink: 0 }} />
            <span>عند الحفظ، يقوم الخادم بحساب بصمة scrypt-v1 وملح عشوائي جديد وحفظهما مع الكود.</span>
          </div>
        )}

        <Field label="كود تفعيل التحديث (Passcode)">
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input
              type="password"
              autoComplete="new-password"
              data-lpignore="true"
              data-1p-ignore="true"
              data-form-type="other"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={`ZS-${release.version.replace(/[^0-9]/g, '') || '1143'}-XXXX-XXXX-XXXX-XXXX`}
              disabled={isSaving}
              dir="ltr"
              style={{ fontFamily: 'monospace', fontWeight: 700, flex: 1 }}
            />
            {!isPublishedWithHash && (
              <Button
                type="button"
                variant="secondary"
                disabled={isSaving}
                onClick={() => setValue(generateStrongClientPasscode(release.version))}
                title="توليد كود عشوائي قوي من 16 خانة (Base32 بدون 0/O/1/I)"
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                  <RefreshCwIcon size={13} />
                  <span>توليد كود</span>
                </span>
              </Button>
            )}
          </div>
          <small className="muted">
            يُطبَّع الكود تلقائياً (تجاهل المسافات والشرطات وحالة الأحرف) عند التحقق لدى العميل.
          </small>
        </Field>

        {errorMessage ? (
          <div
            style={{
              padding: '9px 12px',
              borderRadius: '10px',
              background: '#fef2f2',
              border: '1px solid #fecaca',
              color: '#991b1b',
              fontSize: '12.5px',
              lineHeight: 1.55,
            }}
          >
            {errorMessage}
          </div>
        ) : null}
      </div>
    </StandardDialog>
  );
}
