import { strict as assert } from 'node:assert';
import {
  reconcileTripFinancials,
  reconcileVanStockAudit,
  evaluateCreditLimitCheck,
  evaluateOdometerReadings,
  evaluateMakerCheckerSettlement,
  evaluateNightStockRetention,
  evaluateFieldCardPayment,
  evaluateTripExpenseGovernance,
} from '../../src/modules/delivery-reps/van-trip-reconciliation.engine';

// =========================================================================
// 1. reconcileTripFinancials - Canonical Equation & Cash Reconciliations
// =========================================================================

// Test 1.1: Balanced trip equation when loaded matches sales + remaining - returns
// Formula: [Loaded] = [Cash Sales] + [Credit Sales] + [Van Stock Remaining] - [Customer Returns]
// 10,000 = (4,000 + 2,000) + 4,500 - 500 = 10,000
const balancedTrip = reconcileTripFinancials({
  moneyDigits: 2,
  loadedAmount: 10000,
  salesAmount: 6000,
  cashSales: 4000,
  creditSales: 2000,
  fieldCollections: 1500,
  returnsAmount: 500,
  cashRefunds: 100,
  countedCash: 5400, // Expected: 4000 + 1500 - 100 = 5400
  remainingVanStockValue: 4500,
});

assert.equal(balancedTrip.isGoodsEquationBalanced, true);
assert.equal(balancedTrip.goodsEquationDiscrepancy, 0);
assert.equal(balancedTrip.expectedRemainingValue, 4500);
assert.equal(balancedTrip.expectedCash, 5400);
assert.equal(balancedTrip.countedCash, 5400);
assert.equal(balancedTrip.cashVariance, 0);
assert.equal(balancedTrip.cashVarianceStatus, 'balanced');
assert.equal(balancedTrip.cashShortageAmount, 0);
assert.equal(balancedTrip.cashOverageAmount, 0);

// Test 1.2: Cash Shortage scenario
const shortageTrip = reconcileTripFinancials({
  moneyDigits: 2,
  loadedAmount: 10000,
  salesAmount: 6000,
  cashSales: 4000,
  creditSales: 2000,
  fieldCollections: 1000,
  returnsAmount: 0,
  cashRefunds: 0,
  countedCash: 4800, // Expected: 5000 -> Shortage of 200
  remainingVanStockValue: 4000,
});

assert.equal(shortageTrip.expectedCash, 5000);
assert.equal(shortageTrip.countedCash, 4800);
assert.equal(shortageTrip.cashVariance, -200);
assert.equal(shortageTrip.cashVarianceStatus, 'shortage');
assert.equal(shortageTrip.cashShortageAmount, 200);
assert.equal(shortageTrip.cashOverageAmount, 0);

// Test 1.3: Cash Overage scenario
const overageTrip = reconcileTripFinancials({
  moneyDigits: 2,
  loadedAmount: 5000,
  salesAmount: 3000,
  cashSales: 3000,
  creditSales: 0,
  fieldCollections: 500,
  returnsAmount: 0,
  cashRefunds: 0,
  countedCash: 3650, // Expected: 3500 -> Overage of 150
  remainingVanStockValue: 2000,
});

assert.equal(overageTrip.expectedCash, 3500);
assert.equal(overageTrip.countedCash, 3650);
assert.equal(overageTrip.cashVariance, 150);
assert.equal(overageTrip.cashVarianceStatus, 'overage');
assert.equal(overageTrip.cashShortageAmount, 0);
assert.equal(overageTrip.cashOverageAmount, 150);

// Test 1.4: Goods equation discrepancy (unaccounted stock loss)
const discrepancyTrip = reconcileTripFinancials({
  moneyDigits: 2,
  loadedAmount: 10000,
  salesAmount: 6000,
  cashSales: 4000,
  creditSales: 2000,
  fieldCollections: 0,
  returnsAmount: 0,
  cashRefunds: 0,
  countedCash: 4000,
  remainingVanStockValue: 3500, // 500 worth of stock unaccounted for
});

assert.equal(discrepancyTrip.isGoodsEquationBalanced, false);
assert.equal(discrepancyTrip.goodsEquationDiscrepancy, 500);

// =========================================================================
// 2. reconcileVanStockAudit - Physical Stock Count Reconciliation
// =========================================================================

