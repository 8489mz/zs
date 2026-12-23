import { useState, type Dispatch, type SetStateAction } from 'react';
import { Button } from '@/shared/ui/button';
import { DialogShell } from '@/shared/components/dialog-shell';
import { CheckIcon, CopyIcon, XIcon } from '@/shared/components/icons/AppIcons';
import { useTranslation } from 'react-i18next';
import {
  UPDATE_STAGES_META,
  UPDATE_STAGES_ORDER,
  copyDiagnosticText,
  formatUpdaterSupportReport,
  type UpdateFailureDetails,
  type UpdateStage,
} from './system-updates-shared';

export interface LocalUpdateModalState {
  open: boolean;
  file: File | null;
  passcode: string;
  status: 'error' | 'idle' | 'uploading' | 'success';
  error?: string;
  failureDetails?: UpdateFailureDetails;
}

export interface UpdateProgressInfo {
  percent: number;
  stage: UpdateStage;
  stepTitle: string;
  stepDesc: string;
}

export interface SystemUpdatesLocalZipModalProps {
  localUpdateState: LocalUpdateModalState;
  setLocalUpdateState: Dispatch<SetStateAction<LocalUpdateModalState>>;
  t: ReturnType<typeof useTranslation>['t'];
  handleApplyLocalUpdate: () => Promise<void>;
  progressInfo: UpdateProgressInfo;
}

