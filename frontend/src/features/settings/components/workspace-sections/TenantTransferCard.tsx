import { useTranslation } from 'react-i18next';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { QueryCard } from '@/shared/components/query-card';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { DownloadIcon, ShieldCheckIcon, UploadIcon } from '@/shared/components/icons/AppIcons';
import {
  TenantPackagePreviewSummary,
  TenantPostImportIntegrityBanner,
} from '@/shared/components/TenantPackagePreviewSummary';
import { Button } from '@/shared/ui/button';
import { CustomSelect } from '@/shared/ui/custom-select';
import { ApiError, getElectronSessionFallback } from '@/lib/http';
import { triggerDownload } from '@/lib/browser';
import {
  settingsApi,
  type TenantImportReport,
  type TenantPackagePreviewReport,
  type TenantPickOption,
} from '@/features/settings/api/settings.api';
import { useAuthStore } from '@/stores/auth-store';
import { isPlatformAdmin } from '@/shared/system/runtime-environment';

// Moves this business bidirectionally between Cloud SaaS and Electron/Desktop (backend: src/core/tenant-transfer).
// Export downloads a signed .zsbak (optionally AES-256-GCM encrypted); import previews first (dry-run)
// and replaces ALL of this business's data atomically with post-import 0-drifts accounting verification.

const CONFIRMATION = 'IMPORT TENANT';

async function fetchPackageBlob(passphrase?: string): Promise<{ blob: Blob; fileName: string }> {
  const headers = new Headers();
  const localSessionId = getElectronSessionFallback();
  if (localSessionId) headers.set('x-session-id', localSessionId);

  const trimmedPass = (passphrase || '').trim();
  const init: RequestInit = trimmedPass
    ? {
        method: 'POST',
        credentials: 'include',
        headers: (() => {
          headers.set('Content-Type', 'application/json');
          return headers;
        })(),
        body: JSON.stringify({ passphrase: trimmedPass }),
      }
    : { method: 'GET', credentials: 'include', headers };

  const response = await fetch(settingsApi.tenantTransferExportUrl(), init);
  if (!response.ok) throw new Error((await response.text()) || 'تعذر تجهيز حزمة البيانات.');
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename="([^"]+)"/.exec(disposition);
  return { blob: await response.blob(), fileName: match?.[1] || 'ZERP-tenant.zsbak' };
}

function errorPayload(error: unknown): { code?: string; message: string; tenants?: TenantPickOption[] } {
  if (error instanceof ApiError) {
    const details = (error.details || {}) as { details?: { tenants?: unknown }; tenants?: unknown };
    const tenants = details?.details?.tenants ?? details?.tenants;
    return {
      code: error.code,
      message: error.message,
      tenants: Array.isArray(tenants) ? (tenants as TenantPickOption[]) : undefined,
    };
  }
  return { message: error instanceof Error ? error.message : 'تعذر تنفيذ العملية.' };
}

