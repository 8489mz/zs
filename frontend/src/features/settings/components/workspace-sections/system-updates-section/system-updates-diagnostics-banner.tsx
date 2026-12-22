import { useState } from 'react';
import { Button } from '@/shared/ui/button';
import { AlertTriangleIcon, ShieldCheckIcon, CopyIcon, XIcon } from '@/shared/components/icons/AppIcons';
import {
  UPDATE_STAGES_META,
  copyDiagnosticText,
  formatUpdaterSupportReport,
  type UpdaterStatusPayload,
} from './system-updates-shared';

export interface SystemUpdatesDiagnosticsBannerProps {
  status: UpdaterStatusPayload | null;
  currentVersion: string;
  onDismiss: () => void;
}

export function SystemUpdatesDiagnosticsBanner({
  status,
  currentVersion,
  onDismiss,
}: SystemUpdatesDiagnosticsBannerProps) {
  const [copied, setCopied] = useState(false);

  if (!status || status.dismissed) return null;
  if (status.status !== 'failed' && status.status !== 'rolled_back') return null;

  const stageMeta = UPDATE_STAGES_META[status.stage] || UPDATE_STAGES_META.checking;
  const stageLabel = status.stageLabelAr || stageMeta.shortLabelAr;

  const handleCopy = async () => {
    const report = formatUpdaterSupportReport({
      stage: status.stage,
      stageLabelAr: stageLabel,
      errorCode: status.errorCode,
      errorMessageAr: status.errorMessageAr || 'تعذر إكمال آخر محاولة تحديث.',
      technicalError: status.technicalError,
      requiresElevation: status.requiresElevation,
      rolledBack: status.rolledBack,
      logPath: status.logPath,
      recentLog: status.recentLog,
      fromVersion: status.fromVersion || currentVersion,
      targetVersion: status.targetVersion,
      updatedAt: status.updatedAt,
    });
    const ok = await copyDiagnosticText(report);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    }
  };

  return (
    <div
      role="alert"
      style={{
        background: '#ffffff',
        border: '1px solid #fecaca',
        borderRight: '4px solid #dc2626',
        borderRadius: '14px',
        padding: '16px 20px',
        boxShadow: '0 2px 8px rgba(15, 23, 42, 0.04)',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', flex: 1 }}>
          <div
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '10px',
              background: '#fef2f2',
              color: '#dc2626',
              border: '1px solid #fecaca',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <AlertTriangleIcon size={18} />
          </div>
          <div style={{ flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginBottom: '4px' }}>
              <strong style={{ fontSize: '14px', fontWeight: 800, color: '#991b1b' }}>
                تعذر إكمال آخر محاولة تحديث {status.targetVersion ? `(v${status.targetVersion})` : ''}
              </strong>
              <span
                style={{
                  fontSize: '11px',
                  fontWeight: 700,
                  padding: '2px 8px',
                  borderRadius: '999px',
                  background: '#fee2e2',
                  color: '#991b1b',
                  border: '1px solid #fecaca',
                }}
              >
                المرحلة: {stageLabel} ({status.stage})
              </span>
              {status.errorCode && (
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
                  {status.errorCode}
                </span>
              )}
            </div>
            <p style={{ margin: 0, fontSize: '13px', color: '#334155', lineHeight: 1.6 }}>
              {status.errorMessageAr || 'حدث خطأ أثناء تطبيق التحديث. يمكنك نسخ التفاصيل التقنية وإرسالها للدعم الفني.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          title="إغلاق التنبيه"
          style={{
            width: '30px',
            height: '30px',
            borderRadius: '8px',
            background: '#f8fafc',
            border: '1px solid #e2e8f0',
            color: '#64748b',
            cursor: 'pointer',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexShrink: 0,
          }}
        >
          <XIcon size={14} />
        </button>
      </div>

      {status.rolledBack && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 12px',
            borderRadius: '10px',
            background: '#f0fdf4',
            border: '1px solid #bbf7d0',
            color: '#166534',
            fontSize: '12px',
            fontWeight: 600,
          }}
        >
          <ShieldCheckIcon size={15} />
          <span>تم استرجاع النسخة السابقة تلقائياً وبقيت قاعدة البيانات والملفات سليمة بالكامل.</span>
        </div>
      )}

      {status.requiresElevation && (
        <div
          style={{
            padding: '8px 12px',
            borderRadius: '10px',
            background: '#fffbeb',
            border: '1px solid #fde68a',
            color: '#92400e',
            fontSize: '12px',
            fontWeight: 600,
          }}
        >
          إجراء مقترح: أغلق البرنامج ثم اضغط بزر الفأرة الأيمن على أيقونة ZSystems POS واختر «تشغيل كمسؤول» (Run as Administrator) ثم أعد المحاولة.
        </div>
      )}

      {(status.technicalError || status.logPath) && (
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
            wordBreak: 'break-word',
          }}
        >
          {status.technicalError && <div>Error: {status.technicalError}</div>}
          {status.logPath && <div>Log: {status.logPath}</div>}
        </div>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <Button
          variant="primary"
          onClick={handleCopy}
          style={{
            background: '#170e5e',
            borderColor: '#170e5e',
            color: '#ffffff',
            fontWeight: 700,
            fontSize: '12.5px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
          }}
        >
          <CopyIcon size={14} />
          <span>{copied ? 'تم نسخ تفاصيل الخطأ بنجاح' : 'نسخ تفاصيل الخطأ للدعم'}</span>
        </Button>
        <Button variant="secondary" onClick={onDismiss} style={{ fontSize: '12.5px' }}>
          إخفاء التنبيه
        </Button>
      </div>
    </div>
  );
}
