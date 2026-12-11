import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/shared/ui/button';
import {
  AlertTriangleIcon,
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ClockIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from '@/shared/components/icons/AppIcons';
import { ApiError } from '@/lib/http';
import { isAdminUser, useAuthStore } from '@/stores/auth-store';
import {
  runAccountingIntegrityCheck,
  type AccountingIntegrityCheck,
  type AccountingIntegrityReport,
} from '@/shared/api/accounting-reports';
import { getIntegrityCheckLabel } from './accounting-integrity-labels';

function resolveErrorStatus(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.status;
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === 'number') return status;
  }
  return undefined;
}

function formatErrorMessage(error: unknown, isEn: boolean): string {
  if (resolveErrorStatus(error) === 403) {
    return isEn
      ? 'You do not have permission to run the accounting integrity check (restricted to administrators).'
      : 'ليس لديك صلاحية تنفيذ فحص سلامة الحسابات (مقتصر على مدير المنشأة أو مدير المنصة).';
  }
  if (error instanceof Error && error.message.trim()) return error.message;
  return isEn
    ? 'Failed to run accounting integrity check. Please try again.'
    : 'تعذر تنفيذ فحص سلامة الحسابات. يرجى المحاولة مرة أخرى.';
}

function formatSampleValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function IntegritySamplesTable({ samples, isEn }: { samples: Array<Record<string, unknown>>; isEn: boolean }) {
  if (!samples.length) {
    return (
      <div style={{ fontSize: '12px', color: '#64748b', padding: '8px 10px' }}>
        {isEn ? 'No sample rows were returned for this check.' : 'لم يتم إرجاع عينات تفصيلية لهذا الفحص.'}
      </div>
    );
  }

  const columns = Array.from(
    samples.reduce((set, row) => {
      Object.keys(row).forEach((key) => set.add(key));
      return set;
    }, new Set<string>()),
  );

  return (
    <div
      className="thin-scrollbar"
      dir="ltr"
      style={{
        marginTop: '8px',
        maxHeight: '220px',
        overflow: 'auto',
        border: '1px solid #fecaca',
        borderRadius: '8px',
        background: '#fffafa',
      }}
    >
      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
        <thead>
          <tr style={{ background: '#fef2f2', borderBottom: '1px solid #fecaca' }}>
            {columns.map((column) => (
              <th
                key={column}
                style={{
                  padding: '6px 10px',
                  textAlign: 'left',
                  fontWeight: 700,
                  color: '#991b1b',
                  whiteSpace: 'nowrap',
                }}
              >
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {samples.map((sample, rowIndex) => (
            <tr key={rowIndex} style={{ borderBottom: rowIndex < samples.length - 1 ? '1px solid #fee2e2' : 'none' }}>
              {columns.map((column) => (
                <td
                  key={column}
                  style={{ padding: '6px 10px', color: '#1e293b', fontFamily: 'monospace', whiteSpace: 'nowrap' }}
                >
                  {formatSampleValue(sample[column])}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AccountingIntegrityCheckCard() {
  const { i18n } = useTranslation();
  const isEn = Boolean(i18n.language?.startsWith('en'));
  const user = useAuthStore((state) => state.user);

  const [isRunning, setIsRunning] = useState(false);
  const [report, setReport] = useState<AccountingIntegrityReport | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lastCheckedAt, setLastCheckedAt] = useState<Date | null>(null);
  const [isListExpanded, setIsListExpanded] = useState(false);
  const [expandedSampleCodes, setExpandedSampleCodes] = useState<Record<string, boolean>>({});
  const inFlightRef = useRef(false);

  if (!isAdminUser(user)) return null;

  const handleRunCheck = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsRunning(true);
    setErrorMessage(null);
    try {
      const result = await runAccountingIntegrityCheck();
      setReport(result);
      setLastCheckedAt(new Date());
      setExpandedSampleCodes({});
      setIsListExpanded(!result.passed);
    } catch (error) {
      setErrorMessage(formatErrorMessage(error, isEn));
    } finally {
      inFlightRef.current = false;
      setIsRunning(false);
    }
  };

  const toggleSamples = (code: string) => {
    setExpandedSampleCodes((prev) => ({ ...prev, [code]: !prev[code] }));
  };

  const totalChecks = report?.checks.length ?? 25;
  const passedChecksCount = report ? report.checks.filter((item) => item.count === 0).length : 0;
  const failedChecksCount = report ? report.checks.filter((item) => item.count > 0).length : 0;
  const totalDeviations = report ? report.checks.reduce((sum, item) => sum + item.count, 0) : 0;
  const orderedChecks: AccountingIntegrityCheck[] = report
    ? [...report.checks].sort((a, b) => (b.count > 0 ? 1 : 0) - (a.count > 0 ? 1 : 0))
    : [];

  const formattedLastChecked = lastCheckedAt
    ? lastCheckedAt.toLocaleString(isEn ? 'en-US' : 'ar-EG', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : null;

  return (
    <section
      aria-label={isEn ? 'Accounting Integrity Health Check' : 'صحة وسلامة الحسابات'}
      dir={isEn ? 'ltr' : 'rtl'}
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '14px',
        padding: '16px 20px',
        marginBottom: '16px',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.03)',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
          <div
            style={{
              width: '40px',
              height: '40px',
              borderRadius: '11px',
              background: report ? (report.passed ? '#ecfdf5' : '#fef2f2') : '#eef2ff',
              color: report ? (report.passed ? '#059669' : '#dc2626') : '#170e5e',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            {report && !report.passed ? <ShieldAlertIcon size={20} /> : <ShieldCheckIcon size={20} />}
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <h3 style={{ margin: 0, fontSize: '0.98rem', fontWeight: 700, color: '#0f172a' }}>
                {isEn ? 'Accounting Integrity Health Check (25 Checks)' : 'صحة وسلامة الحسابات (25 فحصاً محاسبياً)'}
              </h3>
              {report ? (
                <span
                  data-testid="integrity-status-badge"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    padding: '3px 10px',
                    borderRadius: '9999px',
                    fontSize: '0.74rem',
                    fontWeight: 700,
                    background: report.passed ? '#ecfdf5' : '#fef2f2',
                    color: report.passed ? '#047857' : '#b91c1c',
                    border: `1px solid ${report.passed ? '#a7f3d0' : '#fecaca'}`,
                  }}
                >
                  {report.passed ? <CheckCircleIcon size={13} /> : <AlertTriangleIcon size={13} />}
                  <span>
                    {report.passed
                      ? isEn
                        ? `Healthy — ${passedChecksCount}/${totalChecks} checks without deviations`
                        : `سليم — ${passedChecksCount}/${totalChecks} فحص بدون انحراف`
                      : isEn
                        ? `${totalDeviations} deviation(s) detected`
                        : `تم رصد ${totalDeviations} انحراف`}
                  </span>
                </span>
              ) : null}
            </div>
            <p style={{ margin: '3px 0 0', fontSize: '0.8rem', color: '#64748b', lineHeight: 1.45 }}>
              {isEn
                ? 'On-demand read-only reconciliation across journals, subledgers, inventory, treasury, shifts, and documents.'
                : 'فحص قراءة فقط عند الطلب للتحقق من توازن القيود والأستاذ العام والعملاء والموردين والمخزون والخزينة والورديات والفواتير.'}
            </p>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          {formattedLastChecked ? (
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                fontSize: '0.75rem',
                color: '#64748b',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '8px',
                padding: '5px 9px',
              }}
            >
              <ClockIcon size={13} color="#64748b" />
              <span>
                {isEn ? 'Last check:' : 'آخر فحص:'} {formattedLastChecked}
              </span>
            </span>
          ) : null}

          <Button
            type="button"
            onClick={() => void handleRunCheck()}
            disabled={isRunning}
            style={{
              background: '#170e5e',
              color: '#ffffff',
              fontWeight: 700,
              fontSize: '0.82rem',
              padding: '8px 16px',
              borderRadius: '8px',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              border: 'none',
              cursor: isRunning ? 'wait' : 'pointer',
              opacity: isRunning ? 0.78 : 1,
            }}
          >
            <RefreshCwIcon size={15} />
            <span>
              {isRunning
                ? isEn
                  ? 'Running 25 Checks...'
                  : 'جاري فحص سلامة الحسابات...'
                : isEn
                  ? 'Run Accounting Integrity Check Now'
                  : 'فحص سلامة الحسابات الآن'}
            </span>
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '10px 14px',
            borderRadius: '9px',
            background: '#fef2f2',
            border: '1px solid #fecaca',
            color: '#991b1b',
            fontSize: '0.82rem',
            fontWeight: 600,
          }}
        >
          <AlertTriangleIcon size={16} color="#dc2626" style={{ flexShrink: 0 }} />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      {report ? (
        <div style={{ borderTop: '1px solid #f1f5f9', paddingTop: '10px' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: '8px',
            }}
          >
            <span style={{ fontSize: '0.78rem', color: '#475569', fontWeight: 600 }}>
              {report.passed
                ? isEn
                  ? `All ${totalChecks} accounting and operational checks passed with zero discrepancies.`
                  : `اجتازت كافة الفحوصات (${totalChecks} فحصاً) المطابقة المحاسبية والتشغيلية بنجاح دون أي فروقات.`
                : isEn
                  ? `${failedChecksCount} of ${totalChecks} checks reported discrepancies (${totalDeviations} total).`
                  : `${failedChecksCount} فحص مخالف من أصل ${totalChecks} بإجمالي ${totalDeviations} انحراف.`}
            </span>

            <button
              type="button"
              onClick={() => setIsListExpanded((prev) => !prev)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                background: '#f8fafc',
                border: '1px solid #cbd5e1',
                borderRadius: '8px',
                padding: '5px 11px',
                fontSize: '0.76rem',
                fontWeight: 600,
                color: '#334155',
                cursor: 'pointer',
              }}
            >
              <span>
                {isListExpanded
                  ? isEn
                    ? 'Hide Checks List'
                    : 'إخفاء قائمة الفحوصات'
                  : isEn
                    ? `Show All ${totalChecks} Checks`
                    : `عرض قائمة الفحوصات (${totalChecks})`}
              </span>
              {isListExpanded ? <ChevronUpIcon size={14} /> : <ChevronDownIcon size={14} />}
            </button>
          </div>

          {isListExpanded ? (
            <div
              className="thin-scrollbar"
              style={{
                marginTop: '10px',
                maxHeight: '360px',
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
              }}
            >
              {orderedChecks.map((check) => {
                const hasIssue = check.count > 0;
                const isSampleOpen = Boolean(expandedSampleCodes[check.code]);
                return (
                  <div
                    key={check.code}
                    style={{
                      border: `1px solid ${hasIssue ? '#fecaca' : '#e2e8f0'}`,
                      background: hasIssue ? '#fef2f2' : '#f8fafc',
                      borderRadius: '9px',
                      padding: '9px 12px',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: '10px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                        {hasIssue ? (
                          <AlertTriangleIcon size={15} color="#dc2626" style={{ flexShrink: 0 }} />
                        ) : (
                          <CheckCircleIcon size={15} color="#16a34a" style={{ flexShrink: 0 }} />
                        )}
                        <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                          <span style={{ fontSize: '0.82rem', fontWeight: 700, color: '#0f172a' }}>
                            {getIntegrityCheckLabel(check.code, isEn)}
                          </span>
                          <code style={{ fontSize: '0.7rem', color: '#64748b' }}>{check.code}</code>
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                        <span
                          style={{
                            padding: '2px 9px',
                            borderRadius: '9999px',
                            fontSize: '0.74rem',
                            fontWeight: 700,
                            background: hasIssue ? '#fee2e2' : '#dcfce7',
                            color: hasIssue ? '#991b1b' : '#166534',
                          }}
                        >
                          {hasIssue
                            ? isEn
                              ? `${check.count} issue(s)`
                              : `${check.count} انحراف`
                            : isEn
                              ? '0 issues'
                              : '0 انحراف'}
                        </span>

                        {hasIssue ? (
                          <button
                            type="button"
                            onClick={() => toggleSamples(check.code)}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              padding: '3px 9px',
                              borderRadius: '7px',
                              border: '1px solid #fca5a5',
                              background: '#ffffff',
                              color: '#991b1b',
                              fontSize: '0.74rem',
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            <span>
                              {isSampleOpen
                                ? isEn
                                  ? 'Hide Samples'
                                  : 'إخفاء العينات'
                                : isEn
                                  ? `View Samples (${check.samples.length})`
                                  : `عرض العينات (${check.samples.length})`}
                            </span>
                            {isSampleOpen ? <ChevronUpIcon size={13} /> : <ChevronDownIcon size={13} />}
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {hasIssue && isSampleOpen ? <IntegritySamplesTable samples={check.samples} isEn={isEn} /> : null}
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