export function TenantTransferCard({ canManage }: { canManage: boolean }) {
  const { t: __t } = useTranslation();
  const infoQuery = useQuery({
    queryKey: ['tenant-transfer-info'],
    queryFn: settingsApi.tenantTransferInfo,
    enabled: canManage,
    staleTime: Infinity,
  });
  const isDesktop = infoQuery.data?.mode === 'desktop';
  const user = useAuthStore((s) => s.user);
  const isPlatform = !isDesktop && (isPlatformAdmin(user) || user?.tenantId === 'zs');
  const fileInput = useRef<HTMLInputElement>(null);

  const [encryptExport, setEncryptExport] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');

  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [needsPassphrase, setNeedsPassphrase] = useState(false);
  const [tenantOptions, setTenantOptions] = useState<TenantPickOption[] | null>(null);
  const [pick, setPick] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [preview, setPreview] = useState<TenantPackagePreviewReport | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [lastReport, setLastReport] = useState<TenantImportReport | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  const exportMutation = useMutation({
    mutationFn: () => fetchPackageBlob(encryptExport ? exportPassphrase : undefined),
    onSuccess: ({ blob, fileName }) => {
      triggerDownload(blob, fileName);
      setExportPassphrase('');
      setFeedback({
        kind: 'success',
        message: encryptExport
          ? 'تم تنزيل حزمة البيانات المشفرة (AES-256-GCM). احتفظ بكلمة السر في مكان آمن.'
          : 'تم تنزيل حزمة بيانات المنشأة (.zsbak) بتحقق SHA-256. احفظها في مكان آمن.',
      });
    },
    onError: (error) => setFeedback({ kind: 'error', message: errorPayload(error).message }),
  });

  const previewMutation = useMutation({
    mutationFn: (vars: { f: File; pass?: string; selectedPick?: string }) =>
      settingsApi.previewTenantPackage(vars.f, {
        passphrase: vars.pass || undefined,
        pick: vars.selectedPick || undefined,
      }),
    onSuccess: (res) => {
      setPreview(res.preview);
      setPreviewError(null);
    },
    onError: (error) => {
      const payload = errorPayload(error);
      setPreview(null);
      if (payload.code === 'TENANT_PICK_REQUIRED' && payload.tenants) {
        setTenantOptions(payload.tenants);
        setPreviewError(null);
        return;
      }
      if (payload.code === 'BACKUP_PASSPHRASE') {
        setNeedsPassphrase(true);
      }
      setPreviewError(payload.message);
    },
  });

  useEffect(() => {
    if (!file) return;
    setPreview(null);
    setPreviewError(null);
    if (/\.enc$/i.test(file.name)) {
      setNeedsPassphrase(true);
      return;
    }
    previewMutation.mutate({ f: file });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  const importMutation = useMutation({
    mutationFn: () =>
      settingsApi.importTenantPackage(file!, {
        confirmation,
        passphrase: passphrase || undefined,
        pick: pick || undefined,
      }),
    onSuccess: (report: TenantImportReport) => {
      closeDialog();
      setLastReport(report);
      setFeedback({
        kind: 'success',
        message: `تم استيراد بيانات "${report.sourceTenant.businessName || report.sourceTenant.slug}" (${report.rows} سجل) بنجاح. سيتم إعادة تحميل النظام الآن لتسجيل الدخول بحسابات المنشأة.`,
      });
      window.setTimeout(() => window.location.reload(), 3500);
    },
    onError: (error) => {
      const payload = errorPayload(error);
      if (payload.code === 'TENANT_PICK_REQUIRED' && payload.tenants) {
        setTenantOptions(payload.tenants);
        return;
      }
      if (payload.code === 'BACKUP_PASSPHRASE') setNeedsPassphrase(true);
      setFeedback({ kind: 'error', message: payload.message });
    },
  });

  function closeDialog() {
    setFile(null);
    setPassphrase('');
    setNeedsPassphrase(false);
    setTenantOptions(null);
    setPick('');
    setConfirmation('');
    setPreview(null);
    setPreviewError(null);
    if (fileInput.current) fileInput.current.value = '';
  }

  if (!canManage) return null;

  const dialogOpen = Boolean(file);
  const blockedByPreview = Boolean(preview && !preview.canImport);
  const canSubmit =
    Boolean(file) &&
    confirmation.trim() === CONFIRMATION &&
    (!tenantOptions || Boolean(pick)) &&
    !blockedByPreview &&
    !importMutation.isPending &&
    !previewMutation.isPending;

  return (
    <>
      <QueryCard
        className="settings-admin-card"
        title={__t('settings.workspace_sections.tenant_transfer_card.s0', 'نقل المنشأة بالكامل (السحابة ⇄ الديسكتوب)')}
        actions={
          <span className="nav-pill">
            {isDesktop
              ? __t('settings.workspace_sections.tenant_transfer_card.s1', 'نسخة الديسكتوب')
              : __t('settings.workspace_sections.tenant_transfer_card.s2', 'النسخة السحابية')}
          </span>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <p style={{ margin: 0, fontSize: '0.82rem', color: '#64748b', lineHeight: 1.6 }}>
            {isDesktop
              ? __t(
                  'settings.workspace_sections.tenant_transfer_card.s3',
                  'استورد حزمة منشأتك (.zsbak) من السحابة لتعمل فوراً بدون إنترنت مع حفظ ترخيص هذا الجهاز، أو صدّرها لترقيتها للسحابة بفحص محاسبي تلقائي (0 انحرافات).',
                )
              : __t(
                  'settings.workspace_sections.tenant_transfer_card.s4',
                  'صدّر حزمة منشأتك الكاملة (.zsbak) لتشغيلها على نسخة الديسكتوب بدون إنترنت، أو أعد استيرادها هنا مع التحقق التلقائي من السلامة المحاسبية وسلسلة التدقيق (0 انحرافات).',
                )}
          </p>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '14px' }}>
            <div
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '14px 16px',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
              }}
            >
              <strong style={{ fontSize: '0.9rem', color: '#0f172a', fontWeight: 800 }}>
                {__t('settings.workspace_sections.tenant_transfer_card.s5', 'تصدير حزمة نقل المنشأة (.zsbak)')}
              </strong>
              <span style={{ fontSize: '0.78rem', color: '#64748b', lineHeight: 1.5 }}>
                {__t(
                  'settings.workspace_sections.tenant_transfer_card.s6',
                  'حزمة كاملة موقعة بـ SHA-256 تشمل جميع الجداول المحاسبية والمخزنية والتشغيلية والمستخدمين.',
                )}
              </span>

              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  fontSize: '0.78rem',
                  color: '#334155',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={encryptExport}
                  onChange={(e) => setEncryptExport(e.target.checked)}
                />
                <ShieldCheckIcon size={14} color="#170e5e" />
                <span>تشفير الحزمة بكلمة سر (AES-256-GCM)</span>
              </label>

              {encryptExport && (
                <input
                  type="password"
                  value={exportPassphrase}
                  onChange={(e) => setExportPassphrase(e.target.value)}
                  placeholder="أدخل كلمة سر لتشفير ملف .zsbak"
                  autoComplete="new-password"
                  style={{
                    width: '100%',
                    padding: '7px 10px',
                    border: '1px solid #cbd5e1',
                    borderRadius: '8px',
                    fontSize: '0.82rem',
                    direction: 'ltr',
                  }} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
              )}

              <Button
                type="button"
                onClick={() => {
                  setFeedback(null);
                  exportMutation.mutate();
                }}
                disabled={exportMutation.isPending || (encryptExport && exportPassphrase.trim().length < 4)}
                style={{
                  background: '#170e5e',
                  color: '#ffffff',
                  fontWeight: 700,
                  alignSelf: 'flex-start',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <DownloadIcon size={16} />
                {exportMutation.isPending
                  ? __t('settings.workspace_sections.tenant_transfer_card.s7', 'جاري التجهيز...')
                  : __t('settings.workspace_sections.tenant_transfer_card.s8', 'تنزيل حزمة البيانات (.zsbak)')}
              </Button>
            </div>

            {isPlatform ? (
              <div
                style={{
                  background: '#f8fafc',
                  border: '1px solid #e2e8f0',
                  borderRadius: '10px',
                  padding: '14px 16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                }}
              >
                <strong style={{ fontSize: '0.9rem', color: '#170e5e', fontWeight: 800 }}>
                  المنصة المركزية محصنة
                </strong>
                <span style={{ fontSize: '0.78rem', color: '#64748b', lineHeight: 1.5 }}>
                  لترقية أو استيراد حزمة منشأة عميل (.zsbak) إلى السحابة، استخدم زر «استيراد/ترقية منشأة (.zsbak)» في
                  صفحة إدارة النسخ والمستأجرين.
                </span>
              </div>
            ) : (
              <div
                style={{
                  background: '#ffffff',
                  border: '1px solid #fecdd3',
                  borderRadius: '10px',
                  padding: '14px 16px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                }}
              >
                <strong style={{ fontSize: '0.9rem', color: '#991b1b', fontWeight: 800 }}>
                  {__t('settings.workspace_sections.tenant_transfer_card.s9', 'استيراد حزمة بيانات منشأة')}
                </strong>
                <span style={{ fontSize: '0.78rem', color: '#64748b', lineHeight: 1.5 }}>
                  {__t(
                    'settings.workspace_sections.tenant_transfer_card.s10',
                    'يقبل حزمة منشأة (.zsbak) أو نسخة الخادم الليلية (.zip / .zip.enc) مع فحص معاينة قبل التنفيذ.',
                  )}{' '}
                  <strong>
                    {__t('settings.workspace_sections.tenant_transfer_card.s11', 'يستبدل كل بيانات هذه المنشأة الحالية.')}
                  </strong>
                </span>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".zsbak,.zip,.enc"
                  style={{ display: 'none' }}
                  onChange={(event) => {
                    setFeedback(null);
                    setFile(event.target.files?.[0] ?? null);
                  }}
                />
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => fileInput.current?.click()}
                  disabled={importMutation.isPending}
                  style={{
                    alignSelf: 'flex-start',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    color: '#be123c',
                    border: '1px solid #fecdd3',
                  }}
                >
                  <UploadIcon size={16} />
                  {__t('settings.workspace_sections.tenant_transfer_card.s12', 'اختيار ملف للفحص والاستيراد')}
                </Button>
              </div>
            )}
          </div>

          {lastReport && (
            <TenantPostImportIntegrityBanner
              integrity={lastReport.integrity}
              strategyUsed={lastReport.strategyUsed}
            />
          )}

          {feedback && (
            <div
              style={{
                padding: '10px 14px',
                borderRadius: '8px',
                fontSize: '0.82rem',
                fontWeight: 700,
                background: feedback.kind === 'success' ? '#ecfdf5' : '#fef2f2',
                color: feedback.kind === 'success' ? '#047857' : '#b91c1c',
                border: feedback.kind === 'success' ? '1px solid #a7f3d0' : '1px solid #fca5a5',
              }}
            >
              {feedback.message}
            </div>
          )}
        </div>
      </QueryCard>

      <StandardDialog
        open={dialogOpen}
        compact
        onClose={() => {
          if (!importMutation.isPending) closeDialog();
        }}
        title={__t('settings.workspace_sections.tenant_transfer_card.s13', 'معاينة وتأكيد استيراد حزمة المنشأة')}
        subtitle={file?.name}
        maxWidth="660px"
        loading={importMutation.isPending}
        loadingText={__t(
          'settings.workspace_sections.tenant_transfer_card.s14',
          'جاري الاستيراد الذري وتشغيل فحص السلامة المحاسبية (0 drifts)...',
        )}
        footerActions={
          <>
            <Button type="button" variant="secondary" onClick={closeDialog} disabled={importMutation.isPending}>
              {__t('settings.workspace_sections.tenant_transfer_card.s15', 'إلغاء')}
            </Button>
            <Button
              type="button"
              onClick={() => {
                setFeedback(null);
                importMutation.mutate();
              }}
              disabled={!canSubmit}
              style={{ background: '#be123c', color: '#ffffff', fontWeight: 700 }}
            >
              {__t('settings.workspace_sections.tenant_transfer_card.s16', 'استبدال البيانات والتحقق المحاسبي')}
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <TenantPackagePreviewSummary preview={preview} loading={previewMutation.isPending} />

          {previewError && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: '8px',
                fontSize: '0.78rem',
                fontWeight: 700,
                background: '#fef2f2',
                color: '#b91c1c',
                border: '1px solid #fca5a5',
              }}
            >
              {previewError}
            </div>
          )}

          {tenantOptions && (
            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 800, color: '#0f172a', marginBottom: '4px' }}>
                {__t('settings.workspace_sections.tenant_transfer_card.s18', 'الملف فيه أكثر من منشأة: اختر المنشأة المطلوبة')}
              </label>
              <CustomSelect
                value={pick}
                onChange={(val) => {
                  setPick(val);
                  if (file && val) previewMutation.mutate({ f: file, pass: passphrase, selectedPick: val });
                }}
                placeholder={__t('settings.workspace_sections.tenant_transfer_card.s19', 'اختر المنشأة')}
                options={tenantOptions.map((t) => ({
                  value: t.slug,
                  label: t.businessName || t.slug,
                  hint: `${t.slug} · ${t.rows} سجل`,
                }))}
              />
            </div>
          )}

          {(needsPassphrase || /\.enc$/i.test(file?.name || '')) && (
            <div>
              <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 800, color: '#0f172a', marginBottom: '4px' }}>
                {__t('settings.workspace_sections.tenant_transfer_card.s20', 'كلمة سر فك تشفير الحزمة')}
              </label>
              <div style={{ display: 'flex', gap: '8px' }}>
                <input
                  type="password"
                  value={passphrase}
                  onChange={(e) => setPassphrase(e.target.value)}
                  autoComplete="new-password"
                  style={{
                    flex: 1,
                    padding: '7px 10px',
                    border: '1px solid #cbd5e1',
                    borderRadius: '8px',
                    fontSize: '0.84rem',
                    direction: 'ltr',
                  }} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!passphrase.trim() || previewMutation.isPending}
                  onClick={() => file && previewMutation.mutate({ f: file, pass: passphrase, selectedPick: pick })}
                >
                  فحص الحزمة
                </Button>
              </div>
            </div>
          )}

          <div
            style={{
              background: '#fef2f2',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              padding: '9px 12px',
              fontSize: '0.78rem',
              color: '#7f1d1d',
              lineHeight: 1.5,
            }}
          >
            {__t(
              'settings.workspace_sections.tenant_transfer_card.s17',
              'سيتم استبدال بيانات هذه المنشأة بالكامل داخل معاملة ذرية واحدة؛ وإذا رُصد أي انحراف محاسبي أو مرجع يتيم يُلغى الاستيراد تلقائياً ولا يتغير شيء.',
            )}
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 800, color: '#0f172a', marginBottom: '4px' }}>
              {__t('settings.workspace_sections.tenant_transfer_card.s21', 'للتأكيد اكتب:')}{' '}
              <span style={{ direction: 'ltr', display: 'inline-block', fontFamily: 'monospace' }}>{CONFIRMATION}</span>
            </label>
            <input
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
              autoComplete="off"
              style={{
                width: '100%',
                padding: '7px 10px',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                fontSize: '0.84rem',
                direction: 'ltr',
              }}
            />
          </div>

          {feedback?.kind === 'error' && (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: '8px',
                fontSize: '0.78rem',
                fontWeight: 700,
                background: '#fef2f2',
                color: '#b91c1c',
                border: '1px solid #fca5a5',
              }}
            >
              {feedback.message}
            </div>
          )}
        </div>
      </StandardDialog>
    </>
  );
}
