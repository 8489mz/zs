/*
 * INV-VAN-PAYMENT-REVERSAL-AUDIT (2026-12-26, owner live: a rep
 * entered a collection twice and there was no way to undo it):
 * a field collection is never deleted — the supervisor reverses
 * it with password + mandatory reason, the customer debt comes
 * back through the canonical subledger writer, the trip cash
 * counter drops, a mirror journal keyed on the payment posts,
 * and an audit row names the actor. Pins on PGlite with the real
 * service + accounting posting:
 * 1. Happy reversal: balance restored, cash_collected reduced,
 *    balanced mirror journal + audit, original payment intact.
 * 2. Second reversal refused PAYMENT_ALREADY_REVERSED.
 * 3. Missing/short reason refused REVERSAL_REASON_REQUIRED;
 *    wrong password refused, nothing moves.
 * 4. Settled trip refused TRIP_ALREADY_SETTLED.
 * 5. Reversals list carries the reversed collection with rep,
 *    customer, actor and reason; reversible list drops it.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanPaymentReversalService } from '../../src/modules/delivery-reps/services/van-payment-reversal.service';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

const TENANT = 't1';
const ACCOUNT = 'a1';
const VAN = 7;
const REP = 101;
const CUSTOMER = 201;

const adminAuth: any = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['accounting'],
  tenantId: TENANT,
  accountId: ACCOUNT,
};

async function makeDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const origDestroy = db.destroy.bind(db);
  (db as any).destroy = async () => {
    try {
      await origDestroy();
    } finally {
      try {
        await pg.close();
      } catch {
        /* already closed */
      }
    }
  };
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, display_name text, role text, is_active boolean DEFAULT true, password_hash text, password_salt text);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, updated_at timestamptz);
    CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text, name_en text, account_type text, parent_id bigint, normal_balance text, is_active boolean, is_system boolean DEFAULT false, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, description_ar text, sort_order int);
    CREATE UNIQUE INDEX uq_accounting_accounts_tenant_code ON accounting_accounts(tenant_id, code);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE IF NOT EXISTS treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, request_key text, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, payment_channel text, chart_account_id bigint, cashier_shift_id bigint, created_at timestamptz DEFAULT NOW());
      
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, metadata jsonb, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, van_trip_id bigint, gps_lat numeric, gps_lng numeric, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric, payment_channel text, note text, branch_id bigint, location_id bigint, created_by bigint, transfer_reference text, transfer_receipt_url text, transfer_review_status text, van_trip_id bigint, rep_id bigint, client_tx_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW(), received_at timestamptz);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, business_day date, loaded_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, total numeric, status text, van_trip_id bigint, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_late_discounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, van_trip_id bigint, rep_id bigint, customer_id bigint, amount numeric, cash_amount numeric DEFAULT 0, credit_amount numeric DEFAULT 0, electronic_amount numeric DEFAULT 0, reason text, approved_by bigint, journal_entry_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
  `);
  return db;
}

async function seed(db: Kysely<Database>): Promise<number> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  const record = await createPasswordRecord('supervisor-pass-1');
  await anyDb
    .insertInto('users')
    .values({
      id: 1,
      tenant_id: TENANT,
      username: 'admin',
      display_name: 'المشرف',
      role: 'admin',
      is_active: true,
      password_hash: record.hash,
      password_salt: record.salt || '',
    })
    .execute();
  await anyDb.insertInto('branches').values({ id: 1, tenant_id: TENANT, name: 'Main', is_active: true }).execute();
  for (const [id, code, type] of [
    [1110, '1110', 'asset'],
    [1120, '1120', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [4100, '4100', 'revenue'],
    [5100, '5100', 'expense'],
  ] as const) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, account_type: type, is_active: true, is_tax: false })
      .execute();
  }
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      cash_account_id: 1110,
      bank_account_id: 1120,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      cogs_account_id: 5100,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: VAN,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Van',
      code: 'VAN',
      is_active: true,
      location_type: 'van_stock',
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: REP,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'بيتر مجدي',
      van_location_id: VAN,
      is_van_rep: true,
    })
    .execute();
  // Customer owed 1000, rep collected 500 twice by mistake: the
  // stored balance already reflects BOTH entries (0).
  await anyDb
    .insertInto('customers')
    .values({ id: CUSTOMER, tenant_id: TENANT, account_id: ACCOUNT, name: 'ماركت النور', balance: 0 })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: 55,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: REP,
      van_location_id: VAN,
      status: 'open',
      settlement_status: null,
      cash_collected: 1000,
      total_instapay_collections: 0,
    })
    .execute();
  const inserted = await anyDb
    .insertInto('customer_payments')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      customer_id: CUSTOMER,
      amount: 500,
      payment_channel: 'cash',
      note: 'سند تحصيل نقدي ميداني بواسطة المندوب (#COL-261226-0002)',
      van_trip_id: 55,
      rep_id: REP,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  return Number(inserted.id);
}

async function expectCode(promise: Promise<unknown>, code: string, label: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code} (${err.message})`);
    return;
  }
  assert.fail(`${label}: expected ${code}, but the call succeeded`);
}

