/*
 * Treasury-to-journal pairing guard.
 *
 * THE RULE: cash never moves alone. Every `recordTreasuryTransaction(s)`
 * call site is registered here with the journal posting that balances it,
 * which may sit in the caller of a helper. The guard checks that the site
 * and the posting call both still exist, and that a new treasury site, or
 * a new caller of a treasury helper, fails until it is registered.
 */
import { strict as assert } from 'node:assert';
import * as ts from 'typescript';
import { indexCalls, type CallSite } from '../helpers/call-site-scanner';

const WRITER_FILE = 'common/utils/treasury-transaction-writer.ts';
const WRITER_CALLS = ['recordTreasuryTransaction', 'recordTreasuryTransactions'];

/** Helpers that write treasury rows and leave the posting to their caller. */
const HELPERS = [
  'addTreasuryTransaction',
  'addTreasuryPaymentTransaction',
  'syncServiceTreasuryTransaction',
  'postServiceTreasuryReversal',
  'recordLoanDisbursement',
  'recordLoanRepayment',
  'recordPayrollPayment',
  'insertRepReimbursementCashRow',
  'insertRepShortageCashRow',
  'insertRepCashRemittanceRow',
  'settleExchangeReturn',
];

/** 'file#method:postingCall' */
type Posting = string;
type Balance =
  /** Posting(s) that must be present. */
  | Posting[]
  /** A helper: every caller is registered on its own row. */
  | 'callers'
  /** Two opposite rows on the same cash account (asserted below). */
  | 'net-zero'
  /** The method refuses every stored status before reaching the call. */
  | { unreachableBehind: string[] };

const SALES = 'sales/services';
const EDIT = `${SALES}/sales-edit-and-cancel`;
const PUR = 'purchases/services';
const VAN = 'delivery-reps/services';
const DELIVERY = 'delivery-reps/delivery-reps-settlements.service.ts';
const IMPORT = 'import-sales/services';
const HR = 'hr/services';

const post = (site: string, ...calls: string[]): Posting[] => calls.map((call) => `${site}:${call}`);
const here = (file: string, method: string, ...calls: string[]) => post(`${file}#${method}`, ...calls);

/** [site 'file#method', callee, number of calls, what balances it] */
const SITES: Array<[string, string, number, Balance]> = [];
function site(file: string, method: string, callee: string, count: number, balance: Balance): void {
  SITES.push([`${file}#${method}`, callee, count, balance]);
}
/** Treasury call whose posting is in the same method. */
function paired(file: string, method: string, callee: string, count: number, ...calls: string[]): void {
  site(file, method, callee, count, here(file, method, ...calls));
}

const RECORD = 'recordTreasuryTransaction';
const ADD = 'addTreasuryTransaction';

// ── helpers: the posting is the caller's ────────────────────────────
site(`${PUR}/purchases-finance.service.ts`, ADD, RECORD, 1, 'callers');
site(`${SALES}/sales-finance.service.ts`, ADD, RECORD, 1, 'callers');
site(`${SALES}/sales-finance.service.ts`, 'addTreasuryPaymentTransaction', RECORD, 1, 'callers');
site('returns/returns-write-helpers.service.ts', ADD, RECORD, 1, 'callers');
site('returns/returns-create.service.ts', 'settleExchangeReturn', ADD, 1, 'callers');
for (const method of ['recordLoanDisbursement', 'recordLoanRepayment', 'recordPayrollPayment']) {
  site('hr/hr-treasury.adapter.ts', method, RECORD, 1, 'callers');
}
site('services/services.service.ts', 'postServiceTreasuryReversal', RECORD, 1, 'callers');
site('services/services.service.ts', 'syncServiceTreasuryTransaction', RECORD, 1, 'callers');
site('services/services.service.ts', 'syncServiceTreasuryTransaction', 'postServiceTreasuryReversal', 1, 'callers');
for (const method of ['insertRepReimbursementCashRow', 'insertRepShortageCashRow']) {
  site(`${VAN}/van-rep-financial-ledger/rep-shortage-custody.slice.ts`, method, RECORD, 1, 'callers');
}
site(`${VAN}/van-trip-lifecycle/settlement-helpers.service.ts`, 'insertRepCashRemittanceRow', RECORD, 2, 'callers');

