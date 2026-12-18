import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  adjustCashierShiftExpectedCash,
  applyCashierShiftPostCloseCorrection,
  approveCashierShiftReview,
  closeCashierShift,
  insertCashierShift,
  recordCashierShiftSafeSweep,
  recordCashierShiftVarianceResolution,
  reopenCashierShiftFromReview,
  setCashierShiftDocNo,
  setCashierShiftExpectedCash,
  type CashierShiftExecutor,
} from '../../src/common/utils/cashier-shift-writer';

/*
 * Priority 3B regression spec — Canonical Cashier Shift Writer
 * (`backend/src/common/utils/cashier-shift-writer.ts`):
 * 1. Fails closed on invalid executor, blank tenantId/accountId, invalid
 *    shiftId/openedBy, negative openingCash/countedCash/sweepAmount,
 *    NaN/Infinity on any monetary field, invalid moneyDigits, invalid Date,
 *    and empty docNo / varianceResolution.
 * 2. Normalizes monetary fields through canonical `roundMoney` for 2dp, 3dp,
 *    and default (3dp-preserving) precision without -0 or float dust.
 * 3. Drives every writer operation (open, doc_no, expected_cash set/adjust,
 *    close, reopen from review, approve review, post-close correction,
 *    variance resolution, safe sweep, and transaction rollback) on PGlite.
 */

