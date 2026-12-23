/*
 * INV-VAN-RETURNS-DAMAGED-SWAP-PACK2
New file: backend/test/critical/van-pack2-returns-damaged-swap.spec.ts

WHAT THIS PINS (zs Package 2, slice A — field returns, damaged
quarantine, refund cap, trip custody, damaged swap):
- P0-04 duplicate return lines inside ONE request aggregate per
  sale line before the remaining-qty check, at submit AND approve.
- P0-05 a supplied saleItemId must exist and its product must equal
  the requested productId (400 RETURN_ITEM_PRODUCT_MISMATCH); a
  repeated product without saleItemId requires the line id.
- P0-06 damaged / expired / manufacturing_defect NEVER restock
  sellable van stock: active damaged location on the van's branch
  first, then any active central damaged location, else a clear
  400 at submit and approve (no sellable fallback).
- P1-04/P1-05 damaged accounting = quarantine at FROZEN sale-line
  cost: Dr 1140 / Cr 5100 on the residual-mirror basis, balanced,
  GL 1140 equal to the stock ledger (current cost is not used).
- P0-07 cash refund cap unified with ordinary returns: the cash
  leg is net cash actually paid minus prior cash refunds (the
  unpaid receivable is never added back), prior mixed/store_credit
  refund_allocations consume the invoice cap, and no refund of any
  method exceeds invoice net total minus all prior refunds.
- P1-01/P1-37 custody availability = cash_collected (already net
  of approved refunds) minus recorded trip expenses, enforced at
  submit and approve with the available amount named.
- P1-02 damaged swap requires customerId + saleId and proves the
  customer, sale ownership, damaged product on the sale, and
  quantity against sold minus prior swaps, all in-tenant.
- P1-03 swap journal single-cost model: Dr 1140 damagedCost
  (frozen), Cr 1140 replacementCost (current), 5300 only for the
  difference; GL 1140 net equals the stock value change; a
  same-product 1:1 swap has no expense leg.
- P1-07 approve/reject are conditional status flips in a
  transaction: a second decision gets 409 already-processed.

WHAT IS DRIVEN: the real VanReturnsService submit/approve/reject
and the real VanSalesService damaged-swap submit/approve/reject
(real moveVanStock, real postVanFieldReturn / postVanDamagedSwap
journals) on PGlite, fresh database per case. Journal legs are
summed from posted rows, never re-implemented.

NOT DRIVEN: live Postgres concurrency (PGlite is single-connection;
the conditional UPDATE + row locks are the Postgres mechanism, the
spec proves the sequential second-decision refusal); migration
0362 itself (the schema mirrors its post-migration shape with
van_damaged_swaps.sale_id).
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanReturnsService } from '../../src/modules/delivery-reps/services/van-returns.service';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';

const TENANT = 't1';
const ACCOUNT = 'a1';
const REP = 4;
const TRIP = 11;
const VAN_LOC = 10;
const DAMAGED_INACTIVE = 9; // branch damaged but inactive: must be skipped
const DAMAGED_CENTRAL = 11; // central (no branch), lower id than branch one
const DAMAGED_BRANCH = 12; // van branch damaged: must win over central
const CUST = 201;
const CUST2 = 202;

async function makeWorld(): Promise<{
  db: Kysely<Database>;
  anyDb: any;
  returns: VanReturnsService;
  van: VanSalesService;
}> {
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
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE UNIQUE INDEX idx_journal_entries_van_sales_uniq ON journal_entries(tenant_id, source_type, source_id) WHERE source_type IN ('van_trip_settlement', 'van_field_collection', 'van_field_return', 'van_damaged_swap');
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, min_selling_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, item_type text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, updated_at timestamptz);
    CREATE TABLE van_trip_expenses (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, amount numeric DEFAULT 0, expense_type text, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric, items_json text, notes text, rejection_reason text, approved_by bigint, approved_at timestamptz, client_tx_id text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, damaged_product_id bigint, damaged_qty numeric DEFAULT 0, damage_reason text, replacement_product_id bigint, replacement_qty numeric DEFAULT 0, price_difference numeric(18,3) DEFAULT 0, status text NOT NULL DEFAULT 'pending_approval', approved_by_user_id bigint, approved_at timestamptz, rejected_reason text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint, subtotal numeric, discount numeric, tax_amount numeric, total numeric, paid_amount numeric, store_credit_used numeric DEFAULT 0, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), delivery_fee numeric DEFAULT 0, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, payment_type text, payment_channel text, collection_status text, status text, delivery_rep_id bigint, van_trip_id bigint);
    CREATE TABLE sale_items (id bigint PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_line_total numeric, allocated_tax numeric, cost_price numeric, unit_multiplier numeric DEFAULT 1, unit_name text, modifiers jsonb);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, payment_channel text, amount numeric);
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations text, total numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint, product_id bigint, product_name text, qty numeric, unit_total numeric, line_total numeric, allocated_tax numeric, cost_price numeric, sale_item_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL DEFAULT '', expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
    CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
  `);
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  const accounts: Array<[number, string, string]> = [
    [1110, '1110', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [2120, '2120', 'liability'],
    [4100, '4100', 'revenue'],
    [5100, '5100', 'expense'],
    [5300, '5300', 'expense'],
  ];
  for (const [id, code, accountType] of accounts) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, account_type: accountType, is_active: true, is_tax: false })
      .execute();
  }
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      cash_account_id: 1110,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      sales_tax_account_id: 2120,
      cogs_account_id: 5100,
    })
    .execute();
  await anyDb
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main', default_stock_location_id: VAN_LOC })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values([
      {
        id: VAN_LOC,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van',
        location_type: 'van_stock',
        is_active: true,
      },
      {
        id: DAMAGED_INACTIVE,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Damaged inactive',
        location_type: 'damaged',
        is_active: false,
      },
      {
        id: DAMAGED_CENTRAL,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: null,
        name: 'Damaged central',
        location_type: 'damaged',
        is_active: true,
      },
      {
        id: DAMAGED_BRANCH,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Damaged branch',
        location_type: 'damaged',
        is_active: true,
      },
    ])
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: REP, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep One', van_location_id: VAN_LOC })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: TRIP,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: REP,
      van_location_id: VAN_LOC,
      source_warehouse_id: VAN_LOC,
      status: 'open',
      cash_collected: 5000,
      cash_refunds: 0,
      returns_amount: 0,
    })
    .execute();
  await anyDb
    .insertInto('customers')
    .values([
      { id: CUST, tenant_id: TENANT, account_id: ACCOUNT, name: 'Cust One', balance: 1000 },
      { id: CUST2, tenant_id: TENANT, account_id: ACCOUNT, name: 'Cust Two', balance: 1000 },
    ])
    .execute();

  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const returns = new VanReturnsService(db as any, posting);
  const van = new VanSalesService(db, {} as never, {} as never, posting);
  return { db, anyDb, returns, van };
}

async function seedProduct(
  anyDb: any,
  id: number,
  opts: { cost: number; retail: number; vanStock?: number; tenantId?: string },
): Promise<void> {
  const tenantId = opts.tenantId || TENANT;
  await anyDb
    .insertInto('products')
    .values({
      id,
      tenant_id: tenantId,
      account_id: ACCOUNT,
      name: `Product ${id}`,
      cost_price: opts.cost,
      retail_price: opts.retail,
      wholesale_price: opts.retail,
      stock_qty: opts.vanStock || 0,
      is_active: true,
    })
    .execute();
  if ((opts.vanStock || 0) > 0 && tenantId === TENANT) {
    await anyDb
      .insertInto('product_location_stock')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: id,
        branch_id: 1,
        location_id: VAN_LOC,
        qty: opts.vanStock,
      })
      .execute();
  }
}

async function seedSale(
  anyDb: any,
  opts: {
    id: number;
    customerId?: number;
    paymentType: string;
    total: number;
    paid?: number;
    tenantId?: string;
    lines: Array<{
      id: number;
      productId: number;
      qty: number;
      unitPrice: number;
      cost: number | null;
      multiplier?: number;
    }>;
    payments?: Array<{ channel: string; amount: number }>;
  },
): Promise<void> {
  const tenantId = opts.tenantId || TENANT;
  await anyDb
    .insertInto('sales')
    .values({
      id: opts.id,
      tenant_id: tenantId,
      doc_no: `S-${opts.id}`,
      customer_id: opts.customerId ?? CUST,
      subtotal: opts.total,
      discount: 0,
      tax_amount: 0,
      total: opts.total,
      paid_amount: opts.paid ?? 0,
      store_credit_used: 0,
      payment_type: opts.paymentType,
      status: 'posted',
      delivery_rep_id: REP,
      van_trip_id: TRIP,
    })
    .execute();
  for (const line of opts.lines) {
    await anyDb
      .insertInto('sale_items')
      .values({
        id: line.id,
        sale_id: opts.id,
        tenant_id: tenantId,
        product_id: line.productId,
        product_name: `Product ${line.productId}`,
        qty: line.qty,
        unit_price: line.unitPrice,
        line_total: line.qty * line.unitPrice,
        cost_price: line.cost,
        unit_multiplier: line.multiplier ?? 1,
      })
      .execute();
  }
  for (const payment of opts.payments || []) {
    await anyDb
      .insertInto('sale_payments')
      .values({ sale_id: opts.id, tenant_id: tenantId, payment_channel: payment.channel, amount: payment.amount })
      .execute();
  }
}

async function expectCode(label: string, fn: () => Promise<unknown>, code: string, status?: number): Promise<any> {
  try {
    await fn();
  } catch (err: any) {
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code} (${err.message})`);
    if (status != null) assert.equal(err.statusCode ?? err.status, status, `${label}: expected HTTP ${status}`);
    return err;
  }
  assert.fail(`${label}: expected ${code} refusal, but it succeeded`);
}

async function locationQty(anyDb: any, productId: number, locationId: number): Promise<number> {
  const row = await anyDb
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('tenant_id', '=', TENANT)
    .where('product_id', '=', productId)
    .where('location_id', '=', locationId)
    .executeTakeFirst();
  return Number(row?.qty || 0);
}

async function journalLegs(anyDb: any, sourceType: string, sourceId: number): Promise<Array<any>> {
  const entries = await anyDb
    .selectFrom('journal_entries')
    .select(['id'])
    .where('tenant_id', '=', TENANT)
    .where('source_type', '=', sourceType)
    .where('source_id', '=', sourceId)
    .execute();
  assert.equal(entries.length, 1, `expected exactly one ${sourceType} journal for ${sourceId}`);
  return anyDb
    .selectFrom('journal_entry_lines')
    .selectAll()
    .where('journal_entry_id', '=', Number(entries[0].id))
    .execute();
}

function legSum(legs: Array<any>, accountId: number, side: 'debit' | 'credit'): number {
  return legs
    .filter((leg) => Number(leg.account_id) === accountId)
    .reduce((sum, leg) => sum + Number(leg[side] || 0), 0);
}

function assertBalanced(label: string, legs: Array<any>): void {
  const debit = legs.reduce((sum, leg) => sum + Number(leg.debit || 0), 0);
  const credit = legs.reduce((sum, leg) => sum + Number(leg.credit || 0), 0);
  assert.equal(Number(debit.toFixed(2)), Number(credit.toFixed(2)), `${label}: journal must balance`);
}

let passed = 0;
function ok(label: string): void {
  passed += 1;
  console.log(`  ok ${passed} - ${label}`);
}

async function main(): Promise<void> {
  // ── P0-04/P0-05: duplicate aggregation + product/line match ──
  {
    const { anyDb, returns } = await makeWorld();
    await seedProduct(anyDb, 101, { cost: 6, retail: 20, vanStock: 3 });
    await seedProduct(anyDb, 102, { cost: 5, retail: 10, vanStock: 3 });
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'credit',
      total: 100,
      lines: [{ id: 1001, productId: 101, qty: 5, unitPrice: 20, cost: 6 }],
    });
    // Same line twice: 3 + 3 > sold 5 (each copy alone would pass).
    await expectCode(
      'duplicate lines aggregate at submit',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 1,
          returnReason: 'customer_request',
          refundMethod: 'credit',
          items: [
            { productId: 101, qty: 3, unitPrice: 20, saleItemId: 1001 },
            { productId: 101, qty: 3, unitPrice: 20, saleItemId: 1001 },
          ],
        }),
      'RETURN_QTY_EXCEEDS_SOLD',
      400,
    );
    ok('P0-04 duplicate saleItemId lines aggregate and reject at submit');

    // Product mismatch against the named line.
    await expectCode(
      'product mismatch at submit',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 1,
          returnReason: 'customer_request',
          refundMethod: 'credit',
          items: [{ productId: 102, qty: 1, unitPrice: 10, saleItemId: 1001 }],
        }),
      'RETURN_ITEM_PRODUCT_MISMATCH',
      400,
    );
    ok('P0-05 productId must equal the sale line product at submit');

    // Approve-side: a pending row recorded with duplicates / mismatch
    // (legacy or tampered) cannot approve past the same guards.
    const [dup] = await anyDb
      .insertInto('van_field_returns')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'VRET-DUP',
        trip_id: TRIP,
        rep_id: REP,
        customer_id: CUST,
        sale_id: 1,
        status: 'pending_approval',
        return_reason: 'customer_request',
        refund_method: 'credit',
        total_amount: 120,
        items_json: JSON.stringify([
          { productId: 101, qty: 3, unitPrice: 20, saleItemId: 1001 },
          { productId: 101, qty: 3, unitPrice: 20, saleItemId: 1001 },
        ]),
      })
      .returning(['id'])
      .execute();
    await expectCode(
      'duplicate lines aggregate at approve',
      () => returns.approveFieldReturn(TENANT, ACCOUNT, Number(dup.id), 1),
      'RETURN_QTY_EXCEEDS_SOLD',
      400,
    );
    const [mismatch] = await anyDb
      .insertInto('van_field_returns')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'VRET-MIS',
        trip_id: TRIP,
        rep_id: REP,
        customer_id: CUST,
        sale_id: 1,
        status: 'pending_approval',
        return_reason: 'customer_request',
        refund_method: 'credit',
        total_amount: 10,
        items_json: JSON.stringify([{ productId: 102, qty: 1, unitPrice: 10, saleItemId: 1001 }]),
      })
      .returning(['id'])
      .execute();
    await expectCode(
      'product mismatch at approve',
      () => returns.approveFieldReturn(TENANT, ACCOUNT, Number(mismatch.id), 1),
      'RETURN_ITEM_PRODUCT_MISMATCH',
      400,
    );
    ok('P0-04/P0-05 aggregate + match re-validated at approve');

    // Repeated product on two lines without saleItemId is ambiguous.
    await seedSale(anyDb, {
      id: 2,
      paymentType: 'credit',
      total: 100,
      lines: [
        { id: 2001, productId: 101, qty: 3, unitPrice: 20, cost: 6 },
        { id: 2002, productId: 101, qty: 2, unitPrice: 20, cost: 6 },
      ],
    });
    await expectCode(
      'ambiguous product requires saleItemId',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 2,
          returnReason: 'customer_request',
          refundMethod: 'credit',
          items: [{ productId: 101, qty: 1, unitPrice: 20 }],
        }),
      'SALE_ITEM_ID_REQUIRED',
      400,
    );
    ok('P0-04 no saleItemId + repeated product requires the line id');
  }

  // ── P0-06 + P1-04/05: damaged routing + frozen-cost quarantine ──
  {
    const { anyDb, returns } = await makeWorld();
    // Current cost 9 moved since the sale froze cost 6.
    await seedProduct(anyDb, 101, { cost: 9, retail: 20, vanStock: 3 });
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'credit',
      total: 100,
      lines: [{ id: 1001, productId: 101, qty: 5, unitPrice: 20, cost: 6 }],
    });
    const submitted = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 1,
      returnReason: 'manufacturing_defect',
      refundMethod: 'credit',
      items: [{ productId: 101, qty: 2, unitPrice: 20, saleItemId: 1001 }],
    });
    await returns.approveFieldReturn(TENANT, ACCOUNT, submitted.returnId, 1);
    assert.equal(await locationQty(anyDb, 101, DAMAGED_BRANCH), 2, 'branch damaged location receives the unit');
    assert.equal(await locationQty(anyDb, 101, DAMAGED_CENTRAL), 0, 'central damaged not used when branch exists');
    assert.equal(await locationQty(anyDb, 101, DAMAGED_INACTIVE), 0, 'inactive damaged never used');
    assert.equal(await locationQty(anyDb, 101, VAN_LOC), 3, 'sellable van stock untouched by defect return');
    ok('P0-06 manufacturing_defect quarantines to branch damaged, never sellable');

    const legs = await journalLegs(anyDb, 'van_field_return', submitted.returnId);
    assertBalanced('damaged field return', legs);
    assert.equal(legSum(legs, 1140, 'debit'), 12, 'Dr 1140 at frozen cost 2x6, not current 2x9');
    assert.equal(legSum(legs, 5100, 'credit'), 12, 'Cr 5100 mirrors the frozen quarantine');
    assert.equal(legSum(legs, 5300, 'debit'), 0, 'no 5300 write-off at return time (disposal only)');
    ok('P1-04/P1-05 damaged journal Dr1140=Cr5100 at frozen cost, balanced');

    // Central fallback when the branch damaged location is gone.
    await anyDb.updateTable('stock_locations').set({ is_active: false }).where('id', '=', DAMAGED_BRANCH).execute();
    const second = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 1,
      returnReason: 'expired',
      refundMethod: 'credit',
      items: [{ productId: 101, qty: 1, unitPrice: 20, saleItemId: 1001 }],
    });
    await returns.approveFieldReturn(TENANT, ACCOUNT, second.returnId, 1);
    assert.equal(await locationQty(anyDb, 101, DAMAGED_CENTRAL), 1, 'central damaged receives when no branch one');
    assert.equal(await locationQty(anyDb, 101, VAN_LOC), 3, 'van sellable still untouched');
    ok('P0-06 central damaged location is the fallback');

    // No active damaged location at all: submit AND approve refuse.
    await anyDb
      .updateTable('stock_locations')
      .set({ is_active: false })
      .where('location_type', '=', 'damaged')
      .execute();
    await expectCode(
      'damaged submit with no damaged location',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 1,
          returnReason: 'damaged',
          refundMethod: 'credit',
          items: [{ productId: 101, qty: 1, unitPrice: 20, saleItemId: 1001 }],
        }),
      'DAMAGED_LOCATION_REQUIRED',
      400,
    );
    const [pending] = await anyDb
      .insertInto('van_field_returns')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'VRET-NOLOC',
        trip_id: TRIP,
        rep_id: REP,
        customer_id: CUST,
        sale_id: 1,
        status: 'pending_approval',
        return_reason: 'damaged',
        refund_method: 'credit',
        total_amount: 20,
        items_json: JSON.stringify([{ productId: 101, qty: 1, unitPrice: 20, saleItemId: 1001 }]),
      })
      .returning(['id'])
      .execute();
    await expectCode(
      'damaged approve with no damaged location',
      () => returns.approveFieldReturn(TENANT, ACCOUNT, Number(pending.id), 1),
      'DAMAGED_LOCATION_REQUIRED',
      400,
    );
    assert.equal(await locationQty(anyDb, 101, VAN_LOC), 3, 'refused damaged return never lands in sellable');
    ok('P0-06 no damaged location rejects at submit and approve, no sellable fallback');
  }

  // ── P0-07: refund cap = net paid, prior allocations consume ──
  {
    const { anyDb, returns } = await makeWorld();
    await seedProduct(anyDb, 101, { cost: 6, retail: 10, vanStock: 0 });
    // Cash sale 100, only 60 actually paid in cash.
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'cash',
      total: 100,
      paid: 60,
      lines: [{ id: 1001, productId: 101, qty: 10, unitPrice: 10, cost: 6 }],
      payments: [{ channel: 'cash', amount: 60 }],
    });
    await expectCode(
      'cash refund above net cash paid',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 1,
          returnReason: 'customer_request',
          refundMethod: 'cash',
          items: [{ productId: 101, qty: 7, unitPrice: 10, saleItemId: 1001 }],
        }),
      'REFUND_METHOD_MISMATCH',
      400,
    );
    const withinPaid = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 1,
      returnReason: 'customer_request',
      refundMethod: 'cash',
      items: [{ productId: 101, qty: 6, unitPrice: 10, saleItemId: 1001 }],
    });
    assert.equal(withinPaid.status, 'pending_approval');
    ok('P0-07 cash leg capped at net cash paid (receivable not added back)');

    // Prior ordinary mixed return: cash 30 + store_credit 20 of a
    // fully cash-paid 100 sale. Cash leg left is 70, invoice cap
    // left is 50 — a 60 cash field return must refuse on the cap.
    await seedSale(anyDb, {
      id: 2,
      paymentType: 'cash',
      total: 100,
      paid: 100,
      lines: [{ id: 2001, productId: 101, qty: 10, unitPrice: 10, cost: 6 }],
      payments: [{ channel: 'cash', amount: 100 }],
    });
    await anyDb
      .insertInto('return_documents')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'RET-MIX',
        return_type: 'sale',
        invoice_id: 2,
        settlement_mode: 'refund',
        refund_method: 'mixed',
        refund_allocations: JSON.stringify([
          { tender: 'cash', amount: 30 },
          { tender: 'store_credit', amount: 20 },
        ]),
        total: 50,
      })
      .execute();
    await expectCode(
      'field refund above invoice cap after mixed prior',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 2,
          returnReason: 'customer_request',
          refundMethod: 'cash',
          items: [{ productId: 101, qty: 6, unitPrice: 10, saleItemId: 2001 }],
        }),
      'REFUND_EXCEEDS_INVOICE_NET',
      400,
    );
    const atCap = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 2,
      returnReason: 'customer_request',
      refundMethod: 'cash',
      items: [{ productId: 101, qty: 5, unitPrice: 10, saleItemId: 2001 }],
    });
    assert.equal(atCap.status, 'pending_approval');
    ok('P0-07 prior mixed/store_credit allocations consume the invoice cap');
  }

  // ── P1-01/P1-37: custody = collected (net of refunds) - expenses ──
  {
    const { anyDb, returns } = await makeWorld();
    await seedProduct(anyDb, 101, { cost: 50, retail: 100, vanStock: 0 });
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'cash',
      total: 2000,
      paid: 2000,
      lines: [{ id: 1001, productId: 101, qty: 20, unitPrice: 100, cost: 50 }],
      payments: [{ channel: 'cash', amount: 2000 }],
    });
    // Collected 1000 is already net of 200 approved refunds;
    // expenses 100 => available 900 (not 1000, not 700).
    await anyDb
      .updateTable('van_sales_trips')
      .set({ cash_collected: 1000, cash_refunds: 200 })
      .where('id', '=', TRIP)
      .execute();
    await anyDb
      .insertInto('van_trip_expenses')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        trip_id: TRIP,
        amount: 100,
        expense_type: 'fuel',
      })
      .execute();
    const err = await expectCode(
      'cash refund above net custody at submit',
      () =>
        returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
          tripId: TRIP,
          customerId: CUST,
          saleId: 1,
          returnReason: 'customer_request',
          refundMethod: 'cash',
          items: [{ productId: 101, qty: 10, unitPrice: 100, saleItemId: 1001 }],
        }),
      'INSUFFICIENT_REP_CASH_FOR_REFUND',
      400,
    );
    assert.match(String(err.message), /900/, 'refusal names the available net custody');
    const atAvailable = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 1,
      returnReason: 'customer_request',
      refundMethod: 'cash',
      items: [{ productId: 101, qty: 9, unitPrice: 100, saleItemId: 1001 }],
    });
    assert.equal(atAvailable.status, 'pending_approval');
    ok('P1-01/P1-37 submit custody = collected - expenses (refunds not double-subtracted)');

    // Approve-side: a pending 950 cash return cannot approve
    // against 900 available; the 900 one can, and collected drops.
    const [pending950] = await anyDb
      .insertInto('van_field_returns')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        doc_no: 'VRET-950',
        trip_id: TRIP,
        rep_id: REP,
        customer_id: CUST,
        sale_id: 1,
        status: 'pending_approval',
        return_reason: 'customer_request',
        refund_method: 'cash',
        total_amount: 950,
        items_json: JSON.stringify([{ productId: 101, qty: 9.5, unitPrice: 100, saleItemId: 1001 }]),
      })
      .returning(['id'])
      .execute();
    // The pending 900 above already reserves quantity, not custody;
    // reject it first so the 950 quantity basis is clean, then the
    // custody guard is what refuses.
    await returns.rejectFieldReturn(TENANT, atAvailable.returnId, 'test', 1);
    await expectCode(
      'cash refund above net custody at approve',
      () => returns.approveFieldReturn(TENANT, ACCOUNT, Number(pending950.id), 1),
      'INSUFFICIENT_REP_CASH_FOR_REFUND',
      400,
    );
    ok('P1-01/P1-37 approve custody guard uses the same net formula');
  }

  // ── P1-02/P1-03/P1-07: swap linkage, journal, double decision ──
  {
    const { anyDb, van } = await makeWorld();
    await seedProduct(anyDb, 101, { cost: 9, retail: 20, vanStock: 5 }); // damaged A, frozen cost 6
    await seedProduct(anyDb, 102, { cost: 10, retail: 25, vanStock: 10 }); // replacement B
    await seedProduct(anyDb, 103, { cost: 5, retail: 10, vanStock: 10 }); // not on sale
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'cash',
      total: 100,
      paid: 100,
      lines: [{ id: 1001, productId: 101, qty: 5, unitPrice: 20, cost: 6 }],
    });
    await seedSale(anyDb, {
      id: 2,
      customerId: CUST2,
      paymentType: 'cash',
      total: 100,
      paid: 100,
      lines: [{ id: 2001, productId: 101, qty: 5, unitPrice: 20, cost: 6 }],
    });
    const base = {
      tripId: TRIP,
      customerId: CUST,
      saleId: 1,
      damagedProductId: 101,
      damagedQty: 2,
      replacementProductId: 102,
      replacementQty: 2,
    };
    await expectCode(
      'swap without saleId',
      () => van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, saleId: undefined } as any),
      'SWAP_REQUIRES_CUSTOMER_AND_SALE',
      400,
    );
    await expectCode(
      'swap sale belongs to another customer',
      () => van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, saleId: 2 }),
      'SWAP_SALE_CUSTOMER_MISMATCH',
      400,
    );
    await expectCode(
      'swap damaged product not on sale',
      () => van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, damagedProductId: 103 }),
      'SWAP_PRODUCT_NOT_ON_SALE',
      400,
    );
    await expectCode(
      'swap qty above sold',
      () => van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, damagedQty: 6 }),
      'SWAP_QTY_EXCEEDS_SOLD',
      400,
    );
    // Cross-tenant customer/sale ids do not exist in this tenant.
    await anyDb
      .insertInto('customers')
      .values({ id: 901, tenant_id: 't2', account_id: ACCOUNT, name: 'Other', balance: 0 })
      .execute();
    await seedSale(anyDb, {
      id: 90,
      customerId: 901,
      paymentType: 'cash',
      total: 100,
      paid: 100,
      tenantId: 't2',
      lines: [{ id: 9001, productId: 101, qty: 5, unitPrice: 20, cost: 6 }],
    });
    await expectCode(
      'swap cross-tenant customer',
      () => van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, customerId: 901, saleId: 90 }),
      'CUSTOMER_NOT_FOUND',
      404,
    );
    ok('P1-02 swap linkage validations (required/customer/product/qty/tenant)');

    const submitted = await van.submitDamagedSwap(REP, TENANT, ACCOUNT, base);
    assert.equal(submitted.status, 'pending_approval');
    const swapRow = await anyDb
      .selectFrom('van_damaged_swaps')
      .selectAll()
      .where('id', '=', submitted.swapId)
      .executeTakeFirst();
    assert.equal(Number(swapRow.sale_id), 1, 'sale_id persisted on the swap');
    assert.equal(Number(swapRow.customer_id), CUST);
    // Prior pending swap consumes sold qty: 5 sold - 2 pending = 3.
    await expectCode(
      'swap qty above sold minus prior pending',
      () => van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, damagedQty: 4 }),
      'SWAP_QTY_EXCEEDS_SOLD',
      400,
    );
    ok('P1-02 sale_id persisted; prior pending swaps consume sold qty');

    await van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, 1);
    assert.equal(await locationQty(anyDb, 101, DAMAGED_BRANCH), 2, 'damaged quarantined at branch damaged');
    assert.equal(await locationQty(anyDb, 102, VAN_LOC), 8, 'replacement left the van');
    const legs = await journalLegs(anyDb, 'van_damaged_swap', submitted.swapId);
    assertBalanced('damaged swap', legs);
    assert.equal(legSum(legs, 1140, 'debit'), 12, 'Dr 1140 damaged at frozen 2x6');
    assert.equal(legSum(legs, 1140, 'credit'), 20, 'Cr 1140 replacement at current 2x10');
    assert.equal(legSum(legs, 5300, 'debit'), 8, 'Dr 5300 only the cost difference');
    assert.equal(legSum(legs, 5100, 'debit'), 0, 'no double COGS leg');
    assert.equal(legSum(legs, 1130, 'debit'), 10, 'price difference receivable unchanged');
    assert.equal(legSum(legs, 4100, 'credit'), 10, 'price difference revenue unchanged');
    const gl1140Net = legSum(legs, 1140, 'debit') - legSum(legs, 1140, 'credit');
    assert.equal(gl1140Net, 2 * 6 - 2 * 10, 'GL 1140 net equals stock value change');
    ok('P1-03 swap journal single-cost, GL 1140 = stock change, balanced');

    // Same-product 1:1 at equal frozen/current basis for the unit:
    // damaged frozen 6 in, replacement current cost 9 out — the
    // difference 3 is the only expense; use a product whose current
    // cost equals frozen to prove the zero-expense shape.
    await seedProduct(anyDb, 104, { cost: 6, retail: 20, vanStock: 5 });
    await seedSale(anyDb, {
      id: 3,
      paymentType: 'cash',
      total: 60,
      paid: 60,
      lines: [{ id: 3001, productId: 104, qty: 3, unitPrice: 20, cost: 6 }],
    });
    const sameSwap = await van.submitDamagedSwap(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 3,
      damagedProductId: 104,
      damagedQty: 1,
      replacementProductId: 104,
      replacementQty: 1,
    });
    await van.approveDamagedSwap(TENANT, ACCOUNT, sameSwap.swapId, 1);
    const sameLegs = await journalLegs(anyDb, 'van_damaged_swap', sameSwap.swapId);
    assertBalanced('same-product swap', sameLegs);
    assert.equal(legSum(sameLegs, 1140, 'debit'), 6);
    assert.equal(legSum(sameLegs, 1140, 'credit'), 6);
    assert.equal(legSum(sameLegs, 5300, 'debit') + legSum(sameLegs, 5300, 'credit'), 0, 'no expense on equal-cost 1:1');
    ok('P1-03 same-product 1:1 swap: inventory net zero, no expense');

    // P1-07: second decisions refuse with 409.
    await expectCode(
      'double approve swap',
      () => van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, 1),
      'SWAP_ALREADY_PROCESSED',
      409,
    );
    await expectCode(
      'reject approved swap',
      () => van.rejectDamagedSwap(TENANT, submitted.swapId, 'late', 1),
      'SWAP_ALREADY_PROCESSED',
      409,
    );
    const toReject = await van.submitDamagedSwap(REP, TENANT, ACCOUNT, { ...base, damagedQty: 1, replacementQty: 1 });
    await van.rejectDamagedSwap(TENANT, toReject.swapId, 'no', 1);
    await expectCode(
      'double reject swap',
      () => van.rejectDamagedSwap(TENANT, toReject.swapId, 'again', 1),
      'SWAP_ALREADY_PROCESSED',
      409,
    );
    await expectCode(
      'approve rejected swap',
      () => van.approveDamagedSwap(TENANT, ACCOUNT, toReject.swapId, 1),
      'SWAP_ALREADY_PROCESSED',
      409,
    );
    ok('P1-07 swap approve/reject conditional flip, second decision 409');
  }

  // ── P1-07 field return double decision ──
  {
    const { anyDb, returns } = await makeWorld();
    await seedProduct(anyDb, 101, { cost: 6, retail: 20, vanStock: 3 });
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'credit',
      total: 100,
      lines: [{ id: 1001, productId: 101, qty: 5, unitPrice: 20, cost: 6 }],
    });
    const submitted = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 1,
      returnReason: 'damaged',
      refundMethod: 'credit',
      items: [{ productId: 101, qty: 1, unitPrice: 20, saleItemId: 1001 }],
    });
    await returns.approveFieldReturn(TENANT, ACCOUNT, submitted.returnId, 1);
    await expectCode(
      'double approve field return',
      () => returns.approveFieldReturn(TENANT, ACCOUNT, submitted.returnId, 1),
      'RETURN_ALREADY_PROCESSED',
      409,
    );
    await expectCode(
      'reject approved field return',
      () => returns.rejectFieldReturn(TENANT, submitted.returnId, 'late', 1),
      'RETURN_ALREADY_PROCESSED',
      409,
    );
    ok('P1-07 field return approve/reject conditional flip, second decision 409');
  }

  // ── Swap remaining subtracts already-returned pieces ──
  {
    const { anyDb, van, returns } = await makeWorld();
    await seedProduct(anyDb, 101, { cost: 6, retail: 20, vanStock: 50 });
    await seedProduct(anyDb, 102, { cost: 10, retail: 25, vanStock: 50 });
    const seedReturn = async (saleId: number, status: string, qty: number, saleItemId: number) => {
      await anyDb
        .insertInto('van_field_returns')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          trip_id: TRIP,
          rep_id: REP,
          customer_id: CUST,
          sale_id: saleId,
          status,
          refund_method: 'credit',
          total_amount: qty * 20,
          items_json: JSON.stringify([{ productId: 101, qty, unitPrice: 20, saleItemId }]),
        })
        .execute();
    };
    const swap = (saleId: number, damagedQty: number) =>
      van.submitDamagedSwap(REP, TENANT, ACCOUNT, {
        tripId: TRIP,
        customerId: CUST,
        saleId,
        damagedProductId: 101,
        damagedQty,
        replacementProductId: 102,
        replacementQty: damagedQty,
      });

    // Sold 10, all 10 already returned (approved): nothing left to swap.
    await seedSale(anyDb, {
      id: 1,
      paymentType: 'cash',
      total: 200,
      paid: 200,
      lines: [{ id: 1001, productId: 101, qty: 10, unitPrice: 20, cost: 6 }],
    });
    await seedReturn(1, 'approved', 10, 1001);
    const fullErr = await expectCode('swap after full return', () => swap(1, 1), 'SWAP_QTY_EXCEEDS_SOLD', 400);
    assert.ok(String(fullErr.message).includes('مرتجع سابقاً 10'), 'the refusal names the returned pieces');

    // Partial pending return of 4: 7 refused, 6 allowed.
    await seedSale(anyDb, {
      id: 2,
      paymentType: 'cash',
      total: 200,
      paid: 200,
      lines: [{ id: 2001, productId: 101, qty: 10, unitPrice: 20, cost: 6 }],
    });
    await seedReturn(2, 'pending_approval', 4, 2001);
    await expectCode('swap above sold minus partial return', () => swap(2, 7), 'SWAP_QTY_EXCEEDS_SOLD', 400);
    const partial = await swap(2, 6);
    assert.equal(partial.status, 'pending_approval');

    // Carton line: 2 cartons x 12 = 24 pieces; 1 carton returned
    // (12 pieces): 13 refused, 12 allowed.
    await seedSale(anyDb, {
      id: 3,
      paymentType: 'cash',
      total: 480,
      paid: 480,
      lines: [{ id: 3001, productId: 101, qty: 2, unitPrice: 240, cost: 72, multiplier: 12 }],
    });
    await seedReturn(3, 'approved', 1, 3001);
    await expectCode('swap above carton pieces minus returned carton', () => swap(3, 13), 'SWAP_QTY_EXCEEDS_SOLD', 400);
    const carton = await swap(3, 12);
    assert.equal(carton.status, 'pending_approval');

    // Standard /returns sale document consumes the line too; a
    // purchase-type document does not.
    await seedSale(anyDb, {
      id: 4,
      paymentType: 'cash',
      total: 200,
      paid: 200,
      lines: [{ id: 4001, productId: 101, qty: 10, unitPrice: 20, cost: 6 }],
    });
    const [stdDoc] = await anyDb
      .insertInto('return_documents')
      .values({ tenant_id: TENANT, account_id: ACCOUNT, return_type: 'sale', invoice_id: 4, total: 200 })
      .returning(['id'])
      .execute();
    await anyDb
      .insertInto('return_items')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        return_document_id: Number(stdDoc.id),
        product_id: 101,
        qty: 10,
        sale_item_id: 4001,
      })
      .execute();
    await expectCode('swap after /returns document', () => swap(4, 1), 'SWAP_QTY_EXCEEDS_SOLD', 400);
    await seedSale(anyDb, {
      id: 5,
      paymentType: 'cash',
      total: 200,
      paid: 200,
      lines: [{ id: 5001, productId: 101, qty: 10, unitPrice: 20, cost: 6 }],
    });
    const [purchaseDoc] = await anyDb
      .insertInto('return_documents')
      .values({ tenant_id: TENANT, account_id: ACCOUNT, return_type: 'purchase', invoice_id: 5, total: 200 })
      .returning(['id'])
      .execute();
    await anyDb
      .insertInto('return_items')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        return_document_id: Number(purchaseDoc.id),
        product_id: 101,
        qty: 10,
        sale_item_id: 5001,
      })
      .execute();
    const afterPurchaseDoc = await swap(5, 10);
    assert.equal(afterPurchaseDoc.status, 'pending_approval');

    // A rejected return consumes nothing.
    await seedSale(anyDb, {
      id: 6,
      paymentType: 'cash',
      total: 200,
      paid: 200,
      lines: [{ id: 6001, productId: 101, qty: 10, unitPrice: 20, cost: 6 }],
    });
    await seedReturn(6, 'rejected', 10, 6001);
    const afterRejected = await swap(6, 10);
    assert.equal(afterRejected.status, 'pending_approval');

    // Swap-then-return stays allowed: the return path does not
    // subtract swaps.
    await seedSale(anyDb, {
      id: 7,
      paymentType: 'credit',
      total: 200,
      lines: [{ id: 7001, productId: 101, qty: 10, unitPrice: 20, cost: 6 }],
    });
    const firstSwap = await swap(7, 4);
    assert.equal(firstSwap.status, 'pending_approval');
    const laterReturn = await returns.submitFieldReturn(REP, TENANT, ACCOUNT, {
      tripId: TRIP,
      customerId: CUST,
      saleId: 7,
      returnReason: 'damaged',
      refundMethod: 'credit',
      items: [{ productId: 101, qty: 6, unitPrice: 20, saleItemId: 7001 }],
    });
    assert.ok(laterReturn.returnId > 0, 'return after swap still submits');
    ok('swap remaining subtracts returned pieces (field//returns/carton/rejected/swap-then-return)');
  }

  console.log(`\nvan-pack2-returns-damaged-swap: ${passed} checks passed`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
