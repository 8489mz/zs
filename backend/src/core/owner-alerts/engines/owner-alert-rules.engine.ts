import type {
  BelowCostSaleLine,
  ManualPriceReductionLine,
  SaleDiscountOrCostAlertInput,
} from '../../../common/utils/owner-alert.port';

export interface OwnerAlertSettingsModel {
  enabled: boolean;
  silentMonitoringPresetActive: boolean;
  previousGatesSnapshot: SilentPresetPreviousSnapshot | null;
  alertOnSaleCancel: boolean;
  alertOnReturn: boolean;
  returnAlertThreshold: number;
  alertOnManualDiscount: boolean;
  manualDiscountAlertPct: number;
  alertOnBelowCost: boolean;
  alertOnNegativeStock: boolean;
  negativeStockAlertCost: number;
  alertOnShiftShortage: boolean;
  shiftShortageAlertThreshold: number;
  alertOnShiftCloseDigest: boolean;
  alertOnVelocity: boolean;
  velocityMaxCancelsPerShift: number;
  velocityMaxReturnsPerShift: number;
  velocityMaxDiscountsPerShift: number;
  velocityMaxPriceEditsPerShift: number;
  alertOnSaleEdit: boolean;
  shiftDigestVarianceOnly: boolean;
  dailyDigestEnabled: boolean;
  dailyDigestTime: string;
  morningBriefEnabled: boolean;
  morningBriefTime: string;
  weeklyPulseEnabled: boolean;
  /** 0 = Sunday ... 6 = Saturday (tenant-local). */
  weeklyPulseDay: number;
  weeklyPulseTime: string;
  lateShiftOpenEnabled: boolean;
  expectedOpenTime: string;
  lateOpenGraceMinutes: number;
  /** Working weekdays, 0 = Sunday ... 6 = Saturday. */
  workingDays: number[];
  workHoursEnd: string;
  zeroSaleGapEnabled: boolean;
  zeroSaleGapMinutes: number;
  stockReplenishAlertEnabled: boolean;
  stockPurchaseAlertEnabled: boolean;
  stockImminentAlertEnabled: boolean;
  stockZeroFastAlertEnabled: boolean;
  stockAlertTimeAm: string;
  stockAlertTimePm: string | null;
  stockImminentDaysThreshold: number;
  stockTargetCoverDays: number;
}

export interface SilentPresetPreviousSnapshot {
  capturedAt: string;
  posMaxDiscountThresholdEnabled: boolean | null;
  posMaxDiscountThresholdType: string | null;
  posMaxDiscountThresholdValue: number | null;
  posLargeCashRefundThreshold: number | null;
  manualDiscountAlertPct: number;
  returnAlertThreshold: number;
}

export const DEFAULT_OWNER_ALERT_SETTINGS: OwnerAlertSettingsModel = {
  enabled: false,
  silentMonitoringPresetActive: false,
  previousGatesSnapshot: null,
  alertOnSaleCancel: true,
  alertOnReturn: true,
  returnAlertThreshold: 200,
  alertOnManualDiscount: true,
  manualDiscountAlertPct: 10,
  alertOnBelowCost: true,
  alertOnNegativeStock: true,
  negativeStockAlertCost: 0,
  alertOnShiftShortage: true,
  shiftShortageAlertThreshold: 10,
  alertOnShiftCloseDigest: true,
  alertOnVelocity: true,
  velocityMaxCancelsPerShift: 3,
  velocityMaxReturnsPerShift: 3,
  velocityMaxDiscountsPerShift: 5,
  velocityMaxPriceEditsPerShift: 3,
  alertOnSaleEdit: true,
  shiftDigestVarianceOnly: false,
  dailyDigestEnabled: false,
  dailyDigestTime: '23:30',
  morningBriefEnabled: false,
  morningBriefTime: '09:30',
  weeklyPulseEnabled: false,
  weeklyPulseDay: 5,
  weeklyPulseTime: '22:00',
  lateShiftOpenEnabled: false,
  expectedOpenTime: '09:00',
  lateOpenGraceMinutes: 15,
  workingDays: [0, 1, 2, 3, 4, 5, 6],
  workHoursEnd: '23:59',
  zeroSaleGapEnabled: false,
  zeroSaleGapMinutes: 150,
  stockReplenishAlertEnabled: false,
  stockPurchaseAlertEnabled: false,
  stockImminentAlertEnabled: false,
  stockZeroFastAlertEnabled: false,
  stockAlertTimeAm: '10:00',
  stockAlertTimePm: '15:00',
  stockImminentDaysThreshold: 5,
  stockTargetCoverDays: 4,
};

