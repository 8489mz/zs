/*
New file: backend/test/critical/van-damaged-swap-journal.spec.ts

WHAT THIS PINS (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL): the driver
endpoint only SUBMITS a damaged swap (status='pending_approval' — no
stock move, no journal, no ledger row), and only a supervisor with
deliveryRepsAdmin can approve it. Package 2 (P1-02) requires the
customer AND the original sale on every swap: submit validates the
customer, the sale, the damaged product and the quantity against
that invoice in the same tenant and persists sale_id (migration
0362); an unlinked submit is refused with
SWAP_REQUIRES_CUSTOMER_AND_SALE. Approval re-validates everything
under lock (trip still open, linkage, replacement still in van
stock, prices as they stand at approval time, a damaged location
exists) and then executes the moves plus the balanced journal in
one transaction, flipping the status with a conditional
status='pending_approval' update (a second decision is refused
409 SWAP_ALREADY_PROCESSED). Rejection moves nothing. The journal
itself keeps the rules of the earlier damaged-swap quarantine
invariant: one balanced entry, source 'van_damaged_swap',
source_id = the swap id, damaged qty quarantined in the damaged
location (never back into sellable van stock).

THE JOURNAL (one entry, source 'van_damaged_swap', source_id = the
swap id, all legs at tenant book digits — KWD, 3 decimals here;
Package 2 P1-03 single-cost model, consistent with the damaged
field-return quarantine at frozen cost):
  Dr 1140 damagedCost — damaged unit received into quarantine at
    its FROZEN sale-line cost.
  Cr 1140 replacementCost — replacement out of the van at cost.
  5300 only for the difference replacementCost - damagedCost
    (Dr when positive, Cr when negative; a same-cost swap posts
    no expense leg at all, and no 5100 leg ever posts — the old
    Dr 5300 + Dr 5100 / Cr 1140-both model double-booked the cost
    and left GL 1140 below the stock ledger).
  priceDiff > 0: Dr 1130 / Cr 4100.
  priceDiff < 0: Dr 4100 / Cr 1130.
The 1130 leg is the GL mirror of the customer_ledger
'swap_price_adjustment' row, so subledger and GL agree. Net GL
1140 movement equals the stock-ledger value change
(damagedCost - replacementCost).

THE CASES (one shared PGlite DB; each case uses its own products,
customer and trip rows so cases stay independent):
1. Positive priceDiff: submit parks the request (status
   pending_approval, sale_id persisted) and moves NOTHING — van
   stock, damaged location, journal, ledger and customer balance
   all untouched; approve then posts the journal Dr 1140 8.000
   (damaged quarantined at frozen cost 4.000 x 2), Dr 5300 2.000
   (replacement 10.000 - damaged 8.000), Dr 1130 4.000,
   Cr 1140 10.000, Cr 4100 4.000, balanced at 14.000, no 5100;
   customer balance 0 -> 4.000 with a 'swap_price_adjustment' ledger
   row keyed on the swap id; van replacement stock 10 -> 8; damaged
   qty 0 in the van, 2 in the damaged location.
2. Negative priceDiff: submit -> approve. Journal Dr 1140 3.000,
   Dr 4100 2.000, Cr 1140 2.000, Cr 5300 1.000 (replacement cost
   below the frozen damaged cost), Cr 1130 2.000, balanced at
   5.000, no 5100; customer balance 50 -> 48 with a -2.000 row.
3. Retry: the same clientTxId submitted twice returns the same
   swapId with exactly one swap row, still pending, nothing moved;
   one approval then executes once (one journal, one balance move).
4. Trip settles between submit and approve: approval is refused
   (INVALID_TRIP); the swap stays pending_approval, nothing moved.
5. Submit on a settled trip is refused (INVALID_TRIP).
6. Zero damaged qty is refused at submit (INVALID_QUANTITY).
7. Stock evaporates between submit and approve: approval is refused
   (STOCK_UNAVAILABLE); the swap stays pending, nothing moved.
8. Prices move between submit and approve: approval recomputes the
   difference from the prices as they stand and stores it (submit
   indicated +2.000, approval books +6.000).
9. Reject: submit -> reject with a reason stores the rejection and
   moves nothing; approving a rejected request is refused
   (SWAP_ALREADY_PROCESSED).
10. Double approval: the second approval is refused
    (SWAP_ALREADY_PROCESSED); exactly one journal exists.
11. Unlinked swap (no customer / no sale) is refused at submit
    (SWAP_REQUIRES_CUSTOMER_AND_SALE, P1-02): no swap row, no stock
    move, no journal, no ledger row.
12. Swap with no damaged location is refused at submit
    (DAMAGED_LOCATION_REQUIRED) and writes no swap row. Runs last:
    it deletes the damaged location.
13. Source + invariant pins (presence only for sources; the INV line
    itself is added by the merge, never by this package): the submit
    slice parks the request and never moves stock; the approve slice
    posts through postVanDamagedSwap; the driver URL calls submit;
    the INV entry exists exactly once.

WHAT IS DRIVEN: the real submitDamagedSwap + approveDamagedSwap +
rejectDamagedSwap (real product locks, real evaluateDamagedSwap,
real moveVanStock, real postVanDamagedSwap journal) on PGlite,
reusing the van-settle-journal-legs spec's proven harness shape.
Journal legs are summed from the posted journal rows, never
re-implemented.

NOT DRIVEN: a live swap-to-settlement run on Postgres (deferred by
written decision); two-terminal concurrency (PGlite is
single-connection — the trip-row lock serializes retries on
Postgres, the spec proves the sequential retry); the migrations
themselves (0351, 0362) — the spec schema mirrors their
post-migration shape, sale_id included.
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
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';

const TENANT = 't1';
const ACCOUNT = 'a1';
const VAN_LOC = 10;
const DAMAGED_LOC = 11;
const REP = 4;
const ADMIN = 1;
const TRIP_OPEN = 11;
const TRIP_SETTLED = 12;
const TRIP_OPEN_2 = 13;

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
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT now());
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb); -- full_name: migration 2040000000005; read by resolveRepAttributionName (Round 10 A13) during swap approval
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, updated_at timestamptz);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, customer_id bigint, status text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, tenant_id text, product_id bigint, qty numeric, unit_multiplier numeric DEFAULT 1, cost_price numeric);
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, items_json text, total_amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_type text, invoice_id bigint, total numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint, product_id bigint, qty numeric, sale_item_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, damaged_product_id bigint, damaged_qty numeric DEFAULT 0, damage_reason text, replacement_product_id bigint, replacement_qty numeric DEFAULT 0, price_difference numeric(18,3) DEFAULT 0, status text NOT NULL DEFAULT 'pending_approval', approved_by_user_id bigint, approved_at timestamptz, rejected_reason text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

async function seed(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'KWD' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'KWD', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb
    .insertInto('users')
    .values({ id: 1, tenant_id: TENANT, username: 'admin', role: 'admin', is_active: true })
    .execute();
  // account_type matters: resolveSystemAccountByCode rejects a
  // dedicated code (5300 must be 'expense') whose stored type does
  // not match — the same requirement postDamagedStock relies on.
  const accounts: Array<[number, string, string]> = [
    [1110, '1110', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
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
      cogs_account_id: 5100,
    })
    .execute();
  await anyDb
    .insertInto('branches')
    .values({ id: 1, tenant_id: TENANT, name: 'Main', default_stock_location_id: VAN_LOC })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: VAN_LOC,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Van',
      location_type: 'van',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: DAMAGED_LOC,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      branch_id: 1,
      name: 'Damaged',
      location_type: 'damaged',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: REP, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep One', phone: null, van_location_id: VAN_LOC })
    .execute();
  for (const [tripId, status] of [
    [TRIP_OPEN, 'open'],
    [TRIP_SETTLED, 'settled'],
    [TRIP_OPEN_2, 'open'],
  ] as const) {
    await anyDb
      .insertInto('van_sales_trips')
      .values({
        id: tripId,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        rep_id: REP,
        van_location_id: VAN_LOC,
        source_warehouse_id: VAN_LOC,
        status,
        settlement_status: status,
      })
      .execute();
  }
  // Damaged products (odd ids) hold no van stock; replacements (even
  // ids) hold 10 units in the van. Costs carry a third decimal so a
  // 2-decimal rounding anywhere in the path fails the assertions.
  const products: Array<[number, string, number, number, number]> = [
    [101, 'Damaged A', 4.0, 10.0, 0],
    [102, 'Replacement B', 5.0, 12.0, 10],
    [103, 'Damaged C', 3.0, 12.0, 0],
    [104, 'Replacement D', 2.0, 10.0, 10],
    [105, 'Damaged E', 1.0, 5.0, 0],
    [106, 'Replacement F', 1.5, 6.0, 10],
    [107, 'Damaged G', 2.0, 8.0, 0],
    [108, 'Replacement H', 3.0, 9.0, 10],
    [109, 'Damaged I', 2.0, 8.0, 0],
    [110, 'Replacement J', 3.0, 9.0, 10],
    [111, 'Damaged K', 1.0, 5.0, 0],
    [112, 'Replacement L', 1.0, 6.0, 10],
    [113, 'Damaged M', 1.0, 5.0, 0],
    [114, 'Replacement N', 1.0, 5.0, 10],
    [115, 'Damaged O', 2.0, 7.0, 0],
    [116, 'Replacement P', 2.0, 8.0, 10],
    [117, 'Damaged Q', 1.0, 4.0, 0],
    [118, 'Replacement R', 1.0, 5.0, 10],
  ];
  for (const [id, name, cost, retail, stock] of products) {
    await anyDb
      .insertInto('products')
      .values({
        id,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name,
        cost_price: cost,
        retail_price: retail,
        stock_qty: stock,
        is_active: true,
      })
      .execute();
    if (stock > 0) {
      await anyDb
        .insertInto('product_location_stock')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: id,
          branch_id: 1,
          location_id: VAN_LOC,
          qty: stock,
        })
        .execute();
    }
  }
  await anyDb
    .insertInto('customers')
    .values({ id: 201, tenant_id: TENANT, account_id: ACCOUNT, name: 'Cust One', balance: 0 })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({ id: 202, tenant_id: TENANT, account_id: ACCOUNT, name: 'Cust Two', balance: 50 })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({ id: 203, tenant_id: TENANT, account_id: ACCOUNT, name: 'Cust Three', balance: 0 })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({ id: 204, tenant_id: TENANT, account_id: ACCOUNT, name: 'Cust Four', balance: 0 })
    .execute();
  // P1-02: every swap links to the customer's original posted sale.
  // Each case gets its own sale whose single line sells 10 pieces of
  // that case's damaged product at a frozen cost equal to the
  // product's seeded cost_price, so damagedCost assertions below are
  // frozen-cost amounts. [saleId, customerId, damagedProductId, frozenCost]
  const sales: Array<[number, number, number, number]> = [
    [301, 201, 101, 4.0],
    [302, 202, 103, 3.0],
    [303, 203, 105, 1.0],
    [304, 202, 117, 1.0],
    [305, 201, 109, 2.0],
    [306, 204, 111, 1.0],
    [307, 201, 113, 1.0],
    [308, 201, 115, 2.0],
  ];
  for (const [saleId, customerId, productId, frozenCost] of sales) {
    await anyDb
      .insertInto('sales')
      .values({ id: saleId, tenant_id: TENANT, customer_id: customerId, status: 'posted' })
      .execute();
    await anyDb
      .insertInto('sale_items')
      .values({
        sale_id: saleId,
        tenant_id: TENANT,
        product_id: productId,
        qty: 10,
        unit_multiplier: 1,
        cost_price: frozenCost,
      })
      .execute();
  }
}

function buildServices(db: Kysely<Database>): { van: VanSalesService } {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const van = new VanSalesService(db, {} as never, {} as never, posting);
  return { van };
}

async function swapJournal(db: Kysely<Database>, swapId: number): Promise<Array<Record<string, any>>> {
  return (db as any)
    .selectFrom('journal_entries')
    .selectAll()
    .where('source_type', '=', 'van_damaged_swap')
    .where('source_id', '=', swapId)
    .execute();
}

async function journalLeg(
  db: Kysely<Database>,
  entryId: number,
  accountId: number,
  side: 'debit' | 'credit',
): Promise<number> {
  const rows = await (db as any)
    .selectFrom('journal_entry_lines')
    .select([side])
    .where('journal_entry_id', '=', entryId)
    .where('account_id', '=', accountId)
    .execute();
  return rows.reduce((sum: number, row: any) => sum + Number(row[side] || 0), 0);
}

async function journalTotals(db: Kysely<Database>, entryId: number): Promise<{ debit: number; credit: number }> {
  const rows = await (db as any)
    .selectFrom('journal_entry_lines')
    .select(['debit', 'credit'])
    .where('journal_entry_id', '=', entryId)
    .execute();
  const summed = rows.reduce(
    (acc: { debit: number; credit: number }, row: any) => ({
      debit: acc.debit + Number(row.debit || 0),
      credit: acc.credit + Number(row.credit || 0),
    }),
    { debit: 0, credit: 0 },
  );
  return { debit: Number(summed.debit.toFixed(3)), credit: Number(summed.credit.toFixed(3)) };
}

async function locationQty(db: Kysely<Database>, locationId: number, productId: number): Promise<number> {
  const row = await (db as any)
    .selectFrom('product_location_stock')
    .select(['qty'])
    .where('location_id', '=', locationId)
    .where('product_id', '=', productId)
    .executeTakeFirst();
  return Number(row?.qty || 0);
}

async function customerBalance(db: Kysely<Database>, customerId: number): Promise<number> {
  const row = await (db as any)
    .selectFrom('customers')
    .select(['balance'])
    .where('id', '=', customerId)
    .executeTakeFirst();
  return Number(row?.balance || 0);
}

async function ledgerRows(db: Kysely<Database>, swapId: number): Promise<Array<Record<string, any>>> {
  return (db as any)
    .selectFrom('customer_ledger')
    .selectAll()
    .where('reference_type', '=', 'van_swap')
    .where('reference_id', '=', swapId)
    .execute();
}

async function swapRows(db: Kysely<Database>): Promise<Array<Record<string, any>>> {
  return (db as any).selectFrom('van_damaged_swaps').selectAll().orderBy('id', 'asc').execute();
}

async function swapRow(db: Kysely<Database>, swapId: number): Promise<Record<string, any>> {
  const row = await (db as any).selectFrom('van_damaged_swaps').selectAll().where('id', '=', swapId).executeTakeFirst();
  assert.ok(row, `swap ${swapId} must exist`);
  return row;
}

function swapPayload(overrides: Record<string, unknown>): any {
  return {
    tripId: TRIP_OPEN,
    customerId: 201,
    saleId: 301,
    damagedProductId: 101,
    damagedQty: 2,
    damageReason: 'كسر أثناء التوزيع',
    replacementProductId: 102,
    replacementQty: 2,
    ...overrides,
  };
}

async function main(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await seed(db);
    const { van } = buildServices(db);

    // 1. Positive priceDiff: submit parks the request and moves
    // NOTHING; approve posts the balanced journal + quarantine.
    {
      const submitted = await van.submitDamagedSwap(REP, TENANT, ACCOUNT, swapPayload({ customerId: 201 }));
      assert.equal(submitted.ok, true);
      assert.equal(submitted.status, 'pending_approval', 'submit parks the request, it does not execute it');
      assert.equal(submitted.priceDifference, 4, 'the submit-time difference is indicative');
      assert.equal(submitted.swapId > 0, true);
      const parked = await swapRow(db, submitted.swapId);
      assert.equal(parked.status, 'pending_approval');
      assert.equal(Number(parked.customer_id), 201, 'the customer linkage is persisted');
      assert.equal(Number(parked.sale_id), 301, 'the original-sale linkage is persisted (P1-02)');
      assert.equal(Number(parked.price_difference), 4);
      // The theft-hole closure: nothing moved at submit time.
      assert.equal(await locationQty(db, VAN_LOC, 102), 10, 'no replacement left the van at submit');
      assert.equal(await locationQty(db, VAN_LOC, 101), 0, 'no damaged qty in the van at submit');
      assert.equal(await locationQty(db, DAMAGED_LOC, 101), 0, 'no damaged qty quarantined at submit');
      assert.equal((await swapJournal(db, submitted.swapId)).length, 0, 'no journal at submit');
      assert.equal((await ledgerRows(db, submitted.swapId)).length, 0, 'no ledger row at submit');
      assert.equal(await customerBalance(db, 201), 0, 'customer balance untouched at submit');

      const approved = await van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN);
      assert.equal(approved.ok, true);
      assert.equal(approved.status, 'approved');
      assert.equal(approved.swapId, submitted.swapId);
      assert.equal(approved.priceDifference, 4);
      const stored = await swapRow(db, submitted.swapId);
      assert.equal(stored.status, 'approved');
      assert.equal(Number(stored.approved_by_user_id), ADMIN);
      assert.ok(stored.approved_at, 'approval is timestamped');
      const entries = await swapJournal(db, submitted.swapId);
      assert.equal(entries.length, 1, 'exactly one swap journal');
      const entryId = Number(entries[0].id);
      // P1-03 single-cost: damaged quarantined at frozen cost
      // 4.000 x 2 = 8.000 in, replacement 5.000 x 2 = 10.000 out,
      // 5300 carries only the 2.000 difference, no 5100 leg.
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 8, 'damaged quarantined at frozen cost');
      assert.equal(await journalLeg(db, entryId, 5300, 'debit'), 2, 'only replacement-minus-damaged cost expensed');
      assert.equal(await journalLeg(db, entryId, 5100, 'debit'), 0, 'no COGS leg — cost is never double-booked');
      assert.equal(await journalLeg(db, entryId, 1130, 'debit'), 4, 'extra value owed by the customer');
      assert.equal(await journalLeg(db, entryId, 1140, 'credit'), 10, 'replacement out of inventory at cost');
      assert.equal(await journalLeg(db, entryId, 4100, 'credit'), 4, 'extra value recognised as revenue');
      const totals = await journalTotals(db, entryId);
      assert.equal(totals.debit, totals.credit, 'the swap journal balances');
      assert.equal(totals.debit, 14, 'both sides equal 14.000 at book digits');
      assert.equal(await customerBalance(db, 201), 4, 'customer balance moved by the price difference');
      const ledger = await ledgerRows(db, submitted.swapId);
      assert.equal(ledger.length, 1, 'exactly one ledger row for the swap');
      assert.equal(ledger[0].entry_type, 'swap_price_adjustment', 'the ledger row is not mislabelled as a sale');
      assert.equal(Number(ledger[0].amount), 4);
      assert.equal(Number(ledger[0].balance_after), 4);
      assert.equal(await locationQty(db, VAN_LOC, 102), 8, 'replacement left the van');
      assert.equal(await locationQty(db, VAN_LOC, 101), 0, 'damaged qty is NOT sellable van stock');
      assert.equal(await locationQty(db, DAMAGED_LOC, 101), 2, 'damaged qty sits quarantined in the damaged location');
      console.log('  submit parks + approve executes (positive priceDiff) passed');
    }

    // 2. Negative priceDiff: the customer is owed the difference.
    {
      const submitted = await van.submitDamagedSwap(
        REP,
        TENANT,
        ACCOUNT,
        swapPayload({
          customerId: 202,
          saleId: 302,
          damagedProductId: 103,
          damagedQty: 1,
          replacementProductId: 104,
          replacementQty: 1,
        }),
      );
      assert.equal(submitted.status, 'pending_approval');
      assert.equal(submitted.priceDifference, -2);
      const approved = await van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN);
      assert.equal(approved.ok, true);
      assert.equal(approved.priceDifference, -2);
      const entries = await swapJournal(db, submitted.swapId);
      assert.equal(entries.length, 1, 'exactly one swap journal');
      const entryId = Number(entries[0].id);
      // P1-03: damaged frozen 3.000 in, replacement 2.000 out, the
      // -1.000 cost difference credits 5300; no 5100 leg.
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 3, 'damaged quarantined at frozen cost');
      assert.equal(await journalLeg(db, entryId, 5300, 'credit'), 1, 'replacement cheaper than damaged: 5300 credited');
      assert.equal(await journalLeg(db, entryId, 5300, 'debit'), 0);
      assert.equal(await journalLeg(db, entryId, 5100, 'debit'), 0, 'no COGS leg — cost is never double-booked');
      assert.equal(await journalLeg(db, entryId, 4100, 'debit'), 2, 'revenue reversed for the value owed');
      assert.equal(await journalLeg(db, entryId, 1140, 'credit'), 2, 'replacement out of inventory at cost');
      assert.equal(await journalLeg(db, entryId, 1130, 'credit'), 2, 'receivable reduced for the value owed');
      const totals = await journalTotals(db, entryId);
      assert.equal(totals.debit, totals.credit, 'the swap journal balances');
      assert.equal(totals.debit, 5, 'both sides equal 5.000 at book digits');
      assert.equal(await customerBalance(db, 202), 48, 'customer balance reduced by the price difference');
      const ledger = await ledgerRows(db, submitted.swapId);
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].entry_type, 'swap_price_adjustment');
      assert.equal(Number(ledger[0].amount), -2);
      assert.equal(Number(ledger[0].balance_after), 48);
      assert.equal(await locationQty(db, VAN_LOC, 104), 9);
      assert.equal(await locationQty(db, VAN_LOC, 103), 0, 'damaged qty is NOT sellable van stock');
      assert.equal(await locationQty(db, DAMAGED_LOC, 103), 1, 'damaged qty sits quarantined');
      console.log('  submit -> approve (negative priceDiff) passed');
    }

    // 3. Retry with the same clientTxId submits once, still pending;
    // one approval executes once.
    {
      const payload = swapPayload({
        customerId: 203,
        saleId: 303,
        damagedProductId: 105,
        damagedQty: 1,
        replacementProductId: 106,
        replacementQty: 1,
        clientTxId: 'swap-retry-1',
      });
      const first = await van.submitDamagedSwap(REP, TENANT, ACCOUNT, payload);
      const second = await van.submitDamagedSwap(REP, TENANT, ACCOUNT, payload);
      assert.equal(second.swapId, first.swapId, 'the retry returns the original swap');
      assert.equal(second.status, 'pending_approval', 'the retried submit is still pending');
      assert.equal(second.priceDifference, first.priceDifference);
      assert.equal(second.damagedProductName, first.damagedProductName);
      assert.equal(
        (await swapRows(db)).filter((row: any) => String(row.notes || '').includes('[tx:swap-retry-1]')).length,
        1,
        'one swap row for the retried tx',
      );
      assert.equal(await locationQty(db, VAN_LOC, 106), 10, 'the retry moved no stock');
      assert.equal(await customerBalance(db, 203), 0, 'the retry moved no money');
      const approved = await van.approveDamagedSwap(TENANT, ACCOUNT, first.swapId, ADMIN);
      assert.equal(approved.swapId, first.swapId);
      assert.equal((await swapJournal(db, first.swapId)).length, 1, 'one journal for the retried swap');
      assert.equal(await customerBalance(db, 203), 1, 'the balance moved once, not twice');
      assert.equal((await ledgerRows(db, first.swapId)).length, 1, 'one ledger row for the retried swap');
      assert.equal(await locationQty(db, VAN_LOC, 106), 9, 'the replacement left the van once');
      console.log('  clientTxId retry submits once + approves once passed');
    }

    // 4. Trip settles between submit and approve: approval refused,
    // the swap stays pending, nothing moved.
    {
      const submitted = await van.submitDamagedSwap(
        REP,
        TENANT,
        ACCOUNT,
        swapPayload({
          tripId: TRIP_OPEN_2,
          customerId: 202,
          saleId: 304,
          damagedProductId: 117,
          damagedQty: 1,
          replacementProductId: 118,
          replacementQty: 1,
        }),
      );
      assert.equal(submitted.status, 'pending_approval');
      await (db as any)
        .updateTable('van_sales_trips')
        .set({ status: 'settled' })
        .where('id', '=', TRIP_OPEN_2)
        .execute();
      await assert.rejects(van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN), (err: any) => {
        assert.equal(err.code, 'INVALID_TRIP');
        return true;
      });
      assert.equal((await swapRow(db, submitted.swapId)).status, 'pending_approval', 'the refused swap stays pending');
      assert.equal(await locationQty(db, VAN_LOC, 118), 10, 'no stock moved on the refused approval');
      assert.equal((await swapJournal(db, submitted.swapId)).length, 0, 'no journal on the refused approval');
      console.log('  approval after trip settlement refused passed');
    }

    // 5. Submit on a settled trip is refused.
    {
      await assert.rejects(
        van.submitDamagedSwap(REP, TENANT, ACCOUNT, swapPayload({ tripId: TRIP_SETTLED, customerId: 201 })),
        (err: any) => {
          assert.equal(err.code, 'INVALID_TRIP');
          return true;
        },
      );
      console.log('  submit on closed trip refused passed');
    }

    // 6. Zero damaged qty is refused at submit.
    {
      await assert.rejects(
        van.submitDamagedSwap(REP, TENANT, ACCOUNT, swapPayload({ damagedQty: 0, customerId: 201 })),
        (err: any) => {
          assert.equal(err.code, 'INVALID_QUANTITY');
          return true;
        },
      );
      console.log('  zero-qty submit refused passed');
    }

    // 7. Stock evaporates between submit and approve: approval
    // refused (STOCK_UNAVAILABLE); the swap stays pending.
    {
      const submitted = await van.submitDamagedSwap(
        REP,
        TENANT,
        ACCOUNT,
        swapPayload({
          customerId: 201,
          saleId: 305,
          damagedProductId: 109,
          damagedQty: 2,
          replacementProductId: 110,
          replacementQty: 2,
        }),
      );
      assert.equal(submitted.status, 'pending_approval');
      await (db as any)
        .updateTable('product_location_stock')
        .set({ qty: 1 })
        .where('product_id', '=', 110)
        .where('location_id', '=', VAN_LOC)
        .execute();
      await assert.rejects(van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN), (err: any) => {
        assert.equal(err.code, 'STOCK_UNAVAILABLE');
        return true;
      });
      assert.equal((await swapRow(db, submitted.swapId)).status, 'pending_approval', 'the refused swap stays pending');
      assert.equal(await locationQty(db, VAN_LOC, 110), 1, 'the refused approval moved no stock');
      assert.equal((await swapJournal(db, submitted.swapId)).length, 0, 'no journal on the refused approval');
      assert.equal((await ledgerRows(db, submitted.swapId)).length, 0, 'no ledger row on the refused approval');
      console.log('  approval with evaporated stock refused passed');
    }

    // 8. Prices move between submit and approve: approval recomputes
    // the difference from the prices as they stand and stores it.
    {
      const submitted = await van.submitDamagedSwap(
        REP,
        TENANT,
        ACCOUNT,
        swapPayload({
          customerId: 204,
          saleId: 306,
          damagedProductId: 111,
          damagedQty: 2,
          replacementProductId: 112,
          replacementQty: 2,
        }),
      );
      assert.equal(submitted.priceDifference, 2, 'submit indicated +2.000 at the old price');
      await (db as any).updateTable('products').set({ retail_price: 8 }).where('id', '=', 112).execute();
      const approved = await van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN);
      assert.equal(approved.priceDifference, 6, 'approval recomputed +6.000 at the new price');
      assert.equal(
        Number((await swapRow(db, submitted.swapId)).price_difference),
        6,
        'the stored difference is the approved one',
      );
      const entries = await swapJournal(db, submitted.swapId);
      assert.equal(entries.length, 1, 'exactly one swap journal');
      const entryId = Number(entries[0].id);
      // Equal frozen/replacement cost (1.000 x 2 each): inventory
      // in equals inventory out and NO expense leg posts (P1-03).
      assert.equal(await journalLeg(db, entryId, 1140, 'debit'), 2, 'damaged quarantined at frozen cost 1.000 x 2');
      assert.equal(await journalLeg(db, entryId, 5300, 'debit'), 0, 'zero cost difference: no damaged expense');
      assert.equal(await journalLeg(db, entryId, 5300, 'credit'), 0);
      assert.equal(await journalLeg(db, entryId, 5100, 'debit'), 0, 'no COGS leg — cost is never double-booked');
      assert.equal(await journalLeg(db, entryId, 1130, 'debit'), 6, 'receivable at the recomputed difference');
      assert.equal(await journalLeg(db, entryId, 1140, 'credit'), 2, 'replacement out of inventory at cost');
      assert.equal(await journalLeg(db, entryId, 4100, 'credit'), 6, 'revenue at the recomputed difference');
      const totals = await journalTotals(db, entryId);
      assert.equal(totals.debit, totals.credit, 'the swap journal balances');
      assert.equal(totals.debit, 8, 'both sides equal 8.000 at book digits');
      assert.equal(await customerBalance(db, 204), 6, 'customer balance moved by the recomputed difference');
      assert.equal(await locationQty(db, VAN_LOC, 112), 8, 'replacement left the van');
      assert.equal(await locationQty(db, DAMAGED_LOC, 111), 2, 'damaged qty sits quarantined');
      console.log('  approval recomputes the price difference passed');
    }

    // 9. Reject: submit -> reject stores the rejection and moves
    // nothing; approving a rejected request is refused.
    {
      const submitted = await van.submitDamagedSwap(
        REP,
        TENANT,
        ACCOUNT,
        swapPayload({
          customerId: 201,
          saleId: 307,
          damagedProductId: 113,
          damagedQty: 1,
          replacementProductId: 114,
          replacementQty: 1,
        }),
      );
      assert.equal(submitted.status, 'pending_approval');
      const rejected = await van.rejectDamagedSwap(TENANT, submitted.swapId, 'لا يوجد تالف فعلي', ADMIN);
      assert.equal(rejected.ok, true);
      assert.equal(rejected.status, 'rejected');
      const stored = await swapRow(db, submitted.swapId);
      assert.equal(stored.status, 'rejected');
      assert.equal(stored.rejected_reason, 'لا يوجد تالف فعلي');
      assert.equal(Number(stored.approved_by_user_id), ADMIN, 'the reviewer is recorded');
      assert.equal(await locationQty(db, VAN_LOC, 114), 10, 'rejection moved no stock');
      assert.equal(await locationQty(db, DAMAGED_LOC, 113), 0, 'rejection quarantined nothing');
      assert.equal((await swapJournal(db, submitted.swapId)).length, 0, 'no journal on rejection');
      assert.equal((await ledgerRows(db, submitted.swapId)).length, 0, 'no ledger row on rejection');
      assert.equal(await customerBalance(db, 201), 4, 'customer balance untouched by rejection');
      await assert.rejects(van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN), (err: any) => {
        assert.equal(err.code, 'SWAP_ALREADY_PROCESSED');
        return true;
      });
      console.log('  reject moves nothing + approve-after-reject refused passed');
    }

    // 10. Double approval: the second approval is refused; exactly
    // one journal exists.
    {
      const submitted = await van.submitDamagedSwap(
        REP,
        TENANT,
        ACCOUNT,
        swapPayload({
          customerId: 201,
          saleId: 308,
          damagedProductId: 115,
          damagedQty: 1,
          replacementProductId: 116,
          replacementQty: 1,
        }),
      );
      assert.equal(submitted.status, 'pending_approval');
      const approved = await van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN);
      assert.equal(approved.status, 'approved');
      await assert.rejects(van.approveDamagedSwap(TENANT, ACCOUNT, submitted.swapId, ADMIN), (err: any) => {
        assert.equal(err.code, 'SWAP_ALREADY_PROCESSED');
        return true;
      });
      assert.equal((await swapJournal(db, submitted.swapId)).length, 1, 'exactly one journal after double approval');
      assert.equal(await locationQty(db, VAN_LOC, 116), 9, 'the replacement left the van once');
      console.log('  double approval refused passed');
    }

    // 11. Unlinked swap refused (P1-02): no customer and no sale,
    // customer without sale, and sale without customer all fail
    // closed at submit — nothing is written or moved.
    {
      const before = (await swapRows(db)).length;
      for (const linkage of [{}, { customerId: 201 }, { saleId: 301 }]) {
        await assert.rejects(
          van.submitDamagedSwap(
            REP,
            TENANT,
            ACCOUNT,
            swapPayload({
              customerId: undefined,
              saleId: undefined,
              damagedProductId: 107,
              damagedQty: 1,
              replacementProductId: 108,
              replacementQty: 1,
              ...linkage,
            }),
          ),
          (err: any) => {
            assert.equal(err.code, 'SWAP_REQUIRES_CUSTOMER_AND_SALE');
            assert.equal(err.statusCode, 400);
            return true;
          },
        );
      }
      assert.equal((await swapRows(db)).length, before, 'no swap row was written for an unlinked submit');
      assert.equal(await locationQty(db, VAN_LOC, 108), 10, 'no replacement left the van');
      assert.equal(await locationQty(db, DAMAGED_LOC, 107), 0, 'nothing was quarantined');
      assert.equal((await swapJournal(db, before + 1)).length, 0, 'no journal was posted');
      console.log('  unlinked swap refused at submit passed');
    }

    // 12. No damaged location: fail closed, nothing written. Last: it
    // deletes the damaged location.
    {
      const before = (await swapRows(db)).length;
      const vanBefore = await locationQty(db, VAN_LOC, 102);
      await (db as any).deleteFrom('stock_locations').where('id', '=', DAMAGED_LOC).execute();
      await assert.rejects(
        van.submitDamagedSwap(REP, TENANT, ACCOUNT, swapPayload({ customerId: 201 })),
        (err: any) => {
          assert.equal(err.code, 'DAMAGED_LOCATION_REQUIRED');
          return true;
        },
      );
      assert.equal((await swapRows(db)).length, before, 'no swap row was written');
      assert.equal(await locationQty(db, VAN_LOC, 102), vanBefore, 'no stock moved on the refused submit');
      assert.equal((await swapJournal(db, before + 1)).length, 0, 'no journal was posted');
      console.log('  missing damaged location fails closed passed');
    }

    // 13. Source + invariant pins (presence only for sources; the INV
    // line itself is added by the merge, never by this package).
    {
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const here = __dirname;
      const postingSource = readFileSync(
        resolve(here, '../../src/modules/accounting/services/van-and-delivery-posting.service.ts'),
        'utf8',
      );
      assert.ok(postingSource.includes('postVanDamagedSwap'), 'the swap journal is posted by postVanDamagedSwap');
      // File #63 split: the journal source type moved to the S1 slice.
      const s1Source = readFileSync(
        resolve(here, '../../src/modules/accounting/services/van-and-delivery-posting/post-van-damaged-swap.slice.ts'),
        'utf8',
      );
      assert.ok(s1Source.includes("'van_damaged_swap'"), 'the journal source is van_damaged_swap');
      // The submit slice parks the request and never moves stock.
      const submitSource = readFileSync(
        resolve(
          here,
          '../../src/modules/delivery-reps/services/van-collections-and-swaps/execute-damaged-swap.slice.ts',
        ),
        'utf8',
      );
      assert.ok(submitSource.includes("'pending_approval'"), 'the submit parks the request as pending_approval');
      assert.ok(submitSource.includes('findSwapByClientTxId'), 'the submit checks clientTxId before recording');
      assert.ok(!submitSource.includes('moveVanStock'), 'the submit moves no stock — execution is approval-only');
      // The approve slice executes the moves + journal.
      const approveSource = readFileSync(
        resolve(
          here,
          '../../src/modules/delivery-reps/services/van-collections-and-swaps/approve-damaged-swap.slice.ts',
        ),
        'utf8',
      );
      assert.ok(approveSource.includes('postVanDamagedSwap'), 'approval posts through postVanDamagedSwap');
      assert.ok(approveSource.includes("'swap_price_adjustment'"), 'the ledger row uses swap_price_adjustment');
      // Package 2: damaged routing is the shared fail-closed helper
      // (branch damaged first, then central, never sellable).
      assert.ok(
        approveSource.includes('requireDamagedLocationId'),
        'approval routes the damaged qty through the shared damaged-location helper',
      );
      const routingSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-returns/refund-legs-cluster.slice.ts'),
        'utf8',
      );
      assert.ok(
        routingSource.includes("location_type', '=', 'damaged'"),
        'the shared helper resolves a damaged-type location',
      );
      assert.ok(
        routingSource.includes('DAMAGED_LOCATION_REQUIRED'),
        'the shared helper fails closed when no damaged location exists',
      );
      // The driver URL calls submit, never an immediate execute.
      const controllerSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/van-sales.controller.ts'),
        'utf8',
      );
      assert.ok(controllerSource.includes('submitDamagedSwap'), 'the driver damaged-swap URL calls submit');
      assert.ok(
        !controllerSource.includes('executeDamagedSwap'),
        'no immediate-execute driver route is kept alongside',
      );
      const invariants = readFileSync(resolve(here, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
      assert.equal(
        invariants.split('INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL').length - 1,
        1,
        'the invariant entry must exist exactly once',
      );
      assert.equal(
        invariants.split('INV-VAN-DAMAGED-SWAP-JOURNAL-QUARANTINE').length - 1,
        1,
        'the earlier journal invariant must still exist exactly once',
      );
      console.log('  source + invariant pins passed');
    }
  } finally {
    await db.destroy();
  }
  console.log('Van damaged swap journal tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
