import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangleIcon,
  BarChartIcon,
  CheckCircleIcon,
  ClockIcon,
  CreditCardIcon,
  FileTextIcon,
  MapPinIcon,
  TruckIcon,
  UsersIcon,
} from '@/shared/components/icons/AppIcons';
import type { VanReportCards, VanReportExceptions } from '../../api/van-reports.api';
import { money, pct, ratePct } from './reports-format';

const cardStyle: React.CSSProperties = {
  background: '#ffffff',
  border: '1px solid #e2e8f0',
  borderRadius: '12px',
  padding: '12px',
  height: '100%',
  display: 'flex',
  flexDirection: 'column',
  boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
  minWidth: 0,
  boxSizing: 'border-box',
};

const cardTitle: React.CSSProperties = {
  fontSize: '12px',
  fontWeight: 700,
  color: '#475569',
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
};

const cardValue: React.CSSProperties = {
  fontSize: '19px',
  fontWeight: 800,
  color: '#0f172a',
  display: 'block',
  marginTop: '6px',
  lineHeight: 1.25,
};

const detailLine: React.CSSProperties = {
  fontSize: '11.5px',
  color: '#64748b',
  display: 'block',
  marginTop: '4px',
  lineHeight: 1.55,
  overflowWrap: 'anywhere',
};

function Detail({ children, color }: { children: ReactNode; color?: string }) {
  return <span style={{ ...detailLine, ...(color ? { color, fontWeight: 700 } : {}) }}>{children}</span>;
}

function Num({ value }: { value: string }) {
  return (
    <bdi dir="ltr" style={{ unicodeBidi: 'isolate', display: 'inline-block' }}>
      {value}
    </bdi>
  );
}

export function ExceptionsStrip({ exceptions }: { exceptions: VanReportExceptions }) {
  const { t } = useTranslation();
  const chips: Array<{
    key: string;
    icon: ReactNode;
    title: string;
    value: string;
    detail: string;
    active: boolean;
    tone: string;
    bg: string;
    border: string;
  }> = [
    {
      key: 'unsettled',
      icon: <TruckIcon size={14} />,
      title: t('delivery_reps.van_reports.ex_unsettled', 'رحلات غير مسوّاة'),
      value: String(exceptions.unsettledTrips.total),
      detail: `${t('delivery_reps.van_reports.ex_submitted', 'قيد التسوية')}: ${exceptions.unsettledTrips.submitted} • ${t('delivery_reps.van_reports.ex_running_today', 'جارية اليوم')}: ${exceptions.unsettledTrips.runningToday} • ${t('delivery_reps.van_reports.ex_overdue', 'متأخرة')}: ${exceptions.unsettledTrips.overdue}`,
      active: exceptions.unsettledTrips.total > 0,
      tone: exceptions.unsettledTrips.overdue > 0 ? '#b91c1c' : exceptions.unsettledTrips.total > 0 ? '#92400e' : '#475569',
      bg: exceptions.unsettledTrips.overdue > 0 ? '#fef2f2' : exceptions.unsettledTrips.total > 0 ? '#fffbeb' : '#f8fafc',
      border: exceptions.unsettledTrips.overdue > 0 ? '#fecaca' : exceptions.unsettledTrips.total > 0 ? '#fde68a' : '#e2e8f0',
    },
    {
      key: 'pending-returns',
      icon: <FileTextIcon size={14} />,
      title: t('delivery_reps.van_reports.ex_pending_returns', 'مرتجعات قيد الاعتماد'),
      value: `${exceptions.pendingReturns.count} (${money(exceptions.pendingReturns.amount)})`,
      detail: t('delivery_reps.van_reports.ex_pending_returns_hint', 'لا تدخل في صافي البيع قبل اعتمادها'),
      active: exceptions.pendingReturns.count > 0,
      tone: exceptions.pendingReturns.count > 0 ? '#92400e' : '#475569',
      bg: exceptions.pendingReturns.count > 0 ? '#fffbeb' : '#f8fafc',
      border: exceptions.pendingReturns.count > 0 ? '#fde68a' : '#e2e8f0',
    },
    {
      key: 'shortage',
      icon: <AlertTriangleIcon size={14} />,
      title: t('delivery_reps.van_reports.ex_shortage', 'عجز قائم على المناديب'),
      value: `${exceptions.outstandingShortage.repCount} ${t('delivery_reps.van_reports.rep_unit', 'مندوب')} (${money(exceptions.outstandingShortage.amount)})`,
      detail: `${t('delivery_reps.van_reports.ex_pushed_payroll', 'محوّل للرواتب')}: ${exceptions.outstandingShortage.pushedToPayrollCount}`,
      active: exceptions.outstandingShortage.amount > 0,
      tone: exceptions.outstandingShortage.amount > 0 ? '#b91c1c' : '#475569',
      bg: exceptions.outstandingShortage.amount > 0 ? '#fef2f2' : '#f8fafc',
      border: exceptions.outstandingShortage.amount > 0 ? '#fecaca' : '#e2e8f0',
    },
  ];
  if (exceptions.inactiveRepsToday) {
    chips.push({
      key: 'inactive',
      icon: <UsersIcon size={14} />,
      title: t('delivery_reps.van_reports.ex_inactive_today', 'مناديب بلا نشاط اليوم'),
      value: String(exceptions.inactiveRepsToday.count),
      detail: exceptions.inactiveRepsToday.repNames.join('، ') || '—',
      active: exceptions.inactiveRepsToday.count > 0,
      tone: '#475569',
      bg: '#f8fafc',
      border: '#e2e8f0',
    });
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' }}>
      {chips.map((chip) => (
        <div
          key={chip.key}
          style={{
            background: chip.bg,
            border: `1px solid ${chip.border}`,
            borderRadius: '10px',
            padding: '8px 11px',
            display: 'flex',
            flexDirection: 'column',
            gap: '3px',
            minWidth: 0,
            boxSizing: 'border-box',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ ...cardTitle, fontSize: '11.5px', color: chip.tone }}>
              {chip.icon}
              {chip.title}
            </span>
            <span className="van-hub-num" style={{ fontSize: '13.5px', fontWeight: 800, color: chip.tone, whiteSpace: 'nowrap' }}>
              {chip.value}
            </span>
          </div>
          <Detail>{chip.detail}</Detail>
        </div>
      ))}
    </div>
  );
}

