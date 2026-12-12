import { escapeHtml } from '../../../common/utils/escape-html';
import { formatCameraTimestamp, formatMoneyDisplay, type FormatAlertContext } from './owner-alert-formatter.engine';
import type {
  CashShiftData,
  CreditSuppliersData,
  RadarTodayData,
  SalesTodayData,
  StockLowData,
} from './owner-alert-query.types';

/** Pure HTML formatters for the five Telegram instant-query buttons (no images / PDFs). */

export function formatPctChange(current: number, previous: number): string {
  const cur = Number(current || 0);
  const prev = Number(previous || 0);
  if (prev <= 0.0001) return cur > 0.0001 ? 'جديد (لا مبيعات في نفس توقيت أمس)' : '—';
  const pct = ((cur - prev) / prev) * 100;
  const sign = pct > 0.05 ? '+' : '';
  return `${sign}${pct.toFixed(1)}%`;
}

function money(amount: number, ctx: FormatAlertContext): string {
  return formatMoneyDisplay(amount, ctx.currencySymbol, ctx.moneyDigits);
}

function titleBlock(title: string, ctx: FormatAlertContext): string[] {
  return [`<b>${escapeHtml(title)}</b>`, `<b>المنشأة:</b> ${escapeHtml(ctx.businessName)}`, '━━━━━━━━━━━━━━━━━'];
}

/** The footer carries the data timestamp, so a cached reply is visibly "as of" its generation time. */
export function queryFooter(generatedAt: Date, ctx: FormatAlertContext): string {
  const { dateStr, cctvTime } = formatCameraTimestamp(generatedAt, ctx.timeZone);
  return `<i>آخر تحديث: <code>${dateStr} ${cctvTime}</code></i>`;
}

export function formatSalesTodayQuery(data: SalesTodayData, ctx: FormatAlertContext, generatedAt: Date): string {
  const lines = [
    ...titleBlock('مبيعات اليوم', ctx),
    `<b>صافي المبيعات:</b> <b>${money(data.netSales, ctx)}</b>`,
    `<b>عدد الفواتير:</b> ${data.invoiceCount}`,
    `<b>متوسط الفاتورة:</b> ${money(data.avgInvoice, ctx)}`,
    `<b>التغير عن أمس (نفس التوقيت):</b> ${escapeHtml(formatPctChange(data.netSales, data.yesterdayNetSameTime))}`,
  ];
  if (data.returnsTotal > 0.0001) {
    lines.push(`<b>مرتجعات اليوم (مخصومة):</b> ${money(data.returnsTotal, ctx)}`);
  }
  lines.push(
    '<b>تفصيل القنوات:</b>',
    `• كاش: ${money(data.tender.cash, ctx)}`,
    `• فيزا: ${money(data.tender.card, ctx)}`,
    `• محافظ: ${money(data.tender.wallet, ctx)}`,
    `• آجل: ${money(data.tender.credit, ctx)}`,
    queryFooter(generatedAt, ctx),
  );
  return lines.join('\n');
}

export function formatCashShiftQuery(data: CashShiftData, ctx: FormatAlertContext, generatedAt: Date): string {
  const lines = [...titleBlock('الخزنة والوردية', ctx)];
  if (data.openShifts.length === 0) {
    lines.push('<b>حالة الوردية:</b> مغلقة — لا توجد وردية مفتوحة الآن');
    if (data.lastClosed) {
      const closed = data.lastClosed.closedAt
        ? formatCameraTimestamp(data.lastClosed.closedAt, ctx.timeZone)
        : null;
      lines.push(
        `<b>آخر وردية:</b> #${data.lastClosed.shiftId} — ${escapeHtml(data.lastClosed.cashierName)}${
          closed ? ` — أُغلقت <code>${closed.dateStr} ${closed.cctvTime}</code>` : ''
        }`,
      );
    }
    lines.push(queryFooter(generatedAt, ctx));
    return lines.join('\n');
  }

  for (const shift of data.openShifts) {
    const opened = formatCameraTimestamp(shift.openedAt, ctx.timeZone);
    lines.push(
      `<b>حالة الوردية:</b> مفتوحة (#${shift.shiftId})`,
      `<b>الكاشير:</b> ${escapeHtml(shift.cashierName)}`,
      `<b>وقت الفتح:</b> <code>${opened.dateStr} ${opened.cctvTime}</code>`,
      `<b>رصيد الدرج المتوقع الآن:</b> <b>${money(shift.expectedDrawer, ctx)}</b>`,
      `• افتتاحي: ${money(shift.openingCash, ctx)} + مبيعات نقدية: ${money(shift.cashSales, ctx)}`,
      `• مرتجعات نقدية: ${money(shift.cashRefunds, ctx)}`,
      `<b>المصروفات المسحوبة:</b> ${money(shift.expenses, ctx)}`,
      `<b>المدفوعات الإلكترونية:</b> ${money(shift.electronicSales, ctx)}`,
      '─────────────',
    );
  }
  lines.push('<i>الرصيد المتوقع تقديري؛ الرصيد الرسمي يُحسب عند إقفال الوردية.</i>', queryFooter(generatedAt, ctx));
  return lines.join('\n');
}

