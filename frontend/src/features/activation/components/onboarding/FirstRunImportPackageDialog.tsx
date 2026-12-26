import { useEffect, useRef, useState } from 'react';
import { StandardDialog } from '@/shared/components/StandardDialog';
import {
  TenantPackagePreviewSummary,
  TenantPostImportIntegrityBanner,
} from '@/shared/components/TenantPackagePreviewSummary';
import { UploadIcon } from '@/shared/components/icons/AppIcons';
import { Button } from '@/shared/ui/button';
import { CustomSelect } from '@/shared/ui/custom-select';
import { ApiError } from '@/lib/http';
import { activationApi } from '@/shared/api/activation';
import type {
  TenantImportReport,
  TenantPackagePreviewReport,
  TenantPickOption,
} from '@/shared/api/settings.api';

const CONFIRMATION = 'IMPORT TENANT';

function parseError(error: unknown): { code?: string; message: string; tenants?: TenantPickOption[] } {
  if (error instanceof ApiError) {
    const details = (error.details || {}) as { details?: { tenants?: unknown }; tenants?: unknown };
    const tenants = details?.details?.tenants ?? details?.tenants;
    return {
      code: error.code,
      message: error.message,
      tenants: Array.isArray(tenants) ? (tenants as TenantPickOption[]) : undefined,
    };
  }
  return { message: error instanceof Error ? error.message : 'تعذر استيراد حزمة البيانات.' };
}

