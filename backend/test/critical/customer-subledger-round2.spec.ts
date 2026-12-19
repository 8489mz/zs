/*
 * Customer subledger round 2 regression (Axis 2).
 *
 * Drives the REAL round-2 writers on PGlite:
 * - applyCustomerStoreCreditEntry (canonical 2150 wallet owner):
 *   grant/spend are atomic increments, a guarded spend refuses to
 *   go below zero, cross-tenant writes nothing, and the wallet
 *   move never touches customers.balance or customer_ledger (the
 *   1130 receivable subledger stays separate from the 2150 wallet).
 * - SalesFinanceService.createCustomerLedgerEntry: the credit
 *   limit / blocked guard is atomic with the owner move; a refused
 *   sale debt writes no balance and no ledger row, while a
 *   negative restore still lands for a blocked customer.
 * - ReturnsWriteHelpersService.addCustomerLedgerEntry /
 *   addStoreCredit through the owners.
 * - CustomerOpeningBalancesSlice opening balance + opening store
 *   credit: balance/ledger via the owner, wallet + Dr3200/Cr2150
 *   GL captured from the posting port in the same transaction.
 * - SettingsImportCustomers wallet handling: a re-import WITHOUT
 *   the wallet column preserves the stored wallet (the wipe), an
 *   explicit target applies only the signed delta with its GL leg,
 *   an explicit 0 is honoured as a recorded delta, and a new
 *   customer's opening balance + wallet land with ledger + GL.
 *
 * Historical data decision pinned by construction: nothing here
 * backfills or rewrites a pre-existing wallet/balance/GL gap; all
 * moves are prospective deltas in the caller's transaction.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { applyCustomerStoreCreditEntry } from '../../src/common/utils/partner-ledger-writer';
import { SalesFinanceService } from '../../src/modules/sales/services/sales-finance.service';
import { ReturnsWriteHelpersService } from '../../src/modules/returns/returns-write-helpers.service';
import { CustomerOpeningBalancesSlice } from '../../src/modules/partners/partners/customer-opening-balances.slice';
import { SettingsImportCustomers } from '../../src/modules/settings/services/settings-import/settings-import-customers';
import { SettingsImportOpeningBalances } from '../../src/modules/settings/services/settings-import/settings-import-opening-balances';
import { SettingsImportGuards } from '../../src/modules/settings/services/settings-import/settings-import-guards';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const auth = {
    tenantId: 't1',
    accountId: 'a1',
    role: 'admin',
    userId: 7,
    username: 'admin',
    permissions: ['*'],
  } as unknown as AuthContext;
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text,
        address text, customer_type text, credit_limit numeric DEFAULT 0, company_name text, tax_number text,
        balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, metadata text, is_active boolean DEFAULT true,
        is_credit_blocked boolean DEFAULT false, updated_at timestamptz);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
        entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
        return_document_id bigint, branch_id bigint, location_id bigint, van_trip_id bigint,
        gps_lat numeric, gps_lng numeric, created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, is_active boolean DEFAULT true);
      INSERT INTO accounting_accounts VALUES (2150,'t1','2150',true),(3200,'t1','3200',true),(1130,'t1','1130',true);
      INSERT INTO customers (id,tenant_id,account_id,name,phone,balance,store_credit_balance,credit_limit,is_credit_blocked)
        VALUES (1,'t1','a1','Wallet Co','01000000001',10,70,100,false),
               (2,'t1','a1','Blocked Co','01000000002',90,0,100,true),
               (3,'t2','a2','Other','01000000003',0,50,0,false);
      SELECT setval('customers_id_seq', 100);
    `);
    const customer = async (id: number): Promise<any> =>
      (db as any).selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const ledgerRows = async (): Promise<any[]> =>
      (db as any).selectFrom('customer_ledger').selectAll().orderBy('id').execute();

    // 1. Wallet owner: grant + guarded spend, balance/ledger untouched.
    const granted = await db
      .transaction()
      .execute((trx) =>
        applyCustomerStoreCreditEntry(trx, { tenantId: 't1', customerId: 1, amount: 30, moneyDigits: 2 }),
      );
    assert.equal(granted.storeCreditBalanceAfter, 100);
    const spent = await db.transaction().execute((trx) =>
      applyCustomerStoreCreditEntry(trx, {
        tenantId: 't1',
        customerId: 1,
        amount: -40,
        moneyDigits: 2,
        requireSufficient: true,
      }),
    );
    assert.equal(spent.storeCreditBalanceAfter, 60);
    await assert.rejects(
      db.transaction().execute((trx) =>
        applyCustomerStoreCreditEntry(trx, {
          tenantId: 't1',
          customerId: 1,
          amount: -61,
          moneyDigits: 2,
          requireSufficient: true,
        }),
      ),
      (error: any) => error?.code === 'STORE_CREDIT_EXCEEDED',
    );
    await assert.rejects(
      db
        .transaction()
        .execute((trx) =>
          applyCustomerStoreCreditEntry(trx, { tenantId: 't1', customerId: 3, amount: 5, moneyDigits: 2 }),
        ),
      (error: any) => error?.code === 'CUSTOMER_NOT_IN_TENANT',
    );
    assert.equal(Number((await customer(1)).store_credit_balance), 60);
    assert.equal(Number((await customer(1)).balance), 10);
    assert.equal((await ledgerRows()).length, 0);

    // 2. Sales finance atomic credit guard.
    const finance = new SalesFinanceService(db as any);
    await db.transaction().execute((trx) => finance.createCustomerLedgerEntry(trx as any, 1, 50, 'sale', 11, auth));
    assert.equal(Number((await customer(1)).balance), 60);
    await assert.rejects(
      db.transaction().execute((trx) => finance.createCustomerLedgerEntry(trx as any, 1, 41, 'sale', 12, auth)),
      (error: any) => error?.code === 'CUSTOMER_CREDIT_LIMIT',
    );
    assert.equal(Number((await customer(1)).balance), 60);
    assert.equal((await ledgerRows()).length, 1);
    await assert.rejects(
      db.transaction().execute((trx) => finance.createCustomerLedgerEntry(trx as any, 2, 5, 'sale', 13, auth)),
      (error: any) => error?.code === 'CUSTOMER_CREDIT_BLOCKED',
    );
    // Negative restore lands even for the blocked customer.
    await db.transaction().execute((trx) => finance.createCustomerLedgerEntry(trx as any, 2, -90, 'cancel', 13, auth));
    assert.equal(Number((await customer(2)).balance), 0);
    let rows = await ledgerRows();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].entry_type, 'sale_cancel_restore');
    assert.equal(Number(rows[1].balance_after), 0);

    // 3. Returns helper through the owners.
    const returnsHelpers = new ReturnsWriteHelpersService({
      scope: () => ({ tenantId: 't1', accountId: 'a1' }) as any,
      tenantPredicate: () => sql<boolean>`tenant_id = ${'t1'}`,
      tenantFields: () => ({ tenant_id: 't1', account_id: 'a1' }),
    });
    await db
      .transaction()
      .execute((trx) =>
        returnsHelpers.addCustomerLedgerEntry(trx as any, 1, -60, 'return', 'مرتجع', 21, auth, null, null),
      );
    await db.transaction().execute((trx) => returnsHelpers.addStoreCredit(trx as any, 1, 60, auth));
    assert.equal(Number((await customer(1)).balance), 0);
    assert.equal(Number((await customer(1)).store_credit_balance), 120);
    rows = await ledgerRows();
    assert.equal(rows.length, 3);
    assert.equal(Number(rows[2].amount), -60);
    assert.equal(Number(rows[2].balance_after), 0);
    assert.equal(Number(rows[2].return_document_id), 21);

    // 4. Opening balance + opening store credit (partners slice).
    const journals: any[] = [];
    const openingPostings: any[] = [];
    const fakePosting: any = {
      postCustomerOpeningBalance: async (_db: any, customerId: number, amount: number) => {
        openingPostings.push({ customerId, amount });
        return { posted: true, journalEntryId: 1 };
      },
      ensureTenantFoundationForScope: async () => {},
      resolveSystemAccountByCode: async (_db: any, _tenant: string, code: string) => Number(code),
      postDomainJournal: async (_db: any, params: any) => {
        journals.push(params);
        return journals.length;
      },
    };
    const openingSlice = new CustomerOpeningBalancesSlice(db as any, fakePosting, {
      tenantPredicate: () => sql<boolean>`tenant_id = ${'t1'}`,
      tenantId: () => 't1',
      tenantFields: () => ({ tenant_id: 't1', account_id: 'a1' }),
    });
    await pg.exec(
      `INSERT INTO customers (id,tenant_id,account_id,name,phone,balance,store_credit_balance) VALUES (4,'t1','a1','New Co','01000000004',0,0)`,
    );
    await db.transaction().execute(async (trx) => {
      await openingSlice.addCustomerOpeningBalance(4, 40, auth, trx as any);
      await openingSlice.addCustomerOpeningStoreCredit(4, 25, auth, trx as any);
    });
    assert.equal(Number((await customer(4)).balance), 40);
    assert.equal(Number((await customer(4)).store_credit_balance), 25);
    rows = await ledgerRows();
    assert.equal(rows.length, 4);
    assert.equal(rows[3].entry_type, 'opening_balance');
    assert.equal(Number(rows[3].balance_after), 40);
    assert.deepEqual(openingPostings, [{ customerId: 4, amount: 40 }]);
    assert.equal(journals.length, 1);
    assert.equal(journals[0].sourceType, 'customer_opening_store_credit');
    assert.deepEqual(
      journals[0].lines.map((line: any) => [line.accountId, line.debit, line.credit, line.partnerType, line.partnerId]),
      [
        [3200, 25, 0, 'none', null],
        [2150, 0, 25, 'customer', 4],
      ],
    );

    // 5. Import wallet: preserve / explicit delta / explicit zero / new.
    const importJournals: any[] = [];
    const guards = new SettingsImportGuards();
    const balances = new SettingsImportOpeningBalances(
      { scope: (actor) => guards.scope(actor), tenantFields: (actor) => guards.tenantFields(actor) },
      {
        ensureTenantFoundationForScope: async () => {},
        postDomainJournal: async (_db: any, params: any) => {
          importJournals.push(params);
          return importJournals.length;
        },
      } as any,
    );
    const importer = new SettingsImportCustomers(db as any, { log: async () => {} } as any, {
      scope: (actor) => guards.scope(actor),
      tenantFields: (actor) => guards.tenantFields(actor),
      addCustomerOpeningBalance: (trx, customerId, amount, actor) =>
        balances.addCustomerOpeningBalance(trx, customerId, amount, actor),
      addCustomerOpeningStoreCredit: (trx, customerId, amount, actor) =>
        balances.addCustomerOpeningStoreCredit(trx, customerId, amount, actor),
    });

    // Existing customer 1 (wallet 120): import WITHOUT wallet column.
    await importer.importCustomers([{ name: 'Wallet Co', phone: '01000000001', address: 'x' }], auth);
    assert.equal(Number((await customer(1)).store_credit_balance), 120, 'absent wallet column must not wipe');
    assert.equal(importJournals.length, 0);

    // Explicit target 150: only the +30 delta, with its GL leg.
    await importer.importCustomers([{ name: 'Wallet Co', phone: '01000000001', storeCreditBalance: 150 }], auth);
    assert.equal(Number((await customer(1)).store_credit_balance), 150);
    assert.equal(importJournals.length, 1);
    assert.deepEqual(
      importJournals[0].lines.map((line: any) => [line.accountId, line.debit, line.credit]),
      [
        [3200, 30, 0],
        [2150, 0, 30],
      ],
    );

    // Explicit 0: recorded -150 delta, mirrored GL.
    await importer.importCustomers([{ name: 'Wallet Co', phone: '01000000001', 'رصيد محفظة': 0 }], auth);
    assert.equal(Number((await customer(1)).store_credit_balance), 0);
    assert.equal(importJournals.length, 2);
    assert.deepEqual(
      importJournals[1].lines.map((line: any) => [line.accountId, line.debit, line.credit]),
      [
        [2150, 150, 0],
        [3200, 0, 150],
      ],
    );

    // New customer with opening balance + wallet.
    const result = await importer.importCustomers(
      [{ name: 'Imported Co', phone: '01000000009', openingBalance: 15, storeCreditBalance: 20 }],
      auth,
    );
    assert.equal(result.inserted, 1);
    const imported = await (db as any)
      .selectFrom('customers')
      .selectAll()
      .where('phone', '=', '01000000009')
      .executeTakeFirstOrThrow();
    assert.equal(Number(imported.balance), 15);
    assert.equal(Number(imported.store_credit_balance), 20);
    rows = await ledgerRows();
    const openingRow = rows[rows.length - 1];
    assert.equal(openingRow.entry_type, 'opening_balance');
    assert.equal(Number(openingRow.amount), 15);
    assert.equal(Number(openingRow.balance_after), 15);
    assert.equal(importJournals.length, 4);
    assert.deepEqual(
      importJournals[3].lines.map((line: any) => [line.accountId, line.debit, line.credit]),
      [
        [3200, 20, 0],
        [2150, 0, 20],
      ],
    );

    console.log('customer subledger round2 checks passed');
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