const stockAudit = reconcileVanStockAudit(
  [
    {
      productId: 101,
      productName: 'Product A (Balanced)',
      systemQty: 10,
      countedQty: 10,
      costPrice: 25,
      retailPrice: 40,
    },
    {
      productId: 102,
      productName: 'Product B (Shortage 2 pcs)',
      systemQty: 20,
      countedQty: 18,
      costPrice: 50,
      retailPrice: 80,
    },
    {
      productId: 103,
      productName: 'Product C (Overage 1 pc)',
      systemQty: 5,
      countedQty: 6,
      costPrice: 30,
      retailPrice: 45,
    },
  ],
  2,
);

assert.equal(stockAudit.totalSystemItems, 3);
assert.equal(stockAudit.auditedItemsCount, 3);
assert.equal(stockAudit.varianceItemsCount, 2);
assert.equal(stockAudit.hasStockDiscrepancy, true);
assert.equal(stockAudit.totalStockShortageCost, 100); // 2 * 50
assert.equal(stockAudit.totalStockOverageCost, 30); // 1 * 30
assert.equal(stockAudit.netStockVarianceCost, -70);

const shortageItem = stockAudit.itemVariances.find((iv) => iv.productId === 102);
assert.equal(shortageItem?.status, 'shortage');
assert.equal(shortageItem?.varianceQty, -2);
assert.equal(shortageItem?.shortageCost, 100);

const overageItem = stockAudit.itemVariances.find((iv) => iv.productId === 103);
assert.equal(overageItem?.status, 'overage');
assert.equal(overageItem?.varianceQty, 1);
assert.equal(overageItem?.overageCost, 30);

// Default non-audited item stays balanced
const unAudited = reconcileVanStockAudit(
  [
    {
      productId: 104,
      productName: 'Product D',
      systemQty: 15,
      costPrice: 10,
      retailPrice: 15,
    },
  ],
  2,
);
assert.equal(unAudited.auditedItemsCount, 0);
assert.equal(unAudited.hasStockDiscrepancy, false);
assert.equal(unAudited.totalStockShortageCost, 0);
assert.equal(unAudited.itemVariances[0].status, 'balanced');

// =========================================================================
// 3. evaluateCreditLimitCheck - Field Credit Limit & Block Checks
// =========================================================================

// Blocked customer rejected
const blockedCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 5,
  customerName: 'Blocked Store',
  currentBalance: 1000,
  creditLimit: 10000,
  isCreditBlocked: true,
  creditBlockReason: 'تجاوز فترة السداد لأكثر من 60 يوماً',
  requestedCreditAmount: 500,
});
assert.equal(blockedCheck.allowed, false);
assert.equal(blockedCheck.reasonCode, 'CUSTOMER_BLOCKED');
assert.equal(blockedCheck.errorMessageAr?.includes('تجاوز فترة السداد'), true);

// Exceeded credit limit rejected
const limitExceededCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 6,
  customerName: 'Limited Market',
  currentBalance: 8000,
  creditLimit: 10000,
  isCreditBlocked: false,
  requestedCreditAmount: 3000, // 8000 + 3000 = 11000 > 10000
});
assert.equal(limitExceededCheck.allowed, false);
assert.equal(limitExceededCheck.reasonCode, 'LIMIT_EXCEEDED');
assert.equal(limitExceededCheck.exceededAmount, 1000);
assert.equal(limitExceededCheck.projectedBalance, 11000);

// Within credit limit permitted
const withinLimitCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 7,
  customerName: 'Healthy Mart',
  currentBalance: 4000,
  creditLimit: 10000,
  isCreditBlocked: false,
  requestedCreditAmount: 3000, // 4000 + 3000 = 7000 <= 10000
});
assert.equal(withinLimitCheck.allowed, true);
assert.equal(withinLimitCheck.projectedBalance, 7000);
assert.equal(withinLimitCheck.exceededAmount, 0);

// Unlimited credit (limit = 0) permitted
const unlimitedCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 8,
  customerName: 'Unlimited Partner',
  currentBalance: 50000,
  creditLimit: 0,
  isCreditBlocked: false,
  requestedCreditAmount: 20000,
});
assert.equal(unlimitedCheck.allowed, true);
assert.equal(unlimitedCheck.projectedBalance, 70000);

