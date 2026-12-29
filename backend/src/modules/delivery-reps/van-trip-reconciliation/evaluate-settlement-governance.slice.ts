import type {
  MakerCheckerParams,
  MakerCheckerResult,
  NightStockEvaluationParams,
  NightStockEvaluationResult,
  FieldCardPaymentEvaluationParams,
  FieldCardPaymentEvaluationResult,
} from './van-trip-reconciliation.types';

/**
 * Evaluates Maker-Checker segregation of duties.
 * The delivery representative who executed the trip CANNOT be the supervisor approving the settlement.
 */
export function evaluateMakerCheckerSettlement(params: MakerCheckerParams): MakerCheckerResult {
  if (params.repUserId && params.repUserId === params.actorUserId) {
    return {
      allowed: false,
      reasonCode: 'MAKER_CHECKER_SELF_APPROVAL',
      errorMessageAr:
        'لا يجوز لمندوب المبيعات اعتماد وإبراء تصفية رحلته بنفسه طبقاً لمبدأ فصل المهام الرقابي (Maker-Checker)',
    };
  }

  if (!params.isSupervisorOrAdmin) {
    return {
      allowed: false,
      reasonCode: 'UNAUTHORIZED_ROLE',
      errorMessageAr: 'اعتماد وتصفية رحلة التوزيع يتطلب صلاحية مشرف أو أمين خزينة معتمد',
    };
  }

  return {
    allowed: true,
  };
}

/**
 * Evaluates whether overnight van inventory retention (Night Stock) is permitted.
 */
export function evaluateNightStockRetention(params: NightStockEvaluationParams): NightStockEvaluationResult {
  if (params.unloadRemainingToWarehouse) {
    return {
      allowed: true,
      status: 'unloaded_to_warehouse',
    };
  }

  // Stock is requested to remain in van overnight
  if (params.remainingItemsCount > 0) {
    if (!params.nightStockApproved) {
      return {
        allowed: false,
        status: 'rejected_missing_approval',
        errorMessageAr:
          'لإبقاء البضاعة المتبقية في السيارة لليوم التالي، يرجى تفعيل خيار «إبقاء البضاعة المتبقية في السيارة لليوم التالي» أو إعادتها إلى المستودع.',
      };
    }

    return {
      allowed: true,
      status: 'night_stock_approved',
    };
  }

  return {
    allowed: true,
    status: 'unloaded_to_warehouse',
  };
}

/**
 * Evaluates field card/bank transfer payment governance.
 * Owner decision 2026-12-24: the transfer reference is OPTIONAL —
 * a card/bank/InstaPay/e-wallet sale or collection proceeds with or
 * without it («خليه اختياري ما يتوقفش البيع»); no supervisor PIN
 * either. A typed reference is recorded as audit evidence.
 */
export function evaluateFieldCardPayment(params: FieldCardPaymentEvaluationParams): FieldCardPaymentEvaluationResult {
  const reference = String(params.referenceReason || params.supervisorOverride?.reason || '').trim();

  return {
    allowed: true,
    reasonCode: reference ? 'REFERENCE_RECORDED' : 'REFERENCE_OPTIONAL_OMITTED',
    approvedReference: reference || undefined,
  };
}
