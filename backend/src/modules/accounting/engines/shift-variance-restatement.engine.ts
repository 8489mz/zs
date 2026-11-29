import { roundMoney, type MoneyDigits } from './money-minor-units.engine';

export type ShiftVarianceResolution =
  | 'within_tolerance'
  | 'charged_to_cashier'
  | 'surplus_recognized'
  | null;

export interface ShiftVarianceAccountIds {
  cashAccountId: number;
  shortageWithinToleranceAccountId: number;
  cashierReceivableAccountId: number;
  overageAccountId: number;
}

export interface RestatementJournalLineSpec {
  accountId: number;
  description: string;
  debit: number;
  credit: number;
  partnerType: 'none' | 'employee';
  partnerId: number | null;
}

export interface ShiftVarianceRestatementPlan {
  hasJournalImpact: boolean;
  lines: RestatementJournalLineSpec[];
  nextResolution: ShiftVarianceResolution;
  nextChargedToUserId: number | null;
}

function classifyVarianceState(
  variance: number,
  shortageTolerance: number,
  custodianUserId: number | null,
  digits: MoneyDigits,
): {
  rounded: number;
  resolution: ShiftVarianceResolution;
  chargedToUserId: number | null;
} {
  const rounded = roundMoney(Number(variance || 0), digits);
  if (rounded === 0) {
    return { rounded: 0, resolution: null, chargedToUserId: null };
  }
  if (rounded > 0) {
    return { rounded, resolution: 'surplus_recognized', chargedToUserId: null };
  }
  const shortageAmount = Math.abs(rounded);
  const chargeToCashier =
    shortageAmount > shortageTolerance && custodianUserId !== null && custodianUserId > 0;
  return {
    rounded,
    resolution: chargeToCashier ? 'charged_to_cashier' : 'within_tolerance',
    chargedToUserId: chargeToCashier ? custodianUserId : null,
  };
}

/**
 * Pure double-entry restatement calculator for an already-closed cashier shift
 * whose expected_cash / variance changed due to a late-arriving offline sale sync.
 *
 * Reverses the exact GL legs booked at initial shift close for `previousVariance`
 * and books the exact GL legs required for `correctedVariance`.
 */
export function computeShiftVarianceRestatementPlan(params: {
  shiftId: number;
  saleId: number;
  previousVariance: number;
  correctedVariance: number;
  shortageTolerance: number;
  custodianUserId: number | null;
  accounts: ShiftVarianceAccountIds;
  digits: MoneyDigits;
}): ShiftVarianceRestatementPlan {
  const {
    shiftId,
    saleId,
    previousVariance,
    correctedVariance,
    shortageTolerance,
    custodianUserId,
    accounts,
    digits,
  } = params;

  const prev = classifyVarianceState(previousVariance, shortageTolerance, custodianUserId, digits);
  const next = classifyVarianceState(correctedVariance, shortageTolerance, custodianUserId, digits);

  if (
    prev.rounded === next.rounded &&
    prev.resolution === next.resolution &&
    prev.chargedToUserId === next.chargedToUserId
  ) {
    return {
      hasJournalImpact: false,
      lines: [],
      nextResolution: next.resolution,
      nextChargedToUserId: next.chargedToUserId,
    };
  }

  const lines: RestatementJournalLineSpec[] = [];

  // 1. Reverse prior variance booking (if previousVariance !== 0)
  if (prev.rounded < 0) {
    const prevAmount = Math.abs(prev.rounded);
    // Original was Dr Receivable/Shortage, Cr Cash -> Reverse: Dr Cash, Cr Receivable/Shortage
    lines.push({
      accountId: accounts.cashAccountId,
      description: `عكس عجز سابق لوردية #${shiftId} بعد مزامنة فاتورة S-${saleId}`,
      debit: prevAmount,
      credit: 0,
      partnerType: 'none',
      partnerId: null,
    });
    if (prev.resolution === 'charged_to_cashier') {
      lines.push({
        accountId: accounts.cashierReceivableAccountId,
        description: `عكس عجز محمّل على الكاشير لوردية #${shiftId} (S-${saleId})`,
        debit: 0,
        credit: prevAmount,
        partnerType: 'employee',
        partnerId: prev.chargedToUserId,
      });
    } else {
      lines.push({
        accountId: accounts.shortageWithinToleranceAccountId,
        description: `عكس مصروف عجز ضمن التسامح لوردية #${shiftId} (S-${saleId})`,
        debit: 0,
        credit: prevAmount,
        partnerType: 'none',
        partnerId: null,
      });
    }
  } else if (prev.rounded > 0) {
    const prevAmount = prev.rounded;
    // Original was Dr Cash, Cr Overage -> Reverse: Dr Overage, Cr Cash
    lines.push({
      accountId: accounts.overageAccountId,
      description: `عكس زيادة سابقة لوردية #${shiftId} بعد مزامنة فاتورة S-${saleId}`,
      debit: prevAmount,
      credit: 0,
      partnerType: 'none',
      partnerId: null,
    });
    lines.push({
      accountId: accounts.cashAccountId,
      description: `تسوية نقدية زيادة سابقة لوردية #${shiftId} (S-${saleId})`,
      debit: 0,
      credit: prevAmount,
      partnerType: 'none',
      partnerId: null,
    });
  }

  // 2. Book corrected variance (if correctedVariance !== 0)
  if (next.rounded < 0) {
    const nextAmount = Math.abs(next.rounded);
    if (next.resolution === 'charged_to_cashier') {
      lines.push({
        accountId: accounts.cashierReceivableAccountId,
        description: `إثبات عجز معدل لوردية #${shiftId} محمّل على الكاشير (S-${saleId})`,
        debit: nextAmount,
        credit: 0,
        partnerType: 'employee',
        partnerId: next.chargedToUserId,
      });
    } else {
      lines.push({
        accountId: accounts.shortageWithinToleranceAccountId,
        description: `إثبات عجز معدل ضمن حد التسامح لوردية #${shiftId} (S-${saleId})`,
        debit: nextAmount,
        credit: 0,
        partnerType: 'none',
        partnerId: null,
      });
    }
    lines.push({
      accountId: accounts.cashAccountId,
      description: `إثبات فرق عجز نقدية معدل لوردية #${shiftId} (S-${saleId})`,
      debit: 0,
      credit: nextAmount,
      partnerType: 'none',
      partnerId: null,
    });
  } else if (next.rounded > 0) {
    const nextAmount = next.rounded;
    lines.push({
      accountId: accounts.cashAccountId,
      description: `إثبات فرق زيادة نقدية معدل لوردية #${shiftId} (S-${saleId})`,
      debit: nextAmount,
      credit: 0,
      partnerType: 'none',
      partnerId: null,
    });
    lines.push({
      accountId: accounts.overageAccountId,
      description: `إثبات زيادة معدلة لوردية #${shiftId} (S-${saleId})`,
      debit: 0,
      credit: nextAmount,
      partnerType: 'none',
      partnerId: null,
    });
  }

  return {
    hasJournalImpact: lines.length > 0,
    lines,
    nextResolution: next.resolution,
    nextChargedToUserId: next.chargedToUserId,
  };
}
