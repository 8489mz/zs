/*
 * Van offline payload parity + DB-stable idempotency
 * (INV-VAN-OFFLINE-PAYLOAD-PARITY).
 *
 * THE GAP: the offline outbox serializer sends one identity
 * (clientTxId) with every queued van write, but only the sale and
 * the field collection DTOs accepted it — SubmitFieldReturnDto and
 * SubmitLoadRequisitionDto had no clientTxId, so the global pipe
 * (forbidNonWhitelisted) rejected every offline return/load retry
 * at the boundary. Behind the DTOs, the sale dedup rested on a
 * process-local cache plus a LIKE search over the [tx:...] note
 * tag, and the return/load writes persisted no identity at all:
 * a retry recorded a second return, and a load retry was refused
 * as a second pending permit.
 *
 * THE FIX PINNED HERE: clientTxId on all four DTOs; the identity
 * persisted in a real client_tx_id column inside each write's own
 * transaction (migration 2040000000361, partial unique indexes);
 * a retry with the same clientTxId replays the original response
 * and writes nothing twice. The collection identity stays
 * trip-scoped (INV-REP-FIELD-COLLECTION-DEDUP-KEYS B8) with its
 * recheck under the trip row lock.
 *
 * WHAT IS DRIVEN (real PGlite, real code):
 * (a) serializer-shaped payloads for sale + collection + return +
 *     load — exactly the DTO fields incl. clientTxId, none of
 *     customerName/docNo/returnDocNo/totalAmount/repId/repName/
 *     vehiclePlate — pass the real global requestValidationPipe
 *     with zero errors, and a forbidden field is still rejected;
 * (b) sale retry: after the in-memory caches are cleared, the
 *     note tag is stripped and the sale is aged out of the
 *     4-second rapid-fire window, the same clientTxId still
 *     replays the original sale from the column — one sale row,
 *     stock deducted once;
 * (c) field-return retry replays the original return — one row;
 * (d) load-requisition retry replays the original permit instead
 *     of PENDING_REQUISITION_EXISTS — one row;
 * (e) migration 2040000000361 up() backfills the sale identity
 *     from the legacy note tag, creates the partial unique
 *     indexes, permits multiple NULL keys, is idempotent, and
 *     down() drops only what it added.
 *
 * NOT DRIVEN: a live HTTP request through Nest (the pipe driven
 * here IS the global one); the collection write end-to-end (its
 * DTO parity is in (a) and its in-transaction recheck is pinned
 * by source below; the collection dedup behaviour itself is
 * covered by the rep-field-collection dedup specs); live
 * Postgres (PGlite only).
 */

import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { requestValidationPipe } from '../../src/common/pipes/request-validation.pipe';
import {
  ExecuteSaleDto,
  RecordCollectionDto,
  SubmitFieldReturnDto,
} from '../../src/modules/delivery-reps/dto/van-driver-orders.dto';
import { SubmitLoadRequisitionDto } from '../../src/modules/delivery-reps/dto/submit-load-requisition.dto';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { VanReturnsService } from '../../src/modules/delivery-reps/services/van-returns.service';
import { VanRequisitionsService } from '../../src/modules/delivery-reps/services/van-requisitions.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import {
  up as migration0361Up,
  down as migration0361Down,
} from '../../src/database/migrations/2040000000361_van_offline_client_tx_idempotency';

const TENANT = 't-van-parity';
const ACCOUNT = 'a-van-parity';
const FORBIDDEN = ['customerName', 'docNo', 'returnDocNo', 'totalAmount', 'repId', 'repName', 'vehiclePlate'];

function assertNoForbidden(payload: Record<string, unknown>, label: string): void {
  for (const key of FORBIDDEN) {
    assert.ok(!(key in payload), label + ' serializer payload must not carry ' + key);
  }
}

async function assertPipeAccepts(payload: Record<string, unknown>, metatype: any, label: string): Promise<any> {
  const out = await requestValidationPipe.transform(payload, { type: 'body', metatype });
  assert.equal(out.clientTxId, payload.clientTxId, label + ' clientTxId must survive the pipe');
  return out;
}

