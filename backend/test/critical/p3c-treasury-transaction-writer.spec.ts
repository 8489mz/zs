import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  recordTreasuryTransaction,
  recordTreasuryTransactions,
  type TreasuryPaymentChannel,
  type TreasuryTransactionExecutor,
} from '../../src/common/utils/treasury-transaction-writer';

/*
 * Priority 3C Batch 1 regression spec — Canonical Treasury Transaction Writer
 * (`backend/src/common/utils/treasury-transaction-writer.ts`):
 * 1. Fails closed on invalid executor, blank tenantId/accountId, blank txnType,
 *    NaN/Infinity/0/-0/sub-precision-zero amounts, invalid moneyDigits,
 *    invalid paymentChannel, blank requestKey/referenceType, invalid
 *    referenceId/returnDocumentId/createdAt, and empty or partially-invalid
 *    batches (atomic validation before any write).
 * 2. Normalizes amounts through canonical `roundMoney` at 2dp, 3dp, and
 *    default (3dp-preserving) precision without -0 or float dust.
 * 3. Persists accurately on PGlite for single inserts, `returningId: true`,
 *    multi-row transfers (`recordTreasuryTransactions`), partial unique index
 *    conflict propagation (`23505`), rollback atomicity, and minimal schemas
 *    that omit optional columns.
 */