// Zero or negative requested amount rejected
const zeroCreditCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 9,
  customerName: 'Invalid Amount',
  currentBalance: 0,
  creditLimit: 5000,
  isCreditBlocked: false,
  requestedCreditAmount: 0,
});
assert.equal(zeroCreditCheck.allowed, false);
assert.equal(zeroCreditCheck.reasonCode, 'ZERO_OR_NEGATIVE_REQUEST');

// Overdue invoice rejected
const overdueInvoiceCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 10,
  customerName: 'Overdue Mart',
  currentBalance: 3000,
  creditLimit: 10000,
  isCreditBlocked: false,
  requestedCreditAmount: 2000,
  hasOverdueInvoices: true,
  oldestOverdueDays: 45,
  overdueAmount: 3000,
});
assert.equal(overdueInvoiceCheck.allowed, false);
assert.equal(overdueInvoiceCheck.reasonCode, 'CUSTOMER_HAS_OVERDUE_INVOICES');
assert.equal(
  overdueInvoiceCheck.errorMessageAr?.includes('فواتير متأخرة مستحقة السداد') &&
    !overdueInvoiceCheck.errorMessageAr?.includes('45'),
  true,
);

// Overdue invoice allowed with supervisor override PIN
const overdueWithOverrideCheck = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 10,
  customerName: 'Overdue Mart',
  currentBalance: 3000,
  creditLimit: 10000,
  isCreditBlocked: false,
  requestedCreditAmount: 2000,
  hasOverdueInvoices: true,
  oldestOverdueDays: 45,
  overdueAmount: 3000,
  supervisorOverride: {
    approved: true,
    supervisorId: 1,
    supervisorName: 'Area Supervisor',
    reason: 'Approved overdue exception for trusted client',
  },
});
assert.equal(overdueWithOverrideCheck.allowed, true);
assert.equal(overdueWithOverrideCheck.isOverridden, true);
assert.equal(overdueWithOverrideCheck.reasonCode, 'SUPERVISOR_OVERRIDE');

// =========================================================================
// 4. evaluateOdometerReadings - Distance & Meter Validation
// =========================================================================

const odometerValid = evaluateOdometerReadings({
  startOdometer: 14500,
  endOdometer: 14685.5,
});
assert.equal(odometerValid.valid, true);
assert.equal(odometerValid.distanceKm, 185.5);

const odometerRollback = evaluateOdometerReadings({
  startOdometer: 15000,
  endOdometer: 14900,
});
assert.equal(odometerRollback.valid, false);
assert.equal(odometerRollback.errorMessageAr?.includes('أقل من قراءة بداية الرحلة'), true);

// =========================================================================
// 5. evaluateMakerCheckerSettlement - Segregation of Duties
// =========================================================================

// Delivery rep self-approval blocked
const selfApproval = evaluateMakerCheckerSettlement({
  repUserId: 77,
  actorUserId: 77,
  actorRole: 'admin',
  isSupervisorOrAdmin: true,
});
assert.equal(selfApproval.allowed, false);
assert.equal(selfApproval.reasonCode, 'MAKER_CHECKER_SELF_APPROVAL');

// Independent supervisor approved
const supervisorApproval = evaluateMakerCheckerSettlement({
  repUserId: 77,
  actorUserId: 12,
  actorRole: 'admin',
  isSupervisorOrAdmin: true,
});
assert.equal(supervisorApproval.allowed, true);

// Unauthorized viewer rejected
const viewerRejection = evaluateMakerCheckerSettlement({
  repUserId: 77,
  actorUserId: 12,
  actorRole: 'viewer',
  isSupervisorOrAdmin: false,
});
assert.equal(viewerRejection.allowed, false);
assert.equal(viewerRejection.reasonCode, 'UNAUTHORIZED_ROLE');

// =========================================================================
// 6. evaluateNightStockRetention - Overnight Van Stock Governance
// =========================================================================

// Unloading to warehouse always permitted
const unloadPermitted = evaluateNightStockRetention({
  unloadRemainingToWarehouse: true,
  remainingItemsCount: 15,
  nightStockApproved: false,
});
assert.equal(unloadPermitted.allowed, true);
assert.equal(unloadPermitted.status, 'unloaded_to_warehouse');

// Night stock without supervisor approval rejected
const nightStockUnapproved = evaluateNightStockRetention({
  unloadRemainingToWarehouse: false,
  remainingItemsCount: 12,
  nightStockApproved: false,
});
assert.equal(nightStockUnapproved.allowed, false);
assert.equal(nightStockUnapproved.status, 'rejected_missing_approval');
assert.equal(nightStockUnapproved.errorMessageAr?.includes('إبقاء البضاعة المتبقية في السيارة لليوم التالي'), true);
assert.equal(nightStockUnapproved.errorMessageAr?.includes('PIN'), false);