export function ReportsCards({ cards }: { cards: VanReportCards }) {
  const { t } = useTranslation();
  const mix = cards.paymentMix;
  const mixTotal = mix.cashSales + mix.creditSales + mix.electronicSales;
  const receipts = cards.receipts;
  const handover = cards.cashToHandOver;
  const visits = cards.visits;

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px', alignItems: 'stretch' }}>
      <div style={cardStyle}>
        <span style={cardTitle}>
          <BarChartIcon size={15} color="#170e5e" />
          {t('delivery_reps.van_reports.card_net_sales', 'صافي البيع شامل الضريبة')}
        </span>
        <span style={cardValue}>
          <Num value={money(cards.netSales.netSalesInclTax)} />
        </span>
        <Detail>
          {t('delivery_reps.van_reports.before_tax', 'قبل الضريبة')}: <Num value={money(cards.netSales.netBeforeTax)} /> •{' '}
          {t('delivery_reps.van_reports.tax', 'الضريبة')}: <Num value={money(cards.netSales.taxAmount)} />
        </Detail>
        <Detail>
          {t('delivery_reps.van_reports.gross', 'إجمالي البيع')}: <Num value={money(cards.netSales.grossSales)} />
        </Detail>
        <Detail>
          {t('delivery_reps.van_reports.approved_returns', 'مرتجع معتمد')}: <Num value={money(cards.netSales.approvedReturns)} /> •{' '}
          {cards.netSales.invoiceCount} {t('delivery_reps.van_reports.invoice_unit', 'فاتورة')}
        </Detail>
        {cards.netSales.unverifiedSplitAmount > 0 && (
          <Detail color="#92400e">
            {t('delivery_reps.van_reports.unverified_split', 'تقسيمة دفع غير مثبتة')}: <Num value={money(cards.netSales.unverifiedSplitAmount)} />
          </Detail>
        )}
      </div>

      <div style={cardStyle}>
        <span style={cardTitle}>
          <CreditCardIcon size={15} color="#170e5e" />
          {t('delivery_reps.van_reports.card_payment_mix', 'كاش مقابل آجل')}
        </span>
        <span style={cardValue}>
          <Num value={money(mix.cashSales)} /> <span style={{ fontSize: '13px', color: '#64748b' }}>({pct(mix.cashSales, mixTotal)})</span>
        </span>
        <Detail>
          {t('delivery_reps.van_reports.credit_sales', 'بيع آجل')}: <Num value={money(mix.creditSales)} /> ({pct(mix.creditSales, mixTotal)})
        </Detail>
        <Detail>
          {t('delivery_reps.van_reports.electronic_sales', 'بيع إلكتروني')}: <Num value={money(mix.electronicSales)} /> ({pct(mix.electronicSales, mixTotal)})
        </Detail>
        {mix.unverifiedSplitAmount > 0 && (
          <Detail color="#92400e">
            {t('delivery_reps.van_reports.unverified_split', 'تقسيمة دفع غير مثبتة')}: <Num value={money(mix.unverifiedSplitAmount)} />
          </Detail>
        )}
      </div>

      <div style={cardStyle}>
        <span style={cardTitle}>
          <CheckCircleIcon size={15} color="#170e5e" />
          {t('delivery_reps.van_reports.card_receipts', 'إجمالي المقبوضات')}
        </span>
        <span style={cardValue}>
          <Num value={money(receipts.total)} />
        </span>
        <Detail>
          {t('delivery_reps.van_reports.cash_in_hand', 'نقدي في اليد')}: <Num value={money(receipts.cashInHand)} /> •{' '}
          {t('delivery_reps.van_reports.electronic', 'إلكتروني')}: <Num value={money(receipts.electronic)} />
        </Detail>
        <Detail>
          {t('delivery_reps.van_reports.from_cash_sales', 'من بيع نقدي')}: <Num value={money(receipts.cashSales)} /> •{' '}
          {t('delivery_reps.van_reports.from_electronic_sales', 'من بيع إلكتروني')}: <Num value={money(receipts.electronicSales)} />
        </Detail>
        <Detail>
          {t('delivery_reps.van_reports.credit_collections', 'تحصيل آجل')}: <Num value={money(receipts.creditCollectionsCash + receipts.creditCollectionsElectronic)} />{' '}
          ({t('delivery_reps.van_reports.cash', 'نقدي')} <Num value={money(receipts.creditCollectionsCash)} /> /{' '}
          {t('delivery_reps.van_reports.electronic', 'إلكتروني')} <Num value={money(receipts.creditCollectionsElectronic)} />)
        </Detail>
      </div>

      <div
        style={cardStyle}
        title={t('delivery_reps.van_reports.handover_note', 'من عدّاد الرحلات، وقد يختلف عن حركة مستندات الفترة في الرحلات الممتدة')}
      >
        <span style={cardTitle}>
          <ClockIcon size={15} color="#170e5e" />
          {t('delivery_reps.van_reports.card_handover_short', 'الكاش المتوقع تسليمه')}
        </span>
        <span style={cardValue}>
          <Num value={money(handover.expectedCashToHandOver)} />
        </span>
        <Detail>
          {t('delivery_reps.van_reports.expenses', 'المصروفات')}: <Num value={money(handover.expenses)} />
        </Detail>
        {handover.expenseReimbursementDue > 0 && (
          <Detail color="#92400e">
            {t('delivery_reps.van_reports.reimbursement_due', 'مستحق للمندوب (مصروفات مسددة منه)')}: <Num value={money(handover.expenseReimbursementDue)} />
          </Detail>
        )}
        <Detail>
          <span style={{ color: '#b91c1c', fontWeight: 700 }}>
            {t('delivery_reps.van_reports.shortage', 'العجز')}: <Num value={money(handover.shortage)} />
          </span>{' '}
          •{' '}
          <span style={{ color: '#15803d', fontWeight: 700 }}>
            {t('delivery_reps.van_reports.overage', 'الزيادة')}: <Num value={money(handover.overage)} />
          </span>
        </Detail>
        <span style={{ ...detailLine, fontSize: '10.5px', color: '#94a3b8' }}>
          {t('delivery_reps.van_reports.settled_trips_by_business_day', '(لرحلات الفترة المسوّاة — بيوم الشغل)')}
        </span>
      </div>

      <div style={cardStyle}>
        <span style={cardTitle}>
          <MapPinIcon size={15} color="#170e5e" />
          {t('delivery_reps.van_reports.card_visits', 'أداء الزيارات')}
        </span>
        <span style={cardValue}>
          {visits.total} <span style={{ fontSize: '13px', color: '#64748b' }}>{t('delivery_reps.van_reports.visit_unit', 'زيارة')}</span>
        </span>
        <Detail>
          {t('delivery_reps.van_reports.visit_sale', 'بيع')}: {visits.sale} •{' '}
          {t('delivery_reps.van_reports.visit_collection', 'تحصيل فقط')}: {visits.collectionOnly} •{' '}
          {t('delivery_reps.van_reports.visit_negative', 'سلبية')}: {visits.negative}
        </Detail>
        <Detail>
          {t('delivery_reps.van_reports.sale_rate', 'نسبة البيع')}: {ratePct(visits.saleRate)} •{' '}
          {t('delivery_reps.van_reports.productive_rate', 'النسبة المنتجة')}: {ratePct(visits.productiveRate)}
        </Detail>
      </div>
    </div>
  );
}
