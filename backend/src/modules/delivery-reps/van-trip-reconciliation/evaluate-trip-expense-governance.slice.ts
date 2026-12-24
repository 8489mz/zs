import { roundMoney as roundBookMoney } from '../../accounting/engines/money-minor-units.engine';
import type { TripExpenseGovernanceParams, TripExpenseGovernanceResult } from './van-trip-reconciliation.types';

/**
 * Evaluates field trip operational expense governance.
 * Enforces mandatory justification notes. Owner decision
 * 2026-12-24: no supervisor PIN for any expense category or amount —
 * the expense is recorded against custody with its description and
 * receipt photo and reviewed in reports after the trip.
 */
export function evaluateTripExpenseGovernance(params: TripExpenseGovernanceParams): TripExpenseGovernanceResult {
  const amount = roundBookMoney(Number(params.amount) || 0, params.moneyDigits);
  const existing = roundBookMoney(Number(params.existingTripExpenses) || 0, params.moneyDigits);
  const projectedTripExpenses = roundBookMoney(existing + amount, params.moneyDigits);
  const trimmedNotes = String(params.notes || '').trim();

  if (amount <= 0) {
    return {
      allowed: false,
      requiresSupervisorPin: false,
      reasonCode: 'INVALID_AMOUNT',
      errorMessageAr: 'مبلغ المصروف يجب أن يكون أكبر من الصفر',
      projectedTripExpenses,
    };
  }

  if (!trimmedNotes) {
    return {
      allowed: false,
      requiresSupervisorPin: false,
      reasonCode: 'EXPENSE_NOTES_REQUIRED',
      errorMessageAr: 'يجب تدوين البيان التفصيلي أو رقم الفاتورة/الإيصال لكل مصروف ميداني لضبط الرقابة المالية',
      projectedTripExpenses,
    };
  }

  return {
    allowed: true,
    requiresSupervisorPin: false,
    reasonCode: 'EXPENSE_RECORDED',
    projectedTripExpenses,
  };
}
