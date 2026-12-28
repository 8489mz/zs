/*
 * INV-VAN-LATE-DISCOUNT-ADJUSTMENT (2026-12-26, Emad live: the rep
 * could not apply the agreed discount because the cap blocked it,
 * issued the invoice at full price and collected less cash — 1000
 * invoiced, 950 collected — so the drawer showed a shortage that
 * was really a missed discount): a posted van invoice is never
 * edited. The supervisor grants the missed discount AFTER the sale
 * as its own linked document (van_late_discounts) with supervisor
 * password + mandatory reason: Dr sales-discount 4300 against the
 * exact leg the sale debited (rep custody for the cash part,
 * customer receivable for the credit part), the trip counters drop
 * by the same parts so expected cash no longer shortages, the
 * customer subledger credits only the credit part, and an audit
 * row names the actor. Open unsubmitted trip only; cumulative
 * discounts never exceed the invoice total; a retry with the same
 * clientTxId returns the first document instead of posting twice.
 * Pins on PGlite with the real service + accounting posting.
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
import { VanLateDiscountService } from '../../src/modules/delivery-reps/services/van-late-discount.service';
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
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, metadata jsonb, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, van_trip_id bigint, gps_lat numeric, gps_lng numeric, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric, payment_channel text, note text, branch_id bigint, location_id bigint, created_by bigint, transfer_reference text, transfer_receipt_url text, transfer_review_status text, van_trip_id bigint, rep_id bigint, client_tx_id text, gps_lat numeric, gps_lng numeric, created_at timestamptz DEFAULT NOW(), received_at timestamptz);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, business_day date, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, payment_type text, payment_channel text, subtotal numeric, discount numeric DEFAULT 0, total numeric, paid_amount numeric DEFAULT 0, status text, branch_id bigint, location_id bigint, sale_origin text, van_trip_id bigint, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_late_discounts (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, sale_id bigint NOT NULL, van_trip_id bigint NOT NULL, rep_id bigint, customer_id bigint, amount numeric NOT NULL, cash_amount numeric NOT NULL DEFAULT 0, credit_amount numeric NOT NULL DEFAULT 0, electronic_amount numeric NOT NULL DEFAULT 0, reason text NOT NULL, approved_by bigint, journal_entry_id bigint, client_tx_id text, created_at timestamptz DEFAULT NOW());
    CREATE UNIQUE INDEX uq_van_late_discounts_client_tx ON van_late_discounts(tenant_id, client_tx_id) WHERE client_tx_id IS NOT NULL;
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, total numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
  `);
  return db;
}

async function seed(db: Kysely<Database>): Promise<{ cashSaleId: number; creditSaleId: number }> {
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
    [4300, '4300', 'revenue'],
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
      sales_discount_account_id: 4300,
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
  // Customer owes 10000 from the credit invoice below; the cash
  // invoice left no customer debt (rep collected 950 of 1000).
  await anyDb
    .insertInto('customers')
    .values({ id: CUSTOMER, tenant_id: TENANT, account_id: ACCOUNT, name: 'ماركت النور', balance: 10000 })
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
      sales_amount: 11000,
      cash_collected: 1000,
      credit_sales: 10000,
    })
    .execute();
  const cashSale = await anyDb
    .insertInto('sales')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: 'VAN-261226-0001',
      customer_id: CUSTOMER,
      customer_name: 'ماركت النور',
      payment_type: 'cash',
      payment_channel: 'cash',
      subtotal: 1000,
      total: 1000,
      status: 'completed',
      branch_id: 1,
      location_id: VAN,
      sale_origin: 'van_sale',
      van_trip_id: 55,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  const creditSale = await anyDb
    .insertInto('sales')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: 'VAN-261226-0002',
      customer_id: CUSTOMER,
      customer_name: 'ماركت النور',
      payment_type: 'credit',
      payment_channel: 'credit',
      subtotal: 10000,
      total: 10000,
      status: 'completed',
      branch_id: 1,
      location_id: VAN,
      sale_origin: 'van_sale',
      van_trip_id: 55,
    })
    .returning(['id'])
    .executeTakeFirstOrThrow();
  await anyDb
    .insertInto('customer_ledger')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      customer_id: CUSTOMER,
      entry_type: 'sale_credit',
      amount: 10000,
      balance_after: 10000,
      note: 'فاتورة بيع آجل ميدانية (#VAN-261226-0002)',
      reference_type: 'sale',
      reference_id: Number(creditSale.id),
      van_trip_id: 55,
    })
    .execute();
  return { cashSaleId: Number(cashSale.id), creditSaleId: Number(creditSale.id) };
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
    const { cashSaleId, creditSaleId } = await seed(db);
    const accounting = new AccountingPostingService(new AccountingTenantFoundationService());
    const auditCalls: any[] = [];
    const auditStub: any = {
      logWithExecutor: async (_trx: any, action: string, details: string, actor: any, opts: any) => {
        auditCalls.push({ action, details, actor, opts });
      },
    };
    const service = new VanLateDiscountService(db, auditStub, accounting);
    const saleBefore = await anyDb.selectFrom('sales').selectAll().where('id', '=', cashSaleId).executeTakeFirst();

    // Reason + password are mandatory; wrong password moves nothing.
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        cashSaleId,
        { amount: 50, supervisorPassword: 'supervisor-pass-1', reason: ' ' },
        adminAuth,
      ),
      'LATE_DISCOUNT_REASON_REQUIRED',
      'missing reason',
    );
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        cashSaleId,
        { amount: 50, supervisorPassword: 'wrong-pass-9', reason: 'خصم متفق عليه' },
        adminAuth,
      ),
      'MANAGER_AUTH_INVALID',
      'wrong supervisor password',
    );
    // More than the invoice total is refused naming the remainder.
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        cashSaleId,
        { amount: 1500, supervisorPassword: 'supervisor-pass-1', reason: 'خصم متفق عليه' },
        adminAuth,
      ),
      'LATE_DISCOUNT_EXCEEDS_INVOICE',
      'amount above invoice total',
    );

    // Discountable list shows both open-trip invoices with remainder.
    const discountable = await service.listDiscountableInvoices(TENANT);
    assert.equal(discountable.length, 2);
    assert.equal(discountable.find((row: any) => row.id === cashSaleId)?.remaining, 1000);

    // Cash invoice: 1000 invoiced, 950 collected, grant the missed 50.
    const result = await service.grantLateDiscount(
      TENANT,
      ACCOUNT,
      cashSaleId,
      {
        amount: 50,
        supervisorPassword: 'supervisor-pass-1',
        reason: 'خصم متفق عليه والمندوب معرفش يعمله عشان سقف الخصم',
        clientTxId: 'late-discount-tx-1',
      },
      adminAuth,
    );
    assert.equal(result.ok, true);
    assert.equal(result.cashAmount, 50);
    assert.equal(result.creditAmount, 0);
    assert.equal(result.remaining, 950);

    const trip = await anyDb
      .selectFrom('van_sales_trips')
      .select(['sales_amount', 'cash_collected', 'credit_sales'])
      .where('id', '=', 55)
      .executeTakeFirst();
    assert.equal(Number(trip.cash_collected), 950, 'expected cash drops to what the rep actually collected');
    assert.equal(Number(trip.sales_amount), 10950, 'net sales drop by the granted discount');
    assert.equal(Number(trip.credit_sales), 10000);

    const cust = await anyDb.selectFrom('customers').select(['balance']).where('id', '=', CUSTOMER).executeTakeFirst();
    assert.equal(Number(cust.balance), 10000, 'cash discount never touches customer debt');

    const saleAfter = await anyDb.selectFrom('sales').selectAll().where('id', '=', cashSaleId).executeTakeFirst();
    assert.deepEqual(
      { ...saleAfter, created_at: undefined },
      { ...saleBefore, created_at: undefined },
      'original invoice row untouched',
    );

    const journal = await anyDb
      .selectFrom('journal_entries')
      .selectAll()
      .where('source_type', '=', 'van_late_discount')
      .where('source_id', '=', result.id)
      .executeTakeFirst();
    assert.ok(journal, 'late discount journal posted');
    const lines = await anyDb
      .selectFrom('journal_entry_lines')
      .selectAll()
      .where('journal_entry_id', '=', journal.id)
      .execute();
    const debit = lines.reduce((sum: number, l: any) => sum + Number(l.debit || 0), 0);
    const credit = lines.reduce((sum: number, l: any) => sum + Number(l.credit || 0), 0);
    assert.equal(debit, 50);
    assert.equal(credit, 50);
    const discountLine = lines.find((l: any) => Number(l.debit || 0) === 50);
    assert.equal(Number(discountLine.account_id), 4300, 'Dr sales discount 4300');
    const custodyLine = lines.find((l: any) => Number(l.credit || 0) === 50);
    assert.equal(Number(custodyLine.account_id), 1130, 'Cr rep custody pool 1130');
    assert.equal(custodyLine.partner_type, 'none');
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].opts.eventCode, 'VAN_LATE_DISCOUNT_GRANTED');

    // Retry with the same clientTxId returns the first document.
    const retry = await service.grantLateDiscount(
      TENANT,
      ACCOUNT,
      cashSaleId,
      {
        amount: 50,
        supervisorPassword: 'supervisor-pass-1',
        reason: 'خصم متفق عليه والمندوب معرفش يعمله عشان سقف الخصم',
        clientTxId: 'late-discount-tx-1',
      },
      adminAuth,
    );
    assert.equal(retry.id, result.id);
    const tripAfterRetry = await anyDb
      .selectFrom('van_sales_trips')
      .select(['cash_collected'])
      .where('id', '=', 55)
      .executeTakeFirst();
    assert.equal(Number(tripAfterRetry.cash_collected), 950, 'retry never double-posts');

    // Credit invoice: 10000 invoiced, agreed 9000 — debt drops by 1000.
    const creditResult = await service.grantLateDiscount(
      TENANT,
      ACCOUNT,
      creditSaleId,
      {
        amount: 1000,
        supervisorPassword: 'supervisor-pass-1',
        reason: 'خصم متفق عليه والمندوب معرفش يعمله عشان سقف الخصم',
        clientTxId: 'late-discount-tx-2',
      },
      adminAuth,
    );
    assert.equal(creditResult.creditAmount, 1000);
    assert.equal(creditResult.cashAmount, 0);
    const custAfter = await anyDb
      .selectFrom('customers')
      .select(['balance'])
      .where('id', '=', CUSTOMER)
      .executeTakeFirst();
    assert.equal(Number(custAfter.balance), 9000, 'customer debt drops by the granted discount');
    const ledgerRows = await anyDb
      .selectFrom('customer_ledger')
      .selectAll()
      .where('entry_type', '=', 'van_late_discount')
      .execute();
    assert.equal(ledgerRows.length, 1);
    assert.equal(Number(ledgerRows[0].amount), -1000);
    const tripAfterCredit = await anyDb
      .selectFrom('van_sales_trips')
      .select(['credit_sales', 'cash_collected'])
      .where('id', '=', 55)
      .executeTakeFirst();
    assert.equal(Number(tripAfterCredit.credit_sales), 9000);
    assert.equal(Number(tripAfterCredit.cash_collected), 950);

    // Cumulative cap: only 950 remains discountable on the cash invoice.
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        cashSaleId,
        { amount: 951, supervisorPassword: 'supervisor-pass-1', reason: 'خصم تاني' },
        adminAuth,
      ),
      'LATE_DISCOUNT_EXCEEDS_INVOICE',
      'cumulative cap',
    );

    // Reversals page carries the late discounts with actor + reason.
    const reversals = new VanPaymentReversalService(db, auditStub, accounting);
    const items = await reversals.listReversals(TENANT, { type: 'late_discount' });
    assert.equal(items.length, 2);
    assert.equal(items[0].kind, 'late_discount');
    assert.equal(items[0].repName, 'بيتر مجدي');
    assert.equal(items[0].actorName, 'المشرف');
    assert.match(items[0].reason, /سقف الخصم/);

    // بند 4: a PENDING field return blocks the grant (100 invoice +
    // pending return + late discount could pay out 140). After the
    // return is rejected the same grant succeeds.
    await anyDb
      .insertInto('van_field_returns')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'FR-PENDING-1',
        trip_id: 55,
        rep_id: REP,
        customer_id: CUSTOMER,
        sale_id: cashSaleId,
        status: 'pending_approval',
        return_reason: 'customer_request',
        refund_method: 'cash',
        total_amount: 100,
        items_json: '[]',
      })
      .execute();
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        cashSaleId,
        { amount: 10, supervisorPassword: 'supervisor-pass-1', reason: 'خصم متأخر' },
        adminAuth,
      ),
      'SALE_HAS_PENDING_RETURN',
      'pending return blocks late discount',
    );
    const discountableAfterPending = await service.listDiscountableInvoices(TENANT);
    assert.ok(
      !discountableAfterPending.some((row: any) => Number(row.id) === Number(cashSaleId)),
      'pending-return invoice leaves the discountable list',
    );
    await anyDb
      .updateTable('van_field_returns')
      .set({ status: 'rejected' })
      .where('doc_no', '=', 'FR-PENDING-1')
      .execute();
    const afterReject = await service.grantLateDiscount(
      TENANT,
      ACCOUNT,
      cashSaleId,
      {
        amount: 10,
        supervisorPassword: 'supervisor-pass-1',
        reason: 'خصم متأخر بعد رفض المرتجع',
        clientTxId: 'late-discount-tx-3',
      },
      adminAuth,
    );
    assert.equal(afterReject.amount, 10, 'grant succeeds once the return is decided');

    // Claude PR94 remaining item 1: an OFFICE return (return_documents,
    // generic /returns) already moved the money — a late discount after
    // it double-relieves the same invoice (cash 1000, office return
    // 1000, late 400). Grant refuses, the invoice leaves the
    // discountable list, and trip counters do not move. A return
    // document in ANOTHER tenant on the same invoice id does not block.
    const officeSale = await anyDb
      .insertInto('sales')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'VAN-261228-1000',
        customer_id: CUSTOMER,
        customer_name: 'ماركت النور',
        payment_type: 'cash',
        payment_channel: 'cash',
        subtotal: 1000,
        total: 1000,
        status: 'completed',
        branch_id: 1,
        location_id: VAN,
        sale_origin: 'van_sale',
        van_trip_id: 55,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();
    const officeSaleId = Number(officeSale.id);
    await anyDb
      .insertInto('return_documents')
      .values({
        tenant_id: 'other-tenant',
        account_id: ACCOUNT,
        doc_no: 'ZR-OTHER',
        return_type: 'sale',
        invoice_id: officeSaleId,
        settlement_mode: 'refund',
        refund_method: 'cash',
        total: 1000,
      })
      .execute();
    assert.ok(
      (await service.listDiscountableInvoices(TENANT)).some((row: any) => Number(row.id) === officeSaleId),
      'another tenant return document does not hide the invoice',
    );
    await anyDb
      .insertInto('return_documents')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'ZR-OFFICE-1000',
        return_type: 'sale',
        invoice_id: officeSaleId,
        settlement_mode: 'refund',
        refund_method: 'cash',
        total: 1000,
      })
      .execute();
    assert.ok(
      !(await service.listDiscountableInvoices(TENANT)).some((row: any) => Number(row.id) === officeSaleId),
      'office-returned invoice leaves the discountable list',
    );
    const countersBeforeOfficeBlock = await anyDb
      .selectFrom('van_sales_trips')
      .select(['sales_amount', 'cash_collected', 'credit_sales'])
      .where('id', '=', 55)
      .executeTakeFirst();
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        officeSaleId,
        { amount: 400, supervisorPassword: 'supervisor-pass-1', reason: 'خصم بعد مرتجع مكتب' },
        adminAuth,
      ),
      'SALE_HAS_OFFICE_RETURN',
      'office return blocks late discount',
    );
    const countersAfterOfficeBlock = await anyDb
      .selectFrom('van_sales_trips')
      .select(['sales_amount', 'cash_collected', 'credit_sales'])
      .where('id', '=', 55)
      .executeTakeFirst();
    assert.deepEqual(
      {
        sales: Number(countersAfterOfficeBlock.sales_amount),
        cash: Number(countersAfterOfficeBlock.cash_collected),
        credit: Number(countersAfterOfficeBlock.credit_sales),
      },
      {
        sales: Number(countersBeforeOfficeBlock.sales_amount),
        cash: Number(countersBeforeOfficeBlock.cash_collected),
        credit: Number(countersBeforeOfficeBlock.credit_sales),
      },
      'refused grant moves no trip counter',
    );
    const officeLateRows = await anyDb
      .selectFrom('van_late_discounts')
      .select(['id'])
      .where('sale_id', '=', officeSaleId)
      .execute();
    assert.equal(officeLateRows.length, 0, 'refused grant writes no late-discount document');

    // Settled trip: refused, correction is an accounting settlement.
    await anyDb
      .updateTable('van_sales_trips')
      .set({ status: 'settled', settlement_status: 'settled' })
      .where('id', '=', 55)
      .execute();
    await expectCode(
      service.grantLateDiscount(
        TENANT,
        ACCOUNT,
        cashSaleId,
        { amount: 10, supervisorPassword: 'supervisor-pass-1', reason: 'خصم متأخر' },
        adminAuth,
      ),
      'TRIP_ALREADY_SETTLED',
      'settled trip',
    );

    console.log('van-late-discount-adjustment: all assertions passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