export function SystemUpdatesLocalZipModal({
  localUpdateState,
  setLocalUpdateState,
  t,
  handleApplyLocalUpdate,
  progressInfo,
}: SystemUpdatesLocalZipModalProps) {
  const [copiedError, setCopiedError] = useState(false);
  const activeStageIndex = UPDATE_STAGES_ORDER.indexOf(progressInfo.stage);

  const handleCopyError = async () => {
    const report = formatUpdaterSupportReport(
      localUpdateState.failureDetails || {
        stage: progressInfo.stage,
        stageLabelAr: UPDATE_STAGES_META[progressInfo.stage].shortLabelAr,
        errorMessageAr: localUpdateState.error || 'تعذر تطبيق التحديث',
      },
    );
    const ok = await copyDiagnosticText(report);
    if (ok) {
      setCopiedError(true);
      setTimeout(() => setCopiedError(false), 2500);
    }
  };

  return (
    <>
      {localUpdateState.open && (
        <DialogShell
          open={localUpdateState.open}
          onClose={() => localUpdateState.status !== 'uploading' && setLocalUpdateState((s) => ({ ...s, open: false }))}
          width="min(620px, 95vw)"
          ariaLabel={t('settings.workspace_sections.system_updates_section.s76', 'تطبيق حزمة التحديث')}
        >
          <div
            style={{
              width: '100%',
              background: '#ffffff',
              overflow: 'hidden',
              textAlign: 'right',
              color: '#0f172a',
              position: 'relative',
              direction: 'rtl',
            }}
          >
            <div style={{ padding: '20px 24px 22px' }}>
              {/* Header with Brand & Close */}
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  marginBottom: '16px',
                  borderBottom: '1px solid #f1f5f9',
                  paddingBottom: '14px',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                  <img
                    src="./brand/z-erp-approved-icon.png"
                    alt="Z-ERP"
                    style={{ width: '36px', height: '36px', objectFit: 'contain' }}
                  />
                  <div>
                    <h3 style={{ margin: 0, fontSize: '15.5px', fontWeight: 800, color: '#0f172a' }}>
                      {localUpdateState.file
                        ? t('settings.workspace_sections.system_updates_section.s77', 'تطبيق حزمة التحديث (.ZIP)')
                        : 'ترقية المنظومة وتطبيق التحديث'}
                    </h3>
                    <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                      {t('settings.workspace_sections.system_updates_section.s78', 'تثبيت وترقية المنظومة محلياً من ملف معتمد')}
                    </div>
                  </div>
                </div>
                {localUpdateState.status !== 'uploading' && localUpdateState.status !== 'success' && (
                  <button
                    type="button"
                    onClick={() => setLocalUpdateState((s) => ({ ...s, open: false }))}
                    style={{
                      width: '32px',
                      height: '32px',
                      borderRadius: '8px',
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      color: '#64748b',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                    title={t('settings.workspace_sections.system_updates_section.s79', 'إغلاق')}
                  >
                    <XIcon size={14} />
                  </button>
                )}
              </div>

              {localUpdateState.status === 'idle' && localUpdateState.file && (
                <>
                  {/* File Metadata Panel */}
                  <div
                    style={{
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      borderRadius: '12px',
                      padding: '12px 16px',
                      marginBottom: '14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <div
                        style={{
                          width: '36px',
                          height: '36px',
                          borderRadius: '10px',
                          background: '#eff6ff',
                          color: '#2563eb',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="17 8 12 3 7 8" />
                          <line x1="12" y1="3" x2="12" y2="15" />
                        </svg>
                      </div>
                      <div>
                        <div style={{ fontWeight: 800, fontSize: '13.5px', color: '#0f172a' }}>{localUpdateState.file.name}</div>
                        <div style={{ fontSize: '12px', color: '#64748b', marginTop: '2px' }}>
                          {t('settings.workspace_sections.system_updates_section.s80', 'حجم الحزمة:')}{' '}
                          {(localUpdateState.file.size / 1024 / 1024).toFixed(2)}{' '}
                          {t('settings.workspace_sections.system_updates_section.s81', 'ميجابايت')}
                        </div>
                      </div>
                    </div>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '4px 10px',
                        borderRadius: '20px',
                        background: '#ecfdf5',
                        color: '#059669',
                        border: '1px solid #a7f3d0',
                      }}
                    >
                      {t('settings.workspace_sections.system_updates_section.s82', 'جاهز للتثبيت')}
                    </span>
                  </div>

                  {/* Passcode Input */}
                  <div style={{ marginBottom: '14px' }}>
                    <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '6px' }}>
                      {t('settings.workspace_sections.system_updates_section.s83', 'كود تفعيل التحديث المعتمد:')}
                    </label>
                    <input
                      type="password"
                      autoComplete="new-password"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      data-form-type="other"
                      style={{
                        width: '100%',
                        height: '40px',
                        background: '#f8fafc',
                        border: '1.5px solid #cbd5e1',
                        borderRadius: '10px',
                        color: '#0f172a',
                        padding: '0 14px',
                        fontSize: '14px',
                        fontFamily: 'monospace',
                        fontWeight: 700,
                        direction: 'ltr',
                        textAlign: 'center',
                        outline: 'none',
                      }}
                      placeholder="ZS-UPD-XXXX-XXXX"
                      value={localUpdateState.passcode}
                      onChange={(e) => setLocalUpdateState((s) => ({ ...s, passcode: e.target.value }))}
                    />
                  </div>

                  {/* Security Notice */}
                  <div
                    style={{
                      padding: '10px 14px',
                      background: '#f0fdf4',
                      borderRadius: '10px',
                      border: '1px solid #bbf7d0',
                      fontSize: '12px',
                      color: '#166534',
                      lineHeight: 1.5,
                      marginBottom: '16px',
                      display: 'flex',
                      gap: '8px',
                      alignItems: 'center',
                    }}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="#16a34a" strokeWidth="2.2" style={{ flexShrink: 0 }}>
                      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    </svg>
                    <span>
                      <strong>{t('settings.workspace_sections.system_updates_section.s84', 'إجراء الأمان')}</strong>
                      {t('settings.workspace_sections.system_updates_section.s85', ': سيتم أخذ نسخة احتياطية آمنة لقاعدة البيانات والملفات تلقائياً قبل الترقية.')}
                    </span>
                  </div>

                  {/* Action Buttons */}
                  <div style={{ display: 'flex', gap: '10px' }}>
                    <Button
                      variant="primary"
                      style={{
                        flex: 1,
                        height: '42px',
                        fontWeight: 800,
                        borderRadius: '10px',
                        background: '#170e5e',
                        borderColor: '#170e5e',
                      }}
                      onClick={handleApplyLocalUpdate}
                    >
                      {t('settings.workspace_sections.system_updates_section.s86', 'تأكيد وبدء التثبيت')}
                    </Button>
                    <Button
                      variant="secondary"
                      style={{ height: '42px', borderRadius: '10px' }}
                      onClick={() => setLocalUpdateState((s) => ({ ...s, open: false }))}
                    >
                      {t('settings.workspace_sections.system_updates_section.s87', 'إلغاء')}
                    </Button>
                  </div>
                </>
              )}

              {(localUpdateState.status === 'uploading' || localUpdateState.status === 'success') && (
                <div style={{ textAlign: 'center', padding: '6px 0' }}>
                  <div
                    style={{
                      width: '56px',
                      height: '56px',
                      borderRadius: '16px',
                      background: progressInfo.percent === 100 ? '#ecfdf5' : '#eff6ff',
                      border: progressInfo.percent === 100 ? '1.5px solid #a7f3d0' : '1.5px solid #bfdbfe',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      margin: '0 auto 12px',
                    }}
                  >
                    {progressInfo.percent === 100 ? (
                      <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="#059669" strokeWidth="2.5">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    ) : (
                      <svg
                        viewBox="0 0 24 24"
                        width="28"
                        height="28"
                        fill="none"
                        stroke="#2563eb"
                        strokeWidth="2.2"
                        style={{ animation: 'spin 1.8s linear infinite' }}
                      >
                        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                      </svg>
                    )}
                  </div>

                  <h3 style={{ margin: '0 0 4px', fontSize: '16px', fontWeight: 800, color: '#0f172a' }}>
                    {progressInfo.stepTitle || t('settings.workspace_sections.system_updates_section.s88', 'جاري تطبيق الترقية البرمجية...')}
                  </h3>
                  <p style={{ margin: '0 auto 14px', fontSize: '12.5px', color: '#64748b', lineHeight: 1.5, maxWidth: '460px' }}>
                    {progressInfo.stepDesc || t('settings.workspace_sections.system_updates_section.s89', 'يرجى الانتظار حتى اكتمال الترقية بأمان')}
                  </p>

                  {/* 8 Real Update Stages */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '6px', marginBottom: '14px' }}>
                    {UPDATE_STAGES_ORDER.map((stageKey, idx) => {
                      const meta = UPDATE_STAGES_META[stageKey];
                      const isDone = activeStageIndex > idx || progressInfo.percent === 100;
                      const isActive = activeStageIndex === idx && progressInfo.percent < 100;
                      return (
                        <div
                          key={stageKey}
                          style={{
                            padding: '7px 4px',
                            borderRadius: '9px',
                            background: isDone ? '#ecfdf5' : isActive ? '#eff6ff' : '#f8fafc',
                            border: isDone ? '1px solid #a7f3d0' : isActive ? '1px solid #93c5fd' : '1px solid #e2e8f0',
                            color: isDone ? '#059669' : isActive ? '#1d4ed8' : '#64748b',
                            fontSize: '11px',
                            fontWeight: 700,
                          }}
                        >
                          <div style={{ fontSize: '11px', marginBottom: '2px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                            {isDone ? <CheckIcon size={12} /> : idx + 1}
                          </div>
                          <div>{meta.shortLabelAr}</div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Progress Bar */}
                  <div
                    style={{
                      background: '#f1f5f9',
                      borderRadius: '999px',
                      height: '10px',
                      padding: '2px',
                      border: '1px solid #e2e8f0',
                      marginBottom: '10px',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${progressInfo.percent}%`,
                        height: '100%',
                        borderRadius: '999px',
                        background: 'linear-gradient(90deg, #170e5e 0%, #2563eb 60%, #10b981 100%)',
                      }}
                    />
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      fontSize: '12.5px',
                      color: '#64748b',
                      fontWeight: 700,
                      marginBottom: '12px',
                    }}
                  >
                    <span>
                      {t('settings.workspace_sections.system_updates_section.s94', 'التقدم العام للترقية')} ({progressInfo.stage})
                    </span>
                    <span style={{ fontSize: '14px', fontWeight: 800, color: '#0f172a', fontFamily: 'monospace' }}>
                      {progressInfo.percent}%
                    </span>
                  </div>

                  <div
                    style={{
                      padding: '9px 14px',
                      background: '#f8fafc',
                      borderRadius: '10px',
                      border: '1px solid #e2e8f0',
                      fontSize: '12px',
                      color: '#475569',
                    }}
                  >
                    {t('settings.workspace_sections.system_updates_section.s95', 'حماية البيانات نشطة: سيتم تسجيل كل مرحلة في updater.log مع استرجاع تلقائي عند أي خلل.')}
                  </div>
                </div>
              )}

              {localUpdateState.status === 'error' && (
                <div style={{ padding: '8px 0' }}>
                  <div style={{ textAlign: 'center', marginBottom: '14px' }}>
                    <div
                      style={{
                        width: '50px',
                        height: '50px',
                        borderRadius: '14px',
                        background: '#fee2e2',
                        color: '#dc2626',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        margin: '0 auto 10px',
                        border: '1px solid #fecaca',
                      }}
                    >
                      <XIcon size={22} />
                    </div>
                    <h4 style={{ margin: 0, fontSize: '16px', fontWeight: 800, color: '#991b1b' }}>
                      {t('settings.workspace_sections.system_updates_section.s96', 'تعذر تطبيق التحديث')}
                    </h4>
                    {localUpdateState.failureDetails && (
                      <div style={{ marginTop: '6px', display: 'flex', justifyContent: 'center', gap: '6px', flexWrap: 'wrap' }}>
                        <span
                          style={{
                            fontSize: '11.5px',
                            fontWeight: 700,
                            padding: '2px 10px',
                            borderRadius: '999px',
                            background: '#fee2e2',
                            color: '#991b1b',
                            border: '1px solid #fecaca',
                          }}
                        >
                          المرحلة: {localUpdateState.failureDetails.stageLabelAr} ({localUpdateState.failureDetails.stage})
                        </span>
                        {localUpdateState.failureDetails.errorCode && (
                          <span
                            dir="ltr"
                            style={{
                              fontSize: '11px',
                              fontWeight: 700,
                              fontFamily: 'monospace',
                              padding: '2px 8px',
                              borderRadius: '999px',
                              background: '#f8fafc',
                              color: '#475569',
                              border: '1px solid #e2e8f0',
                            }}
                          >
                            {localUpdateState.failureDetails.errorCode}
                          </span>
                        )}
                      </div>
                    )}
                    <p style={{ margin: '10px auto 0', fontSize: '13px', color: '#334155', lineHeight: 1.6 }}>
                      {localUpdateState.error}
                    </p>
                  </div>

                  {localUpdateState.failureDetails?.requiresElevation && (
                    <div
                      style={{
                        padding: '10px 12px',
                        borderRadius: '10px',
                        background: '#fffbeb',
                        border: '1px solid #fde68a',
                        color: '#92400e',
                        fontSize: '12px',
                        fontWeight: 600,
                        marginBottom: '12px',
                      }}
                    >
                      إذا كان البرنامج مثبتاً في مسار محمي مثل Program Files، أغلق البرنامج وأعد تشغيله «كمسؤول» (Run as Administrator) ثم أعد المحاولة.
                    </div>
                  )}

                  {(localUpdateState.failureDetails?.technicalError || localUpdateState.failureDetails?.logPath) && (
                    <div
                      dir="ltr"
                      style={{
                        background: '#f8fafc',
                        border: '1px solid #e2e8f0',
                        borderRadius: '8px',
                        padding: '8px 12px',
                        fontFamily: 'monospace',
                        fontSize: '11.5px',
                        color: '#475569',
                        marginBottom: '14px',
                        maxHeight: '100px',
                        overflowY: 'auto',
                        wordBreak: 'break-word',
                      }}
                    >
                      {localUpdateState.failureDetails.technicalError && (
                        <div>Details: {localUpdateState.failureDetails.technicalError}</div>
                      )}
                      {localUpdateState.failureDetails.logPath && (
                        <div>Log: {localUpdateState.failureDetails.logPath}</div>
                      )}
                    </div>
                  )}

                  <div style={{ display: 'flex', justifyContent: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <Button
                      variant="primary"
                      onClick={handleCopyError}
                      style={{
                        borderRadius: '10px',
                        background: '#170e5e',
                        borderColor: '#170e5e',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '6px',
                      }}
                    >
                      <CopyIcon size={14} />
                      <span>{copiedError ? 'تم نسخ تفاصيل الخطأ بنجاح' : 'نسخ تفاصيل الخطأ للدعم'}</span>
                    </Button>
                    <Button
                      variant="secondary"
                      style={{ borderRadius: '10px' }}
                      onClick={() => setLocalUpdateState((s) => ({ ...s, open: false }))}
                    >
                      {t('settings.workspace_sections.system_updates_section.s97', 'إغلاق')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </DialogShell>
      )}
    </>
  );
}
