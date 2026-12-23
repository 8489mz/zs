import { roundMoney as roundBookMoney } from '../../accounting/engines/money-minor-units.engine';
import type { CreditLimitEvaluationParams, CreditLimitEvaluationResult } from './van-trip-reconciliation.types';

/**
 * Evaluates whether a field credit or split sale is allowed for a customer.
 */
export function evaluateCreditLimitCheck(params: CreditLimitEvaluationParams): CreditLimitEvaluationResult {
  const currentBalance = roundBookMoney(Number(params.currentBalance) || 0, params.moneyDigits);
  const creditLimit = roundBookMoney(Number(params.creditLimit) || 0, params.moneyDigits);
  const requestedCreditAmount = roundBookMoney(Number(params.requestedCreditAmount) || 0, params.moneyDigits);
  const projectedBalance = roundBookMoney(currentBalance + requestedCreditAmount, params.moneyDigits);
  // Van Package 4 slice B (P1-10): the limit overrun is computed ONCE
  // and reported on EVERY branch. The blocked/overdue branches used
  // to return exceededAmount 0, so a supervisor PIN for overdue also
  // silently waived the credit limit and bypassed the rep's
  // can_sell_over_credit_limit flag gate in the field sale.
  // Prompt 6 [P16]: limit 0 is no credit unless creditUnlimited is
  // explicitly true (absent flag = legacy harness, unlimited).
  const unlimited =
    params.creditUnlimited === undefined || params.creditUnlimited === null
      ? creditLimit <= 0
      : Boolean(params.creditUnlimited);
  const exceededAmount =
    !unlimited && projectedBalance > creditLimit
      ? roundBookMoney(projectedBalance - creditLimit, params.moneyDigits)
      : 0;

  if (requestedCreditAmount <= 0) {
    return {
      allowed: false,
      reasonCode: 'ZERO_OR_NEGATIVE_REQUEST',
      errorMessageAr: 'مبلغ الائتمان المطلوب يجب أن يكون أكبر من الصفر',
      currentBalance,
      creditLimit,
      requestedCreditAmount,
      projectedBalance,
      exceededAmount: 0,
    };
  }

  if (params.isCreditBlocked) {
    if (params.supervisorOverride?.approved) {
      return {
        allowed: true,
        isOverridden: true,
        overrideReason: params.supervisorOverride.reason || 'اعتماد استثنائي من المشرف لتجاوز حظر العميل',
        reasonCode: 'SUPERVISOR_OVERRIDE',
        currentBalance,
        creditLimit,
        requestedCreditAmount,
        projectedBalance,
        exceededAmount,
      };
    }
    const reasonDetail = params.creditBlockReason ? `: ${params.creditBlockReason}` : '';
    return {
      allowed: false,
      reasonCode: 'CUSTOMER_BLOCKED',
      errorMessageAr: `تم حظر البيع الآجل للعميل "${params.customerName}" بناءً على سياسة التحصيل والرقابة الائتمانية${reasonDetail}`,
      currentBalance,
      creditLimit,
      requestedCreditAmount,
      projectedBalance,
      exceededAmount,
    };
  }

  if (
    params.hasOverdueInvoices &&
    (Number(params.overdueAmount || 0) > 0 || Number(params.oldestOverdueDays || 0) > 0)
  ) {
    if (params.supervisorOverride?.approved) {
      return {
        allowed: true,
        isOverridden: true,
        overrideReason: params.supervisorOverride.reason || 'اعتماد استثنائي من المشرف لتجاوز حظر الفواتير المتأخرة',
        reasonCode: 'SUPERVISOR_OVERRIDE',
        currentBalance,
        creditLimit,
        requestedCreditAmount,
        projectedBalance,
        exceededAmount,
      };
    }
    const overdueDays = params.oldestOverdueDays || 0;
    const overdueAmt = Number(params.overdueAmount || 0).toFixed(2);
    return {
      allowed: false,
      reasonCode: 'CUSTOMER_HAS_OVERDUE_INVOICES',
      errorMessageAr: `يوجد على العميل "${params.customerName}" فواتير متأخرة مستحقة السداد منذ (${overdueDays}) يوماً بإجمالي (${overdueAmt} ج.م). البيع الآجل مقفول — ارجع للشركة أو حصّل المتأخر الأول، أو بيع نقدي`,
      currentBalance,
      creditLimit,
      requestedCreditAmount,
      projectedBalance,
      exceededAmount,
    };
  }

  // INV-VAN-CASH-ONLY-CREDIT-GATE-REMOVED (user order 2026-12-03):
  // in wholesale, credit is the NORM — about 90% of customers are
  // credit customers and 10% or less pay cash — so a customer typed
  // 'cash' with no credit limit no longer needs a supervisor PIN to
  // buy on credit. The rep sells on credit alone; control is the
  // admin's post-close review, the explicit customer block, and the
  // limit-exceeded gate for customers who DO have a limit. The
  // customer_type / credit_limit fields stay on the record (terms
  // and reporting), but they no longer gate credit — the engine
  // receives customerType and simply does not refuse on it. A
  // Prompt 6: existing limit-0 customers were backfilled
  // credit_unlimited=true, so wholesale credit keeps flowing;
  // a new limit-0 customer without the flag has no credit.
  if (exceededAmount > 0) {
    if (params.supervisorOverride?.approved) {
      return {
        allowed: true,
        isOverridden: true,
        overrideReason:
          params.supervisorOverride.reason || `اعتماد استثنائي لتجاوز سقف الائتمان بمقدار ${exceededAmount.toFixed(2)}`,
        reasonCode: 'SUPERVISOR_OVERRIDE',
        currentBalance,
        creditLimit,
        requestedCreditAmount,
        projectedBalance,
        exceededAmount,
      };
    }
    return {
      allowed: false,
      reasonCode: 'LIMIT_EXCEEDED',
      errorMessageAr: `العميل "${params.customerName}" عدى سقف الائتمان (${creditLimit.toFixed(2)}). الرصيد الحالي: ${currentBalance.toFixed(2)}، والمطلوب آجل: ${requestedCreditAmount.toFixed(2)}، الفائض عن السقف: ${exceededAmount.toFixed(2)}. البيع الآجل مقفول — ارجع للشركة أو حصّل منه الأول، أو بيع نقدي. رفع السقف من إعدادات الشركة.`,
      currentBalance,
      creditLimit,
      requestedCreditAmount,
      projectedBalance,
      exceededAmount,
    };
  }

  return {
    allowed: true,
    currentBalance,
    creditLimit,
    requestedCreditAmount,
    projectedBalance,
    exceededAmount: 0,
  };
}
