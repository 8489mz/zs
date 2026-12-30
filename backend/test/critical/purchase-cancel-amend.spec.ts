import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchasesWriteService } from '../../src/modules/purchases/services/purchases-write.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * Purchase cancel & amend (INV-PURCHASE-CANCEL-AMEND).
 *
 * Correcting a POSTED purchase invoice is cancel + reissue in ONE
 * transaction through the canonical cancel/create cores — never an
 * in-place edit. The shared upfront guard refuses when downstream
 * activity already consumed the invoice (settled payment, closed
 * paying shift, outbound stock movement, posted stock count, closed
 * accounting period), naming the purchase-return / adjustment way out.
 *
 * WHAT THIS PINS, driving the REAL PurchasesWriteService +
 * IdempotencyService + AccountingPostingService on PGlite (fresh
 * database per case; audit captured, query service stubbed for the
 * response envelope only):
 * - Credit happy path: original cancelled, replacement posted and
 *   linked via amended_from_purchase_id, stock/WAC/supplier balance
 *   equal the replacement, reversal + new journals exist, one combined
 *   audit row; idempotent replay returns the same replacement; a
 *   second amend of the cancelled original is refused.
 * - Cash happy path: treasury legs net to the replacement total.
 * - Each block (paid, closed shift, outbound sale, posted count,
 *   closed period): eligibility reports it and amend refuses with the
 *   specific code, original still posted.
 * - Create-failure rollback: an invalid replacement product leaves the
 *   original posted with stock and supplier balance untouched.
 * - Reason required; non-admin without manager PIN refused.
 * - Source pins: routes, guard helper shared by cancel + amend, the
 *   invariant entry exists exactly once.
 */

