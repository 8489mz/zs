/*
 * Customer subledger canonical writer regression (Axis B).
 *
 * Drives the REAL applyCustomerSubledgerEntry
 * (backend/src/common/utils/partner-ledger-writer.ts) and the two
 * bypass writers routed through it in this slice —
 * PurchasesFinanceService.addCustomerLedgerEntry (customer
 * collection leg) and SyncSubLedgersSlice.syncCustomerSubLedger
 * (PDC cheque leg) — on PGlite.
 *
 * WHAT THIS PINS:
 * - one call moves customers.balance and writes the matching
 *   customer_ledger row with balance_after equal to the exact
 *   stored balance (3dp preserved, never re-rounded to 2dp);
 * - the balance delta and the ledger amount are the same
 *   normalized amount;
 * - a customer outside the tenant throws and writes nothing
 *   (canonical CUSTOMER_NOT_IN_TENANT; PDC keeps its established
 *   Arabic BadRequest message);
 * - invalid input (NaN amount, invalid GPS) fails BEFORE the
 *   balance moves;
 * - the PDC leg reads the cheque date first: a missing cheque
 *   fails before any balance move, and created_at is the cheque
 *   action date;
 * - the purchases collection leg keeps entry_type
 *   'customer_payment' with branch/location/created_by intact.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { applyCustomerSubledgerEntry } from '../../src/common/utils/partner-ledger-writer';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { SyncSubLedgersSlice } from '../../src/modules/accounting/services/pdc-cheques/sync-sub-ledgers.slice';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 7, permissions: [] } as unknown as AuthContext;
  try {
    await pg.exec(`
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
        entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
        return_document_id bigint, branch_id bigint, location_id bigint, van_trip_id bigint,
        gps_lat numeric, gps_lng numeric, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE accounting_cheques (id bigint PRIMARY KEY, tenant_id text, last_action_date date, issue_date date);
      INSERT INTO customers VALUES (4,'t1','a1','Acme',10.000,NULL), (5,'t2','a2','Other',50.000,NULL);
      INSERT INTO accounting_cheques VALUES (1,'t1','2026-10-05','2026-10-01');
    `);

    const balance = async (id: number): Promise<number> => {
      const row = (await (db as any)
        .selectFrom('customers')
        .select('balance')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()) as any;
      return Number(row.balance);
    };
    const ledger = async (): Promise<any[]> => {
      const rows = (await (db as any).selectFrom('customer_ledger').selectAll().orderBy('id').execute()) as any[];
      return rows;
    };

    // 1. Canonical move: balance + ledger row, exact 3dp balance_after.
    const applied = await db.transaction().execute((trx) =>
      applyCustomerSubledgerEntry(trx, {
        tenantId: 't1',
        accountId: 'a1',
        customerId: 4,
        entryType: 'sale_credit',
        amount: 0.125,
        note: 'probe',
        referenceType: 'probe',
        referenceId: 99,
        branchId: 3,
        locationId: 2,
        createdBy: 7,
      }),
    );
    assert.equal(applied.amount, 0.125);
    assert.equal(applied.balanceAfter, 10.125);
    assert.equal(await balance(4), 10.125);
    let rows = await ledger();
    assert.equal(rows.length, 1);
    assert.equal(Number(rows[0].amount), 0.125);
    assert.equal(Number(rows[0].balance_after), 10.125);
    assert.equal(rows[0].entry_type, 'sale_credit');
    assert.equal(Number(rows[0].branch_id), 3);
    assert.equal(Number(rows[0].created_by), 7);

    // 2. Missing / cross-tenant customer: throws, writes nothing.
    await assert.rejects(
      db.transaction().execute((trx) =>
        applyCustomerSubledgerEntry(trx, {
          tenantId: 't1',
          accountId: 'a1',
          customerId: 5,
          entryType: 'sale_credit',
          amount: 5,
          note: 'cross tenant',
        }),
      ),
      (error: any) => error?.code === 'CUSTOMER_NOT_IN_TENANT',
    );
    assert.equal(await balance(5), 50);
    assert.equal((await ledger()).length, 1);

    // 3. Invalid input fails before the balance moves.
    await assert.rejects(
      db.transaction().execute((trx) =>
        applyCustomerSubledgerEntry(trx, {
          tenantId: 't1',
          accountId: 'a1',
          customerId: 4,
          entryType: 'sale_credit',
          amount: Number.NaN,
          note: 'nan',
        }),
      ),
    );
    await assert.rejects(
      db.transaction().execute((trx) =>
        applyCustomerSubledgerEntry(trx, {
          tenantId: 't1',
          accountId: 'a1',
          customerId: 4,
          entryType: 'sale_credit',
          amount: 1,
          note: 'gps',
          gpsLat: Number.POSITIVE_INFINITY,
        }),
      ),
    );
    assert.equal(await balance(4), 10.125);
    assert.equal((await ledger()).length, 1);

    // 4. Purchases collection leg (routed bypass #1): negative amount,
    //    entry_type and dimensions preserved.
    const purchasesFinance = new PurchasesFinanceService();
    await db
      .transaction()
      .execute((trx) =>
        purchasesFinance.addCustomerLedgerEntry(trx as any, 4, -0.125, 'تحصيل', 'customer_payment', 42, auth, 3, 2),
      );
    assert.equal(await balance(4), 10);
    rows = await ledger();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].entry_type, 'customer_payment');
    assert.equal(Number(rows[1].amount), -0.125);
    assert.equal(Number(rows[1].balance_after), 10);
    assert.equal(Number(rows[1].reference_id), 42);
    assert.equal(Number(rows[1].branch_id), 3);
    assert.equal(Number(rows[1].location_id), 2);
    assert.equal(Number(rows[1].created_by), 7);

    // 5. PDC cheque leg (routed bypass #2): exact balance_after and
    //    cheque-date created_at.
    const pdc = new SyncSubLedgersSlice();
    await db.transaction().execute((trx) => pdc.syncCustomerSubLedger(trx, auth, 4, 0.002, 'receive', 'CHQ-1', 1));
    assert.equal(await balance(4), 10.002);
    rows = await ledger();
    assert.equal(rows.length, 3);
    assert.equal(Number(rows[2].balance_after), 10.002);
    assert.equal(rows[2].reference_type, 'pdc_cheque');
    assert.equal(new Date(rows[2].created_at).toISOString().slice(0, 10), '2026-10-05');

    // 6. PDC missing customer keeps the established Arabic message;
    //    missing cheque fails before the balance moves.
    await assert.rejects(
      db.transaction().execute((trx) => pdc.syncCustomerSubLedger(trx, auth, 999, 1, 'receive', 'CHQ-X', 1)),
      /الشريك لا يتبع المنشأة/,
    );
    await assert.rejects(
      db.transaction().execute((trx) => pdc.syncCustomerSubLedger(trx, auth, 4, 1, 'receive', 'CHQ-X', 999)),
    );
    assert.equal(await balance(4), 10.002);
    assert.equal((await ledger()).length, 3);

    console.log('customer subledger canonical writer checks passed');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
