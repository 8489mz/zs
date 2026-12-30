import assert from 'node:assert/strict';
import {
  assertCashDrawerAmount,
  assertCashDrawerCountedCash,
  assertCashDrawerNote,
  assertShiftExpectedCashNonNegative,
  buildCashDrawerShiftDocNo,
  computeCashDrawerVariance,
  evaluateShiftOpeningHandover,
  filterCashDrawerRows,
  mapCashDrawerShiftRow,
  normalizeCashDrawerMovementType,
  normalizeShiftOpenPayload,
  paginateCashDrawerRows,
  resolveShiftCloseSafeSweep,
  summarizeCashDrawerRows,
  toSignedCashDrawerAmount,
} from '../../src/modules/cash-drawer/helpers/cash-drawer.helper';

(function cashDrawerHelperSpec() {
  const rows = [
    mapCashDrawerShiftRow({
      id: 12,
      doc_no: 'SHIFT-12',
      status: 'open',
      variance: '0',
      opening_cash: '100',
      branch_name: 'الفرع الرئيسي',
      location_name: 'الخزنة 1',
      opened_by_name: 'ali',
      opening_note: 'بداية يوم',
      created_at: '2026-04-09T09:00:00.000Z',
    }),
    mapCashDrawerShiftRow({
      id: 11,
      doc_no: 'SHIFT-11',
      status: 'closed',
      variance: '-5.25',
      opening_cash: '50',
      branch_name: 'فرع 2',
      location_name: 'الخزنة 2',
      opened_by_name: 'mona',
      close_note: 'فرق بسيط',
      created_at: '2026-04-08T09:00:00.000Z',
    }),
  ];
  const openOnly = filterCashDrawerRows(rows, { filter: 'open' });
  assert.equal(openOnly.length, 1);
  const searched = filterCashDrawerRows(rows, { search: 'فرق' });
  assert.equal(searched.length, 1);
  const paged = paginateCashDrawerRows(rows, { page: 2, pageSize: 1 });
  assert.equal(paged.rows.length, 1);
  assert.equal(paged.pagination.totalPages, 2);
  const summary = summarizeCashDrawerRows(rows);
  assert.equal(summary.openShiftCount, 1);
  assert.equal(summary.totalVariance, -5.25);
  // Universal Document Numbering standard: PREFIX-YYMMDD-NNNN (date injected so the assertion stays deterministic).
  assert.equal(buildCashDrawerShiftDocNo(77, new Date('2026-09-20T00:00:00.000Z')), 'SHIFT-260920-0077');
  assert.match(buildCashDrawerShiftDocNo(77), /^SHIFT-\d{6}-\d{4}$/);
  const normalized = normalizeShiftOpenPayload({
    openingCash: '25' as unknown as number,
    note: ' start ',
    branchId: '3',
    locationId: '4',
    password: '  secret123  ',
  });
  assert.equal(normalized.openingCash, 25);
  assert.equal(normalized.note, 'start');
  assert.equal(normalized.branchId, 3);
  assert.equal(normalized.locationId, 4);
  assert.equal(normalized.password, 'secret123');
  assert.equal(normalizeCashDrawerMovementType('cash_out'), 'cash_out');
  assert.equal(normalizeCashDrawerMovementType('safe_drop'), 'safe_drop');
  assert.equal(normalizeCashDrawerMovementType('safe_replenishment'), 'safe_replenishment');
  // Explicit type is mandatory: an omitted/empty type must never
  // silently become the revenue-posting cash_in.
  assert.throws(
    () => normalizeCashDrawerMovementType(''),
    (error: any) => error?.code === 'DRAWER_MOVEMENT_TYPE_REQUIRED',
  );
  assert.throws(
    () => normalizeCashDrawerMovementType(undefined),
    (error: any) => error?.code === 'DRAWER_MOVEMENT_TYPE_REQUIRED',
  );
  assert.throws(
    () => normalizeCashDrawerMovementType('other'),
    (error: any) => error?.code === 'DRAWER_MOVEMENT_TYPE_UNKNOWN',
  );
  assert.equal(toSignedCashDrawerAmount('cash_out', 10.5), -10.5);
  assert.equal(toSignedCashDrawerAmount('cash_in', 10.5), 10.5);
  assert.equal(toSignedCashDrawerAmount('safe_drop', 10.5), -10.5);
  assert.equal(toSignedCashDrawerAmount('safe_replenishment', 10.5), 10.5);
  assert.equal(computeCashDrawerVariance(88.5, 100, 2), -11.5);
  assert.throws(
    () => assertCashDrawerAmount(0),
    (error: any) => error?.code === 'AMOUNT_INVALID',
  );
  assert.throws(
    () => assertCashDrawerCountedCash(-1),
    (error: any) => error?.code === 'COUNTED_CASH_INVALID',
  );
  assert.throws(
    () => assertCashDrawerNote(''),
    (error: any) => error?.code === 'NOTE_REQUIRED',
  );
  assert.doesNotThrow(() => assertCashDrawerNote('قصير'));
  assert.doesNotThrow(() => assertCashDrawerNote('سبب حركة واضح'));

  // INV-SHIFT-CLOSE-NO-NEGATIVE-EXPECTED
  assert.doesNotThrow(() => assertShiftExpectedCashNonNegative({ expectedCash: 0, digits: 2 }));
  assert.doesNotThrow(() => assertShiftExpectedCashNonNegative({ expectedCash: 3220, digits: 2 }));
  assert.throws(
    () => assertShiftExpectedCashNonNegative({ expectedCash: -4780, digits: 2, blindBalance: false }),
    (error: any) =>
      error?.code === 'SHIFT_CLOSE_NEGATIVE_EXPECTED_CASH' && String(error?.message || '').includes('-4780.00'),
  );
  assert.throws(
    () => assertShiftExpectedCashNonNegative({ expectedCash: -4780, digits: 2, blindBalance: true }),
    (error: any) =>
      error?.code === 'SHIFT_CLOSE_NEGATIVE_EXPECTED_CASH' && !String(error?.message || '').includes('4780'),
  );

  // INV-SHIFT-CLOSE-SAFE-SWEEP
  assert.deepEqual(resolveShiftCloseSafeSweep({ safeSweepAmount: undefined, countedCash: 3220, digits: 2 }), {
    sweepAmount: 0,
    retainedDrawerCash: 3220,
  });
  assert.deepEqual(resolveShiftCloseSafeSweep({ safeSweepAmount: 3220, countedCash: 3220, digits: 2 }), {
    sweepAmount: 3220,
    retainedDrawerCash: 0,
  });
  assert.deepEqual(resolveShiftCloseSafeSweep({ safeSweepAmount: 2720, countedCash: 3220, digits: 2 }), {
    sweepAmount: 2720,
    retainedDrawerCash: 500,
  });
  assert.throws(
    () => resolveShiftCloseSafeSweep({ safeSweepAmount: -10, countedCash: 3220, digits: 2 }),
    (error: any) => error?.code === 'SHIFT_SWEEP_AMOUNT_INVALID',
  );
  assert.throws(
    () => resolveShiftCloseSafeSweep({ safeSweepAmount: 3500, countedCash: 3220, digits: 2 }),
    (error: any) => error?.code === 'SHIFT_SWEEP_EXCEEDS_COUNTED',
  );

  // Inter-shift handover must subtract close_safe_sweep_amount so sweeping all counted cash to Safe (1111)
  // and opening the next shift with 0 raises zero false discrepancy.
  const fullSweepHandover = evaluateShiftOpeningHandover({
    openingCash: 0,
    branchId: 1,
    terminalCode: 'POS-1',
    recentClosedShifts: [
      {
        id: 40,
        doc_no: 'SHIFT-261201-0040',
        branch_id: 1,
        terminal_code: 'POS-1',
        counted_cash: 3220,
        close_safe_sweep_amount: 3220,
      },
    ],
    digits: 2,
  });
  assert.equal(fullSweepHandover.hasDiscrepancy, false);
  assert.equal(fullSweepHandover.previousRetainedCash, 0);
  assert.equal(fullSweepHandover.delta, 0);

  const partialSweepDiscrepancy = evaluateShiftOpeningHandover({
    openingCash: 300,
    branchId: 1,
    terminalCode: 'POS-1',
    recentClosedShifts: [
      {
        id: 41,
        doc_no: 'SHIFT-261201-0041',
        branch_id: 1,
        terminal_code: 'POS-1',
        counted_cash: 3220,
        close_safe_sweep_amount: 2720,
      },
    ],
    digits: 2,
  });
  assert.equal(partialSweepDiscrepancy.hasDiscrepancy, true);
  assert.equal(partialSweepDiscrepancy.previousRetainedCash, 500);
  assert.equal(partialSweepDiscrepancy.delta, -200);
  assert.ok(partialSweepDiscrepancy.stampText?.includes('2720'));

  console.log('cash drawer helper spec passed');
})();
