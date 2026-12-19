import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import {
  recordCustomerLedgerEntry,
  recordSupplierLedgerEntry,
  type PartnerLedgerExecutor,
} from '../../src/common/utils/partner-ledger-writer';

/*
 * Priority 3A regression spec — Canonical Partner Sub-Ledger Writer
 * (`backend/src/common/utils/partner-ledger-writer.ts`):
 * 1. Fails closed on missing/blank tenantId, accountId, invalid executor,
 *    invalid partnerId, blank entryType, NaN/Infinity amounts or balances,
 *    invalid moneyDigits, invalid Date timestamps, and non-finite GPS coords.
 * 2. Normalizes amounts and balances through canonical `roundMoney` at 2dp,
 *    3dp, and default (3dp-preserving) precision without -0 or float dust.
 * 3. Persists accurately on PGlite for both `customer_ledger` and
 *    `supplier_ledger` inside transactions, rolls back cleanly on failure,
 *    and omits undefined optional columns so minimal schemas never fail.
 */

async function makeFullDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE customer_ledger (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      customer_id bigint NOT NULL,
      entry_type text NOT NULL,
      amount numeric NOT NULL,
      balance_after numeric NOT NULL,
      note text NOT NULL,
      reference_type text,
      reference_id bigint,
      return_document_id bigint,
      branch_id bigint,
      location_id bigint,
      van_trip_id bigint,
      gps_lat numeric,
      gps_lng numeric,
      created_by bigint,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE supplier_ledger (
      id bigserial PRIMARY KEY,
      tenant_id text NOT NULL,
      account_id text NOT NULL,
      supplier_id bigint NOT NULL,
      entry_type text NOT NULL,
      amount numeric NOT NULL,
      balance_after numeric NOT NULL,
      note text NOT NULL,
      reference_type text,
      reference_id bigint,
      return_document_id bigint,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz DEFAULT NOW()
    );
  `);
  return db;
}

async function testFailClosedValidation(db: Kysely<Database>): Promise<void> {
  const validCust = {
    tenantId: 't1',
    accountId: 'a1',
    customerId: 10,
    entryType: 'sale_credit',
    amount: 50,
    balanceAfter: 150,
    note: 'valid',
  };
  const validSupp = {
    tenantId: 't1',
    accountId: 'a1',
    supplierId: 20,
    entryType: 'purchase',
    amount: 80,
    balanceAfter: 80,
    note: 'valid',
  };

  // Core Pack 4 Axis 1: the pool handle is rejected (trx-only).
  await assert.rejects(
    () => recordCustomerLedgerEntry(db as never, validCust),
    /PARTNER_LEDGER_TRANSACTION_REQUIRED|pool handle is rejected/,
  );
  await db.transaction().execute(async (trx) => {
    await assert.rejects(
      () => recordCustomerLedgerEntry(null as unknown as PartnerLedgerExecutor, validCust),
      /PARTNER_LEDGER_EXECUTOR_REQUIRED|valid database transaction executor/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, tenantId: '' }),
      /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, tenantId: '   ' }),
      /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
    );
    await assert.rejects(
      () => recordSupplierLedgerEntry(trx, { ...validSupp, tenantId: '' }),
      /TENANT_SCOPE_REQUIRED|non-empty tenantId/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, accountId: '' }),
      /TENANT_SCOPE_REQUIRED|non-empty accountId/,
    );
    await assert.rejects(
      () => recordSupplierLedgerEntry(trx, { ...validSupp, accountId: '  ' }),
      /TENANT_SCOPE_REQUIRED|non-empty accountId/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, customerId: 0 }),
      /INVALID_PARTNER_ID|positive integer/,
    );
    await assert.rejects(
      () => recordSupplierLedgerEntry(trx, { ...validSupp, supplierId: -3 }),
      /INVALID_PARTNER_ID|positive integer/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, entryType: '   ' }),
      /INVALID_LEDGER_ENTRY_TYPE|entryType/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, amount: Number.NaN }),
      /INVALID_LEDGER_AMOUNT|finite number/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, amount: Number.POSITIVE_INFINITY }),
      /INVALID_LEDGER_AMOUNT|finite number/,
    );
    await assert.rejects(
      () => recordSupplierLedgerEntry(trx, { ...validSupp, amount: Number.NEGATIVE_INFINITY }),
      /INVALID_LEDGER_AMOUNT|finite number/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, balanceAfter: Number.NaN }),
      /INVALID_LEDGER_BALANCE|finite number/,
    );
    await assert.rejects(
      () => recordSupplierLedgerEntry(trx, { ...validSupp, balanceAfter: Number.POSITIVE_INFINITY }),
      /INVALID_LEDGER_BALANCE|finite number/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, moneyDigits: 4 as unknown as 2 }),
      /INVALID_MONEY_DIGITS|Invalid book digits/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, createdAt: new Date('not-a-date') }),
      /INVALID_LEDGER_TIMESTAMP|Invalid createdAt/,
    );
    await assert.rejects(
      () => recordCustomerLedgerEntry(trx, { ...validCust, gpsLat: Number.NaN }),
      /INVALID_GPS_COORDINATE|Invalid gpsLat/,
    );
  });
}

async function testRoundingAndPersistence(db: Kysely<Database>): Promise<void> {
  // 1. Explicit 2dp rounding + float dust scrubbing + -0 collapse.
  const c2 = await db.transaction().execute((trx) =>
    recordCustomerLedgerEntry(trx, {
      tenantId: 't-egp',
      accountId: 'a-egp',
      customerId: 101,
      entryType: 'sale_credit',
      amount: 0.1 + 0.2,
      balanceAfter: 100.126,
      note: '2dp test',
      referenceType: 'sale',
      referenceId: 500,
      branchId: 2,
      locationId: 3,
      vanTripId: 7,
      gpsLat: 30.0444,
      gpsLng: 31.2357,
      createdBy: 9,
      createdAt: new Date('2026-12-09T10:00:00.000Z'),
      moneyDigits: 2,
    }),
  );
  assert.equal(c2.amount, 0.3);
  assert.equal(c2.balanceAfter, 100.13);

  const cZero = await db.transaction().execute((trx) =>
    recordCustomerLedgerEntry(trx, {
      tenantId: 't-egp',
      accountId: 'a-egp',
      customerId: 101,
      entryType: 'return',
      amount: -0,
      balanceAfter: -0,
      note: 'zero cash return',
      moneyDigits: 2,
    }),
  );
  assert.ok(!Object.is(cZero.amount, -0) && cZero.amount === 0);
  assert.ok(!Object.is(cZero.balanceAfter, -0) && cZero.balanceAfter === 0);

  // 2. Explicit 3dp and omitted-moneyDigits preserve 3-decimal currencies (KWD/BHD/OMR).
  const c3 = await db.transaction().execute((trx) =>
    recordCustomerLedgerEntry(trx, {
      tenantId: 't-kwd',
      accountId: 'a-kwd',
      customerId: 202,
      entryType: 'receive',
      amount: 0.125,
      balanceAfter: 10.127,
      note: 'KWD 3dp PDC',
      referenceType: 'pdc_cheque',
      referenceId: 88,
    }),
  );
  assert.equal(c3.amount, 0.125);
  assert.equal(c3.balanceAfter, 10.127);

  const s3 = await db.transaction().execute((trx) =>
    recordSupplierLedgerEntry(trx, {
      tenantId: 't-kwd',
      accountId: 'a-kwd',
      supplierId: 303,
      entryType: 'payment',
      amount: -0.125,
      balanceAfter: 19.875,
      note: 'KWD supplier payment',
      referenceType: 'supplier_payment',
      referenceId: 99,
      returnDocumentId: null,
      branchId: 1,
      locationId: 4,
      createdBy: 5,
      moneyDigits: 3,
    }),
  );
  assert.equal(s3.amount, -0.125);
  assert.equal(s3.balanceAfter, 19.875);

  const custRows = await sql<{
    tenant_id: string;
    customer_id: string;
    amount: string;
    balance_after: string;
    van_trip_id: string | null;
  }>`
    SELECT tenant_id, customer_id::text, amount::text, balance_after::text, van_trip_id::text
    FROM customer_ledger
    ORDER BY id ASC
  `.execute(db);
  assert.equal(custRows.rows.length, 3);
  assert.equal(custRows.rows[0].tenant_id, 't-egp');
  assert.equal(Number(custRows.rows[0].amount), 0.3);
  assert.equal(Number(custRows.rows[0].balance_after), 100.13);
  assert.equal(Number(custRows.rows[0].van_trip_id), 7);
  assert.equal(custRows.rows[2].tenant_id, 't-kwd');
  assert.equal(custRows.rows[2].balance_after, '10.127');

  const suppRows = await sql<{ tenant_id: string; supplier_id: string; amount: string; balance_after: string }>`
    SELECT tenant_id, supplier_id::text, amount::text, balance_after::text
    FROM supplier_ledger
    ORDER BY id ASC
  `.execute(db);
  assert.equal(suppRows.rows.length, 1);
  assert.equal(suppRows.rows[0].tenant_id, 't-kwd');
  assert.equal(suppRows.rows[0].amount, '-0.125');
  assert.equal(suppRows.rows[0].balance_after, '19.875');

  // 3. Transaction rollback atomicity.
  await assert.rejects(
    () =>
      db.transaction().execute(async (trx) => {
        await recordSupplierLedgerEntry(trx, {
          tenantId: 't-rollback',
          accountId: 'a-rollback',
          supplierId: 404,
          entryType: 'purchase',
          amount: 500,
          balanceAfter: 500,
          note: 'must roll back',
        });
        throw new Error('force rollback');
      }),
    /force rollback/,
  );
  const rolledBack = await sql<{ cnt: string }>`
    SELECT COUNT(*)::text AS cnt FROM supplier_ledger WHERE tenant_id = 't-rollback'
  `.execute(db);
  assert.equal(Number(rolledBack.rows[0].cnt), 0, 'rolled-back transaction must leave 0 ledger rows');
}

async function testMinimalSchemaOptionalColumnOmission(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    // Minimal table mirroring slim PGlite specs (no gps_lat, gps_lng, return_document_id, branch_id, location_id).
    await pg.exec(`
      CREATE TABLE customer_ledger (
        id bigserial PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        customer_id bigint NOT NULL,
        entry_type text NOT NULL,
        amount numeric NOT NULL,
        balance_after numeric NOT NULL,
        note text NOT NULL,
        reference_type text,
        reference_id bigint,
        van_trip_id bigint, created_at timestamptz DEFAULT NOW());
    `);
    await db.transaction().execute((trx) =>
      recordCustomerLedgerEntry(trx, {
        tenantId: 't-min',
        accountId: 'a-min',
        customerId: 1,
        entryType: 'sale_credit',
        amount: 42.5,
        balanceAfter: 42.5,
        note: 'minimal schema test',
        referenceType: 'sale',
        referenceId: 77,
        vanTripId: 3,
      }),
    );
    const res = await sql<{ cnt: string }>`SELECT COUNT(*)::text AS cnt FROM customer_ledger`.execute(db);
    assert.equal(Number(res.rows[0].cnt), 1);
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
  console.log('p3a-partner-ledger-writer.spec: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
