type MoneyDigits = 0 | 2 | 3;

function roundMoney(value: number, digits: MoneyDigits = 2): number {
  const factor = 10 ** digits;
  return Math.round((Number(value || 0) + Number.EPSILON) * factor) / factor;
}

const ARABIC_INDIC_MAP: Record<string, string> = {
  '٠': '0',
  '١': '1',
  '٢': '2',
  '٣': '3',
  '٤': '4',
  '٥': '5',
  '٦': '6',
  '٧': '7',
  '٨': '8',
  '٩': '9',
  '۰': '0',
  '۱': '1',
  '۲': '2',
  '۳': '3',
  '۴': '4',
  '۵': '5',
  '۶': '6',
  '۷': '7',
  '۸': '8',
  '۹': '9',
};

/**
 * Normalizes a transfer reference so duplicates with extra spaces, dashes,
 * Arabic-Indic digits, or different letter casing always collide cleanly.
 */
export function normalizeTransferReference(raw: string | null | undefined): string {
  const input = String(raw || '').trim();
  if (!input) return '';
  let normalized = '';
  for (const ch of input) {
    normalized += ARABIC_INDIC_MAP[ch] ?? ch;
  }
  return normalized.replace(/[\s\-_/#\\]+/g, '').toLowerCase();
}

export interface WaiverReversalAccountDecision {
  creditAccountCode: string;
  isPriorFiscalYearRecovery: boolean;
  explanationAr: string;
}

/**
 * Pure accounting decision for reversing a previously posted shortage waiver:
 * - If the original waiver's fiscal year is still OPEN, reverse cleanly against
 *   the exact expense account it debited (typically 7200 or 7220).
 * - If that fiscal year is already CLOSED (7200 was closed into Retained Earnings),
 *   never create a negative current-year expense balance: credit 7100 (Prior-Year
 *   Recovery / Other Income) by default, or 3200 (Retained Earnings / IAS 8) when
 *   explicitly requested by an admin.
 */
export function resolveWaiverReversalCreditAccount(params: {
  isPriorFiscalYearClosed: boolean;
  originalDebitAccountCode: string;
  requestedPriorYearCode?: '7100' | '3200' | null;
  isAdmin: boolean;
}): WaiverReversalAccountDecision {
  const originalCode = String(params.originalDebitAccountCode || '7200').trim() || '7200';
  if (!params.isPriorFiscalYearClosed) {
    return {
      creditAccountCode: originalCode,
      isPriorFiscalYearRecovery: false,
      explanationAr: `عكس مباشر لحساب الخسائر (${originalCode}) داخل نفس السنة المالية المفتوحة`,
    };
  }
  if (params.requestedPriorYearCode === '3200' && params.isAdmin) {
    return {
      creditAccountCode: '3200',
      isPriorFiscalYearRecovery: true,
      explanationAr: 'السنة المالية لقيد الإعفاء مقفلة — تم التوجيه إلى الأرباح المحتجزة / تسويات سنوات سابقة (3200)',
    };
  }
  return {
    creditAccountCode: '7100',
    isPriorFiscalYearRecovery: true,
    explanationAr: 'السنة المالية لقيد الإعفاء مقفلة — تم التوجيه إلى إيرادات استرداد خسائر سنوات سابقة (7100)',
  };
}

export interface TransferCorrectionValidationInput {
  itemAmount: number;
  alreadyResolvedTransferAmount: number;
  requestedAmount: number;
  transferReference: string;
  transferChannel: 'instapay' | 'wallet' | 'bank_transfer' | 'owner_personal' | 'clearing';
  evidenceUrl?: string | null;
  evidenceRequiredThreshold: number;
  reason: string;
  digits: MoneyDigits;
}

export interface TransferCorrectionValidationResult {
  valid: boolean;
  errorCode?: string;
  errorMessageAr?: string;
  amount: number;
  remainingAfter: number;
  normalizedRef: string;
  fullyResolved: boolean;
}

export function validateTransferCorrectionInputs(
  input: TransferCorrectionValidationInput,
): TransferCorrectionValidationResult {
  const r = (v: unknown) => roundMoney(Number(v || 0), input.digits);
  const tolerance = 10 ** -input.digits;
  const itemAmount = r(input.itemAmount);
  const alreadyResolved = r(input.alreadyResolvedTransferAmount);
  const remainingBefore = r(Math.max(0, itemAmount - alreadyResolved));
  const amount = r(input.requestedAmount);
  const normalizedRef = normalizeTransferReference(input.transferReference);

  if (!(amount > 0)) {
    return {
      valid: false,
      errorCode: 'TRANSFER_CORRECTION_AMOUNT_INVALID',
      errorMessageAr: 'مبلغ التحويل يجب أن يكون أكبر من صفر.',
      amount: 0,
      remainingAfter: remainingBefore,
      normalizedRef,
      fullyResolved: false,
    };
  }

  if (amount > remainingBefore + tolerance) {
    return {
      valid: false,
      errorCode: 'TRANSFER_CORRECTION_EXCEEDS_SHORTAGE',
      errorMessageAr: `مبلغ التحويل (${amount}) يتجاوز المتبقي القابل للتصحيح من العجز (${remainingBefore}).`,
      amount,
      remainingAfter: remainingBefore,
      normalizedRef,
      fullyResolved: false,
    };
  }

  if (!normalizedRef || normalizedRef.length < 3) {
    return {
      valid: false,
      errorCode: 'TRANSFER_REFERENCE_REQUIRED',
      errorMessageAr:
        'مرجع التحويل (رقم العملية البنكية أو إنستاباي/المحفظة) إلزامي لمنع التكرار (3 أحرف/أرقام على الأقل).',
      amount,
      remainingAfter: remainingBefore,
      normalizedRef,
      fullyResolved: false,
    };
  }

  const threshold = Math.max(0, Number(input.evidenceRequiredThreshold ?? 500));
  if (amount >= threshold && !String(input.evidenceUrl || '').trim()) {
    return {
      valid: false,
      errorCode: 'TRANSFER_EVIDENCE_REQUIRED',
      errorMessageAr: `إرفاق صورة أو ملف إثبات التحويل إلزامي للمبالغ التي تبلغ ${threshold} أو أكثر.`,
      amount,
      remainingAfter: remainingBefore,
      normalizedRef,
      fullyResolved: false,
    };
  }

  const reason = String(input.reason || '').trim();
  if (reason.length < 5) {
    return {
      valid: false,
      errorCode: 'TRANSFER_CORRECTION_REASON_REQUIRED',
      errorMessageAr: 'سبب التصحيح إلزامي — يرجى كتابة وصف واضح لعملية التحويل (5 أحرف على الأقل).',
      amount,
      remainingAfter: remainingBefore,
      normalizedRef,
      fullyResolved: false,
    };
  }

  const remainingAfter = r(Math.max(0, remainingBefore - amount));
  return {
    valid: true,
    amount,
    remainingAfter,
    normalizedRef,
    fullyResolved: remainingAfter <= tolerance,
  };
}