async function main(): Promise<void> {
  const db = await makeDb();
  const anyDb = db as any;
  try {
    const paymentId = await seed(db);
    const accounting = new AccountingPostingService(new AccountingTenantFoundationService());
    const auditCalls: any[] = [];
    const auditStub: any = {
      logWithExecutor: async (_trx: any, action: string, details: string, actor: any, opts: any) => {
        auditCalls.push({ action, details, actor, opts });
      },
    };
    const service = new VanPaymentReversalService(db, auditStub, accounting);
    const paymentBefore = await anyDb
      .selectFrom('customer_payments')
      .selectAll()
      .where('id', '=', paymentId)
      .executeTakeFirst();

    // Reason is mandatory for a money reversal.
    await expectCode(
      service.reverseFieldCollection(
        TENANT,
        ACCOUNT,
        paymentId,
        { supervisorPassword: 'supervisor-pass-1', reason: '  ' },
        adminAuth,
      ),
      'REVERSAL_REASON_REQUIRED',
      'missing reason',
    );
    // Wrong supervisor password: refused, nothing moves.
    await expectCode(
      service.reverseFieldCollection(
        TENANT,
        ACCOUNT,
        paymentId,
        { supervisorPassword: 'wrong-pass-9', reason: 'اتسجلت مرتين' },
        adminAuth,
      ),
      'MANAGER_AUTH_INVALID',
      'wrong supervisor password',
    );
    const custAfterRefusals = await anyDb
      .selectFrom('customers')
      .select(['balance'])
      .where('id', '=', CUSTOMER)
      .executeTakeFirst();
    assert.equal(Number(custAfterRefusals.balance), 0);

    // Reversible list shows the duplicate before reversal.
    const reversibleBefore = await service.listReversibleCollections(TENANT);
    assert.equal(reversibleBefore.length, 1);
    assert.equal(reversibleBefore[0].receiptNo, 'COL-261226-0002');

    // Happy reversal.
    const result = await service.reverseFieldCollection(
      TENANT,
      ACCOUNT,
      paymentId,
      { supervisorPassword: 'supervisor-pass-1', reason: 'اتسجلت مرتين بالغلط' },
      adminAuth,
    );
    assert.equal(result.ok, true);
    assert.equal(Number(result.newBalance), 500);

    const cust = await anyDb.selectFrom('customers').select(['balance']).where('id', '=', CUSTOMER).executeTakeFirst();
    assert.equal(Number(cust.balance), 500, 'customer debt restored');
    const trip = await anyDb
      .selectFrom('van_sales_trips')
      .select(['cash_collected'])
      .where('id', '=', 55)
      .executeTakeFirst();
    assert.equal(Number(trip.cash_collected), 500, 'trip cash counter reduced by the reversed amount');
    const paymentAfter = await anyDb
      .selectFrom('customer_payments')
      .selectAll()
      .where('id', '=', paymentId)
      .executeTakeFirst();
    assert.deepEqual(
      { ...paymentAfter, created_at: undefined },
      { ...paymentBefore, created_at: undefined },
      'original payment row untouched',
    );
    const journal = await anyDb
      .selectFrom('journal_entries')
      .selectAll()
      .where('source_type', '=', 'van_field_collection_reversal')
      .where('source_id', '=', paymentId)
      .executeTakeFirst();
    assert.ok(journal, 'mirror journal posted');
    const lines = await anyDb
      .selectFrom('journal_entry_lines')
      .selectAll()
      .where('journal_entry_id', '=', journal.id)
      .execute();
    const debit = lines.reduce((sum: number, l: any) => sum + Number(l.debit || 0), 0);
    const credit = lines.reduce((sum: number, l: any) => sum + Number(l.credit || 0), 0);
    assert.equal(debit, 500);
    assert.equal(credit, 500);
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].opts.eventCode, 'VAN_FIELD_COLLECTION_REVERSED');
    assert.match(auditCalls[0].details, /اتسجلت مرتين بالغلط/);

    // Second reversal refused; reversible list drops it.
    await expectCode(
      service.reverseFieldCollection(
        TENANT,
        ACCOUNT,
        paymentId,
        { supervisorPassword: 'supervisor-pass-1', reason: 'اتسجلت مرتين بالغلط' },
        adminAuth,
      ),
      'PAYMENT_ALREADY_REVERSED',
      'double reversal',
    );
    assert.equal((await service.listReversibleCollections(TENANT)).length, 0);

    // Reversals page row: rep, customer, actor, reason, time.
    const items = await service.listReversals(TENANT, { type: 'payment_reversal' });
    assert.equal(items.length, 1);
    assert.equal(items[0].repName, 'بيتر مجدي');
    assert.equal(items[0].customerName, 'ماركت النور');
    assert.equal(items[0].actorName, 'المشرف');
    assert.equal(items[0].reason, 'اتسجلت مرتين بالغلط');
    assert.ok(items[0].at, 'reversal carries date/time');
    assert.equal((await service.listReversals(TENANT, { rep: 'محمود' })).length, 0);
    assert.ok(items[0].originalAt, 'original collection time carried');
    assert.ok(items[0].gapMinutes !== null && items[0].gapMinutes >= 0, 'time gap computed');
    const monthly = await service.monthlyReversalCounts(TENANT);
    assert.deepEqual(monthly, [{ repName: 'بيتر مجدي', count: 1 }]);

    // Settled trip: refused.
    const settledPayment = await anyDb
      .insertInto('customer_payments')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        customer_id: CUSTOMER,
        amount: 100,
        payment_channel: 'cash',
        note: 'سند تحصيل (#COL-261226-0009)',
        van_trip_id: 55,
        rep_id: REP,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    await anyDb
      .updateTable('van_sales_trips')
      .set({ status: 'settled', settlement_status: 'settled' })
      .where('id', '=', 55)
      .execute();
    await expectCode(
      service.reverseFieldCollection(
        TENANT,
        ACCOUNT,
        Number(settledPayment.id),
        { supervisorPassword: 'supervisor-pass-1', reason: 'غلط' },
        adminAuth,
      ),
      'TRIP_ALREADY_SETTLED',
      'settled trip',
    );

    console.log('van-payment-reversal-audit: all assertions passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