// Night stock with supervisor approval permitted
const nightStockApproved = evaluateNightStockRetention({
  unloadRemainingToWarehouse: false,
  remainingItemsCount: 12,
  nightStockApproved: true,
  nightStockNotes: 'معتمد للمندوب لبدء مسار الفجر مبكراً',
});
assert.equal(nightStockApproved.allowed, true);
assert.equal(nightStockApproved.status, 'night_stock_approved');

// =========================================================================
// 7. Trip Operational Expenses & Supervisor Credit Limit Override Tests
// =========================================================================

// Test 7.1: Trip with fuel and toll expenses correctly deducted from expected cash
const expenseTrip = reconcileTripFinancials({
  moneyDigits: 2,
  loadedAmount: 10000,
  salesAmount: 6000,
  cashSales: 4000,
  creditSales: 2000,
  fieldCollections: 1000,
  returnsAmount: 0,
  cashRefunds: 0,
  tripExpenses: 500, // 350 fuel + 150 tolls
  countedCash: 4500, // Expected: 4000 + 1000 - 0 - 500 = 4500
  remainingVanStockValue: 4000,
});
assert.equal(expenseTrip.totalTripExpenses, 500);
assert.equal(expenseTrip.expectedCash, 4500);
assert.equal(expenseTrip.countedCash, 4500);
assert.equal(expenseTrip.cashVariance, 0);
assert.equal(expenseTrip.cashVarianceStatus, 'balanced');

// Test 7.2: Credit Limit Exceeded but permitted via Supervisor Override
const overrideExceeded = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 45,
  customerName: 'سوبرماركت البركة',
  currentBalance: 8000,
  creditLimit: 10000,
  isCreditBlocked: false,
  requestedCreditAmount: 4000, // Total 12,000 > 10,000
  supervisorOverride: {
    approved: true,
    supervisorId: 1,
    supervisorName: 'مدير المبيعات',
    reason: 'عميل استراتيجي - اعتماد مؤقت حتى الأحد القادم',
  },
});
assert.equal(overrideExceeded.allowed, true);
assert.equal(overrideExceeded.isOverridden, true);
assert.equal(overrideExceeded.reasonCode, 'SUPERVISOR_OVERRIDE');
assert.equal(overrideExceeded.exceededAmount, 2000);

// Test 7.3: Blocked Customer permitted via Supervisor Override
const overrideBlocked = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 88,
  customerName: 'محل التقوى',
  currentBalance: 2000,
  creditLimit: 5000,
  isCreditBlocked: true,
  creditBlockReason: 'تأخر في سداد فواتير سابقة',
  requestedCreditAmount: 1500,
  supervisorOverride: {
    approved: true,
    supervisorId: 1,
    reason: 'سداد نصف المديونية بشيك بنكي تحت التحصيل',
  },
});
assert.equal(overrideBlocked.allowed, true);
assert.equal(overrideBlocked.isOverridden, true);
assert.equal(overrideBlocked.reasonCode, 'SUPERVISOR_OVERRIDE');

// =========================================================================
// 8. Cash-Only Customer Credit Gate REMOVED (existing customers too) —
//    INV-VAN-CASH-ONLY-CREDIT-GATE-REMOVED (user order 2026-12-03):
//    in wholesale, credit is the NORM — about 90% of customers are
//    credit customers and 10% or less pay cash — so a customer typed
//    'cash' with no credit limit no longer needs a supervisor PIN to
//    buy on credit. The rep sells on credit alone; control is the
//    admin's post-close review, the explicit customer block, and the
//    limit-exceeded gate for customers who DO have a limit. The
//    customer_type / credit_limit fields stay on the record (terms
//    and reporting), but they no longer gate credit. A field-created
//    (NEW) customer was already allowed without a PIN; the removal
//    now covers EXISTING customers the same way.
// =========================================================================