async function makeFullDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE treasury_transactions (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      txn_type text NOT NULL,
      amount numeric NOT NULL,
      payment_channel text NOT NULL DEFAULT 'cash',
      request_key text,
      note text NOT NULL,
      reference_type text,
      reference_id bigint,
      return_document_id bigint,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE UNIQUE INDEX idx_treasury_txns_drawer_request_key_uniq
      ON treasury_transactions (tenant_id, request_key)
      WHERE reference_type = 'cashier_shift' AND request_key IS NOT NULL;
  `);
  return db;
}

async function testFailClosedValidation(db: Kysely<Database>): Promise<void> {
  const valid = {
    tenantId: 't1',
    accountId: 'a1',
    txnType: 'cash_in',
    amount: 50,
    note: 'valid movement',
    paymentChannel: 'cash' as const,
    referenceType: 'cashier_shift',
    referenceId: 10,
  };

  // Core Pack 4 Axis 1: the pool handle is rejected (trx-only).
  await assert.rejects(
    () => recordTreasuryTransaction(db as never, valid),
    /TREASURY_TRANSACTION_REQUIRED|pool handle is rejected/,
  );
  await db.transaction().execute(async (trx) => {
    await assert.rejects(
      () => recordTreasuryTransaction(null as unknown as TreasuryTransactionExecutor, valid),
      /TREASURY_EXECUTOR_REQUIRED|valid database transaction executor/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, tenantId: '' }),
      /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, tenantId: '   ' }),
      /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, accountId: '' }),
      /TENANT_SCOPE_REQUIRED|non-empty accountId/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, accountId: '  ' }),
      /TENANT_SCOPE_REQUIRED|non-empty accountId/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, txnType: '   ' }),
      /INVALID_TREASURY_TXN_TYPE|non-empty txnType/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: Number.NaN }),
      /INVALID_TREASURY_AMOUNT|finite number/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: Number.POSITIVE_INFINITY }),
      /INVALID_TREASURY_AMOUNT|finite number/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: Number.NEGATIVE_INFINITY }),
      /INVALID_TREASURY_AMOUNT|finite number/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: 0 }),
      /INVALID_TREASURY_AMOUNT|non-zero/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: -0 }),
      /INVALID_TREASURY_AMOUNT|non-zero/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: 0.004, moneyDigits: 2 }),
      /INVALID_TREASURY_AMOUNT|non-zero/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, amount: 0.0004 }),
      /INVALID_TREASURY_AMOUNT|non-zero/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, moneyDigits: 4 as unknown as 2 }),
      /INVALID_MONEY_DIGITS|Invalid book digits/,
    );
    await assert.rejects(
      () =>
        recordTreasuryTransaction(trx, {
          ...valid,
          paymentChannel: 'crypto' as unknown as TreasuryPaymentChannel,
        }),
      /INVALID_TREASURY_PAYMENT_CHANNEL|Invalid paymentChannel/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, requestKey: '   ' }),
      /INVALID_TREASURY_REQUEST_KEY|non-empty/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, referenceType: '  ' }),
      /INVALID_TREASURY_REFERENCE|Invalid referenceType/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, referenceId: Number.NaN }),
      /INVALID_TREASURY_REFERENCE|Invalid referenceId/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, returnDocumentId: 0 }),
      /INVALID_TREASURY_REFERENCE|Invalid returnDocumentId/,
    );
    await assert.rejects(
      () => recordTreasuryTransaction(trx, { ...valid, createdAt: new Date('not-a-date') }),
      /INVALID_TREASURY_TIMESTAMP|Invalid createdAt/,
    );
    await assert.rejects(() => recordTreasuryTransactions(trx, []), /INVALID_TREASURY_BATCH|at least one entry/);
  });
  // Partially invalid batch must fail before writing even the valid first entry.
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        recordTreasuryTransactions(trx, [
          { ...valid, tenantId: 't-atomic-fail', amount: 100 },
          { ...valid, tenantId: 't-atomic-fail', amount: 0 },
        ]),
      ),
    /INVALID_TREASURY_AMOUNT|non-zero/,
  );
  const atomicCnt = await sql<{ cnt: string }>`
    SELECT COUNT(*)::text AS cnt FROM treasury_transactions WHERE tenant_id = 't-atomic-fail'
  `.execute(db);
  assert.equal(Number(atomicCnt.rows[0].cnt), 0, 'invalid batch must write 0 rows');
}

async function testRoundingAndPersistence(db: Kysely<Database>): Promise<void> {
  // 1. Single insert with 2dp rounding, float dust scrubbing, paymentChannel, requestKey, returningId.
  const first = await db.transaction().execute((trx) =>
    recordTreasuryTransaction(
      trx,
      {
        tenantId: 't-egp',
        accountId: 'a-egp',
        txnType: 'cash_in',
        amount: 0.1 + 0.2,
        note: '2dp drawer cash in',
        referenceType: 'cashier_shift',
        referenceId: 42,
        paymentChannel: 'cash',
        requestKey: 'drawer-req-001',
        branchId: 2,
        locationId: 3,
        createdBy: 7,
        createdAt: new Date('2026-12-09T10:00:00.000Z'),
        moneyDigits: 2,
      },
      { returningId: true },
    ),
  );
  assert.ok(first.id && first.id > 0, 'returningId must return positive id');
  assert.equal(first.amount, 0.3);

  // 2. Negative 2dp outflow + non-cash paymentChannel + returnDocumentId.
  const second = await db.transaction().execute((trx) =>
    recordTreasuryTransaction(trx, {
      tenantId: 't-egp',
      accountId: 'a-egp',
      txnType: 'sale_return_refund',
      amount: -100.126,
      note: 'return refund',
      referenceType: 'return_document',
      referenceId: 99,
      returnDocumentId: 99,
      paymentChannel: 'instapay',
      branchId: 2,
      locationId: 3,
      createdBy: 7,
      moneyDigits: 2,
    }),
  );
  assert.equal(second.amount, -100.13);
  assert.equal(second.id, undefined, 'id should be omitted unless returningId is true');

  // 3. 3-decimal book currency preserved (both explicit moneyDigits: 3 and default omitted).
  const kwd = await db.transaction().execute((trx) =>
    recordTreasuryTransaction(trx, {
      tenantId: 't-kwd',
      accountId: 'a-kwd',
      txnType: 'expense',
      amount: -50.125,
      note: 'KWD 3dp expense',
      paymentChannel: 'cash',
      referenceType: 'expense',
      referenceId: 501,
    }),
  );
  assert.equal(kwd.amount, -50.125);

  // 4. Multi-row atomic transfer via recordTreasuryTransactions.
  const transfer = await db.transaction().execute((trx) =>
    recordTreasuryTransactions(trx, [
      {
        tenantId: 't-egp',
        accountId: 'a-egp',
        txnType: 'transfer_out',
        amount: -250.556,
        note: 'safe transfer',
        paymentChannel: 'cash',
        referenceType: 'treasury_transfer',
        referenceId: 800,
        returnDocumentId: null,
        branchId: null,
        locationId: null,
        createdBy: 7,
        moneyDigits: 2,
      },
      {
        tenantId: 't-egp',
        accountId: 'a-egp',
        txnType: 'transfer_in',
        amount: 250.556,
        note: 'safe transfer',
        paymentChannel: 'cash',
        referenceType: 'treasury_transfer',
        referenceId: 800,
        returnDocumentId: null,
        branchId: null,
        locationId: null,
        createdBy: 7,
        moneyDigits: 2,
      },
    ]),
  );
  assert.deepEqual(transfer.amounts, [-250.56, 250.56]);

  // 4b. Tier-2 contracting parity ('bank_transfer' channel) + typed returningId with explicit createdAt Date.
  const bankTransfer = await db.transaction().execute((trx) =>
    recordTreasuryTransaction(
      trx,
      {
        tenantId: 't-egp',
        accountId: 'a-egp',
        txnType: 'supplier_payment',
        amount: -1250.5,
        paymentChannel: 'bank_transfer',
        note: 'subcontractor bank transfer',
        referenceType: 'contracting_subcontractor_payment',
        referenceId: 901,
        createdBy: 7,
        createdAt: new Date('2026-12-09T11:30:00.000Z'),
        moneyDigits: 2,
      },
      { returningId: true },
    ),
  );
  const typedReturnedId: number = bankTransfer.id;
  assert.ok(typedReturnedId > first.id, 'returningId overload must yield a positive numeric id');
  assert.equal(bankTransfer.amount, -1250.5);

  // 5. Partial unique index conflict (23505) propagates cleanly for caller idempotency handling.
  await assert.rejects(
    () =>
      db.transaction().execute((trx) =>
        recordTreasuryTransaction(trx, {
          tenantId: 't-egp',
          accountId: 'a-egp',
          txnType: 'cash_in',
          amount: 10,
          note: 'duplicate key',
          paymentChannel: 'cash',
          referenceType: 'cashier_shift',
          referenceId: 42,
          requestKey: 'drawer-req-001',
        }),
      ),
    (err: unknown) => {
      const code = (err as { code?: string })?.code;
      const msg = err instanceof Error ? err.message : String(err);
      return code === '23505' || msg.includes('idx_treasury_txns_drawer_request_key_uniq');
    },
    'unique constraint error must surface intact for idempotency conflict handlers',
  );

  // Verify persisted rows in PGlite.
  const rows = await sql<{
    id: string;
    tenant_id: string;
    txn_type: string;
    amount: string;
    payment_channel: string;
    request_key: string | null;
    return_document_id: string | null;
  }>`
    SELECT id::text, tenant_id, txn_type, amount::text, payment_channel, request_key, return_document_id::text
    FROM treasury_transactions
    ORDER BY id ASC
  `.execute(db);

  assert.equal(rows.rows.length, 6);
  assert.equal(Number(rows.rows[0].id), first.id);
  assert.equal(Number(rows.rows[0].amount), 0.3);
  assert.equal(rows.rows[0].request_key, 'drawer-req-001');
  assert.equal(Number(rows.rows[1].amount), -100.13);
  assert.equal(rows.rows[1].payment_channel, 'instapay');
  assert.equal(Number(rows.rows[1].return_document_id), 99);
  assert.equal(rows.rows[2].amount, '-50.125');
  assert.equal(rows.rows[3].txn_type, 'transfer_out');
  assert.equal(Number(rows.rows[3].amount), -250.56);
  assert.equal(rows.rows[4].txn_type, 'transfer_in');
  assert.equal(Number(rows.rows[4].amount), 250.56);
  assert.equal(Number(rows.rows[5].id), typedReturnedId);
  assert.equal(rows.rows[5].payment_channel, 'bank_transfer');
  assert.equal(Number(rows.rows[5].amount), -1250.5);

  // 6. Transaction rollback atomicity.
  await assert.rejects(
    () =>
      db.transaction().execute(async (trx) => {
        await recordTreasuryTransaction(trx, {
          tenantId: 't-rollback',
          accountId: 'a-rollback',
          txnType: 'expense',
          amount: -75,
          note: 'must roll back',
          paymentChannel: 'cash',
        });
        throw new Error('force rollback');
      }),
    /force rollback/,
  );
  const rb = await sql<{ cnt: string }>`
    SELECT COUNT(*)::text AS cnt FROM treasury_transactions WHERE tenant_id = 't-rollback'
  `.execute(db);
  assert.equal(Number(rb.rows[0].cnt), 0, 'rolled-back transaction must leave 0 rows');
}

async function testMinimalSchemaOptionalColumnOmission(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    // Minimal table mirroring slim PGlite specs (no request_key, payment_channel, return_document_id, created_at).
    await pg.exec(`
      CREATE TABLE treasury_transactions (
        id bigserial PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        txn_type text NOT NULL,
        amount numeric NOT NULL,
        note text NOT NULL,
        reference_type text,
        reference_id bigint
      );
    `);
    const res = await db.transaction().execute((trx) =>
      recordTreasuryTransaction(trx, {
        tenantId: 't-min',
        accountId: 'a-min',
        txnType: 'sale',
        amount: 120.5,
        note: 'minimal schema test',
        paymentChannel: 'cash',
        referenceType: 'sale',
        referenceId: 77,
      }),
    );
    assert.equal(res.amount, 120.5);
    const cnt = await sql<{ cnt: string }>`SELECT COUNT(*)::text AS cnt FROM treasury_transactions`.execute(db);
    assert.equal(Number(cnt.rows[0].cnt), 1);
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  const db = await makeFullDb();
  try {
    await testFailClosedValidation(db);
    await testRoundingAndPersistence(db);
  } finally {
    await db.destroy();
  }
  await testMinimalSchemaOptionalColumnOmission();
  console.log('p3c-treasury-transaction-writer.spec: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
