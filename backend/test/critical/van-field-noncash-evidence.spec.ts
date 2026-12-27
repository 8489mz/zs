/*
 * Van field non-cash evidence gate (INV-VAN-FIELD-NONCASH-EVIDENCE-GATE).
 *
 * THE GAP: field payments by instapay / vodafone_cash posted to bank
 * 1120 with ZERO evidence. The card evidence gate
 * evaluateFieldCardPayment (supervisor PIN + reference >= 3 chars)
 * ran for card only: executeFieldSaleInternal checked it only under
 * `if (isCard && totalSale > 0)`, so an instapay sale skipped it
 * entirely. Collections had no evidence check at all, and
 * postVanFieldCollection debited bank 1120 for any non-cash method.
 * A rep could settle a customer debt as "instapay arrived" with zero
 * reference, and no cash was ever expected from him at settlement.
 *
 * THE RULE (owner decision 2026-12-24, superseding the evidence
 * gate): the transfer reference is OPTIONAL on every non-cash field
 * sale and collection (card, instapay, vodafone_cash, bank_transfer)
 * and no supervisor PIN exists in any van flow. A typed reference is
 * stored as audit evidence (card_rrn / transfer_reference); a missing
 * reference never blocks the sale or the collection, and
 * postVanFieldCollection debits bank 1120 either way. Cash is
 * untouched on both paths.
 *
 * HARNESS: the real VanSalesService + the real
 * AccountingPostingService on ONE shared PGlite database (a fresh
 * PGlite per case OOM-killed this VM while sibling batch agents run
 * specs concurrently — one instance keeps the peak bounded). Cases
 * are isolated by distinct trip / product / customer ids instead.
 * Same stubs as the van-field-sale-tax-optional spec:
 * resolveSystemAuthContext shadowed and the fraud radar stubbed
 * no-op, because a pool read inside the open transaction deadlocks
 * on PGlite's single connection. The supervisor PIN is driven
 * through the REAL verifySupervisorPin: the shared manager PIN is
 * seeded as a bcrypt hash in settings (INV-VAN-SUPERVISOR-PIN-AUTHORIZED),
 * so the approval in the passing cases is a real verification through
 * the shared authorizeManagerSecret rule, not a stub. A plaintext
 * users.pin would never approve here.
 * collection gate runs inside the collection transaction, after the
 * INV-VAN-TRIP-LOCKED-STATE-RECHECK locked-trip re-read — a refused
 * collection therefore rolls the whole transaction back.
 *
 * TRANSFER UNDER REVIEW (migration 0383, case 15): every non-cash
 * sale/collection above is stamped pending_review until an
 * accountant confirms the bank/wallet match; cash stays NULL.
 *
 * LIMITS (recorded, not fixed here): the driver collection UI today
 * sends cash only (no paymentMethod, no reference, no PIN field), so
 * no existing UI flow breaks — but a rep cannot complete a non-cash
 * collection from the UI until a supervisor-PIN + reference prompt
 * is added there (backend DTO field supervisorOverridePin already
 * exists for the API). The sale UI already sends supervisorOverridePin
 * + transferReference for instapay / vodafone_cash.
 */

import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import {
  VanTransferReviewService,
  loadTripTransferReviewTotals,
  buildTransferReviewSettlementEcho,
} from '../../src/modules/delivery-reps/services/van-transfer-review.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { hashManagerPin } from '../../src/common/utils/manager-approval';

