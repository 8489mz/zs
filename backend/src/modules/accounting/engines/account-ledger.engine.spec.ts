import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAccountLedgerRows,
  resolveJournalSourceLink,
  signedAccountDelta,
} from './account-ledger.engine';
import { buildTrialBalance } from './trial-balance.engine';

describe('Account Ledger & Trial Balance Breakdown Engine (Production Code)', () => {
  it('computes chronological running balance for debit-normal account 7200 on Peter Magdy 10,465 waiver + reversal', () => {
    const rows = buildAccountLedgerRows(
      [
        {
          lineId: 101,
          journalEntryId: 301,
          entryNo: 'JE-00000301',
          entryDate: '2026-12-27T10:31:00.000Z',
          postedAt: '2026-12-27T10:31:00.000Z',
          description: 'إعفاء إداري لعجز كاش محمل على المندوب - بند تسوية #16 - المندوب بيتر مجدي',
          lineDescription: 'إعفاء عجز كاش محمل على المندوب',
          sourceType: 'rep_shortage_waiver',
          sourceId: 16,
          debit: 10465,
          credit: 0,
          repName: 'بيتر مجدي',
          costCenterName: null,
          createdByName: 'عماد فخري',
          postedByName: 'عماد فخري',
          reversedByEntryId: 402,
          reversalOfEntryId: null,
        },
        {
          lineId: 202,
          journalEntryId: 402,
          entryNo: 'JE-00000402',
          entryDate: '2026-12-29T12:00:00.000Z',
          postedAt: '2026-12-29T12:00:00.000Z',
          description: 'عكس إعفاء عجز مندوب - بند تسوية #16',
          lineDescription: 'إلغاء خسارة إعفاء عجز مندوب',
          sourceType: 'rep_shortage_waiver_reversal',
          sourceId: 1,
          resolutionSettlementItemId: 16,
          debit: 0,
          credit: 10465,
          repName: 'بيتر مجدي',
          costCenterName: null,
          createdByName: 'عماد فخري',
          postedByName: 'عماد فخري',
          reversedByEntryId: null,
          reversalOfEntryId: 301,
        },
      ],
      0,
      'debit',
      2,
    );

    assert.equal(rows.length, 2);
    assert.equal(rows[0].runningBalance, 10465);
    assert.equal(rows[0].isReversed, true);
    assert.equal(rows[0].sourceLink.route, '/delivery-reps/shortages/16');

    assert.equal(rows[1].runningBalance, 0);
    assert.equal(rows[1].isReversal, true);
    assert.equal(rows[1].sourceLink.route, '/delivery-reps/shortages/16');
  });

  it('orients credit-normal account movements properly and preserves opening balance', () => {
    assert.equal(signedAccountDelta('credit', 0, 500, 2), 500);
    assert.equal(signedAccountDelta('credit', 200, 0, 2), -200);
    const rows = buildAccountLedgerRows(
      [
        {
          lineId: 1,
          journalEntryId: 10,
          entryNo: 'JE-00000010',
          entryDate: '2026-12-01',
          postedAt: null,
          description: 'Sale revenue',
          lineDescription: 'Sale revenue',
          sourceType: 'sale',
          sourceId: 55,
          debit: 0,
          credit: 1500,
          repName: null,
          costCenterName: null,
          createdByName: 'admin',
          postedByName: 'admin',
          reversedByEntryId: null,
          reversalOfEntryId: null,
        },
      ],
      1000,
      'credit',
      2,
    );
    assert.equal(rows[0].runningBalance, 2500);
    assert.equal(rows[0].sourceLink.route, '/sales/invoices?saleId=55');
  });

  it('resolves manual and historical unlinked entries honestly without inventing links', () => {
    const manual = resolveJournalSourceLink('manual', null);
    assert.equal(manual.route, null);
    assert.equal(manual.isHistoricalUnlinked, false);

    const legacy = resolveJournalSourceLink('legacy_import', null);
    assert.equal(legacy.route, null);
    assert.equal(legacy.isHistoricalUnlinked, true);

    const trip = resolveJournalSourceLink('van_trip_settlement', 21);
    assert.equal(trip.route, '/inventory/van-sales?tab=trips&tripId=21');
  });

  it('attaches sourceBreakdown to 7200 in Trial Balance while keeping debit/credit strictly balanced', () => {
    const tb = buildTrialBalance(
      '2026-12-29',
      [
        { id: 1, code: '1110', nameAr: 'الخزينة', nameEn: 'Cash', accountType: 'asset' },
        { id: 2, code: '1130', nameAr: 'العملاء', nameEn: 'AR', accountType: 'asset' },
        { id: 3, code: '1160', nameAr: 'عهد الموظفين', nameEn: 'Custody', accountType: 'asset' },
        { id: 4, code: '7200', nameAr: 'خسائر أو فروق تسوية', nameEn: 'Adjustment Losses', accountType: 'expense' },
      ],
      [
        { accountId: 1, totalDebit: 42615, totalCredit: 0 },
        { accountId: 2, totalDebit: 0, totalCredit: 53080 },
        { accountId: 3, totalDebit: 10465, totalCredit: 10465 },
        { accountId: 4, totalDebit: 10465, totalCredit: 0 },
      ],
      2,
      undefined,
      [{ accountId: 4, items: [{ sourceType: 'rep_shortage_waiver', net: 10465, count: 1 }] }],
    );

    assert.equal(tb.isBalanced, true);
    assert.equal(tb.totalDebit, 53080);
    assert.equal(tb.totalCredit, 53080);
    const row7200 = tb.rows.find((r) => r.code === '7200');
    assert.ok(row7200);
    assert.equal(row7200.debit, 10465);
    assert.deepEqual(row7200.sourceBreakdown, [{ sourceType: 'rep_shortage_waiver', net: 10465, count: 1 }]);
  });
});
