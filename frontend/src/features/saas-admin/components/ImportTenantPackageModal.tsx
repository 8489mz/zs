import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { StandardDialog } from '@/shared/components/StandardDialog';
import {
  TenantPackagePreviewSummary,
  TenantPostImportIntegrityBanner,
} from '@/shared/components/TenantPackagePreviewSummary';
import { UploadIcon } from '@/shared/components/icons/AppIcons';
import { Button } from '@/shared/ui/button';
import { CustomSelect } from '@/shared/ui/custom-select';
import { ApiError } from '@/lib/http';
import type {
  TenantImportReport,
  TenantPackagePreviewReport,
  TenantPickOption,
} from '@/shared/api/settings.api';
import { saasAdminApi, type SaasPlan, type SaasTenantRow } from '../api/saas-admin.api';

const CONFIRMATION = 'IMPORT TENANT';

export interface ImportTenantPackageModalProps {
  open: boolean;
  targetTenant: SaasTenantRow | null;
  plans: SaasPlan[];
  featurePlans: Array<{ id?: string; code?: string; name?: string; name_ar?: string }>;
  onClose: () => void;
  onSuccessFeedback: (message: string) => void;
}

function parseApiErr(error: unknown): { code?: string; message: string; tenants?: TenantPickOption[] } {
  if (error instanceof ApiError) {
    const details = (error.details || {}) as { details?: { tenants?: unknown }; tenants?: unknown };
    const tenants = details?.details?.tenants ?? details?.tenants;
    return {
      code: error.code,
      message: error.message,
      tenants: Array.isArray(tenants) ? (tenants as TenantPickOption[]) : undefined,
    };
  }
  return { message: error instanceof Error ? error.message : 'تعذر تنفيذ عملية الاستيراد.' };
}

function suggestSlug(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^(zs|default|platform|admin)$/, 'shop-migrated')
    .slice(0, 42);
}