async function assertPipeRejects(payload: Record<string, unknown>, metatype: any, label: string): Promise<void> {
  await assert.rejects(
    () => requestValidationPipe.transform(payload, { type: 'body', metatype }),
    (err: unknown) =>
      err instanceof BadRequestException && (err.getResponse() as { code?: string }).code === 'VALIDATION_ERROR',
    label + ' forbidden field must be rejected with VALIDATION_ERROR',
  );
}

async function makeSaleDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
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
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz, last_attempt_at timestamptz);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, permissions jsonb, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text NOT NULL DEFAULT '', account_id text NOT NULL DEFAULT '', product_id bigint NOT NULL, name text NOT NULL, multiplier numeric(14,6) NOT NULL DEFAULT 1, barcode text UNIQUE, is_base_unit boolean NOT NULL DEFAULT false, is_sale_unit_default boolean NOT NULL DEFAULT false, is_purchase_unit_default boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW());
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, client_tx_id text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, gps_missing_reason text, received_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE UNIQUE INDEX uq_sales_tenant_client_tx_id ON sales (tenant_id, client_tx_id) WHERE client_tx_id IS NOT NULL;
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, line_discount numeric DEFAULT 0, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz, address text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT now());
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, trip_id bigint, rep_id bigint, customer_id bigint, sale_id bigint, status text, return_reason text, refund_method text, total_amount numeric DEFAULT 0, items_json text, notes text, client_tx_id text, received_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE UNIQUE INDEX uq_van_field_returns_tenant_client_tx_id ON van_field_returns (tenant_id, client_tx_id) WHERE client_tx_id IS NOT NULL;
      CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE UNIQUE INDEX uq_van_load_requisitions_tenant_client_tx_id ON van_load_requisitions (tenant_id, client_tx_id) WHERE client_tx_id IS NOT NULL;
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
      location_type: 'branch_stock',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({ id: 20, tenant_id: TENANT, account_id: ACCOUNT, name: 'Van', location_type: 'van', is_active: true })
    .execute();
  // Package 2 P0-06: a damaged field return is refused at submit
  // when the tenant has no active damaged location (it must never
  // fall back to sellable van stock), so the parity harness seeds
  // one for its damaged-reason return case.
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 30,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Damaged quarantine',
      location_type: 'damaged',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep 1',
      van_location_id: 20,
      is_van_rep: true,
      permissions: JSON.stringify({ can_collect_cash: true }),
    })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, rep_id: 1, van_location_id: 20, status: 'open' })
    .execute();
  await anyDb
    .insertInto('customers')
    .values({ id: 21, tenant_id: TENANT, account_id: ACCOUNT, name: 'Shop 21', balance: 0, credit_limit: 0 })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: 101,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Product 101',
      stock_qty: 100,
      reserved_qty: 0,
      cost_price: 20,
      retail_price: 50,
      credit_price: 50,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('product_units')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: 101,
      name: 'قطعة',
      multiplier: 1,
      is_base_unit: true,
      is_sale_unit_default: true,
      is_purchase_unit_default: true,
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 101, location_id: 20, qty: 10 })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: TENANT, account_id: ACCOUNT, product_id: 101, location_id: 10, qty: 100 })
    .execute();
}