export function formatRadarTodayQuery(data: RadarTodayData, ctx: FormatAlertContext, generatedAt: Date): string {
  const total =
    data.cancelledCount +
    data.discountOverLimitCount +
    data.returnsCount +
    data.editsCount +
    data.belowCostCount +
    data.stockAdjustmentCount;
  const lines = [
    ...titleBlock('رادار اليوم', ctx),
    `<b>فواتير ملغاة:</b> ${data.cancelledCount}${data.cancelledCount > 0 ? ` (${money(data.cancelledTotal, ctx)})` : ''}`,
    `<b>خصومات فوق ${data.discountAlertPct}%:</b> ${data.discountOverLimitCount}`,
    `<b>مرتجعات:</b> ${data.returnsCount}${data.returnsCount > 0 ? ` (${money(data.returnsTotal, ctx)})` : ''}`,
    `<b>تعديلات فواتير بسعر/خصم:</b> ${data.editsCount}`,
    `<b>بيع تحت التكلفة:</b> ${data.belowCostCount}`,
    `<b>تسويات مخزون بالناقص/التالف:</b> ${data.stockAdjustmentCount}`,
    total === 0 ? '<b>الخلاصة:</b> لا مخالفات مسجلة اليوم.' : `<b>إجمالي المخالفات:</b> ${total}`,
    queryFooter(generatedAt, ctx),
  ];
  return lines.join('\n');
}

export function formatStockLowQuery(data: StockLowData, ctx: FormatAlertContext, generatedAt: Date): string {
  const lines = [...titleBlock('نواقص المخزن', ctx), `<b>إجمالي النواقص:</b> ${data.totalCount}`];
  if (data.items.length === 0) {
    lines.push('لا توجد أصناف وصلت لحد الطلب أو نفد رصيدها.');
  } else {
    lines.push(`<b>أهم ${data.items.length} أصناف:</b>`);
    data.items.forEach((item, idx) => {
      const state = item.stockQty <= 0 ? 'نفد' : `${item.stockQty} من ${item.minStockQty}`;
      lines.push(`${idx + 1}. ${escapeHtml(item.name)} — ${escapeHtml(state)}`);
    });
    if (data.totalCount > data.items.length) {
      lines.push(`<i>و${data.totalCount - data.items.length} صنف آخر</i>`);
    }
  }
  lines.push(queryFooter(generatedAt, ctx));
  return lines.join('\n');
}

export function formatCreditSuppliersQuery(
  data: CreditSuppliersData,
  ctx: FormatAlertContext,
  generatedAt: Date,
): string {
  const lines = [
    ...titleBlock('الآجل والموردين', ctx),
    `<b>مديونية العملاء الآجلة:</b> <b>${money(data.customersTotal, ctx)}</b> (${data.customersCount} عميل)`,
  ];
  if (data.topCustomers.length > 0) {
    lines.push(`<b>أكبر ${data.topCustomers.length} عملاء:</b>`);
    data.topCustomers.forEach((c, idx) => lines.push(`${idx + 1}. ${escapeHtml(c.name)} — ${money(c.balance, ctx)}`));
  }
  lines.push(
    `<b>مستحقات الموردين خلال 7 أيام:</b> <b>${money(data.suppliersDue7dTotal, ctx)}</b> (${data.suppliersDue7dCount} استحقاق)`,
  );
  if (data.suppliersOverdueTotal > 0.0001) {
    lines.push(`<b>متأخرات موردين سابقة:</b> ${money(data.suppliersOverdueTotal, ctx)}`);
  }
  lines.push(queryFooter(generatedAt, ctx));
  return lines.join('\n');
}