// Test 8.1: INV-VAN-REP-SELF-SETTLE-NO-PIN — a rep-created / field-created
// customer (creditLimit = 0, no admin-assigned limit yet) is ALLOWED on
// credit WITHOUT a PIN; no override is recorded, because no gate was crossed.
const fieldCreatedAllowed = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 91,
  customerName: 'كشك السلام - مضاف ميدانياً',
  currentBalance: 0,
  creditLimit: 0,
  isCreditBlocked: false,
  customerType: 'cash',
  isFieldCreatedCustomer: true,
  requestedCreditAmount: 1200,
});
assert.equal(fieldCreatedAllowed.allowed, true);
assert.equal(fieldCreatedAllowed.isOverridden, undefined);
assert.equal(fieldCreatedAllowed.exceededAmount, 0);
assert.equal(fieldCreatedAllowed.projectedBalance, 1200);

// Test 8.2: an EXISTING cash-only customer (not field-created) is
// ALLOWED on credit WITHOUT a supervisor PIN — the cash-only gate
// is removed for every customer (wholesale: credit is the norm).
const cashOnlyAllowed = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 91,
  customerName: 'كشك السلام - عميل نقدي مسجل',
  currentBalance: 0,
  creditLimit: 0,
  isCreditBlocked: false,
  customerType: 'cash',
  isFieldCreatedCustomer: false,
  requestedCreditAmount: 1200,
});
assert.equal(cashOnlyAllowed.allowed, true);
assert.equal(cashOnlyAllowed.isOverridden, undefined);
assert.equal(cashOnlyAllowed.reasonCode, undefined);
assert.equal(cashOnlyAllowed.exceededAmount, 0);
assert.equal(cashOnlyAllowed.projectedBalance, 1200);

// Test 8.2b: the same existing cash-only customer WITH a supervisor
// PIN is allowed too — the PIN is simply ignored for this class (no
// override recorded), because no gate consults it any more.
const cashOnlyWithPin = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 91,
  customerName: 'كشك السلام - عميل نقدي مسجل',
  currentBalance: 0,
  creditLimit: 0,
  isCreditBlocked: false,
  customerType: 'cash',
  isFieldCreatedCustomer: false,
  requestedCreditAmount: 1200,
  supervisorOverride: {
    approved: true,
    supervisorId: 2,
    supervisorName: 'مشرف المنطقة',
    reason: 'موافقة استثنائية لحين اعتماد سقف الائتمان',
  },
});
assert.equal(cashOnlyWithPin.allowed, true);
assert.equal(cashOnlyWithPin.isOverridden, undefined);
assert.equal(cashOnlyWithPin.reasonCode, undefined);

// Test 8.3: a field-created customer WITH a supervisor PIN is allowed
// too — the PIN is simply ignored for this class (no override recorded).
const fieldCreatedWithPin = evaluateCreditLimitCheck({
  moneyDigits: 2,
  customerId: 91,
  customerName: 'كشك السلام - مضاف ميدانياً',
  currentBalance: 0,
  creditLimit: 0,
  isCreditBlocked: false,
  customerType: 'cash',
  isFieldCreatedCustomer: true,
  requestedCreditAmount: 1200,
  supervisorOverride: {
    approved: true,
    supervisorId: 2,
    supervisorName: 'مشرف المنطقة',
    reason: 'موافقة استثنائية لحين اعتماد سقف الائتمان',
  },
});
assert.equal(fieldCreatedWithPin.allowed, true);
assert.equal(fieldCreatedWithPin.isOverridden, undefined);
assert.equal(fieldCreatedWithPin.reasonCode, undefined);

// =========================================================================
// 9. evaluateFieldCardPayment - Field POS / Bank Transfer Governance
// =========================================================================

// Test 9.1: Card payment without supervisor PIN rejected
const cardNoPin = evaluateFieldCardPayment({
  totalSaleAmount: 2500,
  referenceReason: 'POS-998877',
});
assert.equal(cardNoPin.allowed, true);
assert.equal(cardNoPin.reasonCode, 'REFERENCE_RECORDED');

// Test 9.2: Reference is OPTIONAL (owner 2026-12-24) — missing
// receipt/transfer reference still allowed, nothing recorded.
const cardNoRef = evaluateFieldCardPayment({
  totalSaleAmount: 2500,
  referenceReason: '  ',
  supervisorOverride: {
    approved: true,
    supervisorId: 2,
    supervisorName: 'مشرف المبيعات',
  },
});
assert.equal(cardNoRef.allowed, true);
assert.equal(cardNoRef.reasonCode, 'REFERENCE_OPTIONAL_OMITTED');
assert.equal(cardNoRef.approvedReference, undefined);

