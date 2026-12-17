import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { VanReturnsService } from '../../src/modules/delivery-reps/services/van-returns.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * Van field-return approval refuses unlinked rows
 * (INV-VAN-RETURN-UNLINKED-UI-REMOVED, Round 9 P1 #7).
 *
 * THE GAP: the server has refused every NEW unlinked return at submit
 * since the linkage lock (RETURN_REQUIRES_SALE_ID), but approval kept
 * a legacy `else` branch for rows whose sale_id is NULL: it
 * re-validated the return against the rep's aggregate sales history
 * for the customer (total sold qty, highest net unit) and approved
 * it. Historical unlinked rows therefore still paid out — stock
 * restored, customer credited, journal posted — with no sale to
 * anchor the price, the quantity, or the refund legs. The form made
 * it worse by rendering the unlinked van-stock picker with working
 * "+ إضافة" buttons, so the refusal only surfaced as a toast on the
 * final click.
 *
 * THE RULE: approval fails closed on any row whose sale link is
 * missing — 400 RETURN_REQUIRES_SALE_ID (the same code submit uses),
 * thrown before any stock, balance, or journal work, so a historical
 * unlinked row can only be rejected by a supervisor, never approved.
 * The legacy aggregate-history branch is deleted, not bypassed.
 *
 * HARNESS: the real VanReturnsService + the real
 * AccountingPostingService on PGlite, same harness as
 * van-field-return-carton-qty.spec.ts (tenant foundation stubbed
 * no-op; the approval opens its own transaction on the injected
 * handle, so the PGlite single-connection hang does not apply).
 *
 * WHAT THIS PINS, driving the REAL approveFieldReturn:
 * - Case 1 (RED-proven): an unlinked return WITH full rep sales
 *   history (sold 2 cartons, asking 1 at the exact net unit, credit
 *   balance covering it) APPROVED pre-fix through the legacy branch
 *   and is now refused with RETURN_REQUIRES_SALE_ID; van stock is
 *   untouched and the row stays pending_approval.
 * - Case 2: an unlinked return with NO rep sales history is refused
 *   with RETURN_REQUIRES_SALE_ID — not the legacy
 *   NO_REP_SALES_HISTORY_FOR_RETURN the old branch threw.
 * - Case 3 (no-regression): a linked return of 1 carton from the
 *   same 2-carton sale still approves, stock 46 -> 58 pieces.
 * - Case 4: source + invariant pins.
 */

const auth = { tenantId: 't1', accountId: 'a1', role: 'admin', userId: 1, permissions: [] } as unknown as AuthContext;

async function makeDb(): Promise<{ pg: InstanceType<typeof PGlite>; db: Kysely<Database> }> {
  const pg = new PGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, rep_type text, permissions jsonb, metadata jsonb, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, allow_manual_entries boolean, is_control_account boolean, is_receivable boolean, is_payable boolean, is_inventory boolean);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, purchase_tax_account_id bigint, sales_tax_account_id bigint, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, cogs_account_id bigint, updated_at timestamptz);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text, closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint, subtotal numeric, discount numeric, tax_amount numeric, total numeric, paid_amount numeric, store_credit_used numeric, exchange_return_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, delivery_fee numeric, delivery_fee_mode text, service_charge numeric, tip_amount numeric, prices_include_tax boolean, sale_origin text, payment_type text, collection_status text, status text, delivery_rep_id bigint, van_trip_id bigint);
    CREATE TABLE sale_items (id bigint PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, product_name text, qty numeric, line_total numeric, cost_price numeric, unit_multiplier numeric, unit_name text, modifiers jsonb);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL,
      unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150),
      status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL,
      updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, payment_channel text, amount numeric);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric, reserved_qty numeric, cost_price numeric, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric, reserved_qty numeric, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, branch_id bigint, location_type text, is_active boolean);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, status text, van_location_id bigint, source_warehouse_id bigint, rep_id bigint, cash_collected numeric, cash_refunds numeric, returns_amount numeric, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    INSERT INTO accounting_settings (id, tenant_id, cash_account_id, bank_account_id, customer_receivable_account_id, inventory_account_id, sales_revenue_account_id, sales_tax_account_id, cogs_account_id, updated_at) VALUES (1, 't1', 10, 20, 30, 40, 60, 50, 80, NOW());
    INSERT INTO accounting_accounts VALUES
      (10, 't1', '1110', 'نقد', 'Cash', 'asset', true, false, NULL, true, false, false, false, false),
      (20, 't1', '1120', 'بنك', 'Bank', 'asset', true, false, NULL, true, false, false, false, false),
      (30, 't1', '1130', 'عملاء', 'Receivables', 'asset', true, false, NULL, true, false, true, false, false),
      (40, 't1', '1140', 'مخزون', 'Inventory', 'asset', true, false, NULL, true, false, false, false, true),
      (45, 't1', '4400', 'مردودات', 'Sales returns', 'revenue', true, false, NULL, true, false, false, false, false),
      (50, 't1', '2120', 'ضريبة', 'Tax', 'liability', true, false, NULL, true, false, false, true, false),
      (60, 't1', '4100', 'إيراد', 'Revenue', 'revenue', true, false, NULL, true, false, false, false, false),
      (70, 't1', '4300', 'خصم', 'Discount', 'revenue', true, false, NULL, true, false, false, false, false),
      (80, 't1', '5100', 'تكلفة', 'COGS', 'expense', true, false, NULL, true, false, false, false, false),
      (90, 't1', '7290', 'فروق تقريب', 'Rounding', 'expense', true, false, NULL, true, false, false, false, false);
  `);
  return { pg, db };
}

async function seedCurrency(db: Kysely<Database>, code: string): Promise<void> {
  await db
    .insertInto('settings' as never)
    .values({ tenant_id: 't1', key: 'currency', value: `"${code}"` } as never)
    .execute();
  await db
    .insertInto('currency_exchange_rates' as never)
    .values({ tenant_id: 't1', currency_code: code, exchange_rate: 1, is_base: true } as never)
    .execute();
}

function makeServices(db: Kysely<Database>): { posting: AccountingPostingService; returns: VanReturnsService } {
  const fakeFoundation: any = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  };
  const posting = new AccountingPostingService(fakeFoundation);
  const returns = new VanReturnsService(db as any, posting);
  return { posting, returns };
}

async function seedWorld(db: Kysely<Database>, opts: { withSale: boolean }): Promise<void> {
  await seedCurrency(db, 'EGP');
  await db
    .insertInto('stock_locations' as never)
    .values([
      {
        id: 900,
        tenant_id: 't1',
        account_id: 'a1',
        name: 'Van',
        branch_id: null,
        location_type: 'van_stock',
        is_active: true,
      },
      {
        id: 901,
        tenant_id: 't1',
        account_id: 'a1',
        name: 'Damaged',
        branch_id: null,
        location_type: 'damaged',
        is_active: true,
      },
    ] as never)
    .execute();
  await db
    .insertInto('products' as never)
    .values({
      id: 100,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'Widget',
      stock_qty: 46,
      reserved_qty: 0,
      cost_price: 8,
    } as never)
    .execute();
  await db
    .insertInto('product_location_stock' as never)
    .values({
      tenant_id: 't1',
      account_id: 'a1',
      product_id: 100,
      branch_id: null,
      location_id: 900,
      qty: 46,
      reserved_qty: 0,
    } as never)
    .execute();
  await db
    .insertInto('customers' as never)
    .values({
      id: 5,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'Shop',
      balance: 288,
    } as never)
    .execute();
  await db
    .insertInto('van_sales_trips' as never)
    .values({
      id: 1,
      tenant_id: 't1',
      account_id: 'a1',
      status: 'open',
      van_location_id: 900,
      source_warehouse_id: null,
      rep_id: 7,
      cash_collected: 1000,
      cash_refunds: 0,
      returns_amount: 0,
    } as never)
    .execute();
  if (!opts.withSale) return;
  await db
    .insertInto('sales' as never)
    .values({
      id: 1,
      tenant_id: 't1',
      doc_no: 'S-1',
      customer_id: 5,
      subtotal: 288,
      discount: 0,
      tax_amount: 0,
      total: 288,
      paid_amount: 0,
      store_credit_used: 0,
      exchange_return_id: null,
      branch_id: null,
      location_id: null,
      created_by: 1,
      created_at: new Date(),
      delivery_fee: 0,
      delivery_fee_mode: null,
      service_charge: 0,
      tip_amount: 0,
      prices_include_tax: false,
      sale_origin: 'van',
      payment_type: 'credit',
      collection_status: 'paid',
      status: 'posted',
      delivery_rep_id: null,
      van_trip_id: 1,
    } as never)
    .execute();
  await db
    .insertInto('sale_items' as never)
    .values({
      id: 10,
      sale_id: 1,
      tenant_id: 't1',
      product_id: 100,
      product_name: 'Widget',
      qty: 2,
      line_total: 288,
      cost_price: 96,
      unit_multiplier: 12,
      unit_name: 'كرتونة',
      modifiers: JSON.stringify([]),
    } as never)
    .execute();
}

async function seedReturn(
  db: Kysely<Database>,
  returnId: number,
  opts: {
    saleId: number | null;
    totalAmount: number;
    items: Array<{ productId: number; qty: number; unitPrice: number; saleItemId?: number }>;
  },
): Promise<void> {
  await db
    .insertInto('van_field_returns' as never)
    .values({
      id: returnId,
      tenant_id: 't1',
      account_id: 'a1',
      doc_no: `FR-${returnId}`,
      trip_id: 1,
      rep_id: 7,
      customer_id: 5,
      sale_id: opts.saleId,
      status: 'pending_approval',
      return_reason: 'customer_request',
      refund_method: 'credit',
      total_amount: opts.totalAmount,
      items_json: JSON.stringify(opts.items),
      notes: null,
      rejection_reason: null,
      approved_by: null,
      approved_at: null,
    } as never)
    .execute();
}

async function postSaleOn(db: Kysely<Database>, posting: AccountingPostingService, saleId: number): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await posting.postSale(trx as any, saleId, auth);
  });
}

async function locationQty(db: Kysely<Database>, locationId: number): Promise<number> {
  const rows = (await (db as any)
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('tenant_id', '=', 't1')
    .where('product_id', '=', 100)
    .where('location_id', '=', locationId)
    .execute()) as Array<{ qty: string }>;
  return rows.reduce((sum, row) => sum + Number(row.qty || 0), 0);
}

async function returnStatus(db: Kysely<Database>, returnId: number): Promise<string> {
  const row = (await (db as any)
    .selectFrom('van_field_returns')
    .select(['status'])
    .where('id', '=', returnId)
    .executeTakeFirst()) as { status: string } | undefined;
  return row?.status ?? '';
}

async function main(): Promise<void> {
  // Case 1: unlinked return WITH full rep sales history — the legacy
  // branch approved this (sold 2 cartons, asking 1 at the exact net
  // unit 144, credit balance 288 covering 144). Now refused.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { withSale: true });
      await seedReturn(db, 1, {
        saleId: null,
        totalAmount: 144,
        items: [{ productId: 100, qty: 1, unitPrice: 144 }],
      });
      await assert.rejects(async () => returns.approveFieldReturn('t1', 'a1', 1, 1), /RETURN_REQUIRES_SALE_ID/);
      assert.equal(await locationQty(db, 900), 46, 'refused return moves no stock');
      assert.equal(await returnStatus(db, 1), 'pending_approval', 'refused return stays pending for a human to reject');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: unlinked return with NO rep sales history — refused with
  // the same code, not the legacy NO_REP_SALES_HISTORY_FOR_RETURN.
  {
    const { pg, db } = await makeDb();
    try {
      const { returns } = makeServices(db);
      await seedWorld(db, { withSale: false });
      await seedReturn(db, 1, {
        saleId: null,
        totalAmount: 144,
        items: [{ productId: 100, qty: 1, unitPrice: 144 }],
      });
      await assert.rejects(async () => returns.approveFieldReturn('t1', 'a1', 1, 1), /RETURN_REQUIRES_SALE_ID/);
      assert.equal(await locationQty(db, 900), 46, 'refused return moves no stock');
      assert.equal(await returnStatus(db, 1), 'pending_approval', 'refused return stays pending for a human to reject');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: linked return still approves (no-regression on the
  // sale-linked path): 1 carton from the 2-carton sale -> stock
  // 46 -> 58 pieces.
  {
    const { pg, db } = await makeDb();
    try {
      const { posting, returns } = makeServices(db);
      await seedWorld(db, { withSale: true });
      await postSaleOn(db, posting, 1);
      await seedReturn(db, 1, {
        saleId: 1,
        totalAmount: 144,
        items: [{ productId: 100, qty: 1, unitPrice: 144, saleItemId: 10 }],
      });
      const approved = await returns.approveFieldReturn('t1', 'a1', 1, 1);
      assert.equal(approved.status, 'approved');
      assert.equal(await locationQty(db, 900), 58, 'van stock gains 12 pieces for 1 carton');
      assert.equal(await returnStatus(db, 1), 'approved');
    } finally {
      await db.destroy();
    }
  }

  // Case 4: source + invariant pins.
  {
    const here = __dirname;
    const approveSource = readFileSync(
      resolve(here, '../../src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts'),
      'utf8',
    );
    assert.ok(
      !approveSource.includes('NO_REP_SALES_HISTORY_FOR_RETURN'),
      'approval must not keep the legacy unlinked-history branch',
    );
    assert.ok(
      approveSource.includes('RETURN_REQUIRES_SALE_ID'),
      'approval must fail closed on a missing sale link with RETURN_REQUIRES_SALE_ID',
    );
    const invariants = readFileSync(resolve(here, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(
      invariants.split('INV-VAN-RETURN-UNLINKED-UI-REMOVED').length - 1,
      1,
      'the invariant entry must exist exactly once',
    );
  }

  console.log('Van field-return unlinked-approve tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
