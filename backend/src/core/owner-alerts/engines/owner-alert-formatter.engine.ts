import { escapeHtml } from '../../../common/utils/escape-html';
import type {
  BelowCostSaleLine,
  NegativeStockAlertInput,
  OwnerAlertShiftVelocitySummary,
  OwnerAlertVelocityKind,
  SaleCancelledAlertInput,
  SaleReturnAlertInput,
  ShiftCloseAlertInput,
} from '../../../common/utils/owner-alert.port';
import type { ManualDiscountEvaluation, TamperChangeItem } from './owner-alert-rules.engine';

export interface FormatAlertContext {
  businessName: string;
  currencySymbol: string;
  moneyDigits: number;
  timeZone: string;
  occurredAt?: Date;
}

export function formatCameraTimestamp(date: Date, timeZone: string): { dateStr: string; cctvTime: string } {
  const safeDate = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date();
  try {
    const dateStr = safeDate.toLocaleDateString('en-CA', { timeZone });
    const cctvTime = safeDate.toLocaleTimeString('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    return { dateStr, cctvTime };
  } catch {
    return {
      dateStr: safeDate.toISOString().substring(0, 10),
      cctvTime: safeDate.toISOString().slice(11, 19),
    };
  }
}

export function formatMoneyDisplay(amount: number, currencySymbol: string, digits = 2): string {
  const safeDigits = digits === 3 ? 3 : 2;
  const num = Number(amount || 0);
  const formatted = num.toLocaleString('en-US', {
    minimumFractionDigits: safeDigits,
    maximumFractionDigits: safeDigits,
  });
  return `${formatted} ${escapeHtml(currencySymbol)}`;
}

export function resolveCurrencySymbol(currencyCode?: string | null): string {
  const code = String(currencyCode || 'EGP')
    .trim()
    .toUpperCase();
  const map: Record<string, string> = {
    EGP: 'ج.م',
    SAR: 'ر.س',
    AED: 'د.إ',
    KWD: 'د.ك',
    QAR: 'ر.ق',
    BHD: 'د.ب',
    OMR: 'ر.ع',
    USD: '$',
  };
  return map[code] || code;
}

export function headerLines(title: string, ctx: FormatAlertContext, branchName?: string | null): string[] {
  const { dateStr, cctvTime } = formatCameraTimestamp(ctx.occurredAt || new Date(), ctx.timeZone);
  const lines = [
    `<b>${escapeHtml(title)}</b>`,
    `<b>المنشأة:</b> ${escapeHtml(ctx.businessName)}${branchName ? ` — <b>الفرع:</b> ${escapeHtml(branchName)}` : ''}`,
    `<b>توقيت الكاميرا (CCTV):</b> <code>${dateStr} ${cctvTime}</code>`,
    '━━━━━━━━━━━━━━━━━',
  ];
  return lines;
}

export function formatSaleCancelledAlert(input: SaleCancelledAlertInput, ctx: FormatAlertContext): string {
  const title = input.postCloseCancel ? 'تنبيه عاجل: إلغاء فاتورة بعد إقفال الوردية' : 'تنبيه فوري: إلغاء فاتورة بيع';
  const lines = [
    ...headerLines(title, ctx, input.branchName),
    `<b>رقم الفاتورة:</b> <code>${escapeHtml(input.docNo)}</code>`,
    `<b>القيمة:</b> <b>${formatMoneyDisplay(input.total, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    `<b>المنفّذ:</b> ${escapeHtml(input.actorName)}`,
    `<b>السبب:</b> ${escapeHtml(input.reason || 'غير محدد')}`,
  ];
  if (input.postCloseCancel) {
    lines.push('<b>ملاحظة رقابية:</b> تم الإلغاء بعد إغلاق الوردية الأصلية للفاتورة.');
  }
  return lines.join('\n');
}

export function formatSaleReturnAlert(input: SaleReturnAlertInput, ctx: FormatAlertContext): string {
  const title = input.isExchange ? 'تنبيه فوري: صرف نقدي مرتفع ضمن عملية استبدال' : 'تنبيه فوري: مرتجع مبيعات فوق الحد';
  const lines = [
    ...headerLines(title, ctx, input.branchName),
    `<b>رقم المرتجع:</b> <code>${escapeHtml(input.docNo)}</code> (فاتورة #${input.saleId})`,
    `<b>إجمالي الاسترداد:</b> <b>${formatMoneyDisplay(input.refundTotal, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    `<b>طريقة التسوية:</b> ${escapeHtml(input.refundMethod || 'cash')}`,
    `<b>المنفّذ:</b> ${escapeHtml(input.actorName)}`,
  ];
  if (input.approvedByName) lines.push(`<b>الاعتماد:</b> ${escapeHtml(input.approvedByName)}`);
  if (input.reason) lines.push(`<b>السبب:</b> ${escapeHtml(input.reason)}`);
  return lines.join('\n');
}

export function formatManualDiscountAlert(
  params: {
    docNo: string;
    isEdit?: boolean;
    total: number;
    actorName: string;
    approvedByName?: string | null;
    branchName?: string | null;
    evalResult: ManualDiscountEvaluation;
  },
  ctx: FormatAlertContext,
): string {
  const kindLabel =
    params.evalResult.hasPriceEdits && params.evalResult.hasManualDiscount
      ? 'خصم يدوي + تعديل سعر وحدة'
      : params.evalResult.hasPriceEdits
        ? 'تخفيض سعر وحدة يدوي'
        : 'خصم يدوي فوق النسبة';
  const title = params.isEdit ? `تنبيه: ${kindLabel} (تعديل فاتورة)` : `تنبيه: ${kindLabel}`;
  const lines = [
    ...headerLines(title, ctx, params.branchName),
    `<b>رقم الفاتورة:</b> <code>${escapeHtml(params.docNo)}</code>`,
    `<b>إجمالي التخفيض:</b> <b>${formatMoneyDisplay(params.evalResult.totalManualReductionAmount, ctx.currencySymbol, ctx.moneyDigits)}</b> (${params.evalResult.invoiceReductionPct.toFixed(1)}%)`,
    `<b>أعلى نسبة على سطر واحد:</b> ${params.evalResult.maxSingleLineReductionPct.toFixed(1)}%`,
    `<b>صافي الفاتورة:</b> ${formatMoneyDisplay(params.total, ctx.currencySymbol, ctx.moneyDigits)}`,
    `<b>الكاشير:</b> ${escapeHtml(params.actorName)}`,
  ];
  if (params.approvedByName) lines.push(`<b>الاعتماد:</b> ${escapeHtml(params.approvedByName)}`);
  if (params.evalResult.topPriceReductions.length > 0) {
    lines.push('<b>تفاصيل تعديل الأسعار:</b>');
    for (const item of params.evalResult.topPriceReductions) {
      lines.push(
        `• ${escapeHtml(item.productName)} (×${item.qty}): ${formatMoneyDisplay(item.allowedUnitPrice, ctx.currencySymbol, ctx.moneyDigits)} ← ${formatMoneyDisplay(item.providedUnitPrice, ctx.currencySymbol, ctx.moneyDigits)} (-${item.reductionPct.toFixed(1)}%)`,
      );
    }
  }
  return lines.join('\n');
}

export function formatBelowCostAlert(
  params: {
    docNo: string;
    isEdit?: boolean;
    actorName: string;
    approvedByName?: string | null;
    branchName?: string | null;
    lines: BelowCostSaleLine[];
  },
  ctx: FormatAlertContext,
): string {
  const totalLoss = params.lines.reduce((s, l) => s + l.lossAmount, 0);
  const title = params.isEdit ? 'تنبيه حرج: تعديل فاتورة بالبيع تحت التكلفة' : 'تنبيه حرج: بيع تحت التكلفة';
  const msg = [
    ...headerLines(title, ctx, params.branchName),
    `<b>رقم الفاتورة:</b> <code>${escapeHtml(params.docNo)}</code>`,
    `<b>إجمالي الخسارة المباشرة:</b> <b>${formatMoneyDisplay(totalLoss, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    `<b>الكاشير:</b> ${escapeHtml(params.actorName)}`,
  ];
  if (params.approvedByName) msg.push(`<b>الاعتماد:</b> ${escapeHtml(params.approvedByName)}`);
  msg.push('<b>الأصناف المبيعة تحت التكلفة:</b>');
  for (const item of params.lines.slice(0, 5)) {
    msg.push(
      `• ${escapeHtml(item.productName)} (×${item.qty}): بيع ${formatMoneyDisplay(item.netLineTotal, ctx.currencySymbol, ctx.moneyDigits)} مقابل تكلفة ${formatMoneyDisplay(item.totalCost, ctx.currencySymbol, ctx.moneyDigits)}`,
    );
  }
  return msg.join('\n');
}

export function formatNegativeStockAlert(input: NegativeStockAlertInput, ctx: FormatAlertContext): string {
  const title =
    input.sourceKind === 'damaged_stock' ? 'تنبيه مخزون: تسجيل تالف / هالك' : 'تنبيه مخزون: تسوية مخزون بالناقص';
  const lines = [
    ...headerLines(title, ctx),
    `<b>الصنف:</b> ${escapeHtml(input.productName)}`,
    `<b>المخزن:</b> ${escapeHtml(input.locationName)}`,
    `<b>الكمية المخصومة:</b> <b>${input.qtyDeducted}</b>`,
    `<b>التكلفة المقدّرة:</b> <b>${formatMoneyDisplay(input.totalCost, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    `<b>المنفّذ:</b> ${escapeHtml(input.actorName)}`,
  ];
  if (input.approvedByName) lines.push(`<b>المعتمد:</b> ${escapeHtml(input.approvedByName)}`);
  lines.push(`<b>السبب:</b> ${escapeHtml(input.reason || 'غير محدد')}`);
  return lines.join('\n');
}

export function formatShiftShortageAlert(input: ShiftCloseAlertInput, ctx: FormatAlertContext): string {
  const stageLabel =
    input.stage === 'pending_review'
      ? 'إغلاق أعمى (بانتظار مراجعة المدير)'
      : input.stage === 'review_approved'
        ? 'إغلاق معتمد بعد المراجعة'
        : 'إغلاق مباشر';
  const lines = [
    ...headerLines('تنبيه عاجل: عجز في وردية الكاشير', ctx, input.branchName),
    `<b>الوردية:</b> <code>${escapeHtml(input.docNo)}</code> (${stageLabel})`,
    `<b>الكاشير:</b> ${escapeHtml(input.openerName)} | <b>المغلق:</b> ${escapeHtml(input.closerName)}`,
    `<b>النقدية المتوقعة:</b> ${formatMoneyDisplay(input.expectedCash, ctx.currencySymbol, ctx.moneyDigits)}`,
    `<b>النقدية المعدودة:</b> ${formatMoneyDisplay(input.countedCash, ctx.currencySymbol, ctx.moneyDigits)}`,
    `<b>فارق نقدية الدرج:</b> <b>${formatMoneyDisplay(input.cashVariance, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    `<b>فارق المدفوعات الإلكترونية:</b> ${formatMoneyDisplay(input.electronicVariance.totalElectronicDelta, ctx.currencySymbol, ctx.moneyDigits)}`,
    `<b>إجمالي الفارق النهائي للوردية:</b> <b>${formatMoneyDisplay(input.totalCombinedVariance, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
  ];
  if (input.closeNote) lines.push(`<b>ملاحظة الإغلاق:</b> ${escapeHtml(input.closeNote.slice(0, 300))}`);
  return lines.join('\n');
}

export function formatShiftCloseDigestAlert(
  input: ShiftCloseAlertInput,
  velocity: OwnerAlertShiftVelocitySummary,
  discountWarningThresholdPct: number,
  ctx: FormatAlertContext,
): string {
  const stageLabel =
    input.stage === 'pending_review'
      ? 'إغلاق أعمى — بانتظار المراجعة'
      : input.stage === 'review_approved'
        ? 'معتمدة نهائياً'
        : 'مغلقة نهائياً';
  const totalSales =
    input.cashSalesTotal +
    input.cardSalesTotal +
    input.walletSalesTotal +
    input.instapaySalesTotal +
    input.creditSalesTotal;
  const discountWarning =
    input.shiftDiscountTotal > 0.0001 && input.shiftDiscountPct + 0.0001 >= discountWarningThresholdPct
      ? ' <b>[تحذير: تخطت حد الخصم]</b>'
      : '';

  const lines = [
    ...headerLines(`ملخص إقفال الوردية (Z-Report) — ${stageLabel}`, ctx, input.branchName),
    `<b>الوردية:</b> <code>${escapeHtml(input.docNo)}</code>`,
    `<b>الكاشير:</b> ${escapeHtml(input.openerName)} | <b>المغلق:</b> ${escapeHtml(input.closerName)}${input.reviewerName ? ` | <b>المراجع:</b> ${escapeHtml(input.reviewerName)}` : ''}`,
    '',
    `<b>إجمالي المبيعات:</b> <b>${formatMoneyDisplay(totalSales, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    `• كاش: ${formatMoneyDisplay(input.cashSalesTotal, ctx.currencySymbol, ctx.moneyDigits)}`,
    `• بطاقات (فيزا): ${formatMoneyDisplay(input.cardSalesTotal, ctx.currencySymbol, ctx.moneyDigits)}`,
    `• محافظ إلكترونية: ${formatMoneyDisplay(input.walletSalesTotal, ctx.currencySymbol, ctx.moneyDigits)}`,
    `• إنستاباي: ${formatMoneyDisplay(input.instapaySalesTotal, ctx.currencySymbol, ctx.moneyDigits)}`,
    ...(input.creditSalesTotal > 0
      ? [`• آجل: ${formatMoneyDisplay(input.creditSalesTotal, ctx.currencySymbol, ctx.moneyDigits)}`]
      : []),
    `• المرتجعات: ${formatMoneyDisplay(input.returnsTotal, ctx.currencySymbol, ctx.moneyDigits)}`,
    '',
    `<b>إجمالي خصومات الوردية:</b> ${formatMoneyDisplay(input.shiftDiscountTotal, ctx.currencySymbol, ctx.moneyDigits)} (${input.shiftDiscountPct.toFixed(1)}% من المبيعات قبل الخصم)${discountWarning}`,
    '',
    '<b>مطابقة العهدة والفروقات:</b>',
    `• فارق نقدية الدرج: <b>${formatMoneyDisplay(input.cashVariance, ctx.currencySymbol, ctx.moneyDigits)}</b> (متوقع ${formatMoneyDisplay(input.expectedCash, ctx.currencySymbol, ctx.moneyDigits)} / معدود ${formatMoneyDisplay(input.countedCash, ctx.currencySymbol, ctx.moneyDigits)})`,
    `• فارق المدفوعات الإلكترونية: <b>${formatMoneyDisplay(input.electronicVariance.totalElectronicDelta, ctx.currencySymbol, ctx.moneyDigits)}</b> (فيزا ${formatMoneyDisplay(input.electronicVariance.cardDelta, ctx.currencySymbol, ctx.moneyDigits)} | محافظ ${formatMoneyDisplay(input.electronicVariance.walletDelta, ctx.currencySymbol, ctx.moneyDigits)} | إنستاباي ${formatMoneyDisplay(input.electronicVariance.instapayDelta, ctx.currencySymbol, ctx.moneyDigits)})`,
    `• إجمالي الفارق النهائي للوردية: <b>${formatMoneyDisplay(input.totalCombinedVariance, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
    '',
    '<b>ملخص مؤشرات الرقابة (Velocity) خلال الوردية:</b>',
    `• إلغاءات: ${velocity.cancelCount} | مرتجعات: ${velocity.returnCount} | خصومات يدوية: ${velocity.discountCount} | تعديلات سعر: ${velocity.priceEditCount}`,
  ];

  const cleanNote = String(input.closeNote || '').trim();
  lines.push(`<b>ملاحظة الإغلاق:</b> ${cleanNote ? escapeHtml(cleanNote.slice(0, 350)) : 'لا توجد ملاحظة'}`);

  const stamps = (input.overrideStamps || []).filter((s) => String(s || '').trim().length > 0);
  if (stamps.length > 0) {
    lines.push('<b>تجاوزات / قرارات إدارية مسجّلة:</b>');
    for (const stamp of stamps.slice(0, 5)) {
      lines.push(`• ${escapeHtml(stamp.slice(0, 220))}`);
    }
  }

  return lines.join('\n');
}

const VELOCITY_KIND_LABELS: Record<OwnerAlertVelocityKind, string> = {
  cancel: 'إلغاء فواتير',
  return: 'مرتجعات مبيعات',
  discount: 'خصومات يدوية',
  price_edit: 'تعديلات سعر وحدة يدوياً',
  negative_stock: 'تسويات مخزون سالبة / تالف',
};

export function formatVelocitySpikeAlert(
  params: {
    kind: OwnerAlertVelocityKind;
    count: number;
    limit: number;
    cumulativeAmount: number;
    username: string;
    shiftLabel: string;
    latestDocNo?: string;
    branchName?: string | null;
  },
  ctx: FormatAlertContext,
): string {
  const kindLabel = VELOCITY_KIND_LABELS[params.kind] || params.kind;
  const lines = [
    ...headerLines('تنبيه تكرار مريب داخل الوردية (تلاعب بالقطّاعي)', ctx, params.branchName),
    `<b>الموظف / الكاشير:</b> ${escapeHtml(params.username)}`,
    `<b>الوردية:</b> <code>${escapeHtml(params.shiftLabel)}</code>`,
    `<b>النمط المرصود:</b> <b>${params.count} عمليات (${escapeHtml(kindLabel)})</b> (الحد: ${params.limit})`,
    `<b>إجمالي القيمة التراكمية:</b> <b>${formatMoneyDisplay(params.cumulativeAmount, ctx.currencySymbol, ctx.moneyDigits)}</b>`,
  ];
  if (params.latestDocNo) lines.push(`<b>آخر مستند:</b> <code>${escapeHtml(params.latestDocNo)}</code>`);
  return lines.join('\n');
}

export function formatSecurityTamperAlert(
  params: {
    actorName: string;
    actionSummary: string;
    changes: TamperChangeItem[];
  },
  ctx: FormatAlertContext,
): string {
  const lines = [
    ...headerLines('تنبيه أمان حرج: تعديل أو تعطيل إعدادات رادار المالك', ctx),
    `<b>المستخدم المنفّذ:</b> ${escapeHtml(params.actorName)}`,
    `<b>الإجراء:</b> ${escapeHtml(params.actionSummary)}`,
  ];
  if (params.changes.length > 0) {
    lines.push('<b>التغييرات التي خفّفت الحماية:</b>');
    for (const ch of params.changes) {
      lines.push(
        `• ${escapeHtml(ch.labelAr)}: <code>${escapeHtml(ch.oldValue)}</code> ← <code>${escapeHtml(ch.newValue)}</code>`,
      );
    }
  }
  return lines.join('\n');
}

export function formatPresetChangeAlert(
  params: {
    actorName: string;
    mode: 'applied' | 'reverted';
    summaryLines: string[];
  },
  ctx: FormatAlertContext,
): string {
  const title = params.mode === 'applied' ? 'تأكيد تفعيل «وضع المراقبة الصامتة»' : 'تأكيد استعادة حدود الكاشير السابقة';
  const lines = [
    ...headerLines(title, ctx),
    `<b>تم بواسطة:</b> ${escapeHtml(params.actorName)}`,
    ...params.summaryLines.map((line) => `• ${escapeHtml(line)}`),
  ];
  return lines.join('\n');
}

export function formatTestAlert(actorName: string, note: string | undefined, ctx: FormatAlertContext): string {
  const lines = [
    ...headerLines('تنبيه تجريبي: ربط رادار المالك يعمل بنجاح', ctx),
    `<b>طالب الاختبار:</b> ${escapeHtml(actorName)}`,
    ...(note ? [`<b>ملاحظة:</b> ${escapeHtml(note)}`] : []),
    'ستصلك تنبيهات التلاعب اللحظية وملخص إقفال الوردية هنا تلقائياً وبشكل صامت.',
  ];
  return lines.join('\n');
}

/**
 * Van owner-radar alert (INV-VAN-OWNER-RADAR-TELEGRAM): one suspicion
 * event as the owner reads it on Telegram — who, what, evidence, and
 * whether the system stopped it or it posted and needs review. All
 * rep/customer text is escaped; amounts use the tenant book digits.
 */
export function formatVanRadarAlert(
  input: {
    repName: string;
    customerName?: string | null;
    titleAr: string;
    detailsAr: string;
    amountInvolved?: number | null;
    wasBlocked: boolean;
  },
  ctx: FormatAlertContext,
): string {
  const lines = headerLines('رادار مناديب الفان — شبهة ميدانية', ctx);
  lines.push(`<b>المندوب:</b> ${escapeHtml(input.repName)}`);
  if (input.customerName) lines.push(`<b>العميل:</b> ${escapeHtml(input.customerName)}`);
  lines.push(`<b>نوع الشبهة:</b> ${escapeHtml(input.titleAr)}`);
  lines.push(`<b>التفاصيل:</b> ${escapeHtml(input.detailsAr)}`);
  if (input.amountInvolved != null && Number(input.amountInvolved) > 0) {
    lines.push(
      `<b>القيمة المرتبطة:</b> ${formatMoneyDisplay(Number(input.amountInvolved), ctx.currencySymbol, ctx.moneyDigits)}`,
    );
  }
  lines.push(
    input.wasBlocked
      ? '<b>حالة النظام:</b> تم إيقاف العملية ولم تتم'
      : '<b>حالة النظام:</b> العملية تمت ومسجلة للمراجعة',
  );
  return lines.join('\n');
}
