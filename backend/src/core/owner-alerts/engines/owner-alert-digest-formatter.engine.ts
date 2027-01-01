import { escapeHtml } from '../../../common/utils/escape-html';
import { formatMoneyDisplay, headerLines, type FormatAlertContext } from './owner-alert-formatter.engine';
import { formatPctChange } from './owner-alert-query-formatter.engine';
import type {
  DailyDigestData,
  LateShiftOpenData,
  MorningBriefData,
  WeeklyPulseData,
  ZeroSaleGapData,
} from './owner-alert-query.types';

/** Pure HTML formatters for the scheduled reports and smart operational alerts. */

function money(amount: number, ctx: FormatAlertContext): string {
  return formatMoneyDisplay(amount, ctx.currencySymbol, ctx.moneyDigits);
}

export function formatDailyDigest(data: DailyDigestData, ctx: FormatAlertContext): string {
  const lines = [
    ...headerLines('🌙 الملخص التنفيذي اليومي', ctx),
    `<b>اليوم:</b> <code>${escapeHtml(data.dateKey)}</code>`,
    `<b>صافي مبيعات اليوم:</b> <b>${money(data.netSales, ctx)}</b>`,
    `<b>مقارنة بأمس:</b> ${escapeHtml(formatPctChange(data.netSales, data.yesterdayNetSales))} (أمس: ${money(data.yesterdayNetSales, ctx)})`,
    '<b>تفصيل التحصيل:</b>',
    `• كاش: ${money(data.tender.cash, ctx)}`,
    `• إلكتروني (فيزا + محافظ): ${money(data.tender.card + data.tender.wallet, ctx)}`,
    `• آجل: ${money(data.tender.credit, ctx)}`,
    `<b>المصروفات:</b> ${money(data.expensesTotal, ctx)}`,
    `<b>صافي النقدية الداخلة:</b> <b>${money(data.netCashIn, ctx)}</b>`,
  ];
  if (data.estimatedMarginPct !== null) {
    lines.push(`<b>هامش الربح التقديري:</b> ${data.estimatedMarginPct.toFixed(1)}%`);
  }
  if (data.topItems.length > 0) {
    lines.push('<b>أعلى 3 أصناف مبيعاً:</b>');
    data.topItems.forEach((item, idx) =>
      lines.push(`${idx + 1}. ${escapeHtml(item.name)} — ${item.qty} وحدة — ${money(item.revenue, ctx)}`),
    );
  }
  if (data.shiftsClosedCount > 0) {
    lines.push(
      `<b>فروق الورديات (${data.shiftsClosedCount} وردية مغلقة):</b> عجز ${money(data.shiftShortageTotal, ctx)} — زيادة ${money(data.shiftOverageTotal, ctx)}`,
    );
  } else {
    lines.push('<b>فروق الورديات:</b> لا ورديات مغلقة اليوم');
  }
  if ((data.transfersTodayCount ?? 0) > 0) {
    lines.push(
      `<b>أذون الصرف والتحويلات اليوم:</b> ${data.transfersTodayCount} إذن (${data.transfersTodayTotalQty ?? 0} وحدة)`,
    );
  }
  if ((data.overdueInTransitCount ?? 0) > 0) {
    lines.push(`<b>⚠️ تحويلات متأخرة بالطريق:</b> ${data.overdueInTransitCount} إذن لم يُستلم بعد`);
  }
  if ((data.overdueDeferredVanCounts?.count ?? 0) > 0) {
    const overdue = data.overdueDeferredVanCounts!;
    lines.push(`<b>تنبيه جرد سيارات الفان المتأخر (أكثر من ${overdue.thresholdDays} يوم):</b> ${overdue.count} سيارة`);
    overdue.reps
      .slice(0, 5)
      .forEach((r, idx) =>
        lines.push(`${idx + 1}. ${escapeHtml(r.repName)} — متأخر منذ ${r.ageDays} يوم (رحلة #${r.tripId})`),
      );
  }
  return lines.join('\n');
}