export interface ManualDiscountEvaluation {
  triggered: boolean;
  totalManualReductionAmount: number;
  invoiceReductionPct: number;
  maxSingleLineReductionPct: number;
  effectivePct: number;
  hasPriceEdits: boolean;
  hasManualDiscount: boolean;
  priceReductionTotal: number;
  topPriceReductions: ManualPriceReductionLine[];
}

export function roundToDigits(value: number, digits = 2): number {
  const safeDigits = digits === 3 ? 3 : 2;
  const factor = Math.pow(10, safeDigits);
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor;
}

/**
 * Evaluates combined manual discount (header + per-line, excluding loyalty & system cash discount)
 * AND manual unit-price reductions below allowed catalog/offer/list price.
 */
export function evaluateManualDiscountAndPriceEdit(
  input: Pick<
    SaleDiscountOrCostAlertInput,
    | 'grossDiscountBase'
    | 'manualHeaderDiscount'
    | 'lineDiscountTotal'
    | 'maxSingleLineDiscountPct'
    | 'manualPriceReductions'
  >,
  thresholdPct: number,
  moneyDigits = 2,
): ManualDiscountEvaluation {
  const manualHeader = Math.max(0, Number(input.manualHeaderDiscount || 0));
  const lineDisc = Math.max(0, Number(input.lineDiscountTotal || 0));
  const priceEdits = (input.manualPriceReductions || []).filter((line) => Number(line.reductionAmount || 0) > 0.0001);
  const priceReductionTotal = roundToDigits(
    priceEdits.reduce((sum, line) => sum + Math.max(0, Number(line.reductionAmount || 0)), 0),
    moneyDigits,
  );
  const totalManualReductionAmount = roundToDigits(manualHeader + lineDisc + priceReductionTotal, moneyDigits);
  const effectiveGrossBase = Math.max(0, Number(input.grossDiscountBase || 0)) + priceReductionTotal;

  const invoiceReductionPct =
    effectiveGrossBase > 0.0001 ? roundToDigits((totalManualReductionAmount / effectiveGrossBase) * 100, 2) : 0;
  const maxPriceEditPct = priceEdits.reduce((max, line) => Math.max(max, Number(line.reductionPct || 0)), 0);
  const maxSingleLineReductionPct = roundToDigits(
    Math.max(Number(input.maxSingleLineDiscountPct || 0), maxPriceEditPct),
    2,
  );
  const effectivePct = Math.max(invoiceReductionPct, maxSingleLineReductionPct);

  const safeThreshold = Math.max(0, Number(thresholdPct || 0));
  const triggered = totalManualReductionAmount > 0.0001 && effectivePct + 0.0001 >= safeThreshold;

  return {
    triggered,
    totalManualReductionAmount,
    invoiceReductionPct,
    maxSingleLineReductionPct,
    effectivePct,
    hasPriceEdits: priceEdits.length > 0,
    hasManualDiscount: manualHeader + lineDisc > 0.0001,
    priceReductionTotal,
    topPriceReductions: priceEdits.slice(0, 5),
  };
}

/**
 * Strict below-cost check: `netLineTotal < totalCost` (ignoring `minSellingPrice` alone
 * so profitable sales below minSellingPrice do not trigger false "below cost" alarms).
 */
export function evaluateStrictBelowCostLines(
  lines: Array<{
    productId: number;
    productName: string;
    isService?: boolean;
    qty: number;
    unitCost: number;
    netLineTotal: number;
  }>,
  moneyDigits = 2,
): BelowCostSaleLine[] {
  const below: BelowCostSaleLine[] = [];
  for (const line of lines) {
    if (line.isService) continue;
    const qty = Math.max(0, Number(line.qty || 0));
    const unitCost = Math.max(0, Number(line.unitCost || 0));
    if (qty <= 0 || unitCost <= 0) continue;
    const totalCost = roundToDigits(unitCost * qty, moneyDigits);
    const netLineTotal = roundToDigits(Number(line.netLineTotal || 0), moneyDigits);
    if (netLineTotal + 0.001 < totalCost) {
      below.push({
        productId: Number(line.productId),
        productName: String(line.productName || `#${line.productId}`),
        qty,
        unitCost: roundToDigits(unitCost, moneyDigits),
        netLineTotal,
        totalCost,
        lossAmount: roundToDigits(totalCost - netLineTotal, moneyDigits),
      });
    }
  }
  return below;
}

