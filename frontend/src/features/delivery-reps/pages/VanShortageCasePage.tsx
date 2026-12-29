import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { PageHeader } from '@/shared/components/page-header';
import { FormSection } from '@/shared/components/form-section';
import { QueryFeedback } from '@/shared/components/query-feedback';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { Card } from '@/shared/ui/card';
import { ArrowRightIcon, CheckCircleIcon, AlertTriangleIcon, FileTextIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrency } from '@/lib/format';
import { labelInternalCode } from '@/shared/lib/internal-code-labels';
import { toast } from '@/shared/components/system-alert';
import { useVanShortageCase, useVanShortageCaseMutations } from '../hooks/useVanShortageCase';
import { getEntryTypeBadge, getStatusBadge } from '../components/van-financial-ledger/ledger-badges';
import { ShortageTransferCorrectionModal } from '../components/van-financial-ledger/ShortageTransferCorrectionModal';

function formatDt(value: string | null | undefined, tz = 'Africa/Cairo'): string {
  if (!value) return '-';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  try {
    return new Intl.DateTimeFormat('ar-EG', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch {
    return d.toLocaleString('ar-EG');
  }
}

function channelLabelAr(channel: string | null | undefined): string {
  const ch = String(channel || 'cash').toLowerCase();
  if (ch === 'cash') return 'كاش';
  if (ch === 'instapay') return 'إنستاباي';
  if (ch === 'wallet' || ch === 'vodafone_cash') return 'محفظة إلكترونية';
  if (ch === 'bank_transfer' || ch === 'bank') return 'تحويل بنكي';
  if (ch === 'card') return 'بطاقة';
  if (ch === 'credit') return 'آجل';
  if (ch === 'split' || ch === 'mixed') return 'مختلط';
  if (ch === 'owner_personal') return 'حساب شخصي للمالك';
  return ch;
}

function reviewStatusLabelAr(status: string | null | undefined): { label: string; color: string; bg: string } | null {
  if (status === 'pending_review') return { label: 'تحويل تحت المراجعة', color: '#92400e', bg: '#fef3c7' };
  if (status === 'confirmed') return { label: 'تحويل مؤكد', color: '#166534', bg: '#dcfce7' };
  return null;
}

export function VanShortageCasePage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const numericId = id && Number(id) > 0 ? Number(id) : null;

  const caseQuery = useVanShortageCase(numericId);
  const { correctTransferMutation, markUnderReviewMutation } = useVanShortageCaseMutations(numericId);

  const [activeDocTab, setActiveDocTab] = useState<'collections' | 'sales' | 'returns' | 'journals'>('collections');
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [underReviewModalOpen, setUnderReviewModalOpen] = useState(false);
  const [underReviewNotes, setUnderReviewNotes] = useState('');
  const [evidencePreviewUrl, setEvidencePreviewUrl] = useState<string | null>(null);

  const data = caseQuery.data;
  const item = data?.item;
  const trip = data?.trip;
  const equation = data?.equation;
  const governanceFlags = data?.governanceFlags || [];
  const documents = data?.documents;
  const timeline = data?.timeline || [];
  const journals = data?.journals || [];
  const auditLogs = data?.auditLogs || [];
  const timezone = data?.timezone || 'Africa/Cairo';

  const typeBadge = item ? getEntryTypeBadge(item.entryType) : null;
  const statusBadge = item ? getStatusBadge(item.status, item.settlementMethod, item.receiptVoucherNo, false) : null;

  const canCorrectAsTransfer =
    Boolean(item) &&
    ['cash_shortage', 'stock_shortage'].includes(item.entryType) &&
    item.status !== 'settled' &&
    item.status !== 'settled_by_transfer' &&
    Number(item.correctableTransferRemaining || 0) > 0;

  const canMarkUnderReview =
    Boolean(item) && ['pending', 'under_review'].includes(item.status);

  const cashCollections = (documents?.collections || []).filter(
    (c: any) => String(c.paymentChannel || 'cash').toLowerCase() === 'cash' && !c.transferReviewStatus,
  );
  const cashSales = (documents?.sales || []).filter(
    (s: any) =>
      String(s.status || 'posted') !== 'cancelled' &&
      ['cash', 'split', 'mixed'].includes(String(s.paymentChannel || s.paymentType || 'cash').toLowerCase()) &&
      !s.transferReviewStatus,
  );

  const handleMarkUnderReview = async () => {
    if (underReviewNotes.trim().length < 4) {
      toast.error('يرجى كتابة سبب تعليق العجز للمراجعة.');
      return;
    }
    try {
      await markUnderReviewMutation.mutateAsync(underReviewNotes.trim());
      toast.success('تم تعليق العجز للمراجعة على عهدة المندوب (1160) دون تحويله لخسارة.');
      setUnderReviewNotes('');
      setUnderReviewModalOpen(false);
    } catch (err: any) {
      toast.error(err?.message || 'تعذر تعليق البند للمراجعة.');
    }
  };

  return (
    <div className="page-stack page-shell" dir="rtl">
      <main className="document-prototype-column" style={{ maxWidth: '1280px', paddingBottom: '100px' }}>
        <PageHeader
          title={item ? `ملف تتبع العجز #${item.id} — ${item.repName}` : `ملف تتبع العجز #${id || ''}`}
          description={
            trip
              ? `الرحلة #${trip.id} • بدأت ${formatDt(trip.openedAt, timezone)} • سُوّيت ${formatDt(trip.settledAt, timezone)}`
              : 'القصة الزمنية والمحاسبية الكاملة للعجز وروابط المستندات والقيود'
          }
          badge={
            statusBadge ? (
              <span
                className="nav-pill"
                style={{ backgroundColor: statusBadge.bg, color: statusBadge.color, border: `1px solid ${statusBadge.border}` }}
              >
                {statusBadge.label}
              </span>
            ) : undefined
          }
          actions={
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
              <Button type="button" variant="secondary" onClick={() => navigate('/inventory/van-sales')}>
                <ArrowRightIcon size={14} style={{ marginInlineEnd: '4px' }} />
                مركز التوزيع والدفتر
              </Button>
              {canMarkUnderReview && (
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => setUnderReviewModalOpen(true)}
                  style={{ fontWeight: 700 }}
                >
                  تعليق للمراجعة
                </Button>
              )}
              {canCorrectAsTransfer && (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => setTransferModalOpen(true)}
                  style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', fontWeight: 700 }}
                >
                  تصحيح: المبلغ وصل تحويلًا
                </Button>
              )}
            </div>
          }
        />

        <QueryFeedback
          isLoading={caseQuery.isLoading}
          isError={caseQuery.isError}
          error={caseQuery.error}
          isEmpty={!item}
          loadingText="جاري تجميع ملف العجز والرحلة والقيود المرتبطة..."
          errorTitle="تعذر تحميل ملف العجز"
          emptyTitle="بند العجز غير موجود"
        >
          {item && (
            <>
              {/* Top KPI Summary Cards */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(195px, 1fr))',
                  gap: '12px',
                  marginBottom: '16px',
                }}
              >
                <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
                  <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b' }}>مبلغ العجز الأصلي</div>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#b91c1c', marginTop: '4px', fontFamily: 'monospace' }}>
                    {formatCurrency(item.amount)}
                  </div>
                  {typeBadge && (
                    <div style={{ fontSize: '0.72rem', color: typeBadge.color, marginTop: '3px', fontWeight: 700 }}>
                      {typeBadge.label}
                    </div>
                  )}
                </Card>

                <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
                  <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b' }}>المُصحَّح كتحويل مثبت</div>
                  <div style={{ fontSize: '1.25rem', fontWeight: 800, color: '#15803d', marginTop: '4px', fontFamily: 'monospace' }}>
                    {formatCurrency(item.resolvedTransferAmount)}
                  </div>
                  <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '3px' }}>
                    المتبقي القابل للتصحيح: <strong>{formatCurrency(item.correctableTransferRemaining)}</strong>
                  </div>
                </Card>

                <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
                  <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b' }}>المندوب والمركبة</div>
                  <div style={{ fontSize: '1rem', fontWeight: 800, color: '#0f172a', marginTop: '4px' }}>
                    {item.repName}
                  </div>
                  <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '3px' }}>
                    {item.vehiclePlate ? `المركبة: ${item.vehiclePlate}` : item.repPhone || 'مندوب توزيع'}
                  </div>
                </Card>

                <Card style={{ padding: '14px 16px', backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px' }}>
                  <div style={{ fontSize: '0.74rem', fontWeight: 700, color: '#64748b' }}>الرحلة والمسؤولون</div>
                  <div style={{ fontSize: '1rem', fontWeight: 800, color: '#170e5e', marginTop: '4px' }}>
                    {trip ? `رحلة #${trip.id}` : 'تسوية بدون رحلة'}
                  </div>
                  <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '3px' }}>
                    سوّى الرحلة: <strong>{trip?.settledByName || 'غير مسجل'}</strong> | القرار: <strong>{item.settledByName || 'معلق'}</strong>
                  </div>
                </Card>
              </div>

              {/* Factual Governance Indicators (Neutral Facts, No Accusations) */}
              {governanceFlags.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '16px' }}>
                  {governanceFlags.map((flag: any) => {
                    const bg = flag.severity === 'high' ? '#fffbeb' : flag.severity === 'warning' ? '#f8fafc' : '#eff6ff';
                    const border = flag.severity === 'high' ? '#fde68a' : flag.severity === 'warning' ? '#cbd5e1' : '#bfdbfe';
                    const color = flag.severity === 'high' ? '#92400e' : flag.severity === 'warning' ? '#334155' : '#1e40af';
                    return (
                      <div
                        key={flag.code}
                        style={{
                          padding: '10px 14px',
                          borderRadius: '10px',
                          backgroundColor: bg,
                          border: `1px solid ${border}`,
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: '10px',
                        }}
                      >
                        <AlertTriangleIcon size={16} color={color} style={{ marginTop: '2px', flexShrink: 0 }} />
                        <div>
                          <div style={{ fontSize: '0.82rem', fontWeight: 800, color }}>{flag.titleAr}</div>
                          <div style={{ fontSize: '0.76rem', color: '#475569', marginTop: '2px' }}>{flag.detailsAr}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* 2-Column Equation: Cash Leg vs Non-Cash Leg */}
              {equation && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))', gap: '16px', marginBottom: '16px' }}>
                  <FormSection title="معادلة الكاش (أصل العجز النقدي)">
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
                      <tbody>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>مبيعات كاش (من فواتير الرحلة)</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(equation.cashLeg.cashSales)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>تحصيلات كاش (من سندات التحصيل)</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(equation.cashLeg.cashCollections)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>مرتجعات كاش ومصروفات معتمدة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700, color: '#dc2626' }}>
                            -{formatCurrency(equation.cashLeg.cashReturns + equation.cashLeg.tripExpenses)}
                          </td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #e2e8f0', backgroundColor: '#f8fafc' }}>
                          <td style={{ padding: '8px 4px', fontWeight: 800, color: '#0f172a' }}>صافي الكاش المتوقع تسليمه</td>
                          <td style={{ padding: '8px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 800, color: '#170e5e' }}>
                            {formatCurrency(equation.cashLeg.expectedCashFromTripCounter || equation.cashLeg.expectedCashFromDocs)}
                          </td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', fontWeight: 700, color: '#15803d' }}>الكاش المعدود والمستلم فعلاً بالخزينة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 800, color: '#15803d' }}>
                            {formatCurrency(equation.cashLeg.countedCash)}
                          </td>
                        </tr>
                        <tr style={{ backgroundColor: '#fef2f2' }}>
                          <td style={{ padding: '8px 4px', fontWeight: 800, color: '#991b1b' }}>الفرق (العجز النقدي)</td>
                          <td style={{ padding: '8px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 900, color: '#991b1b' }}>
                            {formatCurrency(equation.cashLeg.shortageAmount)}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </FormSection>

                  <FormSection title="المتحصلات غير النقدية والمرتجعات (مفصولة عن الكاش)">
                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.82rem' }}>
                      <tbody>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>مبيعات تحويلات إلكترونية / بطاقة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(equation.nonCashLeg.transferSales)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>تحصيلات تحويلات إلكترونية</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(equation.nonCashLeg.transferCollections)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#92400e' }}>تحويلات ما زالت تحت المراجعة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700, color: '#92400e' }}>{formatCurrency(equation.nonCashLeg.pendingTransferReviewTotal)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#15803d' }}>تحويلات مؤكدة المطابقة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700, color: '#15803d' }}>{formatCurrency(equation.nonCashLeg.confirmedTransferReviewTotal)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>المبيعات الآجلة على الرحلة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(equation.nonCashLeg.creditSales)}</td>
                        </tr>
                        <tr style={{ borderBottom: '1px solid #f1f5f9' }}>
                          <td style={{ padding: '7px 4px', color: '#475569' }}>إجمالي المرتجعات والبضاعة المحملة</td>
                          <td style={{ padding: '7px 4px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>
                            {formatCurrency(equation.nonCashLeg.totalReturns)} {trip ? `| محمّل ${formatCurrency(trip.loadedAmount)}` : ''}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </FormSection>
                </div>
              )}

              {/* Chronological Decision & Journal Timeline */}
              <FormSection title="الخط الزمني للقرارات والقيود المحاسبية">
                {timeline.length === 0 ? (
                  <div style={{ padding: '16px', color: '#64748b', textAlign: 'center', fontSize: '0.84rem' }}>
                    لا توجد أحداث زمنية مسجلة بعد.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    {timeline.map((step: any, index: number) => {
                      const dotColor =
                        step.badgeTone === 'success'
                          ? '#16a34a'
                          : step.badgeTone === 'danger'
                            ? '#dc2626'
                            : step.badgeTone === 'warning'
                              ? '#d97706'
                              : '#170e5e';
                      return (
                        <div
                          key={step.id}
                          style={{
                            display: 'flex',
                            gap: '12px',
                            padding: '12px 14px',
                            borderRadius: '10px',
                            backgroundColor: '#f8fafc',
                            border: '1px solid #e2e8f0',
                            alignItems: 'flex-start',
                          }}
                        >
                          <div
                            style={{
                              width: '26px',
                              height: '26px',
                              borderRadius: '50%',
                              backgroundColor: dotColor,
                              color: '#ffffff',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontWeight: 800,
                              fontSize: '0.78rem',
                              flexShrink: 0,
                            }}
                          >
                            {index + 1}
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                              <strong style={{ fontSize: '0.86rem', color: '#0f172a' }}>{step.titleAr}</strong>
                              <span style={{ fontSize: '0.75rem', color: '#64748b' }}>{formatDt(step.at, timezone)}</span>
                            </div>
                            <div style={{ fontSize: '0.8rem', color: '#334155', marginTop: '4px', lineHeight: 1.5 }}>
                              {step.descriptionAr}
                            </div>
                            <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginTop: '6px', alignItems: 'center', fontSize: '0.75rem' }}>
                              <span style={{ color: '#64748b' }}>
                                المسؤول: <strong style={{ color: '#0f172a' }}>{step.actorName}</strong>
                              </span>
                              {step.journalEntryId && (
                                <button
                                  type="button"
                                  onClick={() => navigate(`/accounting/journal-entries?entryId=${encodeURIComponent(step.journalEntryId)}`)}
                                  style={{
                                    border: '1px solid #c7d2fe',
                                    backgroundColor: '#eef2ff',
                                    color: '#170e5e',
                                    borderRadius: '6px',
                                    padding: '2px 8px',
                                    fontSize: '0.73rem',
                                    fontWeight: 800,
                                    fontFamily: 'monospace',
                                    cursor: 'pointer',
                                  }}
                                >
                                  فتح القيد {step.journalEntryNo || `#${step.journalEntryId}`}
                                </button>
                              )}
                              {step.evidenceUrl && (
                                <button
                                  type="button"
                                  onClick={() => setEvidencePreviewUrl(step.evidenceUrl)}
                                  style={{
                                    border: '1px solid #bbf7d0',
                                    backgroundColor: '#f0fdf4',
                                    color: '#166534',
                                    borderRadius: '6px',
                                    padding: '2px 8px',
                                    fontSize: '0.73rem',
                                    fontWeight: 700,
                                    cursor: 'pointer',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                  }}
                                >
                                  <FileTextIcon size={12} />
                                  عرض إثبات التحويل المرفق
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </FormSection>

              {/* Tabbed Source Documents & Journals Section (Zero Tab-Flicker Standard: uniform fontWeight 600) */}
              <FormSection title="المستندات المكوّنة للرحلة والقيود وسجل التدقيق">
                <div
                  style={{
                    display: 'flex',
                    gap: '6px',
                    flexWrap: 'wrap',
                    backgroundColor: '#f8fafc',
                    padding: '4px',
                    borderRadius: '10px',
                    border: '1px solid #e2e8f0',
                    marginBottom: '12px',
                  }}
                >
                  {(
                    [
                      ['collections', `التحصيلات (${documents?.collections?.length || 0})`],
                      ['sales', `فواتير الرحلة (${documents?.sales?.length || 0})`],
                      ['returns', `المرتجعات والمصروفات (${(documents?.returns?.length || 0) + (documents?.expenses?.length || 0)})`],
                      ['journals', `القيود والتدقيق (${journals.length + auditLogs.length})`],
                    ] as const
                  ).map(([key, label]) => {
                    const active = activeDocTab === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setActiveDocTab(key)}
                        style={{
                          flex: '1 1 160px',
                          height: '34px',
                          borderRadius: '7px',
                          border: active ? '1px solid #170e5e' : '1px solid transparent',
                          backgroundColor: active ? '#170e5e' : 'transparent',
                          color: active ? '#ffffff' : '#334155',
                          fontSize: '12.5px',
                          fontWeight: 600,
                          cursor: 'pointer',
                          boxSizing: 'border-box',
                        }}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>

                <div className="thin-scrollbar" style={{ minHeight: '260px', maxHeight: '420px', overflowY: 'auto', overflowX: 'auto' }}>
                  {activeDocTab === 'collections' && (
                    (documents?.collections?.length || 0) === 0 ? (
                      <div style={{ padding: '40px', textAlign: 'center', color: '#64748b', fontSize: '0.84rem' }}>
                        لا توجد سندات تحصيل مسجلة على هذه الرحلة.
                      </div>
                    ) : (
                      <table style={{ width: '100%', minWidth: '680px', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                        <thead>
                          <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                            <th style={{ padding: '8px', textAlign: 'right' }}>التحصيل #</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>الوقت</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>العميل</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>طريقة الدفع</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>مرجع التحويل وحالته</th>
                            <th style={{ padding: '8px', textAlign: 'left' }}>المبلغ</th>
                          </tr>
                        </thead>
                        <tbody>
                          {documents.collections.map((c: any) => {
                            const reviewBadge = reviewStatusLabelAr(c.transferReviewStatus);
                            return (
                              <tr key={c.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                <td style={{ padding: '8px', fontFamily: 'monospace', fontWeight: 700 }}>#{c.id}</td>
                                <td style={{ padding: '8px', whiteSpace: 'nowrap', color: '#475569' }}>{formatDt(c.createdAt, timezone)}</td>
                                <td style={{ padding: '8px', fontWeight: 600 }}>{c.customerName}</td>
                                <td style={{ padding: '8px' }}>
                                  <span style={{ padding: '2px 7px', borderRadius: '5px', backgroundColor: c.paymentChannel === 'cash' ? '#f1f5f9' : '#eef2ff', color: c.paymentChannel === 'cash' ? '#334155' : '#170e5e', fontWeight: 700, fontSize: '0.74rem' }}>
                                    {channelLabelAr(c.paymentChannel)}
                                  </span>
                                </td>
                                <td style={{ padding: '8px', fontSize: '0.75rem' }}>
                                  {c.transferReference ? <span style={{ fontFamily: 'monospace', marginInlineEnd: '6px' }}>{c.transferReference}</span> : <span style={{ color: '#94a3b8' }}>—</span>}
                                  {reviewBadge && (
                                    <span style={{ padding: '1px 6px', borderRadius: '5px', backgroundColor: reviewBadge.bg, color: reviewBadge.color, fontWeight: 700, fontSize: '0.7rem' }}>
                                      {reviewBadge.label}
                                    </span>
                                  )}
                                </td>
                                <td style={{ padding: '8px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 800 }}>
                                  {formatCurrency(c.amount)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )
                  )}

                  {activeDocTab === 'sales' && (
                    (documents?.sales?.length || 0) === 0 ? (
                      <div style={{ padding: '40px', textAlign: 'center', color: '#64748b', fontSize: '0.84rem' }}>
                        لا توجد فواتير مبيعات مسجلة على هذه الرحلة.
                      </div>
                    ) : (
                      <table style={{ width: '100%', minWidth: '720px', borderCollapse: 'collapse', fontSize: '0.8rem' }}>
                        <thead>
                          <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                            <th style={{ padding: '8px', textAlign: 'right' }}>الفاتورة</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>الوقت</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>العميل</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>طريقة الدفع</th>
                            <th style={{ padding: '8px', textAlign: 'right' }}>مرجع التحويل</th>
                            <th style={{ padding: '8px', textAlign: 'left' }}>الإجمالي</th>
                            <th style={{ padding: '8px', textAlign: 'left' }}>المدفوع</th>
                          </tr>
                        </thead>
                        <tbody>
                          {documents.sales.map((s: any) => {
                            const reviewBadge = reviewStatusLabelAr(s.transferReviewStatus);
                            return (
                              <tr key={s.id} style={{ borderBottom: '1px solid #f1f5f9', opacity: s.status === 'cancelled' ? 0.55 : 1 }}>
                                <td style={{ padding: '8px', fontFamily: 'monospace', fontWeight: 700, color: '#170e5e' }}>{s.docNo}</td>
                                <td style={{ padding: '8px', whiteSpace: 'nowrap', color: '#475569' }}>{formatDt(s.createdAt, timezone)}</td>
                                <td style={{ padding: '8px', fontWeight: 600 }}>{s.customerName}</td>
                                <td style={{ padding: '8px' }}>
                                  <span style={{ padding: '2px 7px', borderRadius: '5px', backgroundColor: '#f1f5f9', fontWeight: 700, fontSize: '0.74rem' }}>
                                    {channelLabelAr(s.paymentChannel || s.paymentType)}
                                  </span>
                                </td>
                                <td style={{ padding: '8px', fontSize: '0.75rem' }}>
                                  {s.transferReference || '—'}
                                  {reviewBadge && (
                                    <span style={{ marginInlineStart: '6px', padding: '1px 6px', borderRadius: '5px', backgroundColor: reviewBadge.bg, color: reviewBadge.color, fontWeight: 700, fontSize: '0.7rem' }}>
                                      {reviewBadge.label}
                                    </span>
                                  )}
                                </td>
                                <td style={{ padding: '8px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(s.total)}</td>
                                <td style={{ padding: '8px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(s.paidAmount)}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )
                  )}

                  {activeDocTab === 'returns' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      <div>
                        <strong style={{ fontSize: '0.82rem', color: '#0f172a' }}>المرتجعات ({documents?.returns?.length || 0})</strong>
                        {(documents?.returns?.length || 0) === 0 ? (
                          <div style={{ padding: '12px', color: '#64748b', fontSize: '0.8rem' }}>لا توجد مرتجعات على هذه الرحلة.</div>
                        ) : (
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', marginTop: '6px' }}>
                            <tbody>
                              {documents.returns.map((ret: any) => (
                                <tr key={ret.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                  <td style={{ padding: '6px', fontFamily: 'monospace', fontWeight: 700 }}>{ret.docNo}</td>
                                  <td style={{ padding: '6px' }}>{ret.customerName || '-'}</td>
                                  <td style={{ padding: '6px' }}>{ret.refundMethod === 'cash' ? 'رد كاش' : 'خصم حساب/آجل'}</td>
                                  <td style={{ padding: '6px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(ret.totalAmount)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                      <div>
                        <strong style={{ fontSize: '0.82rem', color: '#0f172a' }}>مصروفات الرحلة ({documents?.expenses?.length || 0})</strong>
                        {(documents?.expenses?.length || 0) === 0 ? (
                          <div style={{ padding: '12px', color: '#64748b', fontSize: '0.8rem' }}>لا توجد مصروفات مسجلة على هذه الرحلة.</div>
                        ) : (
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.8rem', marginTop: '6px' }}>
                            <tbody>
                              {documents.expenses.map((e: any) => (
                                <tr key={e.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                  <td style={{ padding: '6px', fontWeight: 700 }}>{e.category}</td>
                                  <td style={{ padding: '6px' }}>{e.description || '-'}</td>
                                  <td style={{ padding: '6px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 700 }}>{formatCurrency(e.amount)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                    </div>
                  )}

                  {activeDocTab === 'journals' && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      {journals.map((je: any) => (
                        <div
                          key={je.id}
                          style={{
                            border: '1px solid #e2e8f0',
                            borderRadius: '10px',
                            overflow: 'hidden',
                            backgroundColor: '#ffffff',
                          }}
                        >
                          <div
                            style={{
                              padding: '8px 12px',
                              backgroundColor: '#f8fafc',
                              borderBottom: '1px solid #e2e8f0',
                              display: 'flex',
                              justifyContent: 'space-between',
                              flexWrap: 'wrap',
                              gap: '8px',
                              alignItems: 'center',
                              fontSize: '0.8rem',
                            }}
                          >
                            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                              <button
                                type="button"
                                onClick={() => navigate(`/accounting/journal-entries?entryId=${encodeURIComponent(je.id)}`)}
                                style={{ border: 'none', background: '#eef2ff', color: '#170e5e', padding: '2px 8px', borderRadius: '5px', fontFamily: 'monospace', fontWeight: 800, cursor: 'pointer' }}
                              >
                                {je.entryNo}
                              </button>
                              <strong>{labelInternalCode(je.sourceType)}</strong>
                              {je.reversedByEntryId && (
                                <span style={{ fontSize: '0.72rem', backgroundColor: '#fef3c7', color: '#92400e', padding: '1px 6px', borderRadius: '5px', fontWeight: 700 }}>
                                  تم عكسه
                                </span>
                              )}
                            </div>
                            <span style={{ color: '#64748b', fontSize: '0.75rem' }}>
                              {formatDt(je.postedAt || je.entryDate, timezone)} • {je.postedByName || je.createdByName || '-'}
                            </span>
                          </div>
                          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.78rem' }}>
                            <tbody>
                              {je.lines.map((line: any) => (
                                <tr key={line.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                  <td style={{ padding: '6px 10px' }}>
                                    <button
                                      type="button"
                                      onClick={() => navigate(`/accounting/ledger/${encodeURIComponent(line.accountId)}`)}
                                      style={{ border: 'none', background: 'none', padding: 0, color: '#170e5e', fontWeight: 700, cursor: 'pointer', textDecoration: 'underline' }}
                                    >
                                      {line.accountCode} - {line.accountNameAr}
                                    </button>
                                  </td>
                                  <td style={{ padding: '6px 10px', color: '#475569' }}>{line.description}</td>
                                  <td style={{ padding: '6px 10px', textAlign: 'left', fontFamily: 'monospace', fontWeight: line.debit > 0 ? 700 : 400 }}>
                                    {line.debit > 0 ? `مدين ${formatCurrency(line.debit)}` : ''}
                                  </td>
                                  <td style={{ padding: '6px 10px', textAlign: 'left', fontFamily: 'monospace', fontWeight: line.credit > 0 ? 700 : 400 }}>
                                    {line.credit > 0 ? `دائن ${formatCurrency(line.credit)}` : ''}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ))}

                      {auditLogs.length > 0 && (
                        <div>
                          <strong style={{ fontSize: '0.82rem', color: '#0f172a', display: 'block', marginBottom: '6px' }}>
                            سجل التدقيق المرتبط ({auditLogs.length})
                          </strong>
                          {auditLogs.map((al: any) => (
                            <div
                              key={al.id}
                              style={{
                                padding: '8px 10px',
                                borderBottom: '1px solid #f1f5f9',
                                fontSize: '0.78rem',
                                display: 'flex',
                                justifyContent: 'space-between',
                                gap: '10px',
                              }}
                            >
                              <div>
                                <strong>{al.action}</strong>
                                <div style={{ color: '#475569', marginTop: '2px' }}>{al.details}</div>
                              </div>
                              <div style={{ whiteSpace: 'nowrap', color: '#64748b', textAlign: 'left', fontSize: '0.73rem' }}>
                                <div>{al.actorName || '-'}</div>
                                <div>{formatDt(al.createdAt, timezone)}</div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </FormSection>
            </>
          )}
        </QueryFeedback>
      </main>

      {/* Transfer Correction Modal */}
      {item && (
        <ShortageTransferCorrectionModal
          open={transferModalOpen}
          onClose={() => setTransferModalOpen(false)}
          item={item}
          cashCollections={cashCollections}
          cashSales={cashSales}
          isSubmitting={correctTransferMutation.isPending}
          onSubmit={(vars) => correctTransferMutation.mutateAsync(vars)}
        />
      )}

      {/* Under Review Modal */}
      <StandardDialog
        open={underReviewModalOpen}
        onClose={() => setUnderReviewModalOpen(false)}
        compact
        maxWidth="500px"
        title={`تعليق بند العجز #${item?.id || ''} للمراجعة`}
        subtitle="يبقى العجز على عهدة المندوب (1160) بحالة «معلق للمراجعة» ولا يُنقل للخسائر (7200) لحين استيفاء الأدلة."
        footerActions={
          <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end', width: '100%' }}>
            <Button type="button" variant="secondary" onClick={() => setUnderReviewModalOpen(false)}>
              إلغاء
            </Button>
            <Button
              type="button"
              variant="primary"
              disabled={markUnderReviewMutation.isPending}
              onClick={handleMarkUnderReview}
              style={{ backgroundColor: '#170e5e', borderColor: '#170e5e', fontWeight: 700 }}
            >
              {markUnderReviewMutation.isPending ? 'جاري الحفظ...' : 'تأكيد التعليق للمراجعة'}
            </Button>
          </div>
        }
      >
        <div dir="rtl">
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#1e293b', marginBottom: '6px' }}>
            سبب التعليق والمتابعة المطلوبة <span style={{ color: '#dc2626' }}>*</span>
          </label>
          <textarea
            rows={3}
            value={underReviewNotes}
            onChange={(e) => setUnderReviewNotes(e.target.value)}
            placeholder="مثال: بانتظار إرسال صورة تحويل إنستاباي من العميل لمطابقة مبلغ 10,465..."
            style={{ width: '100%', border: '1px solid #cbd5e1', borderRadius: '8px', padding: '8px 10px', fontSize: '12.5px', boxSizing: 'border-box', fontFamily: 'inherit' }}
          />
        </div>
      </StandardDialog>

      {/* Evidence Preview Modal */}
      <StandardDialog
        open={Boolean(evidencePreviewUrl)}
        onClose={() => setEvidencePreviewUrl(null)}
        compact
        maxWidth="760px"
        title="معاينة إثبات التحويل المرفق"
        footerActions={
          <Button type="button" variant="secondary" onClick={() => setEvidencePreviewUrl(null)}>
            إغلاق
          </Button>
        }
      >
        {evidencePreviewUrl && (
          <div style={{ textAlign: 'center' }}>
            {evidencePreviewUrl.startsWith('data:image') || /\.(png|jpe?g|webp|gif)(\?|$)/i.test(evidencePreviewUrl) ? (
              <img
                src={evidencePreviewUrl}
                alt="إثبات التحويل"
                style={{ maxWidth: '100%', maxHeight: '65vh', borderRadius: '8px', border: '1px solid #e2e8f0' }}
              />
            ) : (
              <a
                href={evidencePreviewUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ color: '#170e5e', fontWeight: 700, textDecoration: 'underline' }}
              >
                فتح ملف الإثبات في نافذة جديدة
              </a>
            )}
          </div>
        )}
      </StandardDialog>
    </div>
  );
}

export default VanShortageCasePage;
