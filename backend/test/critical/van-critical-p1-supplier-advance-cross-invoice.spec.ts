/*
 * van-critical-p1-supplier-advance-cross-invoice.spec.ts —
 * van-critical P1 items 4 + 5.
 *
 * ITEM 4 (supplier advance): advance-ness was taken from the client
 * flag with no default cap (overdraft_limit NULL = uncapped), and a
 * flagged payment against a live payable left the payable open to be
 * paid again. Now: advance-ness is server-derived from the locked
 * supplier balance (advance iff balance <= 0), the default cap with
 * no owner-set limit is 0, and a flagged payment against a live
 * payable settles it immediately in the same transaction.
 *
 * ITEM 5 (cross-document supplier invoice): the stocked purchase
 * path and the non-stock supplier-bill path each checked invoice
 * uniqueness only inside their own table. Now one shared check sees
 * both tables for the same tenant + supplier + normalized number
 * (existing normalization: trim / uppercase / collapsed whitespace;
 * leading zeros stay significant). Exclusions keep each path's
 * existing rules: purchases exclude status 'cancelled'; supplier
 * bills have no status exclusion (no cancel/delete path).
 *
 * Drives the REAL PurchasesWriteService / SupplierBillsService on
 * PGlite (fresh database per case). Each case fails if its fix is
 * removed.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchasesQueryService } from '../../src/modules/purchases/services/purchases-query.service';
import { PurchasesWriteService } from '../../src/modules/purchases/services/purchases-write.service';
import { SupplierBillsService } from '../../src/modules/purchases/services/supplier-bills.service';
import { invalidateTenantTimezoneCache } from '../../src/common/utils/tenant-timezone.util';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';

const ADMIN = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['accounts', 'purchases'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, normal_balance text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, notes text, metadata jsonb, is_active boolean DEFAULT true, updated_at timestamptz, supplier_type text, overdraft_limit numeric);
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, supplier_id bigint, amount numeric, is_advance boolean DEFAULT false, applied_amount numeric DEFAULT 0, payment_channel text, instapay_address text, note text, branch_id bigint, location_id bigint, payment_date timestamptz, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_payment_schedules (id bigint PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, purchase_id bigint, installment_no int, due_date text, amount numeric, paid_amount numeric DEFAULT 0, status text, note text, paid_at timestamptz, created_by bigint, updated_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE supplier_payment_schedule_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, schedule_id bigint, supplier_id bigint, amount numeric, payment_channel text, instapay_address text, note text, created_by bigint, created_by_name text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_bills (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, doc_no text, bill_date date, total numeric, note text, status text, supplier_invoice_no text, normalized_invoice_number text, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_bill_lines (id bigserial PRIMARY KEY, tenant_id text, account_id text, bill_id bigint, description text, chart_account_id bigint, amount numeric, sort_order int);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, supplier_id bigint, payment_type text, subtotal numeric, discount numeric DEFAULT 0, tax_amount numeric, total numeric, paid_amount numeric DEFAULT 0, branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-01', grn_id bigint, po_id bigint, lifecycle_status text, three_way_match_status text, status text DEFAULT 'posted', prices_include_tax boolean DEFAULT false, tax_rate numeric DEFAULT 0, supplier_invoice_no text, note text);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock numeric DEFAULT 0, is_active boolean DEFAULT true, item_type text, item_kind text, style_code text, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, default_location_id bigint);
    CREATE TABLE product_units (id bigint PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric, is_base_unit boolean);
    CREATE TABLE product_location_stock (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, quantity numeric DEFAULT 0, qty numeric DEFAULT 0);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, payment_channel text, return_document_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text, idempotency_key text, operation_type text, status text, document_id text, response_payload text, request_hash text, error_code text, created_by_user_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), completed_at timestamptz);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, opened_by bigint, status text, branch_id bigint, location_id bigint, opening_cash numeric, opening_note text, expected_cash numeric, counted_cash numeric, variance numeric, close_note text, closed_by bigint, created_at timestamptz DEFAULT NOW(), closed_at timestamptz);
  `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>, currency = 'EGP'): Promise<void> {
  const anyDb = db as any;
  invalidateTenantTimezoneCache(TENANT);
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb
    .insertInto('settings')
    .values([
      { tenant_id: TENANT, key: 'currency', value: currency },
      { tenant_id: TENANT, key: 'timezone', value: 'Africa/Cairo' },
    ])
    .execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: currency, exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  for (const [id, code, accountType] of [
    [1110, '1110', 'asset'],
    [1120, '1120', 'asset'],
    [1130, '1130', 'asset'],
    [1185, '1185', 'asset'],
    [2110, '2110', 'liability'],
    [6600, '6600', 'expense'],
    [6700, '6700', 'expense'],
    [6900, '6900', 'expense'],
  ] as Array<[number, string, string]>) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({
        id,
        tenant_id: TENANT,
        code,
        name_ar: code,
        account_type: accountType,
        normal_balance: 'debit',
        is_active: true,
      })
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
      supplier_payable_account_id: 2110,
    })
    .execute();
  await anyDb
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'الفرع الرئيسي', default_stock_location_id: 10 })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 10,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'المخزن الرئيسي',
      location_type: 'internal_warehouse',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('products')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, name: 'صنف للبيع', stock: 50, is_active: true })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, product_id: 1, location_id: 10, quantity: 50 })
    .execute();
}

function buildServices(db: Kysely<Database>): { bills: SupplierBillsService; write: PurchasesWriteService } {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const finance = new PurchasesFinanceService();
  const query = new PurchasesQueryService(db);
  const idempotency = new IdempotencyService(db);
  const tx = new TransactionHelper();
  const audit = new AuditService(db);
  return {
    bills: new SupplierBillsService(db, tx, audit, finance, posting, idempotency),
    write: new PurchasesWriteService(db, tx, audit, finance, query, posting, idempotency),
  };
}

/* Journal lines of one posted entry, keyed by account code. */
async function journalLinesByCode(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Array<{ code: string; debit: number; credit: number }>> {
  const anyDb = db as any;
  const rows = await anyDb
    .selectFrom('journal_entry_lines as l')
    .innerJoin('journal_entries as j', 'j.id', 'l.journal_entry_id')
    .innerJoin('accounting_accounts as a', 'a.id', 'l.account_id')
    .select(['a.code', 'l.debit', 'l.credit'])
    .where('j.source_type', '=', sourceType)
    .where('j.source_id', '=', sourceId)
    .where('j.status', '=', 'posted')
    .orderBy('a.code', 'asc')
    .execute();
  return rows.map((row: any) => ({ code: String(row.code), debit: Number(row.debit), credit: Number(row.credit) }));
}

async function supplierBalance(db: Kysely<Database>, supplierId: number): Promise<number> {
  const anyDb = db as any;
  const row = await anyDb
    .selectFrom('suppliers')
    .select('balance')
    .where('id', '=', supplierId)
    .executeTakeFirstOrThrow();
  return Number(row.balance);
}

async function expectReject(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: any = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected rejection with ${code}, got success`);
  assert.equal(
    String((caught as any).code || ''),
    code,
    `expected ${code}, got ${(caught as any).code}: ${(caught as any).message}`,
  );
}

async function seedSupplier(
  db: Kysely<Database>,
  row: { id: number; balance: number; overdraftLimit?: number | null },
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('suppliers')
    .values({
      id: row.id,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: `مورد ${row.id}`,
      phone: '020',
      balance: row.balance,
      is_active: true,
      overdraft_limit: row.overdraftLimit ?? null,
    })
    .execute();
}

async function main(): Promise<void> {
  // ITEM 4a: the client flag cannot create an advance against a live
  // payable — flagged overpay rejects, flagged in-balance payment
  // settles the payable immediately (ledger -amount, Dr 2110).
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await seedSupplier(db, { id: 1, balance: 300, overdraftLimit: 1000 });
      const { write } = buildServices(db);
      await expectReject(
        write.createSupplierPayment(
          { supplierId: 1, amount: 500, paymentChannel: 'cash', isAdvance: true } as any,
          ADMIN,
        ),
        'SUPPLIER_OVERPAYMENT',
      );
      assert.equal(await supplierBalance(db, 1), 300, 'flagged overpay must not touch the payable');
      assert.equal(
        (await anyDb.selectFrom('supplier_payments').select(['id']).execute()).length,
        0,
        'flagged overpay writes no payment row',
      );
      const result = await write.createSupplierPayment(
        { supplierId: 1, amount: 200, paymentChannel: 'cash', isAdvance: true } as any,
        ADMIN,
      );
      assert.equal((result as any).ok, true);
      assert.equal(await supplierBalance(db, 1), 100, 'flagged payment deducts the payable immediately');
      const payment = await anyDb
        .selectFrom('supplier_payments')
        .select(['id', 'is_advance'])
        .executeTakeFirstOrThrow();
      assert.equal((payment as any).is_advance, false, 'server-derived: settlement, not advance');
      const ledger = await anyDb
        .selectFrom('supplier_ledger')
        .select(['entry_type', 'amount', 'balance_after'])
        .execute();
      assert.equal(ledger.length, 1);
      assert.equal(Number(ledger[0].amount), -200);
      assert.equal(Number(ledger[0].balance_after), 100);
      const lines = await journalLinesByCode(db, 'supplier_payment', Number((payment as any).id));
      assert.deepEqual(lines, [
        { code: '1110', debit: 0, credit: 200 },
        { code: '2110', debit: 200, credit: 0 },
      ]);
    } finally {
      await db.destroy();
    }
    console.log('  item4a flagged payment settles live payable 300 -> 100; flagged overpay rejected passed');
  }

  // ITEM 4b: default cap 0 — no owner-set limit, no advance; with a
  // limit the advance is cumulative-capped at it.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await seedSupplier(db, { id: 1, balance: 0, overdraftLimit: null });
      const { write } = buildServices(db);
      await expectReject(
        write.createSupplierPayment(
          { supplierId: 1, amount: 100, paymentChannel: 'cash', isAdvance: true } as any,
          ADMIN,
        ),
        'SUPPLIER_ADVANCE_OVER_LIMIT',
      );
      assert.equal(
        (await anyDb.selectFrom('supplier_payments').select(['id']).execute()).length,
        0,
        'default-cap refusal writes nothing',
      );
      await anyDb.updateTable('suppliers').set({ overdraft_limit: 150 }).where('id', '=', 1).execute();
      const result = await write.createSupplierPayment(
        { supplierId: 1, amount: 100, paymentChannel: 'cash', isAdvance: true } as any,
        ADMIN,
      );
      assert.equal((result as any).ok, true);
      assert.equal(await supplierBalance(db, 1), 0, 'a true advance leaves the zero payable at 0');
      const payment = await anyDb
        .selectFrom('supplier_payments')
        .select(['id', 'is_advance'])
        .executeTakeFirstOrThrow();
      assert.equal((payment as any).is_advance, true);
      const lines = await journalLinesByCode(db, 'supplier_payment', Number((payment as any).id));
      assert.deepEqual(lines, [
        { code: '1110', debit: 0, credit: 100 },
        { code: '1185', debit: 100, credit: 0 },
      ]);
      await expectReject(
        write.createSupplierPayment(
          { supplierId: 1, amount: 100, paymentChannel: 'cash', isAdvance: true } as any,
          ADMIN,
        ),
        'SUPPLIER_ADVANCE_OVER_LIMIT',
      );
    } finally {
      await db.destroy();
    }
    console.log('  item4b default cap 0 refuses; explicit limit 150 allows 100 then cumulative-caps passed');
  }

  // ITEM 5a: a stocked purchase invoice blocks the same number as a
  // non-stock supplier bill (normalized: trim/case/collapsed spaces);
  // a cancelled purchase does not block; another supplier is free;
  // leading zeros stay significant ('001' does not block '01').
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await seedSupplier(db, { id: 1, balance: 0 });
      await seedSupplier(db, { id: 2, balance: 0 });
      await anyDb
        .insertInto('purchases')
        .values([
          {
            id: 11,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            doc_no: 'PUR-11',
            supplier_id: 1,
            payment_type: 'credit',
            subtotal: 500,
            tax_amount: 0,
            total: 500,
            status: 'posted',
            supplier_invoice_no: ' inv  100 ',
          },
          {
            id: 12,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            doc_no: 'PUR-12',
            supplier_id: 1,
            payment_type: 'credit',
            subtotal: 500,
            tax_amount: 0,
            total: 500,
            status: 'cancelled',
            supplier_invoice_no: 'INV 200',
          },
          {
            id: 13,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            doc_no: 'PUR-13',
            supplier_id: 1,
            payment_type: 'credit',
            subtotal: 500,
            tax_amount: 0,
            total: 500,
            status: 'posted',
            supplier_invoice_no: '001',
          },
        ])
        .execute();
      const { bills } = buildServices(db);
      const line = [{ description: 'خدمة', accountId: 6600, amount: 100 }];
      await expectReject(
        bills.createSupplierBill(
          { supplierId: 1, supplierInvoiceNo: 'INV 100', lines: line } as any,
          ADMIN,
          'xdoc-key-1',
        ),
        'SUPPLIER_BILL_DUPLICATE_INVOICE_NO',
      );
      assert.equal(
        (await anyDb.selectFrom('supplier_bills').select(['id']).execute()).length,
        0,
        'cross-document duplicate writes no bill',
      );
      assert.equal(await supplierBalance(db, 1), 0, 'cross-document duplicate does not raise the payable');
      const afterCancelled = await bills.createSupplierBill(
        { supplierId: 1, supplierInvoiceNo: 'inv 200', lines: line } as any,
        ADMIN,
        'xdoc-key-2',
      );
      assert.equal((afterCancelled as any).ok, true, 'a cancelled purchase does not block the number');
      const otherSupplier = await bills.createSupplierBill(
        { supplierId: 2, supplierInvoiceNo: 'INV 100', lines: line } as any,
        ADMIN,
        'xdoc-key-3',
      );
      assert.equal((otherSupplier as any).ok, true, 'the same number for another supplier is free');
      const leadingZeros = await bills.createSupplierBill(
        { supplierId: 1, supplierInvoiceNo: '01', lines: line } as any,
        ADMIN,
        'xdoc-key-4',
      );
      assert.equal((leadingZeros as any).ok, true, "'01' is distinct from the purchase '001'");
    } finally {
      await db.destroy();
    }
    console.log('  item5a purchase blocks same-number bill; cancelled/other-supplier/leading-zeros free passed');
  }

  // ITEM 5b: a non-stock supplier bill blocks the same number as a
  // stocked purchase invoice.
  {
    const { db } = await makeDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      await seedSupplier(db, { id: 1, balance: 100 });
      await anyDb
        .insertInto('supplier_bills')
        .values({
          id: 21,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          supplier_id: 1,
          doc_no: 'SPB-21',
          total: 100,
          status: 'posted',
          supplier_invoice_no: 'SB 300',
          normalized_invoice_number: 'SB 300',
        })
        .execute();
      await anyDb
        .updateTable('products')
        .set({ item_type: 'service', default_location_id: 10 })
        .where('id', '=', 1)
        .execute();
      const { write } = buildServices(db);
      await expectReject(
        write.createPurchase(
          {
            supplierId: 1,
            paymentType: 'credit',
            discount: 0,
            taxRate: 0,
            supplierInvoiceNo: ' sb  300 ',
            items: [{ productId: 1, qty: 1, cost: 100, locationId: 10 }],
          } as any,
          ADMIN,
        ),
        'DUPLICATE_VENDOR_BILL',
      );
      assert.equal(
        (await anyDb.selectFrom('purchases').select(['id']).execute()).length,
        0,
        'cross-document duplicate writes no purchase',
      );
    } finally {
      await db.destroy();
    }
    console.log('  item5b supplier bill blocks same-number purchase passed');
  }

  console.log('van-critical-p1 supplier advance + cross-document invoice checks passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