// ── sales ───────────────────────────────────────────────────────────
paired(`${SALES}/create-sale/finalize-sale.ts`, 'finalizeSale', ADD, 1, 'postSale');
paired(
  `${SALES}/create-sale/finalize-sale.ts`,
  'finalizeSale',
  RECORD,
  1,
  'postSale',
  'postPrepaidCourierDrawerPayout',
);
// The exchange remainder is credited inside the new sale's journal.
site(
  `${SALES}/create-sale/compute-totals-and-gates.ts`,
  'computeTotalsAndGates',
  'settleExchangeReturn',
  1,
  here('accounting/services/sales-returns-posting/post-sale.ts', 'postSale', 'postSalesReturn'),
);
paired(`${EDIT}/adjust-sale-payments.service.ts`, 'adjustSalePayments', ADD, 2, 'postSaleEdit');
paired(`${EDIT}/cancel-sale.service.ts`, 'cancelSale', ADD, 2, 'reverseSaleJournal');
paired(`${EDIT}/update-sale.service.ts`, 'updateSale', ADD, 2, 'postSaleEdit');
for (const method of ['createPlan', 'payInstallment']) {
  paired(
    `${SALES}/customer-installments.service.ts`,
    method,
    'addTreasuryPaymentTransaction',
    1,
    'postCustomerPayment',
  );
}

// ── purchases and returns ───────────────────────────────────────────
paired(`${PUR}/purchases-write-cancel.service.ts`, 'cancelPurchaseInTransaction', ADD, 1, 'reversePurchaseJournal');
paired(`${PUR}/purchases-write-create.service.ts`, 'createPurchaseInTransaction', ADD, 1, 'postPurchase');
paired(`${PUR}/purchases-write-customer-payments.service.ts`, 'createCustomerPayment', ADD, 1, 'postCustomerPayment');
paired(`${PUR}/purchases-write-receive-goods.service.ts`, 'receivePurchaseGoods', ADD, 1, 'postPurchase');
paired(`${PUR}/purchases-write-supplier-payments.service.ts`, 'createSupplierPayment', ADD, 1, 'postSupplierPayment');
paired(
  `${PUR}/supplier-payment-schedules.service.ts`,
  'payInstallment',
  ADD,
  1,
  'postSupplierPaymentScheduleSettlement',
);
// The edit flow refuses cancelled, posted and draft purchases, the only
// statuses a purchase is stored with, before it writes anything.
site(`${PUR}/purchases-write-update.service.ts`, 'updatePurchase', ADD, 2, {
  unreachableBehind: ['PURCHASE_CANCELLED', 'POSTED_PURCHASE_EDIT_FORBIDDEN', 'PURCHASE_DRAFT_EDIT_UNSUPPORTED'],
});
paired('returns/returns-sale-return.service.ts', 'createSaleReturn', ADD, 1, 'postSalesReturn');
paired('returns/returns-purchase-return.service.ts', 'createPurchaseReturn', ADD, 1, 'postPurchaseReturn');

// ── treasury, cash drawer, services ─────────────────────────────────
paired('treasury/treasury.service.ts', 'createExpense', RECORD, 1, 'postExpense');
paired('treasury/treasury.service.ts', 'cancelExpense', RECORD, 1, 'postExpenseReversal');
paired('treasury/treasury.service.ts', 'createTransfer', 'recordTreasuryTransactions', 1, 'postDomainJournal');
paired('treasury/treasury-owner-drawings.service.ts', 'createOwnerDrawing', RECORD, 1, 'postDomainJournal');
paired('treasury/treasury-reconciliation.service.ts', 'createReconciliation', RECORD, 1, 'postDomainJournal');
paired('cash-drawer/cash-drawer-write.service.ts', 'recordCashMovement', RECORD, 1, 'postCashDrawerMovement');
paired(
  'cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts',
  'executeCashDrawerMovementReversal',
  RECORD,
  1,
  'postCashDrawerMovementReversal',
);
site('cash-drawer/helpers/cash-drawer-transfer.helper.ts', 'executeDrawerToDrawerTransfer', RECORD, 2, 'net-zero');
paired('services/services.service.ts', 'createService', 'syncServiceTreasuryTransaction', 1, 'postService');
paired(
  'services/services.service.ts',
  'updateService',
  'syncServiceTreasuryTransaction',
  1,
  'reverseService',
  'postService',
);
paired('services/services.service.ts', 'deleteService', 'postServiceTreasuryReversal', 1, 'reverseService');
paired('tradein/tradein.service.ts', 'createTransaction', RECORD, 1, 'postTradeInCashPurchase');

