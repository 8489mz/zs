import { AppError } from '../../../common/errors/app-error';
import { assertShiftExpectedCashNonNegative, resolveShiftCloseSafeSweep } from './cash-drawer.helper';

export interface PreparedShiftSafeSweep {
  sweepAmount: number;
  retainedDrawerCash: number;
  noteStamp: string;
  auditSuffix: string;
}

export function prepareShiftCloseSafeSweep(params: {
  expectedCash: number;
  countedCash: number;
  safeSweepAmount?: number | null;
  digits: 2 | 3;
  isBlindClose?: boolean;
  blindBalance?: boolean;
  mode: 'close' | 'review';
}): PreparedShiftSafeSweep {
  const {
    expectedCash,
    countedCash,
    safeSweepAmount,
    digits,
    isBlindClose = false,
    blindBalance = false,
    mode,
  } = params;
  assertShiftExpectedCashNonNegative({ expectedCash, digits, blindBalance });
  if (isBlindClose && Number(safeSweepAmount || 0) > 0) {
    throw new AppError(
      'لا يمكن توريد الحصيلة للخزينة قبل اعتماد مراجعة المدير للوردية',
      'SHIFT_SWEEP_REQUIRES_APPROVAL',
      400,
    );
  }
  const resolved = isBlindClose
    ? resolveShiftCloseSafeSweep({ safeSweepAmount: 0, countedCash, digits })
    : resolveShiftCloseSafeSweep({ safeSweepAmount, countedCash, digits });
  const label = mode === 'review' ? 'عند الاعتماد' : 'عند الإغلاق';
  const noteStamp =
    resolved.sweepAmount > 0
      ? `توريد حصيلة الوردية للخزينة ${label}: ${resolved.sweepAmount.toFixed(digits)} — المتبقي عهدة بالدرج: ${resolved.retainedDrawerCash.toFixed(digits)}`
      : '';
  const auditSuffix =
    resolved.sweepAmount > 0
      ? ` — توريد للخزينة ${resolved.sweepAmount.toFixed(digits)} (متبقي بالدرج ${resolved.retainedDrawerCash.toFixed(digits)})`
      : '';
  return {
    sweepAmount: resolved.sweepAmount,
    retainedDrawerCash: resolved.retainedDrawerCash,
    noteStamp,
    auditSuffix,
  };
}