export interface TamperChangeItem {
  field: string;
  labelAr: string;
  oldValue: string;
  newValue: string;
}

/**
 * Detects weakening or disabling of owner-alert protections (stealth sabotage guard):
 * - Disabling master `enabled` switch
 * - Disabling any individual alert rule
 * - Raising any numeric alert threshold or shift velocity limit (makes detection blind)
 */
export function detectTamperChanges(
  before: OwnerAlertSettingsModel,
  after: OwnerAlertSettingsModel,
): TamperChangeItem[] {
  const changes: TamperChangeItem[] = [];
  const checkBoolOff = (field: keyof OwnerAlertSettingsModel, labelAr: string) => {
    if (before[field] === true && after[field] === false) {
      changes.push({ field: String(field), labelAr, oldValue: 'مفعّل', newValue: 'معطّل' });
    }
  };
  const checkThresholdRaised = (field: keyof OwnerAlertSettingsModel, labelAr: string, unit = '') => {
    const prev = Number(before[field] ?? 0);
    const next = Number(after[field] ?? 0);
    if (Number.isFinite(prev) && Number.isFinite(next) && next > prev + 0.0001) {
      changes.push({
        field: String(field),
        labelAr,
        oldValue: `${prev}${unit}`,
        newValue: `${next}${unit}`,
      });
    }
  };

  checkBoolOff('enabled', 'تفعيل نظام رادار المالك بالكامل');
  checkBoolOff('alertOnSaleCancel', 'تنبيه إلغاء الفواتير');
  checkBoolOff('alertOnReturn', 'تنبيه المرتجعات');
  checkBoolOff('alertOnSaleEdit', 'تنبيه تعديل الفواتير');
  checkBoolOff('alertOnManualDiscount', 'تنبيه الخصم اليدوي وتعديل السعر');
  checkBoolOff('alertOnBelowCost', 'تنبيه البيع تحت التكلفة');
  checkBoolOff('alertOnNegativeStock', 'تنبيه تسوية المخزون بالناقص والتالف');
  checkBoolOff('alertOnShiftShortage', 'تنبيه عجز الوردية');
  checkBoolOff('alertOnShiftCloseDigest', 'ملخص إقفال الوردية التلقائي');
  checkBoolOff('alertOnVelocity', 'كشف التكرار بالقطّاعي داخل الوردية');

  checkThresholdRaised('returnAlertThreshold', 'حد تنبيه المرتجع');
  checkThresholdRaised('manualDiscountAlertPct', 'نسبة تنبيه الخصم اليدوي', '%');
  checkThresholdRaised('negativeStockAlertCost', 'حد تكلفة تنبيه التسوية السالبة');
  checkThresholdRaised('shiftShortageAlertThreshold', 'حد تنبيه عجز الوردية');
  checkThresholdRaised('velocityMaxCancelsPerShift', 'حد تكرار الإلغاءات بالوردية');
  checkThresholdRaised('velocityMaxReturnsPerShift', 'حد تكرار المرتجعات بالوردية');
  checkThresholdRaised('velocityMaxDiscountsPerShift', 'حد تكرار الخصومات بالوردية');
  checkThresholdRaised('velocityMaxPriceEditsPerShift', 'حد تكرار تعديلات السعر بالوردية');

  return changes;
}

export function buildOutboxDedupeKey(baseKey: string, chatId: string): string {
  return `${baseKey}:chat:${chatId}`;
}

export function computeNextRetryDelayMs(attemptNumber: number): number {
  const safeAttempt = Math.max(1, Math.min(8, attemptNumber));
  const baseSec = Math.min(1800, Math.pow(2, safeAttempt) * 5); // 10s, 20s, 40s, 80s, 160s...
  return baseSec * 1000;
}