// ── delivery and van ────────────────────────────────────────────────
// A rep-prepaid order was posted to cash at sale creation (postSale);
// its treasury row arrives with the settlement, which books variances only.
const PREPAID_CREATION = here(`${SALES}/create-sale/finalize-sale.ts`, 'finalizeSale', 'postSale');
for (const method of ['settleOrder', 'settleAllOrders']) {
  site(DELIVERY, method, RECORD, 1, [
    ...here(DELIVERY, method, 'postDeliveryRepSettlement', 'postDeliveryRepPrepaidVariance'),
    ...PREPAID_CREATION,
  ]);
}
paired(DELIVERY, 'settlePartialOrder', RECORD, 1, 'postDeliveryRepSettlement');
// An electronic field collection: the bank row matches the bank debit of its own journal.
site(
  'accounting/services/van-and-delivery-posting/post-van-field-collection.slice.ts',
  'ensureBankTreasuryRow',
  RECORD,
  1,
  here(
    'accounting/services/van-and-delivery-posting/post-van-field-collection.slice.ts',
    'postVanFieldCollection',
    'insertPostedJournal',
  ),
);
// Governed shortage transfer settlement: when debiting a cash/bank account, the treasury row matches its journal.
site(
  'accounting/services/van-and-delivery-posting/post-rep-shortage-transfer-correction.slice.ts',
  'ensureTreasuryRow',
  RECORD,
  1,
  here(
    'accounting/services/van-and-delivery-posting/post-rep-shortage-transfer-correction.slice.ts',
    'postRepShortageTransferSettlement',
    'postDomainJournal',
  ),
);
paired(`${VAN}/van-targets.service.ts`, 'settleRepCommission', RECORD, 1, 'postExpense');
paired(`${VAN}/van-payment-reversal.service.ts`, 'reclassifyFieldCollectionChannel', RECORD, 1, 'postDomainJournal');
site(
  `${VAN}/van-trip-lifecycle/settle-trip.service.ts`,
  'settleTrip',
  'insertRepCashRemittanceRow',
  1,
  here(`${VAN}/van-trip-lifecycle/settle-trip.service.ts`, 'settleTrip', 'postVanTripSettlement'),
);
const REP_ITEM = `${VAN}/van-rep-financial-ledger/settle-rep-financial-item.slice.ts`;
paired(REP_ITEM, 'settleRepFinancialItem', 'insertRepShortageCashRow', 1, 'postRepShortageCashCollection');
paired(REP_ITEM, 'settleRepFinancialItem', 'insertRepReimbursementCashRow', 1, 'postRepExpenseReimbursementPayout');

// ── HR, contracting ─────────────────────────────────────────────────
for (const method of ['createLoan', 'disburseLoan']) {
  paired(`${HR}/hr-loans.service.ts`, method, 'recordLoanDisbursement', 1, 'postEmployeeLoanDisbursement');
}
paired(`${HR}/hr-loans.service.ts`, 'repayLoan', 'recordLoanRepayment', 1, 'postEmployeeLoanManualRepayment');
for (const callee of [RECORD, 'recordPayrollPayment']) {
  paired(`${HR}/hr-payroll-posting.service.ts`, 'payPayrollRun', callee, 1, 'postPayrollPayment');
  paired(`${HR}/hr-payroll-posting.service.ts`, 'payPayrollRunItem', callee, 1, 'postPayrollItemPayment');
}
paired(
  `${HR}/hr-advances.service.ts`,
  'createQuickCashAdvance',
  RECORD,
  1,
  'postPayrollItemPayment',
  'postEmployeeLoanDisbursement',
);
paired(
  'contracting/services/contracting-posting.service.ts',
  'createSubcontractorPayment',
  RECORD,
  1,
  'postDomainJournal',
);

// ── import trade ────────────────────────────────────────────────────
const IMPORT_SITES: Array<[string, string, string]> = [
  ['import-container-deposits.service.ts', 'recordContainerDeposit', RECORD],
  ['import-container-deposits.service.ts', 'recordContainerReturnAndRefund', RECORD],
  ['import-container-preorders.service.ts', 'createContainerPreorder', RECORD],
  ['import-container-preorders.service.ts', 'refundContainerPreorder', RECORD],
  ['import-foreign-transfers.service.ts', 'recordForeignTransfer', RECORD],
  ['import-projects-partners.service.ts', 'postPartnerCapitalMovement', RECORD],
  ['import-projects-partners.service.ts', 'recordPartnerPayout', RECORD],
  ['import-treasury.service.ts', 'disburseBrokerAdvance', RECORD],
  ['import-treasury.service.ts', 'recordFxAcquisition', 'recordTreasuryTransactions'],
];
for (const [file, method, callee] of IMPORT_SITES) {
  paired(`${IMPORT}/${file}`, method, callee, 1, 'postDomainJournal');
}