function buildPosting(): AccountingPostingService {
  return new AccountingPostingService({
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as never);
}

function buildVanSales(db: Kysely<Database>): VanSalesService {
  const fraudStub = { recordSuspicionEvent: async () => {}, getSummary: async () => ({}), getEvents: async () => [] };
  const service = new VanSalesService(
    db,
    {} as never,
    {} as never,
    buildPosting() as never,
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

async function countRows(db: Kysely<Database>, table: string): Promise<number> {
  const row = (await (db as any)
    .selectFrom(table)
    .select(sql`count(*)`.as('cnt'))
    .where('tenant_id', '=', TENANT)
    .executeTakeFirstOrThrow()) as any;
  return Number(row.cnt);
}

async function main(): Promise<void> {
  // (a) Serializer-shaped payloads pass the real global pipe.
  {
    const offlineCreatedAt = new Date().toISOString();
    const salePayload = {
      tripId: 1,
      customerId: 21,
      paymentMethod: 'cash',
      paidAmount: 100,
      items: [{ productId: 101, qty: 2, unitPrice: 50 }],
      clientTxId: 'tx-parity-sale-1',
      offlineCreatedAt,
    };
    const collectionPayload = {
      tripId: 1,
      customerId: 21,
      amount: 40,
      paymentMethod: 'cash',
      clientTxId: 'tx-parity-collection-1',
      offlineCreatedAt,
    };
    const returnPayload = {
      tripId: 1,
      customerId: 21,
      saleId: 7,
      returnReason: 'damaged',
      refundMethod: 'credit',
      items: [{ productId: 101, qty: 1, unitPrice: 50, saleItemId: 9 }],
      clientTxId: 'tx-parity-return-1',
      offlineCreatedAt,
    };
    const loadPayload = {
      sourceWarehouseId: 10,
      items: [{ productId: 101, qty: 5, sourceWarehouseId: 10, unitName: 'piece', isWeight: false }],
      notes: 'morning load',
      clientTxId: 'tx-parity-load-1',
    };
    assertNoForbidden(salePayload, 'sale');
    assertNoForbidden(collectionPayload, 'collection');
    assertNoForbidden(returnPayload, 'return');
    assertNoForbidden(loadPayload, 'load');
    await assertPipeAccepts(salePayload, ExecuteSaleDto, 'sale');
    await assertPipeAccepts(collectionPayload, RecordCollectionDto, 'collection');
    await assertPipeAccepts(returnPayload, SubmitFieldReturnDto, 'return');
    await assertPipeAccepts(loadPayload, SubmitLoadRequisitionDto, 'load');
    await assertPipeRejects({ ...salePayload, docNo: 'VAN-1' }, ExecuteSaleDto, 'sale');
    await assertPipeRejects({ ...collectionPayload, vehiclePlate: 'ABC-1' }, RecordCollectionDto, 'collection');
    await assertPipeRejects({ ...returnPayload, totalAmount: 50 }, SubmitFieldReturnDto, 'return');
    await assertPipeRejects({ ...loadPayload, repId: 1 }, SubmitLoadRequisitionDto, 'load');
    console.log('  (a) serializer payload parity through the real pipe passed');
  }

  // (b) Sale retry replays from the persisted column alone.
  {
    (VanSalesService as any).recentSalesCache?.clear?.();
    (VanSalesService as any).inFlightSalePromises?.clear?.();
    const { db } = await makeSaleDb();
    try {
      await seedFoundation(db);
      const service = buildVanSales(db);
      const payload = {
        tripId: 1,
        customerId: 21,
        paymentMethod: 'cash' as const,
        paidAmount: 100,
        items: [{ productId: 101, qty: 2, unitPrice: 50 }],
        clientTxId: 'tx-parity-sale-retry',
      };
      const first = await service.executeFieldSale(1, TENANT, ACCOUNT, payload);
      const stored = await (db as any)
        .selectFrom('sales')
        .select(['client_tx_id', 'note'])
        .where('id', '=', first.saleId)
        .executeTakeFirstOrThrow();
      assert.equal(stored.client_tx_id, 'tx-parity-sale-retry', 'the sale must persist client_tx_id');
      // Kill every non-DB dedup layer: clear the in-memory caches,
      // strip the note tag, age the sale out of the rapid-fire
      // window. Only the column can still dedup the retry.
      (VanSalesService as any).recentSalesCache?.clear?.();
      (VanSalesService as any).inFlightSalePromises?.clear?.();
      await (db as any)
        .updateTable('sales')
        .set({ note: 'tag stripped', created_at: sql`NOW() - INTERVAL '10 seconds'` })
        .where('id', '=', first.saleId)
        .execute();
      const retry = await service.executeFieldSale(1, TENANT, ACCOUNT, payload);
      assert.equal(retry.saleId, first.saleId, 'the retry must replay the original sale from the column');
      assert.equal(retry.docNo, first.docNo);
      assert.equal(await countRows(db, 'sales'), 1, 'no second invoice');
      const vanStock = await (db as any)
        .selectFrom('product_location_stock')
        .select(['qty'])
        .where('tenant_id', '=', TENANT)
        .where('product_id', '=', 101)
        .where('location_id', '=', 20)
        .executeTakeFirstOrThrow();
      assert.equal(Number(vanStock.qty), 8, 'van stock deducted once (10 - 2)');
    } finally {
      await db.destroy();
    }
    console.log('  (b) sale clientTxId retry is DB-stable passed');
  }

  // (c) Field-return retry replays the original return.
  {
    const { db } = await makeSaleDb();
    try {
      await seedFoundation(db);
      const anyDb = db as any;
      const [sale] = await anyDb
        .insertInto('sales')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'VAN-SEED-1',
          total: 100,
          subtotal: 100,
          discount: 0,
          tax_amount: 0,
          paid_amount: 0,
          status: 'posted',
          payment_type: 'credit',
          customer_id: 21,
          delivery_rep_id: 1,
          van_trip_id: 1,
        })
        .returning(['id'])
        .execute();
      const [saleItem] = await anyDb
        .insertInto('sale_items')
        .values({
          sale_id: Number(sale.id),
          product_id: 101,
          product_name: 'Product 101',
          qty: 2,
          unit_price: 50,
          line_total: 100,
          net_unit_price: 50,
          net_line_total: 100,
          tenant_id: TENANT,
          account_id: ACCOUNT,
        })
        .returning(['id'])
        .execute();
      const fraudStub = { recordSuspicionEvent: async () => {} };
      const returns = new VanReturnsService(db, buildPosting(), fraudStub as never, undefined);
      const payload = {
        tripId: 1,
        customerId: 21,
        saleId: Number(sale.id),
        returnReason: 'damaged' as const,
        refundMethod: 'credit' as const,
        items: [{ productId: 101, qty: 1, unitPrice: 50, saleItemId: Number(saleItem.id) }],
        clientTxId: 'tx-parity-return-retry',
      };
      const first = await returns.submitFieldReturn(1, TENANT, ACCOUNT, payload);
      const retry = await returns.submitFieldReturn(1, TENANT, ACCOUNT, payload);
      assert.equal(retry.returnId, first.returnId, 'the retry must replay the original return');
      assert.equal(retry.returnDocNo, first.returnDocNo);
      assert.equal(await countRows(db, 'van_field_returns'), 1, 'no second return row');
      const stored = await anyDb
        .selectFrom('van_field_returns')
        .select(['client_tx_id'])
        .where('id', '=', first.returnId)
        .executeTakeFirstOrThrow();
      assert.equal(stored.client_tx_id, 'tx-parity-return-retry', 'the return must persist client_tx_id');
    } finally {
      await db.destroy();
    }
    console.log('  (c) field-return clientTxId retry is idempotent passed');
  }

  // (d) Load-requisition retry replays the original permit.
  {
    const { db } = await makeSaleDb();
    try {
      await seedFoundation(db);
      const requisitions = new VanRequisitionsService(db);
      const payload = {
        sourceWarehouseId: 10,
        items: [{ productId: 101, qty: 5, sourceWarehouseId: 10 }],
        notes: 'morning load',
        allowMultiplePending: false,
        clientTxId: 'tx-parity-load-retry',
      };
      const first = await requisitions.submitLoadRequisition(1, TENANT, ACCOUNT, payload);
      const retry = await requisitions.submitLoadRequisition(1, TENANT, ACCOUNT, payload);
      assert.equal(retry.requisitionId, first.requisitionId, 'the retry must replay the original permit');
      assert.equal(retry.docNo, first.docNo);
      assert.equal(await countRows(db, 'van_load_requisitions'), 1, 'no second permit row');
      const stored = await (db as any)
        .selectFrom('van_load_requisitions')
        .select(['client_tx_id'])
        .where('id', '=', first.requisitionId)
        .executeTakeFirstOrThrow();
      assert.equal(stored.client_tx_id, 'tx-parity-load-retry', 'the permit must persist client_tx_id');
    } finally {
      await db.destroy();
    }
    console.log('  (d) load-requisition clientTxId retry is idempotent passed');
  }

  // (e) Migration 2040000000361 on the pre-migration shape.
  {
    const pg = await freshPGlite();
    const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
    try {
      await pg.exec(`
        CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, note text, van_trip_id bigint);
        CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text);
        CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text);
        CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, van_trip_id bigint, customer_id bigint, client_tx_id text);
        INSERT INTO sales (tenant_id, note, van_trip_id) VALUES ('t1', 'field sale [tx:tx-legacy-1]', 3);
        INSERT INTO sales (tenant_id, note, van_trip_id) VALUES ('t1', 'keyless sale', 3);
        INSERT INTO sales (tenant_id, note, van_trip_id) VALUES ('t1', 'another keyless sale', 3);
      `);
      await migration0361Up(db as any);
      await migration0361Up(db as any);
      const legacy = await (db as any)
        .selectFrom('sales')
        .select(['client_tx_id'])
        .where('note', 'like', '%tx-legacy-1%')
        .executeTakeFirstOrThrow();
      assert.equal(legacy.client_tx_id, 'tx-legacy-1', 'the backfill must lift the note tag into the column');
      await assert.rejects(
        () =>
          (db as any)
            .insertInto('sales')
            .values({ tenant_id: 't1', note: 'dupe', van_trip_id: 4, client_tx_id: 'tx-legacy-1' })
            .execute(),
        'a duplicate (tenant_id, client_tx_id) sale must be refused by the index',
      );
      // Collection identity is (tenant_id, client_tx_id) like the
      // other three: same key on another trip/customer is refused.
      await (db as any)
        .insertInto('customer_payments')
        .values({ tenant_id: 't1', van_trip_id: 3, customer_id: 21, client_tx_id: 'tx-col-1' })
        .execute();
      await assert.rejects(
        () =>
          (db as any)
            .insertInto('customer_payments')
            .values({ tenant_id: 't1', van_trip_id: 9, customer_id: 99, client_tx_id: 'tx-col-1' })
            .execute(),
        'a duplicate (tenant_id, client_tx_id) collection must be refused by the index',
      );
      const indexes = await sql<{ indexname: string; indexdef: string }>`
        SELECT indexname, indexdef FROM pg_indexes WHERE indexname LIKE 'uq_%client_tx_id'
      `.execute(db as any);
      assert.equal(indexes.rows.length, 4, 'all four partial unique indexes must exist');
      for (const row of indexes.rows) {
        assert.ok(
          row.indexdef.includes('(tenant_id, client_tx_id)') && row.indexdef.includes('client_tx_id IS NOT NULL'),
          `${row.indexname} must be (tenant_id, client_tx_id) partial: ${row.indexdef}`,
        );
      }
      await migration0361Down(db as any);
      const afterDown = await sql<{ indexname: string }>`
        SELECT indexname FROM pg_indexes WHERE indexname LIKE 'uq_%client_tx_id'
      `.execute(db as any);
      assert.equal(afterDown.rows.length, 0, 'down() must drop the indexes it added');
    } finally {
      await db.destroy();
    }
    console.log('  (e) migration 2040000000361 backfill + indexes passed');
  }

  // Source pins: the DB column is the authority on every path.
  {
    const root = resolve(__dirname, '../../..');
    const fieldSale = readFileSync(resolve(root, 'backend/src/modules/delivery-reps/van-sales/field-sale.ts'), 'utf8');
    assert.ok(fieldSale.includes('findSaleByClientTxId('), 'sale dedup must read the persisted column');
    const saleWriter = readFileSync(
      resolve(root, 'backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
      'utf8',
    );
    assert.ok(saleWriter.includes('client_tx_id: payload.clientTxId'), 'sale insert must persist client_tx_id');
    const returnWriter = readFileSync(
      resolve(root, 'backend/src/modules/delivery-reps/services/van-returns/submit-field-return.slice.ts'),
      'utf8',
    );
    assert.ok(
      returnWriter.includes('client_tx_id: payload.clientTxId'),
      'field-return insert must persist client_tx_id',
    );
    const collection = readFileSync(
      resolve(
        root,
        'backend/src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts',
      ),
      'utf8',
    );
    assert.ok(
      collection.includes('findFieldCollectionByClientTxId('),
      'collection must recheck client_tx_id under the trip lock',
    );
    const invariants = readFileSync(resolve(root, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    assert.equal(
      invariants.split('INV-VAN-OFFLINE-PAYLOAD-PARITY').length - 1,
      1,
      'the invariant entry must exist exactly once',
    );
  }

  console.log('van-offline-payload-parity checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