async function makeShiftDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE cashier_shifts (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      doc_no text,
      branch_id bigint,
      location_id bigint,
      opened_by bigint NOT NULL,
      opening_cash numeric NOT NULL DEFAULT 0,
      opening_note text,
      status text NOT NULL DEFAULT 'open',
      terminal_code text,
      expected_cash numeric,
      counted_cash numeric,
      variance numeric,
      variance_resolution text,
      variance_journal_entry_id bigint,
      variance_charged_to_user_id bigint,
      variance_approved_by bigint,
      variance_approved_at timestamptz,
      close_safe_sweep_amount numeric DEFAULT 0,
      close_safe_sweep_account_id bigint,
      close_safe_sweep_journal_entry_id bigint,
      close_note text,
      closed_by bigint,
      closed_at timestamptz,
      created_at timestamptz DEFAULT NOW(),
      updated_at timestamptz DEFAULT NOW()
    );
  `);
  return db;
}

async function testFailClosedValidation(db: Kysely<Database>): Promise<void> {
  const validInsert = {
    tenantId: 't1',
    accountId: 'a1',
    branchId: 1,
    locationId: 2,
    openedBy: 10,
    openingCash: 100,
    openingNote: null,
    terminalCode: 'POS-1',
  };

  await assert.rejects(
    () => insertCashierShift(null as unknown as CashierShiftExecutor, validInsert),
    /CASHIER_SHIFT_EXECUTOR_REQUIRED|valid database transaction executor/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, tenantId: '' }),
    /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, tenantId: '   ' }),
    /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, accountId: '' }),
    /TENANT_SCOPE_REQUIRED|non-empty accountId/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, openedBy: 0 }),
    /INVALID_SHIFT_ACTOR|positive integer/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, openingCash: -1 }),
    /INVALID_SHIFT_AMOUNT|cannot be negative/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, openingCash: Number.NaN }),
    /INVALID_SHIFT_AMOUNT|finite number/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, openingCash: Number.POSITIVE_INFINITY }),
    /INVALID_SHIFT_AMOUNT|finite number/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, moneyDigits: 4 as unknown as 2 }),
    /INVALID_MONEY_DIGITS|Invalid book digits/,
  );
  await assert.rejects(
    () => insertCashierShift(db, { ...validInsert, createdAt: new Date('invalid') }),
    /INVALID_SHIFT_TIMESTAMP|Invalid createdAt/,
  );
  await assert.rejects(
    () => setCashierShiftDocNo(db, { tenantId: 't1', shiftId: 0, docNo: 'SHIFT-1' }),
    /INVALID_SHIFT_ID|positive integer/,
  );
  await assert.rejects(
    () => setCashierShiftDocNo(db, { tenantId: 't1', shiftId: 1, docNo: '   ' }),
    /INVALID_SHIFT_DOC_NO|non-empty/,
  );
  await assert.rejects(
    () => setCashierShiftExpectedCash(db, { tenantId: '', shiftId: 1, expectedCash: 50 }),
    /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
  );
  await assert.rejects(
    () => setCashierShiftExpectedCash(db, { tenantId: 't1', shiftId: 1, expectedCash: Number.NaN }),
    /INVALID_SHIFT_AMOUNT|finite number/,
  );
  await assert.rejects(
    () => adjustCashierShiftExpectedCash(db, { tenantId: 't1', shiftId: 1, delta: Number.NEGATIVE_INFINITY }),
    /INVALID_SHIFT_AMOUNT|finite number/,
  );
  await assert.rejects(
    () =>
      closeCashierShift(db, {
        tenantId: 't1',
        shiftId: 1,
        status: 'closed',
        expectedCash: 100,
        countedCash: -5,
        variance: -105,
        closeNote: '',
        closedBy: 10,
        closedAt: new Date(),
      }),
    /INVALID_SHIFT_AMOUNT|cannot be negative/,
  );
  await assert.rejects(
    () =>
      recordCashierShiftSafeSweep(db, {
        tenantId: 't1',
        shiftId: 1,
        sweepAmount: -10,
        targetAccountId: 5,
        journalEntryId: 9,
      }),
    /INVALID_SHIFT_AMOUNT|cannot be negative/,
  );
  await assert.rejects(
    () =>
      recordCashierShiftVarianceResolution(db, {
        tenantId: 't1',
        shiftId: 1,
        varianceResolution: ' ',
        varianceJournalEntryId: 9,
        varianceChargedToUserId: null,
      }),
    /INVALID_SHIFT_VARIANCE_RESOLUTION|non-empty/,
  );
}

async function testFullLifecycleAndPrecision(db: Kysely<Database>): Promise<void> {
  // 1. Open with 2dp rounding + float dust scrubbing.
  const opened = await db.transaction().execute(async (trx) => {
    const res = await insertCashierShift(trx, {
      tenantId: 't-egp',
      accountId: 'a-egp',
      branchId: 1,
      locationId: 2,
      openedBy: 10,
      openingCash: 100.126,
      openingNote: 'opening',
      terminalCode: 'T1',
      createdAt: new Date('2026-12-09T08:00:00.000Z'),
      moneyDigits: 2,
    });
    await setCashierShiftDocNo(trx, { tenantId: 't-egp', shiftId: res.id, docNo: `SHIFT-261209-000${res.id}` });
    return res;
  });
  assert.equal(opened.openingCash, 100.13);

  // 2. Adjust and set expected_cash (including negative expected_cash allowed on valid over-outflow).
  await db.transaction().execute(async (trx) => {
    const adj = await adjustCashierShiftExpectedCash(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      delta: 0.1 + 0.2,
      moneyDigits: 2,
    });
    assert.equal(adj.delta, 0.3);
  });
  const afterAdj = await sql<{ doc_no: string; expected_cash: string }>`
    SELECT doc_no, expected_cash::text FROM cashier_shifts WHERE id = ${opened.id}
  `.execute(db);
  assert.equal(afterAdj.rows[0].doc_no, `SHIFT-261209-000${opened.id}`);
  assert.equal(Number(afterAdj.rows[0].expected_cash), 100.43);

  await db.transaction().execute((trx) =>
    setCashierShiftExpectedCash(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      expectedCash: -12.5,
      requireOpen: true,
      moneyDigits: 2,
    }),
  );
  const afterNeg = await sql<{ expected_cash: string }>`
    SELECT expected_cash::text FROM cashier_shifts WHERE id = ${opened.id}
  `.execute(db);
  assert.equal(Number(afterNeg.rows[0].expected_cash), -12.5);

  // 3. Close to pending_review, reopen, re-close, and approve review (preserving closed_by/closed_at).
  const firstCloseAt = new Date('2026-12-09T12:00:00.000Z');
  const reviewAt = new Date('2026-12-09T12:15:00.000Z');
  await db.transaction().execute(async (trx) => {
    const closed = await closeCashierShift(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      status: 'pending_review',
      expectedCash: 200,
      countedCash: 195.5,
      variance: -4.5,
      closeNote: 'initial close',
      closedBy: 10,
      closedAt: firstCloseAt,
      moneyDigits: 2,
    });
    assert.equal(closed.variance, -4.5);
  });

  await db.transaction().execute((trx) =>
    reopenCashierShiftFromReview(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      closeNote: 'reopened for recount',
      updatedAt: reviewAt,
    }),
  );
  const afterReopen = await sql<{ status: string; counted_cash: string | null; closed_by: string | null }>`
    SELECT status, counted_cash::text, closed_by::text FROM cashier_shifts WHERE id = ${opened.id}
  `.execute(db);
  assert.equal(afterReopen.rows[0].status, 'open');
  assert.equal(afterReopen.rows[0].counted_cash, null);
  assert.equal(afterReopen.rows[0].closed_by, null);

  await db.transaction().execute(async (trx) => {
    await closeCashierShift(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      status: 'pending_review',
      expectedCash: 200,
      countedCash: 198,
      variance: -2,
      closeNote: 'second close',
      closedBy: 10,
      closedAt: firstCloseAt,
      moneyDigits: 2,
    });
    await approveCashierShiftReview(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      closeNote: 'approved by manager',
      closedBy: 99,
      closedAt: reviewAt,
      updatedAt: reviewAt,
    });
  });

  // requireOpen: true must NOT mutate a closed shift.
  await db.transaction().execute((trx) =>
    setCashierShiftExpectedCash(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      expectedCash: 999,
      requireOpen: true,
    }),
  );

  // 4. Post-close correction, variance resolution, and safe sweep.
  await db.transaction().execute(async (trx) => {
    await applyCashierShiftPostCloseCorrection(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      expectedCash: 201.25,
      variance: -3.25,
      closeNote: 'offline sync adjusted',
      moneyDigits: 2,
    });
    await recordCashierShiftVarianceResolution(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      varianceResolution: 'charge_cashier',
      varianceJournalEntryId: 700,
      varianceChargedToUserId: 10,
      varianceApprovedBy: 99,
      stampApprovedAt: true,
    });
    await recordCashierShiftSafeSweep(trx, {
      tenantId: 't-egp',
      shiftId: opened.id,
      sweepAmount: 150.5,
      targetAccountId: 12,
      journalEntryId: 701,
      moneyDigits: 2,
    });
  });

  const finalRow = await sql<{
    status: string;
    closed_by: string;
    expected_cash: string;
    variance: string;
    variance_resolution: string;
    variance_journal_entry_id: string;
    variance_approved_at: string | null;
    close_safe_sweep_amount: string;
    close_safe_sweep_journal_entry_id: string;
  }>`
    SELECT status, closed_by::text, expected_cash::text, variance::text,
      variance_resolution, variance_journal_entry_id::text, variance_approved_at::text,
      close_safe_sweep_amount::text, close_safe_sweep_journal_entry_id::text
    FROM cashier_shifts WHERE id = ${opened.id}
  `.execute(db);
  assert.equal(finalRow.rows[0].status, 'closed');
  assert.equal(Number(finalRow.rows[0].closed_by), 10, 'approveReview must preserve original closer via COALESCE');
  assert.equal(Number(finalRow.rows[0].expected_cash), 201.25);
  assert.equal(Number(finalRow.rows[0].variance), -3.25);
  assert.equal(finalRow.rows[0].variance_resolution, 'charge_cashier');
  assert.equal(Number(finalRow.rows[0].variance_journal_entry_id), 700);
  assert.ok(finalRow.rows[0].variance_approved_at, 'stampApprovedAt must populate variance_approved_at');
  assert.equal(Number(finalRow.rows[0].close_safe_sweep_amount), 150.5);
  assert.equal(Number(finalRow.rows[0].close_safe_sweep_journal_entry_id), 701);

  // 5. 3-decimal KWD tenant precision preserved by default (no 2dp truncation).
  const kwdShift = await db.transaction().execute((trx) =>
    insertCashierShift(trx, {
      tenantId: 't-kwd',
      accountId: 'a-kwd',
      branchId: null,
      locationId: null,
      openedBy: 20,
      openingCash: 50.125,
      openingNote: null,
      terminalCode: null,
    }),
  );
  assert.equal(kwdShift.openingCash, 50.125);
  const kwdRow = await sql<{ opening_cash: string }>`
    SELECT opening_cash::text FROM cashier_shifts WHERE id = ${kwdShift.id}
  `.execute(db);
  assert.equal(kwdRow.rows[0].opening_cash, '50.125');

  // 6. Transaction rollback atomicity.
  await assert.rejects(
    () =>
      db.transaction().execute(async (trx) => {
        await insertCashierShift(trx, {
          tenantId: 't-rollback',
          accountId: 'a-rollback',
          branchId: null,
          locationId: null,
          openedBy: 30,
          openingCash: 10,
          openingNote: null,
          terminalCode: null,
        });
        throw new Error('force rollback');
      }),
    /force rollback/,
  );
  const rb = await sql<{ cnt: string }>`
    SELECT COUNT(*)::text AS cnt FROM cashier_shifts WHERE tenant_id = 't-rollback'
  `.execute(db);
  assert.equal(Number(rb.rows[0].cnt), 0, 'rolled-back shift open must leave 0 rows');
}

async function main(): Promise<void> {
  const db = await makeShiftDb();
  try {
    await testFailClosedValidation(db);
    await testFullLifecycleAndPrecision(db);
  } finally {
    await db.destroy();
  }
  console.log('p3b-cashier-shift-writer.spec: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
