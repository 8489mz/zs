import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeTransferReference,
  resolveWaiverReversalCreditAccount,
  validateTransferCorrectionInputs,
} from './van-shortage-correction.engine';
import {
  buildShortageCashEquation,
  buildShortageGovernanceFlags,
} from './van-shortage-case.engine';

describe('Van Shortage Traceability & Governed Transfer Correction Engines', () => {
  it('normalizes Arabic-Indic digits, spaces, dashes, and casing so duplicate transfer references collide', () => {
    const a = normalizeTransferReference('IPN - 261226 / 984321');
    const b = normalizeTransferReference('ipn261226٩٨٤٣٢١');
    assert.equal(a, 'ipn261226984321');
    assert.equal(a, b);
  });

  it('validates Peter Magdy 10,465 full and partial transfer corrections and blocks overpayment or missing ref/evidence', () => {
    // 1. Valid full 10,465 transfer correction with evidence
    const full = validateTransferCorrectionInputs({
      itemAmount: 10465,
      alreadyResolvedTransferAmount: 0,
      requestedAmount: 10465,
      transferReference: 'IPN-261226-10465',
      transferChannel: 'instapay',
      evidenceUrl: 'data:image/png;base64,abc',
      evidenceRequiredThreshold: 500,
      reason: 'ثبت وصول تحويل إنستاباي من العميل بنفس المبلغ',
      digits: 2,
    });
    assert.equal(full.valid, true);
    assert.equal(full.remainingAfter, 0);
    assert.equal(full.fullyResolved, true);

    // 2. Valid partial transfer (6,000 of 10,465)
    const partial = validateTransferCorrectionInputs({
      itemAmount: 10465,
      alreadyResolvedTransferAmount: 0,
      requestedAmount: 6000,
      transferReference: 'IPN-PART-1',
      transferChannel: 'wallet',
      evidenceUrl: 'https://example.com/proof.jpg',
      evidenceRequiredThreshold: 500,
      reason: 'تحويل جزئي مثبت والباقي سداد نقدي',
      digits: 2,
    });
    assert.equal(partial.valid, true);
    assert.equal(partial.remainingAfter, 4465);
    assert.equal(partial.fullyResolved, false);

    // 3. Rejects exceeding remaining balance by even 0.01
    const over = validateTransferCorrectionInputs({
      itemAmount: 10465,
      alreadyResolvedTransferAmount: 6000,
      requestedAmount: 4465.05,
      transferReference: 'IPN-PART-2',
      transferChannel: 'instapay',
      evidenceUrl: 'https://example.com/proof2.jpg',
      evidenceRequiredThreshold: 500,
      reason: 'تحويل متبقي',
      digits: 2,
    });
    assert.equal(over.valid, false);
    assert.equal(over.errorCode, 'TRANSFER_CORRECTION_EXCEEDS_SHORTAGE');

    // 4. Rejects missing evidence above threshold (500 EGP)
    const noProof = validateTransferCorrectionInputs({
      itemAmount: 10465,
      alreadyResolvedTransferAmount: 0,
      requestedAmount: 10465,
      transferReference: 'IPN-NOPROOF',
      transferChannel: 'instapay',
      evidenceUrl: null,
      evidenceRequiredThreshold: 500,
      reason: 'تحويل بدون مرفق',
      digits: 2,
    });
    assert.equal(noProof.valid, false);
    assert.equal(noProof.errorCode, 'TRANSFER_EVIDENCE_REQUIRED');

    // 5. Rejects empty transfer reference
    const noRef = validateTransferCorrectionInputs({
      itemAmount: 300,
      alreadyResolvedTransferAmount: 0,
      requestedAmount: 300,
      transferReference: '  ',
      transferChannel: 'owner_personal',
      evidenceUrl: null,
      evidenceRequiredThreshold: 500,
      reason: 'تحويل على حساب المالك',
      digits: 2,
    });
    assert.equal(noRef.valid, false);
    assert.equal(noRef.errorCode, 'TRANSFER_REFERENCE_REQUIRED');
  });

  it('selects proper waiver-reversal credit account for open vs closed fiscal year', () => {
    const openFy = resolveWaiverReversalCreditAccount({
      isPriorFiscalYearClosed: false,
      originalDebitAccountCode: '7200',
      isAdmin: true,
    });
    assert.equal(openFy.creditAccountCode, '7200');
    assert.equal(openFy.isPriorFiscalYearRecovery, false);

    const closedFyDefault = resolveWaiverReversalCreditAccount({
      isPriorFiscalYearClosed: true,
      originalDebitAccountCode: '7200',
      isAdmin: true,
    });
    assert.equal(closedFyDefault.creditAccountCode, '7100');
    assert.equal(closedFyDefault.isPriorFiscalYearRecovery, true);

    const closedFyAdminRetained = resolveWaiverReversalCreditAccount({
      isPriorFiscalYearClosed: true,
      originalDebitAccountCode: '7200',
      requestedPriorYearCode: '3200',
      isAdmin: true,
    });
    assert.equal(closedFyAdminRetained.creditAccountCode, '3200');

    const closedFyNonAdminCannotPick3200 = resolveWaiverReversalCreditAccount({
      isPriorFiscalYearClosed: true,
      originalDebitAccountCode: '7200',
      requestedPriorYearCode: '3200',
      isAdmin: false,
    });
    assert.equal(closedFyNonAdminCannotPick3200.creditAccountCode, '7100');
  });

  it('computes separated cash vs non-cash equation and factual governance flags for Peter Magdy trip #21', () => {
    const eq = buildShortageCashEquation(
      {
        cashSales: 10670,
        cashCollections: 42410,
        cashReturns: 0,
        tripExpenses: 0,
        tripCashCollectedCounter: 53080,
        countedCash: 42615,
        transferSales: 0,
        transferCollections: 0,
        pendingTransferReviewTotal: 0,
        confirmedTransferReviewTotal: 0,
        creditSales: 0,
        totalReturns: 1450,
      },
      2,
    );
    assert.equal(eq.cashLeg.expectedCashFromDocs, 53080);
    assert.equal(eq.cashLeg.expectedCashFromTripCounter, 53080);
    assert.equal(eq.cashLeg.countedCash, 42615);
    assert.equal(eq.cashLeg.shortageAmount, 10465);
    assert.equal(eq.cashLeg.overageAmount, 0);
    assert.equal(eq.nonCashLeg.totalReturns, 1450);

    const flags = buildShortageGovernanceFlags({
      status: 'waived',
      amount: 10465,
      tripSettledById: 82,
      itemSettledById: 82,
      itemNotes: 'تسوية — اعتماد منفرد',
      waiverEvidenceUrl: null,
      hasAnyTransferResolution: false,
      pendingTransferReviewTotal: 0,
      hasTripSettlementJournal: true,
      hasWaiverJournal: true,
      isWaiverReversed: false,
    });
    const codes = flags.map((f) => f.code);
    assert.ok(codes.includes('SOLO_SETTLER_AND_WAIVER'));
    assert.ok(codes.includes('NO_EVIDENCE_ATTACHED'));
    assert.ok(codes.includes('SHORT_WAIVER_REASON'));
  });
});
