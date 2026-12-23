import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { settingsApi, type OfflineRelease } from '@/features/settings/api/settings.api';
import { FormSection } from '@/shared/components/form-section';
import { Field } from '@/shared/ui/field';
import { Button } from '@/shared/ui/button';
import { toast } from '@/shared/components/system-alert';
import { CheckCircleIcon, LockIcon, RefreshCwIcon, ShieldCheckIcon } from '@/shared/components/icons/AppIcons';
import {
  OfflineReleasePasscodeDialog,
  generateStrongClientPasscode,
} from '@/features/settings/components/OfflineReleasePasscodeDialog';
import { OfflineReleasesTable } from '@/features/settings/components/OfflineReleasesTable';

function formatDate(dateStr: string | null) {
  if (!dateStr) return '—';
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(dateStr));
  } catch {
    return dateStr;
  }
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message?: unknown }).message === 'string') {
    return (err as { message: string }).message || fallback;
  }
  return fallback;
}

export function OfflineReleasesPage() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();

  const [version, setVersion] = useState('');
  const [changelog, setChangelog] = useState('');
  const [patchUrl, setPatchUrl] = useState('');
  const [sha256, setSha256] = useState('');
  const [requiresPasscode, setRequiresPasscode] = useState(true);
  const [passcode, setPasscode] = useState('');
  const [formError, setFormError] = useState('');

  const [revealedIds, setRevealedIds] = useState<Record<number, boolean>>({});
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [editingPasscodeRelease, setEditingPasscodeRelease] = useState<OfflineRelease | null>(null);
  const [passcodeDialogError, setPasscodeDialogError] = useState('');

  const { data: releases = [], isLoading, isError } = useQuery<OfflineRelease[]>({
    queryKey: ['offline-releases'],
    queryFn: () => settingsApi.offlineReleases.list(),
  });

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['offline-releases'] });

  const createMutation = useMutation({
    mutationFn: settingsApi.offlineReleases.create,
    onSuccess: () => {
      invalidate();
      setVersion('');
      setChangelog('');
      setPatchUrl('');
      setSha256('');
      setPasscode('');
      setRequiresPasscode(true);
      setFormError('');
      toast.success('تم إنشاء الإصدار وحساب بصمة التحقق بنجاح');
    },
    onError: (err: unknown) => setFormError(getErrorMessage(err, 'حدث خطأ عند الإنشاء')),
  });

  const setPasscodeMutation = useMutation({
    mutationFn: ({ id, code }: { id: number; code: string }) =>
      settingsApi.offlineReleases.setPasscode(id, { passcode: code }),
    onSuccess: (res) => {
      invalidate();
      setEditingPasscodeRelease(null);
      setPasscodeDialogError('');
      toast.success(
        res.matchedPublishedHash
          ? `تم التحقق من تطابق الكود مع بصمة GitHub وحفظه للإصدار v${res.version}`
          : `تم حفظ كود التفعيل وتحديث بصمة scrypt-v1 للإصدار v${res.version}`,
      );
    },
    onError: (err: unknown) => setPasscodeDialogError(getErrorMessage(err, 'تعذر حفظ كود التفعيل')),
  });

  const promoteMutation = useMutation({
    mutationFn: (id: number) => settingsApi.offlineReleases.promote(id),
    onSuccess: invalidate,
  });

  const deactivateMutation = useMutation({
    mutationFn: (id: number) => settingsApi.offlineReleases.deactivate(id),
    onSuccess: invalidate,
  });

  const activeRelease = releases.find((r) => r.isActive);

  function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!version.trim()) return setFormError('رقم الإصدار مطلوب');
    if (!patchUrl.trim()) return setFormError('رابط ملف التحديث مطلوب');
    if (!/^[a-f0-9]{64}$/i.test(sha256.trim())) return setFormError('بصمة SHA-256 مطلوبة (64 حرفاً)');
    setFormError('');
    createMutation.mutate({
      version: version.trim(),
      changelog: changelog.trim(),
      patchUrl: patchUrl.trim(),
      sha256: sha256.trim(),
      requiresPasscode,
      ...(requiresPasscode && passcode.trim() ? { passcode: passcode.trim() } : {}),
    });
  }

  function handleCopyPasscode(release: OfflineRelease) {
    if (!release.passcode) return;
    navigator.clipboard?.writeText(release.passcode).catch(() => {});
    setCopiedId(release.id);
    toast.success(`تم نسخ كود التفعيل للإصدار v${release.version}`);
    window.setTimeout(() => setCopiedId((prev) => (prev === release.id ? null : prev)), 2000);
  }

  return (
    <main className="document-prototype-column" dir="rtl" style={{ maxWidth: '1280px' }}>
      <div className="page-header">
        <div>
          <h1 className="page-title">{t('settings.offline_releases_page.s0', 'إصدارات التحديث الأوفلاين')}</h1>
          <p className="page-description">
            {t(
              'settings.offline_releases_page.s1',
              'إدارة إصدارات نسخ سطح المكتب (Electron/Portable) وأكواد التفعيل المشفرة (scrypt-v1) واعتماد النسخة المستقرة.',
            )}
          </p>
        </div>
      </div>

      {activeRelease && (
        <div className="success-box" style={{ marginBottom: 8, display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <CheckCircleIcon size={16} color="#16a34a" />
          <strong>{t('settings.offline_releases_page.s2', 'النسخة المعتمدة حالياً للعملاء:')}</strong>{' '}
          <span style={{ fontFamily: 'monospace', fontSize: 14, fontWeight: 700 }}>v{activeRelease.version}</span>
          {activeRelease.promotedBy && (
            <span className="muted">
              {t('settings.offline_releases_page.s3', '— اعتمدها')} {activeRelease.promotedBy}{' '}
              {t('settings.offline_releases_page.s4', 'في')} {formatDate(activeRelease.promotedAt)}
            </span>
          )}
        </div>
      )}

      <FormSection
        title={t('settings.offline_releases_page.s5', 'إنشاء إصدار جديد')}
        description={t(
          'settings.offline_releases_page.s6',
          'أدخل رقم الإصدار ورابط التحديث وبصمة SHA-256 وسياسة التفعيل. يُحفظ الإصدار كمسودة حتى تعتمده.',
        )}
      >
        <form onSubmit={handleCreate} className="form-grid">
          <Field label={t('settings.offline_releases_page.s7', 'رقم الإصدار')}>
            <input
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              placeholder="1.1.43"
              disabled={createMutation.isPending}
              style={{ fontFamily: 'monospace' }}
            />
            <small className="muted">{t('settings.offline_releases_page.s8', 'مثال: 1.1.43')}</small>
          </Field>
          <Field label={t('settings.offline_releases_page.s9', 'رابط ملف التحديث (patch_url)')}>
            <input
              value={patchUrl}
              onChange={(e) => setPatchUrl(e.target.value)}
              placeholder="https://github.com/8489mx/zsupdates/releases/download/v1.1.43/Z-ERP-Patch-v1.1.43.zip"
              disabled={createMutation.isPending}
              dir="ltr"
            />
            <small className="muted">
              {t('settings.offline_releases_page.s10', 'رابط مباشر على قناة التحديث المعتمدة (8489mx/zsupdates)')}
            </small>
          </Field>
          <Field label="SHA-256">
            <input
              value={sha256}
              onChange={(e) => setSha256(e.target.value)}
              placeholder="64 hex characters"
              disabled={createMutation.isPending}
              dir="ltr"
              style={{ fontFamily: 'monospace' }}
            />
          </Field>
          <Field label="سياسة كود التفعيل">
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => setRequiresPasscode(true)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '7px 12px',
                  borderRadius: '8px',
                  border: `1px solid ${requiresPasscode ? '#170e5e' : '#cbd5e1'}`,
                  background: requiresPasscode ? '#eef2ff' : '#ffffff',
                  color: requiresPasscode ? '#170e5e' : '#475569',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <LockIcon size={13} />
                <span>يتطلب كود تفعيل</span>
              </button>
              <button
                type="button"
                onClick={() => setRequiresPasscode(false)}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '7px 12px',
                  borderRadius: '8px',
                  border: `1px solid ${!requiresPasscode ? '#059669' : '#cbd5e1'}`,
                  background: !requiresPasscode ? '#ecfdf5' : '#ffffff',
                  color: !requiresPasscode ? '#065f46' : '#475569',
                  fontSize: '12.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <ShieldCheckIcon size={13} />
                <span>تحديث مجاني بدون كود</span>
              </button>
            </div>
            <small className="muted">
              استخدم «بدون كود» للإصلاحات العاجلة (Hotfixes) التي تُطبّق تلقائياً دون مطالبة العميل بكود.
            </small>
          </Field>

          {requiresPasscode && (
            <Field label="كود التفعيل (Passcode — اختياري عند الإنشاء)">
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <input
                  type="password"
                  autoComplete="new-password"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  data-form-type="other"
                  value={passcode}
                  onChange={(e) => setPasscode(e.target.value)}
                  placeholder="ZS-1143-XXXX-XXXX-XXXX-XXXX"
                  disabled={createMutation.isPending}
                  dir="ltr"
                  style={{ fontFamily: 'monospace', flex: 1 }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  disabled={createMutation.isPending}
                  onClick={() => setPasscode(generateStrongClientPasscode(version || '1.1.43'))}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                    <RefreshCwIcon size={13} />
                    <span>توليد</span>
                  </span>
                </Button>
              </div>
              <small className="muted">يتم حساب بصمة scrypt-v1 وملح عشوائي تلقائياً عند الحفظ.</small>
            </Field>
          )}

          <Field label={t('settings.offline_releases_page.s11', 'ملاحظات الإصدار (Changelog)')}>
            <textarea
              rows={3}
              value={changelog}
              onChange={(e) => setChangelog(e.target.value)}
              placeholder={t('settings.offline_releases_page.s12', '- إصلاح مشكلة عرض المخزن\n- تحسين سرعة صفحة الأصناف')}
              disabled={createMutation.isPending}
            />
          </Field>

          {formError && (
            <div className="warning-box" style={{ gridColumn: '1 / -1' }}>
              {formError}
            </div>
          )}

          <div className="actions" style={{ gridColumn: '1 / -1' }}>
            <Button type="submit" variant="primary" disabled={createMutation.isPending}>
              {createMutation.isPending
                ? t('settings.offline_releases_page.s15', 'جاري الحفظ...')
                : t('settings.offline_releases_page.s16', '+ إنشاء إصدار')}
            </Button>
          </div>
        </form>
      </FormSection>

      <FormSection
        title={t('settings.offline_releases_page.s17', 'سجل الإصدارات وأكواد التفعيل')}
        description={t(
          'settings.offline_releases_page.s18',
          'مرجعك المركزي لكل الإصدارات وأكوادها. الكود مخفي افتراضياً ويمكن إظهاره أو نسخه بضغطة واحدة.',
        )}
      >
        {isLoading && <div className="muted">{t('settings.offline_releases_page.s19', 'جاري التحميل...')}</div>}
        {isError && <div className="warning-box">{t('settings.offline_releases_page.s20', 'تعذر تحميل الإصدارات')}</div>}
        {!isLoading && !isError && releases.length === 0 && (
          <div className="muted small">
            {t('settings.offline_releases_page.s21', 'لا توجد إصدارات بعد — أنشئ إصدارًا من الأعلى.')}
          </div>
        )}
        {releases.length > 0 && (
          <OfflineReleasesTable
            releases={releases}
            revealedIds={revealedIds}
            copiedId={copiedId}
            isPromoting={promoteMutation.isPending}
            isDeactivating={deactivateMutation.isPending}
            formatDate={formatDate}
            onToggleReveal={(id) => setRevealedIds((prev) => ({ ...prev, [id]: !prev[id] }))}
            onCopyPasscode={handleCopyPasscode}
            onEditPasscode={(release) => {
              setPasscodeDialogError('');
              setEditingPasscodeRelease(release);
            }}
            onPromote={(id) => promoteMutation.mutate(id)}
            onDeactivate={(id) => deactivateMutation.mutate(id)}
          />
        )}
      </FormSection>

      <OfflineReleasePasscodeDialog
        release={editingPasscodeRelease}
        isSaving={setPasscodeMutation.isPending}
        errorMessage={passcodeDialogError}
        onClose={() => {
          setEditingPasscodeRelease(null);
          setPasscodeDialogError('');
        }}
        onSubmit={(code) => {
          if (!editingPasscodeRelease) return;
          setPasscodeDialogError('');
          setPasscodeMutation.mutate({ id: editingPasscodeRelease.id, code });
        }}
      />
    </main>
  );
}