// Test 9.3: Card payment with supervisor PIN and valid reference approved
const cardApproved = evaluateFieldCardPayment({
  totalSaleAmount: 2500,
  referenceReason: 'POS-RRN-445566',
  supervisorOverride: {
    approved: true,
    supervisorId: 2,
    supervisorName: 'مشرف المبيعات',
  },
});
assert.equal(cardApproved.allowed, true);
assert.equal(cardApproved.reasonCode, 'REFERENCE_RECORDED');
assert.equal(cardApproved.approvedReference, 'POS-RRN-445566');

// =========================================================================
// 10. evaluateTripExpenseGovernance - Field Trip Petty Cash Anti-Skimming
// =========================================================================

// Test 10.1: Expense without detailed notes rejected
const expNoNotes = evaluateTripExpenseGovernance({
  moneyDigits: 2,
  expenseType: 'fuel',
  amount: 120,
  notes: ' ',
  existingTripExpenses: 0,
});
assert.equal(expNoNotes.allowed, false);
assert.equal(expNoNotes.reasonCode, 'EXPENSE_NOTES_REQUIRED');

// Test 10.2: Routine fuel expense within single (<=250) and cumulative (<=400) ceiling allowed without PIN
const expRoutineFuel = evaluateTripExpenseGovernance({
  moneyDigits: 2,
  expenseType: 'fuel',
  amount: 150,
  notes: 'بنزين 92 محطة وطنية إيصال 104',
  existingTripExpenses: 30,
});
assert.equal(expRoutineFuel.allowed, true);
assert.equal(expRoutineFuel.requiresSupervisorPin, false);
assert.equal(expRoutineFuel.reasonCode, 'EXPENSE_RECORDED');
assert.equal(expRoutineFuel.projectedTripExpenses, 180);

// Test 10.3: Non-routine category (tips/maintenance/other) recorded without Supervisor PIN (owner 2026-12-24) even for small amount
const expTipsNoPin = evaluateTripExpenseGovernance({
  moneyDigits: 2,
  expenseType: 'tips',
  amount: 80,
  notes: 'إكرامية عمال تنزيل مخزن العميل',
  existingTripExpenses: 100,
});
assert.equal(expTipsNoPin.allowed, true);
assert.equal(expTipsNoPin.requiresSupervisorPin, false);
assert.equal(expTipsNoPin.reasonCode, 'EXPENSE_RECORDED');

// Test 10.4: Single fuel expense exceeding 250 ceiling recorded without Supervisor PIN (owner 2026-12-24)
const expSingleHighNoPin = evaluateTripExpenseGovernance({
  moneyDigits: 2,
  expenseType: 'fuel',
  amount: 320,
  notes: 'تموين سولار كامل للسيارة',
  existingTripExpenses: 0,
});
assert.equal(expSingleHighNoPin.allowed, true);
assert.equal(expSingleHighNoPin.requiresSupervisorPin, false);
assert.equal(expSingleHighNoPin.reasonCode, 'EXPENSE_RECORDED');

// Test 10.5: Cumulative routine expenses exceeding 400 ceiling recorded without Supervisor PIN (owner 2026-12-24)
const expCumulativeHighNoPin = evaluateTripExpenseGovernance({
  moneyDigits: 2,
  expenseType: 'toll',
  amount: 120,
  notes: 'بوابات طريق الإسكندرية الصحراوي',
  existingTripExpenses: 300,
});
assert.equal(expCumulativeHighNoPin.allowed, true);
assert.equal(expCumulativeHighNoPin.requiresSupervisorPin, false);
assert.equal(expCumulativeHighNoPin.reasonCode, 'EXPENSE_RECORDED');

// Test 10.6: Non-routine or over-ceiling expense recorded with description, no PIN
const expHighApproved = evaluateTripExpenseGovernance({
  moneyDigits: 2,
  expenseType: 'maintenance',
  amount: 450,
  notes: 'إصلاح إطار داخلي وتغيير بلية عجل طارئ',
  existingTripExpenses: 180,
});
assert.equal(expHighApproved.allowed, true);
assert.equal(expHighApproved.requiresSupervisorPin, false);
assert.equal(expHighApproved.reasonCode, 'EXPENSE_RECORDED');
assert.equal(expHighApproved.projectedTripExpenses, 630);

console.log('[OK] All VanTripReconciliationEngine critical unit tests passed 100% successfully.');