export function formatMorningBrief(data: MorningBriefData, ctx: FormatAlertContext): string {
  const lines = [
    ...headerLines('☀️ موجز السيولة الصباحي', ctx),
    `<b>اليوم:</b> <code>${escapeHtml(data.dateKey)}</code>`,
    `<b>فواتير موردين مستحقة اليوم:</b> ${data.suppliersDueToday.count} (${money(data.suppliersDueToday.total, ctx)})`,
    `<b>مستحقة خلال 48 ساعة:</b> ${data.suppliersDue48h.count} (${money(data.suppliersDue48h.total, ctx)})`,
  ];
  if (data.suppliersOverdue.count > 0) {
    lines.push(`<b>متأخرات موردين:</b> ${data.suppliersOverdue.count} (${money(data.suppliersOverdue.total, ctx)})`);
  }
  lines.push(
    `<b>عملاء الآجل المدينون:</b> ${data.overdueCustomers.count} (${money(data.overdueCustomers.total, ctx)})`,
  );
  data.overdueCustomers.top.forEach((c, idx) =>
    lines.push(`${idx + 1}. ${escapeHtml(c.name)} — ${money(c.balance, ctx)}`),
  );
  lines.push(`<b>أصناف نفد رصيدها بالأمس:</b> ${data.outOfStockYesterday.totalCount}`);
  data.outOfStockYesterday.names.slice(0, 10).forEach((name, idx) => lines.push(`${idx + 1}. ${escapeHtml(name)}`));
  if ((data.overdueDeferredVanCounts?.count ?? 0) > 0) {
    const overdue = data.overdueDeferredVanCounts!;
    lines.push(`<b>تنبيه جرد سيارات الفان المتأخر (أكثر من ${overdue.thresholdDays} يوم):</b> ${overdue.count} سيارة`);
    overdue.reps
      .slice(0, 5)
      .forEach((r, idx) =>
        lines.push(`${idx + 1}. ${escapeHtml(r.repName)} — متأخر منذ ${r.ageDays} يوم (رحلة #${r.tripId})`),
      );
  }
  return lines.join('\n');
}

export function formatWeeklyPulse(data: WeeklyPulseData, ctx: FormatAlertContext): string {
  const lines = [
    ...headerLines('📈 نبض الأسبوع', ctx),
    `<b>الفترة:</b> <code>${escapeHtml(data.fromDateKey)}</code> → <code>${escapeHtml(data.toDateKey)}</code>`,
    `<b>صافي مبيعات الأسبوع:</b> <b>${money(data.weekTotal, ctx)}</b>`,
    `<b>مقارنة بالأسبوع السابق:</b> ${escapeHtml(formatPctChange(data.weekTotal, data.previousWeekTotal))} (السابق: ${money(data.previousWeekTotal, ctx)})`,
  ];
  if (data.bestDay)
    lines.push(`<b>أفضل يوم:</b> <code>${escapeHtml(data.bestDay.dateKey)}</code> — ${money(data.bestDay.total, ctx)}`);
  if (data.worstDay)
    lines.push(
      `<b>أضعف يوم:</b> <code>${escapeHtml(data.worstDay.dateKey)}</code> — ${money(data.worstDay.total, ctx)}`,
    );
  if (data.topCashier)
    lines.push(`<b>أعلى كاشير مبيعاً:</b> ${escapeHtml(data.topCashier.name)} — ${money(data.topCashier.total, ctx)}`);
  lines.push(
    `<b>إجمالي الخصومات:</b> ${money(data.discountsTotal, ctx)}`,
    `<b>إجمالي المرتجعات:</b> ${money(data.returnsTotal, ctx)}`,
  );
  return lines.join('\n');
}

export function formatLateShiftOpenAlert(data: LateShiftOpenData, ctx: FormatAlertContext): string {
  return [
    ...headerLines('⏰ تنبيه: تأخر فتح الوردية', ctx),
    `<b>اليوم:</b> <code>${escapeHtml(data.dateKey)}</code>`,
    `<b>موعد الفتح المتوقع:</b> <code>${escapeHtml(data.expectedOpenTime)}</code> (مهلة ${data.graceMinutes} دقيقة)`,
    'لم تُفتح أي وردية حتى الآن في يوم عمل.',
  ].join('\n');
}

export function formatZeroSaleGapAlert(data: ZeroSaleGapData, ctx: FormatAlertContext): string {
  return [
    ...headerLines('📉 تنبيه: سكون الكاشير', ctx),
    `<b>الوردية:</b> #${data.shiftId} — ${escapeHtml(data.cashierName)}`,
    `<b>مدة بلا فواتير:</b> ${data.gapMinutes} دقيقة (الحد ${data.thresholdMinutes} دقيقة)`,
    `<b>المرجع:</b> ${data.anchorIsLastSale ? 'آخر فاتورة مسجلة' : 'وقت فتح الوردية'}`,
  ].join('\n');
}