// ── maintenance and pharmacy (journal helpers) ──────────────────────
paired('maintenance/maintenance/create-ticket.slice.ts', 'createTicket', RECORD, 1, 'postMaintenanceJournal');
paired(
  'maintenance/maintenance/update-ticket-status.slice.ts',
  'updateTicketStatus',
  RECORD,
  2,
  'postMaintenanceJournal',
);
paired('pharmacy/pharmacy/clinical.slice.ts', 'createClinicalService', RECORD, 1, 'postPharmacyCashReceipt');
paired('pharmacy/pharmacy/prescriptions.slice.ts', 'upsertPrescription', RECORD, 1, 'postPharmacyCashReceipt');

/** Journal helpers named above must themselves still post. */
const JOURNAL_HELPERS: Posting[] = [
  'maintenance/maintenance-accounting.ts#postMaintenanceJournal:postDomainJournal',
  'pharmacy/pharmacy-accounting.ts#postPharmacyCashReceipt:postDomainJournal',
];

const PREFIX = /^backend\/src\/(?:modules\/)?/;

function literalsIn(node: ts.Node, out: Array<{ text: string; pos: number }> = []) {
  if (ts.isStringLiteral(node)) out.push({ text: node.text, pos: node.getStart() });
  node.forEachChild((child) => {
    literalsIn(child, out);
  });
  return out;
}

function main(): void {
  const calls = indexCalls().map((call) => ({ ...call, file: call.file.replace(PREFIX, '') }));
  const present = new Set(calls.map((call) => `${call.file}#${call.method}:${call.callee}`));
  const watched = new Set([...WRITER_CALLS, ...HELPERS]);

  // Actual treasury sites. A method forwarding to a same-named one is a delegate.
  const actual = new Map<string, CallSite[]>();
  for (const call of calls) {
    if (!watched.has(call.callee) || call.file === WRITER_FILE || call.method === call.callee) continue;
    const key = `${call.file}#${call.method} -> ${call.callee}`;
    actual.set(key, [...(actual.get(key) ?? []), call]);
  }

  const registered = new Map(
    SITES.map(([where, callee, count, balance]) => [`${where} -> ${callee}`, { count, balance }]),
  );
  assert.equal(registered.size, SITES.length, 'a treasury site is registered twice');
  assert.deepEqual(
    [...actual].map(([key, list]) => `${key} x${list.length}`).sort(),
    [...registered].map(([key, row]) => `${key} x${row.count}`).sort(),
    'treasury call sites differ from the registry: register each new site with the journal posting that balances it',
  );

  for (const [key, { balance }] of registered) {
    const method = key.slice(key.indexOf('#') + 1, key.indexOf(' -> '));
    if (balance === 'callers') {
      assert.ok(HELPERS.includes(method), `${key}: only a registered helper may leave the posting to its callers`);
    } else if (balance === 'net-zero') {
      const amounts = actual.get(key)!.map((call) => {
        const row = call.node.arguments[1];
        assert.ok(row && ts.isObjectLiteralExpression(row), `${key}: expected a literal treasury row`);
        const text = new Map<string, string>();
        for (const property of row.properties) {
          if (ts.isPropertyAssignment(property)) text.set(property.name.getText(), property.initializer.getText());
          else if (property.name) text.set(property.name.getText(), property.name.getText());
        }
        assert.ok(!text.has('chartAccountId'), `${key}: both legs must stay on the same default cash account`);
        return text.get('amount');
      });
      assert.deepEqual(
        amounts.sort(),
        ['-Math.abs(amount)', 'Math.abs(amount)'],
        `${key}: the two legs must net to zero`,
      );
    } else if (Array.isArray(balance)) {
      for (const posting of balance) {
        assert.ok(present.has(posting), `${key}: balancing posting ${posting} no longer exists`);
      }
    } else {
      const first = actual.get(key)![0].node;
      let owner: ts.Node = first;
      while (!ts.isMethodDeclaration(owner)) owner = owner.parent;
      const before = literalsIn(owner).filter((literal) => literal.pos < first.getStart());
      for (const code of balance.unreachableBehind) {
        assert.ok(
          before.some((literal) => literal.text === code),
          `${key}: the ${code} refusal is gone, so this treasury write is reachable and needs a journal posting`,
        );
      }
    }
  }

  for (const posting of JOURNAL_HELPERS) {
    assert.ok(present.has(posting), `journal helper no longer posts: ${posting}`);
  }

  console.log(`treasury-to-journal pairing guard passed (sites=${registered.size})`);
}

main();