const admin = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'boss',
  permissions: ['canEditInvoices', 'canDiscount'],
} as unknown as AuthContext;
const cashier = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'cashier',
  userId: 2,
  username: 'cashier-a',
  permissions: ['canEditInvoices'],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    CREATE TABLE tenants (id text PRIMARY KEY);
    INSERT INTO tenants VALUES ('t1');
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, is_active boolean DEFAULT true, location_type text, name text);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text, is_active boolean DEFAULT true,
      password_hash text, password_salt text, default_branch_id bigint);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
      name_ar text DEFAULT '', name_en text DEFAULT '', is_active boolean DEFAULT true,
      allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false, account_group text DEFAULT '',
      is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false);
    CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
      bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
      inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
      cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
      purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
      lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text,
      period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigserial PRIMARY KEY, tenant_id text, name text, code text,
      start_date date, end_date date, status text DEFAULT 'open', closing_entry_id bigint,
      net_profit_loss numeric DEFAULT 0, total_revenue numeric DEFAULT 0, total_expense numeric DEFAULT 0,
      retained_earnings_account_id bigint, closed_at timestamptz, closed_by bigint, closing_notes text,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint,
      status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint,
      posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint,
      reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text,
      dedup_key text, cash_flow_category text);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint,
      tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
      partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text,
      stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0,
      item_type text, item_kind text, style_code text, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0,
      default_location_id bigint, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, updated_at timestamptz);
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text,
      multiplier numeric, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE suppliers (id bigint, tenant_id text, name text, is_active boolean DEFAULT true, balance numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, entry_type text,
      amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE supplier_payment_schedules (id bigserial PRIMARY KEY, tenant_id text, purchase_id bigint,
      paid_amount numeric DEFAULT 0, status text DEFAULT 'active', updated_by bigint, updated_at timestamptz);
    CREATE TABLE supplier_bills (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, supplier_id bigint,
      supplier_invoice_no text, normalized_invoice_number text, status text DEFAULT 'posted');
    CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, partner_type text,
      partner_id bigint, payment_type text, payment_id bigint, invoice_type text, invoice_id bigint,
      allocated_amount numeric, allocation_date date, notes text, created_by bigint);
    CREATE TABLE purchases (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, supplier_id bigint,
      payment_type text, cash_source text, subtotal numeric, discount numeric DEFAULT 0, tax_amount numeric, total numeric, paid_amount numeric DEFAULT 0,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-01',
      grn_id bigint, po_id bigint, lifecycle_status text, matched_status text, three_way_match_status text, status text DEFAULT 'posted',
      prices_include_tax boolean DEFAULT false, tax_rate numeric DEFAULT 0,
      landed_cost_applied_at timestamptz, landed_cost_total numeric DEFAULT 0, landed_cost_allocation_method text, landed_cost_notes text,
      supplier_invoice_no text, amended_from_purchase_id bigint, duplicate_override_reason text, duplicate_overridden_by bigint, note text,
      required_date date, currency text, company_name text, contact_id bigint, shipping_address_id bigint,
      cost_center_id bigint, project_id bigint, import_project_id bigint, terms_template text,
      cancel_reason text, cancelled_by bigint, cancelled_at timestamptz, updated_at timestamptz);
    CREATE TABLE purchase_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, purchase_id bigint, product_id bigint,
      product_name text, unit_name text, category_id bigint,
      qty numeric, bonus_qty numeric DEFAULT 0, unit_cost numeric, unit_multiplier numeric DEFAULT 1, line_total numeric,
      location_id bigint, batch_number text, grn_line_id bigint, grni_amount numeric,
      allocated_landed_cost numeric, landed_unit_cost numeric,
      received_qty numeric, serials text, po_item_id bigint);
    CREATE TABLE purchase_attachments (id bigserial PRIMARY KEY, tenant_id text, account_id text, purchase_id bigint,
      file_name text, file_url text, file_size bigint, file_type text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE purchase_landed_costs (id bigserial PRIMARY KEY, tenant_id text, purchase_id bigint, cost_type text,
      description text, amount numeric, vendor_id bigint, allocation_method text);
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text,
      invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, note text,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-02');
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric,
      reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint,
      import_receipt_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_count_sessions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      branch_id bigint, location_id bigint, status text, note text, counted_by bigint, approved_by bigint,
      posted_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_count_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, session_id bigint,
      product_id bigint, product_name text, expected_qty numeric, counted_qty numeric, variance_qty numeric,
      reason text, note text, posted_at timestamptz);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, serial_number text,
      imei_2 text, status text, product_id bigint, purchase_id bigint, purchase_item_id bigint,
      location_id bigint, branch_id bigint, updated_at timestamptz, notes text, cost_price numeric);
    CREATE TABLE pharmacy_drugs (id bigserial PRIMARY KEY, tenant_id text, product_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint,
      location_id bigint, quantity numeric DEFAULT 0, batch_number text, expiry_date date, unit_cost numeric,
      status text, supplier_name text, notes text, updated_at timestamptz);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      location_id bigint, quantity numeric DEFAULT 0, batch_number text, expiry_date date, unit_cost numeric,
      status text, supplier_name text, notes text, updated_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text,
      amount numeric, note text, reference_type text, reference_id bigint, return_document_id bigint,
      branch_id bigint, location_id bigint, created_by bigint, cashier_shift_id bigint,
      payment_channel text, chart_account_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      opened_by bigint, status text, branch_id bigint, location_id bigint, expected_cash numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text NOT NULL,
      idempotency_key text NOT NULL, operation_type text NOT NULL, status text NOT NULL, request_hash text NOT NULL,
      document_id text, response_payload text, error_code text, created_by_user_id bigint,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), completed_at timestamptz,
      UNIQUE (tenant_id, account_id, idempotency_key, operation_type));
    INSERT INTO accounting_settings VALUES
      (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
    INSERT INTO settings VALUES ('t1','currency','EGP');
    INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
    INSERT INTO stock_locations (id, tenant_id, branch_id, is_active, name) VALUES (1,'t1',NULL,true,'Main');
    INSERT INTO suppliers (id, tenant_id, name, is_active, balance) VALUES (9,'t1','Supplier',true,0);
    INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price, default_location_id, is_active, track_serials)
      VALUES (10,'t1','a1','Widget',0,0,1,true,false);
  `);
  for (const code of [1110, 1111, 1120, 1130, 1140, 1150, 2110, 2120, 4100, 5100, 5190, 7290]) {
    await pg.query('INSERT INTO accounting_accounts(id,tenant_id,code,is_tax) VALUES ($1,$2,$3,$4)', [
      code,
      't1',
      String(code),
      code === 1150 || code === 2120,
    ]);
  }
  return { pg, db };
}

function makeServices(db: Kysely<Database>, auditTitles: string[], auditDetails: string[] = []): PurchasesWriteService {
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const auditStub = {
    log: async () => undefined,
    logWithExecutor: async (_trx: unknown, title: string, details?: string) => {
      auditTitles.push(title);
      if (details) auditDetails.push(details);
    },
  };
  const queryStub = {
    getPurchaseById: async (id: number) => ({ purchase: { id, status: 'posted' } }),
    listPurchases: async () => ({ purchases: [] }),
  };
  return new PurchasesWriteService(
    db,
    new TransactionHelper(),
    auditStub as never,
    new PurchasesFinanceService(),
    queryStub as never,
    posting,
    new IdempotencyService(db),
  );
}

function purchasePayload(overrides: Record<string, unknown> = {}): never {
  return {
    supplierId: 9,
    paymentType: 'credit',
    supplierInvoiceNo: 'INV-1',
    discount: 0,
    taxRate: 0,
    pricesIncludeTax: false,
    locationId: 1,
    items: [{ productId: 10, qty: 10, bonusQty: 0, cost: 11, unitName: 'قطعة', unitMultiplier: 1, locationId: 1 }],
    ...overrides,
  } as never;
}

async function createOriginal(svc: PurchasesWriteService, overrides: Record<string, unknown> = {}): Promise<number> {
  const result = await svc.createPurchase(purchasePayload(overrides), admin, `create-${Math.random()}`);
  return Number(result.purchaseId);
}

function amendBody(
  replacementOverrides: Record<string, unknown> = {},
  bodyOverrides: Record<string, unknown> = {},
): never {
  return {
    reason: 'سعر التكلفة كان غلط',
    managerPin: '',
    replacement: purchasePayload({
      items: [{ productId: 10, qty: 8, bonusQty: 0, cost: 12, unitName: 'قطعة', unitMultiplier: 1, locationId: 1 }],
      ...replacementOverrides,
    }),
    ...bodyOverrides,
  } as never;
}

async function scalar(db: Kysely<Database>, query: ReturnType<typeof sql>): Promise<number> {
  const result = await query.execute(db);
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return Number(row?.value ?? 0);
}

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.equal((error as { code?: string }).code, code, `expected ${code}, got ${String(error)}`);
    return;
  }
  assert.fail(`expected rejection ${code}`);
}

async function main(): Promise<void> {
  // Case 1: credit happy path + replay + double amend + audit.
  {
    const { pg, db } = await makeDb();
    try {
      const auditTitles: string[] = [];
      const svc = makeServices(db, auditTitles);
      const originalId = await createOriginal(svc);
      assert.equal(await scalar(db, sql`select balance as value from suppliers where id = 9`), 110);
      const eligibility = await svc.getPurchaseAmendEligibility(originalId, admin);
      assert.deepEqual(eligibility, { amendable: true, blockedCode: null, blockedReason: null });

      const result = await svc.amendPurchase(originalId, amendBody(), admin, 'amend-key-1');
      const newId = Number(result.purchaseId);
      assert.ok(newId > 0 && newId !== originalId, 'replacement is a new invoice');
      assert.equal(result.cancelledPurchaseId, originalId);
      assert.equal(result.amendedFromPurchaseId, originalId);

      const rows = await sql<{ id: string; status: string; amended_from_purchase_id: string | null; total: string }>`
        select id, status, amended_from_purchase_id, total from purchases order by id`.execute(db);
      assert.equal(rows.rows.length, 2);
      assert.equal(rows.rows[0].status, 'cancelled');
      assert.equal(rows.rows[1].status, 'posted');
      assert.equal(Number(rows.rows[1].amended_from_purchase_id), originalId);
      assert.equal(Number(rows.rows[1].total), 96);
      assert.equal(await scalar(db, sql`select stock_qty as value from products where id = 10`), 8);
      assert.equal(await scalar(db, sql`select cost_price as value from products where id = 10`), 12);
      assert.equal(await scalar(db, sql`select balance as value from suppliers where id = 9`), 96);
      // Original journal + its mirror reversal + replacement journal.
      assert.equal(
        await scalar(db, sql`select count(*) as value from journal_entries where source_type = 'purchase'`),
        2,
      );
      assert.equal(
        await scalar(db, sql`select count(*) as value from journal_entries where reversal_of_entry_id is not null`),
        1,
      );
      assert.deepEqual(
        auditTitles.filter((title) => title.includes('تصحيح')),
        ['تصحيح فاتورة شراء (إلغاء وإعادة إصدار)'],
      );

      // Idempotent replay: same key + same body returns the same replacement.
      const replay = await svc.amendPurchase(originalId, amendBody(), admin, 'amend-key-1');
      assert.equal(Number(replay.purchaseId), newId);
      assert.equal(await scalar(db, sql`select count(*) as value from purchases`), 2);

      // Double amend of the cancelled original is refused.
      await rejectsWith(
        svc.amendPurchase(originalId, amendBody(), admin, 'amend-key-2'),
        'PURCHASE_AMEND_ALREADY_CANCELLED',
      );
      const blocked = await svc.getPurchaseAmendEligibility(originalId, admin);
      assert.equal(blocked.amendable, false);
      assert.equal(blocked.blockedCode, 'PURCHASE_AMEND_ALREADY_CANCELLED');
    } finally {
      await pg.close();
    }
  }

  // Case 2: cash happy path nets the treasury to the replacement.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = makeServices(db, []);
      const originalId = await createOriginal(svc, {
        paymentType: 'cash',
        supplierInvoiceNo: 'INV-CASH',
        items: [{ productId: 10, qty: 5, cost: 20, unitName: 'قطعة', unitMultiplier: 1, locationId: 1 }],
      });
      const result = await svc.amendPurchase(
        originalId,
        amendBody({
          paymentType: 'cash',
          supplierInvoiceNo: 'INV-CASH',
          items: [{ productId: 10, qty: 4, cost: 20, unitName: 'قطعة', unitMultiplier: 1, locationId: 1 }],
        }),
        admin,
        'amend-cash-1',
      );
      assert.ok(Number(result.purchaseId) > 0);
      assert.equal(await scalar(db, sql`select stock_qty as value from products where id = 10`), 4);
      assert.equal(
        await scalar(
          db,
          sql`select coalesce(sum(amount),0) as value from treasury_transactions where reference_type = 'purchase'`,
        ),
        -80,
      );
    } finally {
      await pg.close();
    }
  }

  // Cases 3-7: each block refuses amend + eligibility, original posted.
  const blockCases: Array<{
    name: string;
    cash?: boolean;
    mutate: (db: Kysely<Database>, originalId: number) => Promise<void>;
    code: string;
  }> = [
    {
      name: 'paid',
      mutate: async (db, id) => {
        await sql`update purchases set paid_amount = 10 where id = ${id}`.execute(db);
      },
      code: 'PURCHASE_AMEND_HAS_PAYMENT',
    },
    {
      name: 'closed shift',
      cash: true,
      mutate: async (db, id) => {
        await sql`insert into cashier_shifts (id, tenant_id, account_id, opened_by, status, branch_id, location_id)
          values (5,'t1','a1',1,'closed',null,1)`.execute(db);
        await sql`insert into treasury_transactions (tenant_id, account_id, txn_type, amount, note, reference_type, reference_id, cashier_shift_id)
          values ('t1','a1','purchase',-110,'paid','purchase',${id},5)`.execute(db);
      },
      code: 'PURCHASE_AMEND_SHIFT_CLOSED',
    },
    {
      name: 'outbound sale',
      mutate: async (db) => {
        await sql`insert into stock_movements (tenant_id, account_id, product_id, movement_type, qty, before_qty, after_qty, reason, note, reference_type, reference_id, location_id)
          values ('t1','a1',10,'sale',-2,10,8,'sale','sale','sale',77,1)`.execute(db);
      },
      code: 'PURCHASE_AMEND_GOODS_CONSUMED',
    },
    {
      name: 'posted stock count',
      mutate: async (db) => {
        await sql`insert into stock_count_sessions (id, tenant_id, account_id, doc_no, location_id, status, note, posted_at)
          values (1,'t1','a1','CNT-1',1,'posted','', '2026-10-02')`.execute(db);
        await sql`insert into stock_count_items (tenant_id, account_id, session_id, product_id, product_name, expected_qty, counted_qty, variance_qty, reason, note, posted_at)
          values ('t1','a1',1,10,'Widget',10,10,0,'','','2026-10-02')`.execute(db);
      },
      code: 'PURCHASE_AMEND_STOCK_COUNT_POSTED',
    },
    {
      name: 'closed period',
      mutate: async (db) => {
        await sql`update accounting_settings set lock_date_all = '2999-01-01' where tenant_id = 't1'`.execute(db);
      },
      code: 'PURCHASE_AMEND_PERIOD_CLOSED',
    },
  ];
  for (const blockCase of blockCases) {
    const { pg, db } = await makeDb();
    try {
      const svc = makeServices(db, []);
      const originalId = await createOriginal(
        svc,
        blockCase.cash ? { paymentType: 'cash', supplierInvoiceNo: 'INV-BLK' } : {},
      );
      await blockCase.mutate(db, originalId);
      const eligibility = await svc.getPurchaseAmendEligibility(originalId, admin);
      assert.equal(eligibility.amendable, false, `${blockCase.name}: eligibility blocked`);
      assert.equal(eligibility.blockedCode, blockCase.code, `${blockCase.name}: eligibility code`);
      assert.ok(eligibility.blockedReason && eligibility.blockedReason.length > 10, `${blockCase.name}: Arabic reason`);
      await rejectsWith(
        svc.amendPurchase(
          originalId,
          amendBody(blockCase.cash ? { paymentType: 'cash', supplierInvoiceNo: 'INV-BLK' } : {}),
          admin,
          `amend-block-${blockCase.name}`,
        ),
        blockCase.code,
      );
      const status = await sql<{ status: string }>`select status from purchases where id = ${originalId}`.execute(db);
      assert.equal(status.rows[0].status, 'posted', `${blockCase.name}: original untouched`);
      assert.equal(await scalar(db, sql`select count(*) as value from purchases`), 1);
    } finally {
      await pg.close();
    }
  }

  // Case 8: create failure rolls the cancellation back.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = makeServices(db, []);
      const originalId = await createOriginal(svc);
      await rejectsWith(
        svc.amendPurchase(
          originalId,
          amendBody({
            items: [{ productId: 999, qty: 1, cost: 5, unitName: 'قطعة', unitMultiplier: 1, locationId: 1 }],
          }),
          admin,
          'amend-rollback-1',
        ),
        'PRODUCT_NOT_FOUND',
      );
      const status = await sql<{ status: string }>`select status from purchases where id = ${originalId}`.execute(db);
      assert.equal(status.rows[0].status, 'posted', 'original stays posted after rollback');
      assert.equal(await scalar(db, sql`select stock_qty as value from products where id = 10`), 10);
      assert.equal(await scalar(db, sql`select balance as value from suppliers where id = 9`), 110);
      assert.equal(await scalar(db, sql`select count(*) as value from purchases`), 1);
    } finally {
      await pg.close();
    }
  }

  // Case 9: reason required, manager door, eligibility 404.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = makeServices(db, []);
      const originalId = await createOriginal(svc);
      await rejectsWith(
        svc.amendPurchase(originalId, amendBody({}, { reason: '  ' }), admin, 'amend-noreason'),
        'PURCHASE_AMEND_REASON_REQUIRED',
      );
      await rejectsWith(svc.amendPurchase(originalId, amendBody(), cashier, 'amend-nopin'), 'MANAGER_AUTH_REQUIRED');
      await rejectsWith(svc.getPurchaseAmendEligibility(424242, admin), 'PURCHASE_NOT_FOUND');
      const status = await sql<{ status: string }>`select status from purchases where id = ${originalId}`.execute(db);
      assert.equal(status.rows[0].status, 'posted');
    } finally {
      await pg.close();
    }
  }

  // Case 9b: supplier-invoice-number gate on create + duplicate
  // confirmation audit + legacy amend exception.
  {
    const { pg, db } = await makeDb();
    try {
      const auditDetails: string[] = [];
      const svc = makeServices(db, [], auditDetails);
      await rejectsWith(
        svc.createPurchase(purchasePayload({ supplierInvoiceNo: undefined }), admin, 'gate-credit-1'),
        'SUPPLIER_INVOICE_NO_REQUIRED',
      );
      await rejectsWith(
        svc.createPurchase(
          purchasePayload({ paymentType: 'cash', supplierInvoiceNo: undefined }),
          admin,
          'gate-cash-1',
        ),
        'SUPPLIER_INVOICE_NO_CONFIRMATION_REQUIRED',
      );
      assert.equal(await scalar(db, sql`select count(*) as value from purchases`), 0, 'gate refusals write nothing');
      const cashId = await createOriginal(svc, {
        paymentType: 'cash',
        supplierInvoiceNo: undefined,
        confirmedNoSupplierInvoiceNo: true,
      });
      assert.ok(cashId > 0, 'cash with explicit no-invoice confirmation posts');
      const creditNoNoId = await createOriginal(svc, {
        paymentType: 'credit',
        supplierInvoiceNo: undefined,
        confirmedNoSupplierInvoiceNo: true,
      });
      assert.ok(creditNoNoId > 0, 'credit with explicit no-invoice confirmation posts and audits');
      assert.ok(
        auditDetails.some((d) => d.includes('بدون فاتورة مورد بتأكيد صريح')),
        'cash no-invoice confirmation is audited',
      );
      await sql`update purchases set created_at = NOW() where id = ${cashId}`.execute(db);
      // Same supplier + same total (110) inside 30 days: suspicious
      // duplicate needs explicit confirmation, and confirming is audited.
      await rejectsWith(
        svc.createPurchase(purchasePayload({ supplierInvoiceNo: 'INV-2' }), admin, 'gate-dup-1'),
        'SUSPICIOUS_VENDOR_BILL',
      );
      const dupId = await createOriginal(svc, {
        supplierInvoiceNo: 'INV-2',
        confirmedDuplicateWarning: true,
      });
      assert.ok(dupId > 0, 'confirmed suspicious duplicate posts');
      assert.ok(
        auditDetails.some((d) => d.includes('اشتباه تكرار')),
        'duplicate-warning confirmation is audited with the match',
      );
    } finally {
      await pg.close();
    }
  }
  {
    const { pg, db } = await makeDb();
    try {
      const auditDetails: string[] = [];
      const svc = makeServices(db, [], auditDetails);
      const originalId = await createOriginal(svc, { supplierInvoiceNo: 'INV-LEGACY' });
      // Simulate a pre-gate legacy invoice with no supplier number.
      await sql`update purchases set supplier_invoice_no = null where id = ${originalId}`.execute(db);
      // Switching supplier without a number is a new payable: gates.
      await rejectsWith(
        svc.amendPurchase(
          originalId,
          amendBody({ supplierId: 999, supplierInvoiceNo: undefined }),
          admin,
          'amend-legacy-switch',
        ),
        'SUPPLIER_INVOICE_NO_REQUIRED',
      );
      // Same supplier + same payment type + still no number: the
      // documented legacy exception lets the correction through and
      // records itself in the combined audit row.
      const result = await svc.amendPurchase(
        originalId,
        amendBody({ supplierInvoiceNo: undefined }),
        admin,
        'amend-legacy-1',
      );
      assert.ok(Number(result.purchaseId) > 0, 'legacy no-number amend is not trapped');
      assert.ok(
        auditDetails.some((d) => d.includes('استثناء فاتورة قديمة بدون رقم فاتورة مورد')),
        'legacy exception is recorded in audit',
      );
    } finally {
      await pg.close();
    }
  }

  // Case 10: source pins.
  {
    const controller = readFileSync(resolve(__dirname, '../../src/modules/purchases/purchases.controller.ts'), 'utf8');
    assert.ok(controller.includes("'purchases/:id/amend'"), 'amend route exists');
    assert.ok(controller.includes("'purchases/:id/amend-eligibility'"), 'eligibility route exists');
    const cancelSource = readFileSync(
      resolve(__dirname, '../../src/modules/purchases/services/purchases-write-cancel.service.ts'),
      'utf8',
    );
    assert.ok(cancelSource.includes('assertPurchaseCancelAmendAllowed'), 'cancel uses the shared guard');
    assert.ok(cancelSource.includes('cancelPurchaseInTransaction'), 'cancel core extracted');
    const amendSource = readFileSync(
      resolve(__dirname, '../../src/modules/purchases/services/purchases-write-amend.service.ts'),
      'utf8',
    );
    assert.ok(amendSource.includes("operationType: 'purchase_amend'"), 'amend reservation type');
    assert.ok(amendSource.includes('createPurchaseInTransaction'), 'amend reuses the create core');
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(invariants.split('INV-PURCHASE-CANCEL-AMEND').length - 1 >= 1, true, 'invariant entry exists');
    const entryLines = invariants.split('\n').filter((line) => line.startsWith('- INV-PURCHASE-CANCEL-AMEND'));
    assert.equal(entryLines.length, 1, 'invariant entry exactly once');
    const gateLines = invariants
      .split('\n')
      .filter(
        (line) => line.startsWith('- INV-') && line.split(' ')[1] === 'INV-PURCHASE-SUPPLIER-INVOICE-NUMBER-GATE',
      );
    assert.equal(gateLines.length, 1, 'supplier-invoice-number gate invariant exactly once');
  }

  console.log('purchase-cancel-amend: all cases passed');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