const TENANT = 't-van-noncash-evidence';
const ACCOUNT = 'a-van-noncash-evidence';
const SUPERVISOR_PIN = '4321';

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
      CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, is_active boolean, is_tax boolean, account_group text);
      CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz);
      CREATE TABLE IF NOT EXISTS treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, request_key text, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, payment_channel text, chart_account_id bigint, cashier_shift_id bigint, created_at timestamptz DEFAULT NOW());
      
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, pin_hash text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, permissions jsonb, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, display_name text, phone text, pin text, pin_hash text, permissions_json text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz);
      CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_type text, invoice_id bigint, doc_no text, total numeric DEFAULT 0, total_amount numeric DEFAULT 0, settlement_mode text, refund_method text, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), exchange_tip_relief numeric DEFAULT 0, exchange_courier_relief numeric DEFAULT 0);
      CREATE TABLE sales (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, system_cash_discount_amount numeric, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, gps_missing_reason text, delivery_proof_photo text, packaging_breakdown text, created_at timestamptz DEFAULT NOW(), received_at timestamptz, delivery_status text, driver_cash_settled boolean DEFAULT false, settled_at timestamptz, settled_by bigint, updated_at timestamptz);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, line_discount numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz, address text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, gps_lat numeric, gps_lng numeric, tenant_id text, account_id text, created_at timestamptz DEFAULT now());
      CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric, note text, transfer_reference text, transfer_receipt_url text, payment_channel text, van_trip_id bigint, rep_id bigint, client_tx_id text, gps_lat double precision, gps_lng double precision, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, rep_id bigint);
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
    `);
  return { pg, db };
}

async function seedFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb.insertInto('users').values({ id: 1, tenant_id: TENANT, username: 'sys', is_active: true }).execute();
  // The shared manager PIN (bcrypt) is what the real verifier checks;
  // the supervisor user carries no plaintext PIN anymore.
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'managerPin', value: JSON.stringify(await hashManagerPin(SUPERVISOR_PIN)) })
    .execute();
  await anyDb
    .insertInto('users')
    .values({
      id: 2,
      tenant_id: TENANT,
      username: 'supervisor',
      display_name: 'Supervisor',
      role: 'supervisor',
      pin: null,
      is_active: true,
    })
    .execute();
  const accounts: Array<[number, string, string]> = [
    [1110, '1110', 'asset'],
    [1120, '1120', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [2120, '2120', 'liability'],
    [4100, '4100', 'revenue'],
    [4300, '4300', 'revenue'],
    [5100, '5100', 'expense'],
  ];
  for (const [id, code, type] of accounts) {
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
      cash_account_id: 1110,
      bank_account_id: 1120,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      sales_discount_account_id: 4300,
      cogs_account_id: 5100,
      sales_tax_account_id: 2120,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 10,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Main warehouse',
      location_type: 'internal_warehouse',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({ id: 20, tenant_id: TENANT, account_id: ACCOUNT, name: 'Van', location_type: 'van', is_active: true })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep 1', van_location_id: 20, is_van_rep: true })
    .execute();
  // One open trip per sale case (1-7) and per collection case (8-13),
  // one product per sale case (101-107), one 500-balance customer per
  // collection case (7-12) — this is the per-case isolation on the
  // single shared database.
  for (let tripId = 1; tripId <= 13; tripId++) {
    await anyDb
      .insertInto('van_sales_trips')
      .values({ id: tripId, tenant_id: TENANT, account_id: ACCOUNT, rep_id: 1, van_location_id: 20, status: 'open' })
      .execute();
  }
  for (let productId = 101; productId <= 107; productId++) {
    await anyDb
      .insertInto('products')
      .values({
        id: productId,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: `Product ${productId}`,
        stock_qty: 10,
        cost_price: 50,
        retail_price: 100,
        credit_price: 0,
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('product_location_stock')
      .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: productId, location_id: 20, qty: 10 })
      .execute();
  }
  for (let customerId = 7; customerId <= 12; customerId++) {
    await anyDb
      .insertInto('customers')
      .values({
        id: customerId,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: `Shop Customer ${customerId}`,
        balance: 500,
        credit_limit: 0,
        customer_type: 'cash',
        metadata: '{}',
        is_active: true,
      })
      .execute();
  }
}

function buildService(db: Kysely<Database>): VanSalesService {
  const posting = new AccountingPostingService({
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as never);
  const fraudStub = { recordSuspicionEvent: async () => {}, getSummary: async () => ({}), getEvents: async () => [] };
  const service = new VanSalesService(
    db,
    {} as never,
    {} as never,
    posting as never,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fraudStub as never,
  );
  (service as any).resolveSystemAuthContext = async () => ({
    userId: 1,
    sessionId: 'spec',
    username: 'spec',
    role: 'admin',
    permissions: ['accounting'],
    tenantId: TENANT,
    accountId: ACCOUNT,
  });
  return service;
}

function clearCollectionCaches(): void {
  // recordFieldCollection dedups in memory on the class-level
  // caches (fingerprint has no paymentMethod), so a refused-then-
  // retried collection in the next case must not read a stale hit.
  (VanSalesService as any).recentCollectionsCache?.clear?.();
  (VanSalesService as any).inFlightCollectionPromises?.clear?.();
}

async function saleRow(db: Kysely<Database>, id: number): Promise<any> {
  return (db as any)
    .selectFrom('sales')
    .selectAll()
    .where('id', '=', id)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow();
}

async function tripSalesCount(db: Kysely<Database>, tripId: number): Promise<number> {
  const rows = await (db as any)
    .selectFrom('sales')
    .selectAll()
    .where('tenant_id', '=', TENANT)
    .where('van_trip_id', '=', tripId)
    .execute();
  return rows.length;
}

async function tripRow(db: Kysely<Database>, tripId: number): Promise<any> {
  return (db as any).selectFrom('van_sales_trips').selectAll().where('id', '=', tripId).executeTakeFirstOrThrow();
}

async function journalLines(
  db: Kysely<Database>,
  sourceType: string,
  sourceId: number,
): Promise<Array<{ accountId: number; debit: number; credit: number }>> {
  const rows = (await (db as any)
    .selectFrom('journal_entry_lines')
    .innerJoin('journal_entries', 'journal_entries.id', 'journal_entry_lines.journal_entry_id')
    .select(['journal_entry_lines.account_id', 'journal_entry_lines.debit', 'journal_entry_lines.credit'])
    .where('journal_entries.source_type', '=', sourceType)
    .where('journal_entries.source_id', '=', sourceId)
    .where('journal_entries.tenant_id', '=', TENANT)
    .execute()) as unknown as Array<Record<string, unknown>>;
  return rows.map((r) => ({ accountId: Number(r.account_id), debit: Number(r.debit), credit: Number(r.credit) }));
}

function lineFor(
  lines: Array<{ accountId: number; debit: number; credit: number }>,
  accountId: number,
): { debit: number; credit: number } {
  return lines
    .filter((l) => l.accountId === accountId)
    .reduce((acc, l) => ({ debit: acc.debit + l.debit, credit: acc.credit + l.credit }), { debit: 0, credit: 0 });
}

async function journalCount(db: Kysely<Database>, sourceType: string): Promise<number> {
  const rows = await (db as any)
    .selectFrom('journal_entries')
    .selectAll()
    .where('source_type', '=', sourceType)
    .where('tenant_id', '=', TENANT)
    .execute();
  return rows.length;
}

async function customerBalance(db: Kysely<Database>, customerId: number): Promise<number> {
  const row = (await (db as any)
    .selectFrom('customers')
    .select('balance')
    .where('id', '=', customerId)
    .executeTakeFirstOrThrow()) as any;
  return Number(row.balance);
}

async function paymentsCount(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any).selectFrom('customer_payments').selectAll().where('tenant_id', '=', TENANT).execute();
  return rows.length;
}

async function main(): Promise<void> {
  const { db } = await makeDb();
  try {
    await seedFoundation(db);
    const service = buildService(db);
    // Transfer-under-review ids captured across cases (case 15).
    let instapaySaleId = 0;
    let cashSaleId = 0;
    let instapayCollectionId = 0;
    let cashCollectionId = 0;

    // 1. InstaPay sale, no reference (optional since 2026-12-24):
    // posts settled_to_bank with no card_rrn.
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 1,
        paymentMethod: 'instapay',
        items: [{ productId: 101, qty: 2 }],
      });
      assert.equal(res.total, 200);
      assert.equal(await tripSalesCount(db, 1), 1, 'sale row written without a reference');
      const trip = await tripRow(db, 1);
      assert.equal(Number(trip.total_instapay_sales), 200, 'trip instapay total rises');
      console.log('  (1) instapay sale without reference posts passed');
    }

    // 2. InstaPay sale, legacy PIN and no reference: PIN ignored,
    // reference optional, sale posts.
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 2,
        paymentMethod: 'instapay',
        supervisorOverridePin: SUPERVISOR_PIN,
        items: [{ productId: 102, qty: 2 }],
      });
      assert.equal(res.total, 200);
      assert.equal(await tripSalesCount(db, 2), 1, 'sale row written');
      console.log('  (2) instapay sale with legacy PIN and no reference posts passed');
    }

    // 3. InstaPay sale, transfer reference only (no PIN): posts
    // settled_to_bank, with the bank_transfer payment row and the
    // trip instapay total. The sale journal debits bank 1120 for the
    // non-cash amount (paid in full, so no receivable leg) and
    // credits revenue 4100.
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 3,
        paymentMethod: 'instapay',
        transferReference: 'IP-9988221',
        items: [{ productId: 103, qty: 2 }],
      });
      assert.equal(res.total, 200);
      instapaySaleId = res.saleId;
      const sale = await saleRow(db, res.saleId);
      assert.equal(sale.collection_status, 'settled_to_bank');
      assert.equal(sale.transfer_review_status, 'pending_review', 'non-cash sale awaits accountant match');
      assert.equal(sale.transfer_reviewed_by, null);
      const payment = (await (db as any)
        .selectFrom('sale_payments')
        .select(['amount', 'payment_channel', 'card_rrn'])
        .where('sale_id', '=', res.saleId)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(payment.amount), 200);
      assert.equal(payment.payment_channel, 'bank_transfer');
      assert.equal(payment.card_rrn, 'IP-9988221');
      const trip = await tripRow(db, 3);
      assert.equal(Number(trip.sales_amount), 200);
      assert.equal(Number(trip.total_instapay_sales), 200);
      const lines = await journalLines(db, 'sale', res.saleId);
      assert.equal(lineFor(lines, 1120).debit, 200, 'non-cash leg debits bank 1120');
      assert.equal(lineFor(lines, 4100).credit, 200, 'revenue leg credits 4100');
      assert.equal(lineFor(lines, 1130).debit, 0, 'paid in full, so no receivable leg');
      console.log('  (3) instapay sale with reference only posts settled_to_bank passed');
    }

    // 4. Vodafone Cash sale, no reference: posts like InstaPay.
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 4,
        paymentMethod: 'vodafone_cash',
        items: [{ productId: 104, qty: 2 }],
      });
      assert.equal(res.total, 200);
      assert.equal(await tripSalesCount(db, 4), 1, 'sale row written without a reference');
      console.log('  (4) vodafone_cash sale without reference posts passed');
    }

    // 5. Card sale, no reference: posts (reference optional).
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 5,
        paymentMethod: 'card',
        items: [{ productId: 105, qty: 2 }],
      });
      assert.equal(res.total, 200);
      assert.equal(await tripSalesCount(db, 5), 1, 'sale row written without a reference');
      console.log('  (5) card sale without reference posts passed');
    }

    // 6. Card sale, transfer reference only (no PIN): posts.
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 6,
        paymentMethod: 'card',
        transferReference: 'RRN-123456',
        items: [{ productId: 106, qty: 2 }],
      });
      assert.equal(res.total, 200);
      const sale = await saleRow(db, res.saleId);
      assert.equal(sale.collection_status, 'settled_to_bank');
      assert.equal(sale.transfer_review_status, 'pending_review', 'card sale awaits accountant match');
      const payment = (await (db as any)
        .selectFrom('sale_payments')
        .select(['amount', 'payment_channel'])
        .where('sale_id', '=', res.saleId)
        .executeTakeFirstOrThrow()) as any;
      assert.equal(Number(payment.amount), 200);
      assert.equal(payment.payment_channel, 'card');
      console.log('  (6) card sale with reference only posts passed');
    }

    // 7. Cash sale, no evidence at all: untouched by the gate.
    {
      const res = await service.executeFieldSale(1, TENANT, ACCOUNT, {
        tripId: 7,
        paymentMethod: 'cash',
        paidAmount: 200,
        items: [{ productId: 107, qty: 2 }],
      });
      assert.equal(res.total, 200);
      cashSaleId = res.saleId;
      const sale = await saleRow(db, res.saleId);
      assert.equal(sale.collection_status, 'prepaid_by_rep');
      assert.equal(sale.transfer_review_status, null, 'cash sale has nothing to match');
      console.log('  (7) cash sale without evidence still posts passed');
    }

    // 8. InstaPay collection, no reference (optional since
    // 2026-12-24): posts, balance drops, bank journal written.
    {
      clearCollectionCaches();
      const journalsBefore = await journalCount(db, 'van_field_collection');
      const paymentsBefore = await paymentsCount(db);
      const res = await service.recordFieldCollection(1, TENANT, ACCOUNT, {
        tripId: 8,
        customerId: 7,
        amount: 150,
        paymentMethod: 'instapay',
      });
      assert.equal(res.ok, true);
      assert.equal(await customerBalance(db, 7), 350, '150 collected off the 500 balance');
      assert.equal(await paymentsCount(db), paymentsBefore + 1, 'customer_payments row written');
      assert.equal(await journalCount(db, 'van_field_collection'), journalsBefore + 1, 'collection journal posted');
      const trip = await tripRow(db, 8);
      assert.equal(Number(trip.total_instapay_collections), 150, 'trip instapay total rises');
      assert.equal(Number(trip.cash_collected), 0, 'trip cash total untouched');
      console.log('  (8) instapay collection without reference posts passed');
    }

    // 9. InstaPay collection, legacy PIN but no reference: PIN
    // ignored, reference optional, collection posts.
    {
      clearCollectionCaches();
      const paymentsBefore = await paymentsCount(db);
      const res = await service.recordFieldCollection(1, TENANT, ACCOUNT, {
        tripId: 9,
        customerId: 8,
        amount: 150,
        paymentMethod: 'instapay',
        supervisorOverridePin: SUPERVISOR_PIN,
      });
      assert.equal(res.ok, true);
      assert.equal(await customerBalance(db, 8), 350, '150 collected off the 500 balance');
      assert.equal(await paymentsCount(db), paymentsBefore + 1, 'customer_payments row written');
      console.log('  (9) instapay collection with legacy PIN and no reference posts passed');
    }

    // 10. InstaPay collection, wrong legacy PIN + reference: the
    // PIN is ignored entirely (owner 2026-12-24) and the evidenced
    // collection posts.
    {
      clearCollectionCaches();
      const res = await service.recordFieldCollection(1, TENANT, ACCOUNT, {
        tripId: 10,
        customerId: 9,
        amount: 150,
        paymentMethod: 'instapay',
        supervisorOverridePin: '9999',
        transferReference: 'IP-7788',
      });
      assert.equal(res.ok, true);
      assert.equal(await customerBalance(db, 9), 350, '150 collected off the 500 balance');
      console.log('  (10) instapay collection with wrong legacy PIN ignored, reference posts passed');
    }

    // 11. InstaPay collection, transfer reference only (no PIN):
    // posts — the customer balance drops, the payment row carries the
    // reference, the trip instapay total rises, and the journal debits
    // bank 1120 / credits receivable 1130.
    {
      clearCollectionCaches();
      const journalsBefore = await journalCount(db, 'van_field_collection');
      const res = await service.recordFieldCollection(1, TENANT, ACCOUNT, {
        tripId: 11,
        customerId: 10,
        amount: 150,
        paymentMethod: 'instapay',
        transferReference: 'IP-7788',
      });
      assert.equal(res.ok, true);
      assert.equal(res.amount, 150);
      assert.equal(await customerBalance(db, 10), 350, '150 collected off the 500 balance');
      const payment = (await (db as any)
        .selectFrom('customer_payments')
        .select(['id', 'amount', 'transfer_reference', 'payment_channel', 'transfer_review_status'])
        .where('customer_id', '=', 10)
        .executeTakeFirstOrThrow()) as any;
      instapayCollectionId = Number(payment.id);
      assert.equal(payment.transfer_review_status, 'pending_review', 'non-cash collection awaits accountant match');
      assert.equal(Number(payment.amount), 150);
      assert.equal(payment.transfer_reference, 'IP-7788');
      assert.equal(payment.payment_channel, 'instapay');
      const trip = await tripRow(db, 11);
      assert.equal(Number(trip.total_instapay_collections), 150);
      assert.equal(Number(trip.cash_collected), 0, 'an electronic collection never lands in cash_collected');
      assert.equal(
        await journalCount(db, 'van_field_collection'),
        journalsBefore + 1,
        'exactly one collection journal posted',
      );
      // source_id on the collection journal is the payment id, not
      // the journal entry id — look the payment up first.
      const paymentRow = (await (db as any)
        .selectFrom('customer_payments')
        .select(['id'])
        .where('customer_id', '=', 10)
        .executeTakeFirstOrThrow()) as any;
      const lines = await journalLines(db, 'van_field_collection', Number(paymentRow.id));
      assert.equal(lineFor(lines, 1120).debit, 150, 'bank 1120 debited for the evidenced collection');
      assert.equal(lineFor(lines, 1130).credit, 150, 'receivable 1130 credited');
      console.log('  (11) instapay collection with reference only posts to bank 1120 passed');
    }

    // 12. Vodafone Cash collection with evidence: posts the same way.
    {
      clearCollectionCaches();
      const journalsBefore = await journalCount(db, 'van_field_collection');
      const res = await service.recordFieldCollection(1, TENANT, ACCOUNT, {
        tripId: 12,
        customerId: 11,
        amount: 100,
        paymentMethod: 'vodafone_cash',
        transferReference: 'VF-12345',
      });
      assert.equal(res.ok, true);
      assert.equal(await customerBalance(db, 11), 400, '100 collected off the 500 balance');
      assert.equal(
        await journalCount(db, 'van_field_collection'),
        journalsBefore + 1,
        'exactly one collection journal posted',
      );
      const paymentRow = (await (db as any)
        .selectFrom('customer_payments')
        .select(['id'])
        .where('customer_id', '=', 11)
        .executeTakeFirstOrThrow()) as any;
      const lines = await journalLines(db, 'van_field_collection', Number(paymentRow.id));
      assert.equal(lineFor(lines, 1120).debit, 100, 'bank 1120 debited for the evidenced vodafone collection');
      assert.equal(lineFor(lines, 1130).credit, 100, 'receivable 1130 credited');
      console.log('  (12) vodafone_cash collection with reference only posts passed');
    }

    // 13. Cash collection, no evidence at all: untouched by the gate
    // — and its journal never touches bank 1120.
    {
      clearCollectionCaches();
      const journalsBefore = await journalCount(db, 'van_field_collection');
      const res = await service.recordFieldCollection(1, TENANT, ACCOUNT, {
        tripId: 13,
        customerId: 12,
        amount: 100,
      });
      assert.equal(res.ok, true);
      assert.equal(await customerBalance(db, 12), 400, '100 collected off the 500 balance');
      assert.equal(
        await journalCount(db, 'van_field_collection'),
        journalsBefore + 1,
        'exactly one collection journal posted',
      );
      const paymentRow = (await (db as any)
        .selectFrom('customer_payments')
        .select(['id', 'transfer_review_status'])
        .where('customer_id', '=', 12)
        .executeTakeFirstOrThrow()) as any;
      cashCollectionId = Number(paymentRow.id);
      assert.equal(paymentRow.transfer_review_status, null, 'cash collection has nothing to match');
      const lines = await journalLines(db, 'van_field_collection', Number(paymentRow.id));
      assert.equal(lineFor(lines, 1130).debit, 100, 'cash collection debits the pooled receivable, not the bank');
      assert.equal(lineFor(lines, 1130).credit, 100, 'receivable 1130 credited');
      assert.equal(lineFor(lines, 1120).debit, 0, 'no bank 1120 debit for a cash collection');
      console.log('  (13) cash collection without evidence still posts passed');
    }

    // 15. Transfer under accountant review (migration 0383): the
    // pending queue lists every non-cash amount and no cash row;
    // confirming flips status with reviewer + time, is idempotent,
    // refuses a cash row and a foreign tenant; trip totals split
    // pending vs confirmed and exclude card from the bank base.
    {
      const review = new VanTransferReviewService(db as never);
      const queue = await review.listPendingTransferReviews(TENANT);
      assert.equal(queue.count, 11, '6 non-cash sales + 5 non-cash collections pending');
      assert.equal(queue.pendingTotal, 1900, '1200 sales + 700 collections pending');
      assert.ok(!queue.items.some((i: any) => i.kind === 'sale' && i.id === cashSaleId), 'cash sale not queued');
      assert.ok(
        !queue.items.some((i: any) => i.kind === 'collection' && i.id === cashCollectionId),
        'cash collection not queued',
      );
      const trip3Before = await loadTripTransferReviewTotals(db, TENANT, 3);
      assert.deepEqual(trip3Before, {
        pendingReviewTotal: 200,
        confirmedReviewTotal: 0,
        pendingBankTransfersTotal: 200,
      });
      const trip6Card = await loadTripTransferReviewTotals(db, TENANT, 6);
      assert.equal(trip6Card.pendingReviewTotal, 200, 'card counts in pending review');
      assert.equal(trip6Card.pendingBankTransfersTotal, 0, 'card never entered the bank-transfer base');

      const confirmedSale = await review.confirmTransferReview(TENANT, 'sale', instapaySaleId, 2);
      assert.equal(confirmedSale.transferReviewStatus, 'confirmed');
      assert.equal(confirmedSale.reviewedBy, 2);
      assert.ok(confirmedSale.reviewedAt, 'review time stamped');
      assert.equal(confirmedSale.alreadyConfirmed, false);
      const saleAfter = await saleRow(db, instapaySaleId);
      assert.equal(saleAfter.transfer_review_status, 'confirmed');
      assert.equal(Number(saleAfter.transfer_reviewed_by), 2);
      assert.ok(saleAfter.transfer_reviewed_at, 'row carries the review time');

      const again = await review.confirmTransferReview(TENANT, 'sale', instapaySaleId, 99);
      assert.equal(again.alreadyConfirmed, true, 'second confirm is an idempotent no-op');
      assert.equal(again.reviewedBy, 2, 'original reviewer kept');

      const confirmedCollection = await review.confirmTransferReview(TENANT, 'collection', instapayCollectionId, 2);
      assert.equal(confirmedCollection.amount, 150);
      assert.equal(confirmedCollection.alreadyConfirmed, false);

      await assert.rejects(
        () => review.confirmTransferReview(TENANT, 'sale', cashSaleId, 2),
        (e: any) => e.code === 'TRANSFER_REVIEW_NOT_PENDING',
        'a cash row is refused, never silently confirmed',
      );
      await assert.rejects(
        () => review.confirmTransferReview('other-tenant', 'sale', instapaySaleId, 2),
        (e: any) => e.code === 'TRANSFER_REVIEW_NOT_FOUND',
        'confirm is tenant-scoped',
      );
      await assert.rejects(
        () => review.confirmTransferReview(TENANT, 'bogus' as never, instapaySaleId, 2),
        (e: any) => e.code === 'TRANSFER_REVIEW_KIND_INVALID',
      );

      const queueAfter = await review.listPendingTransferReviews(TENANT);
      assert.equal(queueAfter.count, 9);
      assert.equal(queueAfter.pendingTotal, 1550, 'confirmed 200 + 150 leave the queue');
      const trip3After = await loadTripTransferReviewTotals(db, TENANT, 3);
      assert.deepEqual(trip3After, { pendingReviewTotal: 0, confirmedReviewTotal: 200, pendingBankTransfersTotal: 0 });
      const echo = buildTransferReviewSettlementEcho(
        { pendingReviewTotal: 350, confirmedReviewTotal: 200, pendingBankTransfersTotal: 150 },
        350,
        (v) => Math.round(v * 100) / 100,
      );
      assert.deepEqual(echo, {
        pendingReviewTotal: 350,
        confirmedReviewTotal: 200,
        expectedBankTransfersPending: 150,
        expectedBankTransfersConfirmed: 200,
      });
      console.log('  (15) transfer-under-review queue + confirm + totals passed');
    }

    // 14. Source pins: the invariant name is present at every
    // enforcement point, the collection DTO carries the supervisor
    // PIN, and the posting call hands the reference over.
    {
      const here = __dirname;
      // Split 2 of 5 moved the sale gate to the field-sales service; split 3
      // of 5 moved the collection gate to the collections service. The facade
      // no longer names the invariant. File #52 split: the sale gate now
      // lives in the S1 slice — read it directly.
      const fieldSalesSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
        'utf8',
      );
      // File #67 split: the collection gate moved into the S1 slice — read it directly.
      const collectionsSource = readFileSync(
        resolve(
          here,
          '../../src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts',
        ),
        'utf8',
      );
      assert.ok(
        collectionsSource.includes('transfer reference is OPTIONAL'),
        'collection slice names the optional-reference rule',
      );
      assert.ok(fieldSalesSource.includes('(isCard || isInstapay) && totalSale > 0'), 'the sale gate covers instapay');
      assert.ok(
        !collectionsSource.includes('CARD_PAYMENT_REFERENCE_REQUIRED'),
        'collection never refuses for a missing reference',
      );
      assert.ok(
        collectionsSource.includes('transferReference: payload.transferReference'),
        'the posting call hands the reference over',
      );
      // File #63 split: the invariant moved to the S7 slice; the transfer
      // reference stays via the S7 delegate signature on the facade.
      const s7Source = readFileSync(
        resolve(
          here,
          '../../src/modules/accounting/services/van-and-delivery-posting/post-van-field-collection.slice.ts',
        ),
        'utf8',
      );
      assert.ok(
        s7Source.includes('transfer reference is OPTIONAL'),
        'the posting service names the optional-reference rule',
      );
      const postingSource = readFileSync(
        resolve(here, '../../src/modules/accounting/services/van-and-delivery-posting.service.ts'),
        'utf8',
      );
      assert.ok(postingSource.includes('transferReference?: string'), 'the posting takes a transfer reference');
      const controllerSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/van-sales.controller.ts'),
        'utf8',
      );
      const collectionsAt = controllerSource.indexOf("@Post('collections')");
      assert.ok(collectionsAt > 0, 'the collections endpoint exists');
      // D3 moved the body into a DTO class: the endpoint now takes
      // RecordCollectionDto, and the supervisor PIN lives on that DTO
      // (the old 900-char controller-window check went stale when the
      // inline body type was extracted).
      assert.ok(
        controllerSource.slice(collectionsAt, collectionsAt + 300).includes('@Body() body: RecordCollectionDto'),
        'the collections endpoint takes RecordCollectionDto',
      );
      const dtoSource = readFileSync(
        resolve(here, '../../src/modules/delivery-reps/dto/van-driver-orders.dto.ts'),
        'utf8',
      );
      const dtoAt = dtoSource.indexOf('export class RecordCollectionDto {');
      assert.ok(dtoAt > 0, 'RecordCollectionDto exists');
      assert.ok(
        dtoSource.slice(dtoAt, dtoAt + 1500).includes('supervisorOverridePin?: string'),
        'the collections DTO carries the supervisor PIN',
      );
      console.log('  source pins passed');
    }

    console.log('van-field-noncash-evidence: all cases passed');
  } finally {
    await db.destroy();
  }
}

main()
  .then(async () => {
    console.log('van-field-noncash-evidence: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