export function ImportTenantPackageModal({
  open,
  targetTenant,
  plans,
  featurePlans,
  onClose,
  onSuccessFeedback,
}: ImportTenantPackageModalProps) {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [file, setFile] = useState<File | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [needsPassphrase, setNeedsPassphrase] = useState(false);
  const [tenantOptions, setTenantOptions] = useState<TenantPickOption[] | null>(null);
  const [pick, setPick] = useState('');
  const [preview, setPreview] = useState<TenantPackagePreviewReport | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [completedReport, setCompletedReport] = useState<TenantImportReport | null>(null);

  // New-tenant onboarding fields (Mode A when targetTenant === null)
  const [slug, setSlug] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [status, setStatus] = useState<'trial' | 'active'>('trial');
  const [trialDays, setTrialDays] = useState('14');
  const [saasPlanId, setSaasPlanId] = useState('');
  const [durationMonths, setDurationMonths] = useState('12');
  const [featurePlanId, setFeaturePlanId] = useState('plan_pro');
  // Existing-tenant opt-in (Mode B when targetTenant !== null)
  const [applyManifestPlan, setApplyManifestPlan] = useState(false);
  const [confirmation, setConfirmation] = useState('');

  function resetAll() {
    setFile(null);
    setPassphrase('');
    setNeedsPassphrase(false);
    setTenantOptions(null);
    setPick('');
    setPreview(null);
    setErrorMsg(null);
    setCompletedReport(null);
    setSlug('');
    setBusinessName('');
    setStatus('trial');
    setTrialDays('14');
    setSaasPlanId('');
    setDurationMonths('12');
    setFeaturePlanId('plan_pro');
    setApplyManifestPlan(false);
    setConfirmation('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  useEffect(() => {
    if (!open) resetAll();
  }, [open]);

  const previewMutation = useMutation({
    mutationFn: (vars: { f: File; pass?: string; selectedPick?: string }) =>
      saasAdminApi.previewTenantPackage(vars.f, {
        targetTenantId: targetTenant?.id,
        passphrase: vars.pass || undefined,
        pick: vars.selectedPick || undefined,
      }),
    onSuccess: (res) => {
      setPreview(res.preview);
      setErrorMsg(null);
      if (!targetTenant) {
        if (!businessName && res.preview.sourceTenant.businessName) {
          setBusinessName(res.preview.sourceTenant.businessName);
        }
        if (!slug) {
          const suggested = suggestSlug(res.preview.sourceTenant.slug || res.preview.sourceTenant.businessName);
          if (suggested) setSlug(suggested);
        }
        if (res.preview.sourceTenant.planId) {
          setFeaturePlanId(res.preview.sourceTenant.planId);
        }
      }
    },
    onError: (err) => {
      const parsed = parseApiErr(err);
      setPreview(null);
      if (parsed.code === 'TENANT_PICK_REQUIRED' && parsed.tenants) {
        setTenantOptions(parsed.tenants);
        setErrorMsg(null);
        return;
      }
      if (parsed.code === 'BACKUP_PASSPHRASE') setNeedsPassphrase(true);
      setErrorMsg(parsed.message);
    },
  });

  useEffect(() => {
    if (!file) return;
    setPreview(null);
    setErrorMsg(null);
    setCompletedReport(null);
    if (/\.enc$/i.test(file.name)) {
      setNeedsPassphrase(true);
      return;
    }
    previewMutation.mutate({ f: file });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error('اختر ملف حزمة البيانات (.zsbak) أولاً.');
      if (targetTenant) {
        const res = await saasAdminApi.importIntoExistingTenantPackage(targetTenant.id, file, {
          confirmation,
          passphrase: passphrase || undefined,
          pick: pick || undefined,
          applyManifestPlan,
        });
        return res.report;
      }
      const res = await saasAdminApi.importNewTenantPackage(file, {
        slug: slug.trim(),
        businessName: businessName.trim() || undefined,
        status,
        trialDays: status === 'trial' ? Number(trialDays || 14) : undefined,
        saasPlanId: status === 'active' && saasPlanId ? Number(saasPlanId) : undefined,
        durationMonths: status === 'active' ? Number(durationMonths || 12) : undefined,
        planId: featurePlanId || undefined,
        confirmation,
        passphrase: passphrase || undefined,
        pick: pick || undefined,
      });
      return res.report;
    },
    onSuccess: async (report) => {
      setCompletedReport(report);
      setErrorMsg(null);
      await queryClient.invalidateQueries({ queryKey: ['saas-admin-tenants'] });
      const label = targetTenant ? targetTenant.businessName || targetTenant.slug : businessName || slug;
      onSuccessFeedback(
        `تم استيراد حزمة "${label}" بنجاح (${report.rows} سجل، استراتيجية: ${report.strategyUsed === 'remap' ? 'إعادة ترقيم ذكي' : 'حفظ المعرفات'}، 0 انحرافات محاسبية).`,
      );
    },
    onError: (err) => {
      const parsed = parseApiErr(err);
      if (parsed.code === 'TENANT_PICK_REQUIRED' && parsed.tenants) {
        setTenantOptions(parsed.tenants);
      }
      if (parsed.code === 'BACKUP_PASSPHRASE') setNeedsPassphrase(true);
      setErrorMsg(parsed.message);
    },
  });

  const isExisting = Boolean(targetTenant);
  const blockedByPreview = Boolean(preview && !preview.canImport);
  const canSubmit =
    Boolean(file) &&
    !completedReport &&
    !blockedByPreview &&
    (!tenantOptions || Boolean(pick)) &&
    (isExisting || slug.trim().length >= 2) &&
    confirmation.trim() === CONFIRMATION &&
    !importMutation.isPending &&
    !previewMutation.isPending;

  const featurePlanOptions = (featurePlans.length
    ? featurePlans.map((fp) => ({
        value: String(fp.id || fp.code || ''),
        label: String(fp.name_ar || fp.name || fp.id || ''),
      }))
    : [
        { value: 'plan_basic', label: 'الباقة الأساسية (Basic)' },
        { value: 'plan_pro', label: 'الباقة الاحترافية (Pro)' },
        { value: 'plan_ultimate', label: 'الباقة المتكاملة (Ultimate)' },
      ]
  ).filter((o) => o.value);

  const inputStyle = {
    width: '100%',
    padding: '7px 10px',
    border: '1px solid #cbd5e1',
    borderRadius: '8px',
    fontSize: '0.82rem',
    background: '#ffffff',
  } as const;

  return (
    <StandardDialog
      open={open}
      compact
      width="min(880px, 95vw)"
      onClose={() => {
        if (!importMutation.isPending) onClose();
      }}
      title={
        isExisting
          ? `استيراد حزمة بيانات (.zsbak) إلى "${targetTenant?.businessName || targetTenant?.slug}"`
          : 'استيراد وترقية منشأة جديدة من الديسكتوب (.zsbak)'
      }
      subtitle={
        isExisting
          ? 'يستبدل بيانات هذه المنشأة ذرياً مع فحص سلامة محاسبية إلزامي (0 انحرافات).'
          : 'ينشئ المنشأة والاشتراك ويستورد جميع بيانات Electron ذرياً بـ 0 انحرافات وإعادة ترقيم حتمي تلقائي.'
      }
      loading={importMutation.isPending}
      loadingText="جاري الاستيراد الذري وإعادة الربط وتشغيل فحص السلامة المحاسبية (0 drifts)..."
      footerActions={
        completedReport ? (
          <Button type="button" onClick={onClose} style={{ background: '#170e5e', color: '#ffffff', fontWeight: 700 }}>
            إغلاق والعودة للقائمة
          </Button>
        ) : (
          <>
            <Button type="button" variant="secondary" onClick={onClose} disabled={importMutation.isPending}>
              إلغاء
            </Button>
            <Button
              type="button"
              onClick={() => importMutation.mutate()}
              disabled={!canSubmit}
              style={{ background: '#170e5e', color: '#ffffff', fontWeight: 700 }}
            >
              {isExisting ? 'استبدال بيانات المنشأة والتحقق' : 'إنشاء المنشأة واستيراد البيانات'}
            </Button>
          </>
        )
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
        {completedReport ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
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
              تم استيراد {completedReport.rows.toLocaleString('en-US')} سجل عبر {completedReport.tables} جدول بنجاح، والمنشأة جاهزة لتسجيل الدخول فوراً.
            </div>
            <TenantPostImportIntegrityBanner
              integrity={completedReport.integrity}
              strategyUsed={completedReport.strategyUsed}
            />
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', alignItems: 'start' }}>
            {/* Right column in RTL: File selection, preview & security */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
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
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: '0.8rem', fontWeight: 800, color: '#0f172a' }}>
                    {file ? file.name : 'اختر ملف حزمة البيانات (.zsbak / .zip / .enc)'}
                  </div>
                  <div style={{ fontSize: '0.72rem', color: '#64748b' }}>
                    {file ? `${(file.size / (1024 * 1024)).toFixed(2)} MB` : 'الحد الأقصى 500 ميجابايت · فحص SHA-256 تلقائي'}
                  </div>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".zsbak,.zip,.enc"
                  style={{ display: 'none' }}
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                />
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => fileInputRef.current?.click()}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}
                >
                  <UploadIcon size={15} />
                  {file ? 'تغيير الملف' : 'اختيار ملف'}
                </Button>
              </div>

              {(needsPassphrase || /\.enc$/i.test(file?.name || '')) && (
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                    كلمة سر فك تشفير الحزمة
                  </label>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      type="password"
                      value={passphrase}
                      onChange={(e) => setPassphrase(e.target.value)}
                      autoComplete="new-password"
                      style={{ ...inputStyle, direction: 'ltr', flex: 1 }} data-lpignore="true" data-1p-ignore="true" data-form-type="other" />
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!file || !passphrase.trim() || previewMutation.isPending}
                      onClick={() => file && previewMutation.mutate({ f: file, pass: passphrase, selectedPick: pick })}
                    >
                      فحص
                    </Button>
                  </div>
                </div>
              )}

              {tenantOptions && (
                <div>
                  <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                    اختر المنشأة من النسخة المجمعة
                  </label>
                  <CustomSelect
                    value={pick}
                    onChange={(val) => {
                      setPick(val);
                      if (file && val) previewMutation.mutate({ f: file, pass: passphrase, selectedPick: val });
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

              <TenantPackagePreviewSummary preview={preview} loading={previewMutation.isPending} />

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
            </div>

            {/* Left column in RTL: Target tenant plan/subscription & confirmation */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {isExisting ? (
                <div
                  style={{
                    background: '#f8fafc',
                    border: '1px solid #e2e8f0',
                    borderRadius: '10px',
                    padding: '12px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '8px',
                    fontSize: '0.8rem',
                  }}
                >
                  <div>
                    <span style={{ color: '#64748b' }}>المنشأة المستهدفة: </span>
                    <strong style={{ color: '#0f172a' }}>{targetTenant?.businessName}</strong> ({targetTenant?.slug})
                  </div>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', color: '#334155', fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={applyManifestPlan}
                      onChange={(e) => setApplyManifestPlan(e.target.checked)}
                    />
                    <span>تطبيق باقة وميزات ملف الحزمة فوق الباقة الحالية للمنشأة</span>
                  </label>
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                      كود المنشأة (Slug) *
                    </label>
                    <input
                      value={slug}
                      onChange={(e) => setSlug(e.target.value)}
                      placeholder="my-shop"
                      style={{ ...inputStyle, direction: 'ltr' }}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                      اسم المنشأة التجاري
                    </label>
                    <input
                      value={businessName}
                      onChange={(e) => setBusinessName(e.target.value)}
                      placeholder="يُقرأ تلقائياً من الحزمة"
                      style={inputStyle}
                    />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                      باقة الصلاحيات والميزات
                    </label>
                    <CustomSelect value={featurePlanId} onChange={setFeaturePlanId} options={featurePlanOptions} />
                  </div>
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                      حالة الاشتراك الأولية
                    </label>
                    <CustomSelect
                      value={status}
                      onChange={(v) => setStatus(v === 'active' ? 'active' : 'trial')}
                      options={[
                        { value: 'trial', label: 'فترة تجريبية (Trial)' },
                        { value: 'active', label: 'اشتراك مفعل (Active)' },
                      ]}
                    />
                  </div>
                  {status === 'trial' ? (
                    <div style={{ gridColumn: 'span 2' }}>
                      <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                        عدد أيام الفترة التجريبية
                      </label>
                      <input inputMode="decimal"
                        type="number"
                        min={1}
                        max={365}
                        value={trialDays}
                        onChange={(e) => setTrialDays(e.target.value)}
                        style={{ ...inputStyle, direction: 'ltr' }}
                      />
                    </div>
                  ) : (
                    <>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                          خطة الاشتراك (SaaS Plan)
                        </label>
                        <CustomSelect
                          value={saasPlanId}
                          onChange={setSaasPlanId}
                          placeholder="تلقائي (أول خطة)"
                          options={plans.map((p) => ({
                            value: String(p.id),
                            label: `${p.name} (${p.price} ${p.currency})`,
                          }))}
                        />
                      </div>
                      <div>
                        <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
                          مدة الاشتراك (بالشهور)
                        </label>
                        <input inputMode="decimal"
                          type="number"
                          min={1}
                          max={60}
                          value={durationMonths}
                          onChange={(e) => setDurationMonths(e.target.value)}
                          style={{ ...inputStyle, direction: 'ltr' }}
                        />
                      </div>
                    </>
                  )}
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
                  style={{ ...inputStyle, direction: 'ltr' }}
                />
              </div>
            </div>
          </div>
        )}
      </div>
    </StandardDialog>
  );
}