export function FirstRunImportPackageDialog({
  open,
  onClose,
  onImportCompleted,
}: {
  open: boolean;
  onClose: () => void;
  onImportCompleted: () => void;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const redirectTimerRef = useRef<number | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [needsPassphrase, setNeedsPassphrase] = useState(false);
  const [tenantOptions, setTenantOptions] = useState<TenantPickOption[] | null>(null);
  const [pick, setPick] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [preview, setPreview] = useState<TenantPackagePreviewReport | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [importing, setImporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [report, setReport] = useState<TenantImportReport | null>(null);

  useEffect(() => {
    return () => {
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!open) {
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
      setFile(null);
      setPassphrase('');
      setNeedsPassphrase(false);
      setTenantOptions(null);
      setPick('');
      setConfirmation('');
      setPreview(null);
      setErrorMsg(null);
      setReport(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  }, [open]);

  async function runPreview(targetFile: File, pass?: string, selectedPick?: string) {
    setPreviewLoading(true);
    setErrorMsg(null);
    try {
      const res = await activationApi.previewPackage(targetFile, {
        passphrase: pass || undefined,
        pick: selectedPick || undefined,
      });
      setPreview(res.preview);
    } catch (err) {
      const parsed = parseError(err);
      setPreview(null);
      if (parsed.code === 'TENANT_PICK_REQUIRED' && parsed.tenants) {
        setTenantOptions(parsed.tenants);
        return;
      }
      if (parsed.code === 'BACKUP_PASSPHRASE') setNeedsPassphrase(true);
      setErrorMsg(parsed.message);
    } finally {
      setPreviewLoading(false);
    }
  }

  useEffect(() => {
    if (!file) return;
    setPreview(null);
    setErrorMsg(null);
    if (/\.enc$/i.test(file.name)) {
      setNeedsPassphrase(true);
      return;
    }
    void runPreview(file);
  }, [file]);

  async function handleImport() {
    if (!file) return;
    setImporting(true);
    setErrorMsg(null);
    try {
      const res = await activationApi.importPackage(file, {
        confirmation,
        passphrase: passphrase || undefined,
        pick: pick || undefined,
      });
      setReport(res.report);
      redirectTimerRef.current = window.setTimeout(() => {
        redirectTimerRef.current = null;
        onImportCompleted();
      }, 2200);
    } catch (err) {
      const parsed = parseError(err);
      if (parsed.code === 'TENANT_PICK_REQUIRED' && parsed.tenants) setTenantOptions(parsed.tenants);
      if (parsed.code === 'BACKUP_PASSPHRASE') setNeedsPassphrase(true);
      setErrorMsg(parsed.message);
    } finally {
      setImporting(false);
    }
  }

  const canSubmit =
    Boolean(file) &&
    !report &&
    !(preview && !preview.canImport) &&
    (!tenantOptions || Boolean(pick)) &&
    confirmation.trim() === CONFIRMATION &&
    !importing &&
    !previewLoading;

  return (
    <StandardDialog
      open={open}
      compact
      maxWidth="640px"
      onClose={() => {
        if (importing) return;
        if (report) {
          onImportCompleted();
          return;
        }
        onClose();
      }}
      title="استيراد منشأة جاهزة من السحابة (.zsbak)"
      subtitle="يستورد كامل بيانات وحسابات منشأتك للعمل أوفلاين على هذا الجهاز مع الاحتفاظ بترخيص التفعيل."
      loading={importing}
      loadingText="جاري استيراد البيانات والتحقق من السلامة المحاسبية (0 drifts)..."
      footerActions={
        report ? (
          <Button
            type="button"
            onClick={() => {
              if (redirectTimerRef.current !== null) {
                window.clearTimeout(redirectTimerRef.current);
                redirectTimerRef.current = null;
              }
              onImportCompleted();
            }}
            style={{ background: '#170e5e', color: '#ffffff', fontWeight: 700 }}
          >
            الانتقال لتسجيل الدخول
          </Button>
        ) : (
          <>
            <Button type="button" variant="secondary" onClick={onClose} disabled={importing}>
              إلغاء
            </Button>
            <Button
              type="button"
              onClick={() => void handleImport()}
              disabled={!canSubmit}
              style={{ background: '#170e5e', color: '#ffffff', fontWeight: 700 }}
            >
              استيراد المنشأة والبدء فوراً
            </Button>
          </>
        )
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {report ? (
          <>
            <div
              style={{
                background: '#ecfdf5',
                border: '1px solid #a7f3d0',
                borderRadius: '10px',
                padding: '12px 14px',
                color: '#065f46',
                fontSize: '0.84rem',
                fontWeight: 700,
              }}
            >
              تم استيراد "{report.sourceTenant.businessName || report.sourceTenant.slug}" ({report.rows} سجل) بنجاح! جاري تحويلك لشاشة تسجيل الدخول...
            </div>
            <TenantPostImportIntegrityBanner integrity={report.integrity} strategyUsed={report.strategyUsed} />
          </>
        ) : (
          <>
            <div
              style={{
                background: '#f8fafc',
                border: '1px dashed #cbd5e1',
                borderRadius: '10px',
                padding: '12px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <div>
                <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#0f172a' }}>
                  {file ? file.name : 'اختر حزمة البيانات المصدّرة من السحابة (.zsbak)'}
                </div>
                <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                  يدعم ملفات .zsbak المشفرة وغير المشفرة ونسخ الخادم المجمعة (.zip / .enc)
                </div>
              </div>
              <input
                ref={fileRef}
                type="file"
                accept=".zsbak,.zip,.enc"
                style={{ display: 'none' }}
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
              <Button
                type="button"
                variant="secondary"
                onClick={() => fileRef.current?.click()}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}
              >
                <UploadIcon size={15} />
                {file ? 'تغيير الملف' : 'اختيار ملف'}
              </Button>
            </div>

            {(needsPassphrase || /\.enc$/i.test(file?.name || '')) && (
              <div style={{ display: 'flex', gap: '8px', alignItems: 'flex-end' }}>
                <div style={{ flex: 1 }}>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                    كلمة سر فك التشفير
                  </label>
                  <input
                    type="password"
                    value={passphrase}
                    onChange={(e) => setPassphrase(e.target.value)}
                    autoComplete="new-password"
                    style={{
                      width: '100%',
                      padding: '7px 10px',
                      border: '1px solid #cbd5e1',
                      borderRadius: '8px',
                      fontSize: '0.82rem',
                      direction: 'ltr',
                    }} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
                </div>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={!file || !passphrase.trim() || previewLoading}
                  onClick={() => file && void runPreview(file, passphrase, pick)}
                >
                  فحص
                </Button>
              </div>
            )}

            {tenantOptions && (
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                  اختر المنشأة المطلوبة من النسخة المجمعة
                </label>
                <CustomSelect
                  value={pick}
                  onChange={(val) => {
                    setPick(val);
                    if (file && val) void runPreview(file, passphrase, val);
                  }}
                  placeholder="اختر المنشأة..."
                  options={tenantOptions.map((t) => ({
                    value: t.slug,
                    label: t.businessName || t.slug,
                    hint: `${t.slug} · ${t.rows} سجل`,
                  }))}
                />
              </div>
            )}

            <TenantPackagePreviewSummary preview={preview} loading={previewLoading} />

            {errorMsg && (
              <div
                style={{
                  padding: '9px 12px',
                  borderRadius: '8px',
                  background: '#fef2f2',
                  border: '1px solid #fca5a5',
                  color: '#b91c1c',
                  fontSize: '0.78rem',
                  fontWeight: 700,
                }}
              >
                {errorMsg}
              </div>
            )}

            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 800, color: '#0f172a', marginBottom: '4px' }}>
                للتأكيد اكتب:{' '}
                <span style={{ direction: 'ltr', display: 'inline-block', fontFamily: 'monospace' }}>
                  {CONFIRMATION}
                </span>
              </label>
              <input
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                autoComplete="off"
                placeholder={CONFIRMATION}
                style={{
                  width: '100%',
                  padding: '7px 10px',
                  border: '1px solid #cbd5e1',
                  borderRadius: '8px',
                  fontSize: '0.82rem',
                  direction: 'ltr',
                }}
              />
            </div>
          </>
        )}
      </div>
    </StandardDialog>
  );
}
