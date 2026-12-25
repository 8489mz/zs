/*
 * Product with no selling price: explicit confirm at create, server block
 * at van field sale (INV-PRODUCT-ZERO-PRICE-WARN,
 * INV-VAN-ZERO-PRICE-SALE-BLOCK).
 *
 * THE GAP: a product whose every selling tier is 0 or unset passed every
 * gate silently at create — no warning, no confirm — and the van field
 * sale had no equivalent of the POS zero-price block: with no client
 * unitPrice the sale derived its price from the catalog, the tier base
 * fell through to 0, and the sale posted a 0-total invoice while
 * deducting stock. The POS path refuses the same line (prepare-sale-items
 * throws INVALID_SALE_PRICE when the line price is 0 or below); the van
 * path never checked.
 *
 * THE RULE:
 * - Create: a saleable product (anything but a raw material, which is
 *   never sold and carries no selling tiers by design) whose four sale
 *   tiers — retail, wholesale, half-wholesale, credit — are all 0 or
 *   unset is refused with 400 PRODUCT_ZERO_PRICE_CONFIRM_REQUIRED
 *   unless the caller sends confirmZeroPrice: true. The check runs per
 *   fashion draft (a variant's own retail/wholesale counts). Zero COST
 *   stays allowed everywhere (gifted stock / samples): only the selling
 *   tiers gate. The UI asks the explicit confirm and resends with the
 *   flag; the server is the authority for every other caller.
 * - Van field sale: after the final unitPrice is resolved, a non-bonus
 *   line with unitPrice <= 0 is refused with 400 INVALID_SALE_PRICE —
 *   the exact POS message, code and status — before any total, journal
 *   or stock commit (the throw rolls the sale transaction back, so the
 *   van stock deducted earlier in the same transaction is restored).
 *   Bonus lines are untouched: a client-sent 0 still infers bonus and
 *   still goes through the BOGO-or-PIN gate, and a genuine bonus line
 *   still posts at 0.
 *
 * HARNESS: two real services on PGlite, fresh database per case.
 * - Create: the real CatalogProductService facade (same small DDL as
 *   catalog-product-save, plus the half-wholesale column createProduct
 *   writes). No category/supplier/warehouse in the payloads, stock 0,
 *   so the scope and opening-stock checks never run; the rep-link
 *   check returns null on the missing users table by design (its
 *   try/catch), exactly as in catalog-product-save.
 * - Van sale: the real VanSalesService + the real
 *   AccountingPostingService, same foundation and stubs as
 *   van-field-sale-book-digits (resolveSystemAuthContext shadowed,
 *   fraud radar stubbed no-op: a pool read inside the open sale
 *   transaction would deadlock on PGlite's single connection).
 *
 * DELIBERATELY UNCHANGED: updateProduct (the plan gates create only —
 * an admin lowering a price to 0 on edit is a separate decision, and
 * reps cannot edit prices at all under the F12 gate); import,
 * trade-in, demo-seed and shipment writers insert into products
 * directly and never go through createProduct, so they are unaffected;
 * the POS block itself (prepare-sale-items) is the mirror, not a
 * second copy of the fix.
 *
 * R10-P0-6 (INV-VAN-ZERO-TOTAL-SALE-BLOCK, frontend only): the
 * per-line block above leaves one hole — a PIN-approved (or BOGO)
 * all-bonus invoice totals 0.00 and still posts, because no
 * totalSale <= 0 guard exists anywhere in the server file. The tab
 * submit is now disabled with a zero-total warning and the checkout
 * modal refuses to confirm a 0-total sale, PIN or no PIN (case 15
 * source-pins both). The backend still accepts a PIN-approved
 * 0-total sale: refusing it server-side is an open product
 * decision (a free giveaway is currently legal), so no backend
 * total guard is part of this package — and the offline path
 * records a sale without any PIN check, gated only at sync time.
 */

import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanSalesService } from '../../src/modules/delivery-reps/van-sales.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { CatalogProductService } from '../../src/modules/catalog/services/catalog-product.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const NEW_INV_WARN = 'INV-PRODUCT-ZERO-PRICE-WARN';
const NEW_INV_BLOCK = 'INV-VAN-ZERO-PRICE-SALE-BLOCK';
const NEW_INV_TOTAL = 'INV-VAN-ZERO-TOTAL-SALE-BLOCK';

const CAT_TENANT = 't-zero-price';
const CAT_ACCOUNT = 'a-zero-price';
const VAN_TENANT = 't-van-zero-price';
const VAN_ACCOUNT = 'a-van-zero-price';

const catAuth = {
  tenantId: CAT_TENANT,
  accountId: CAT_ACCOUNT,
  role: 'admin',
  userId: 1,
  permissions: [],
} as unknown as AuthContext;

function isCode(code: string, status?: number): (err: any) => boolean {
  return (err: any) =>
    (String(err?.message || err).includes(code) || String(err?.code || '').includes(code)) &&
    (status === undefined || Number(err?.statusCode) === status);
}

// ---------------------------------------------------------------------------
// Create side: real CatalogProductService on PGlite
// ---------------------------------------------------------------------------

async function makeCatalogDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE products (
      id bigserial PRIMARY KEY, tenant_id text, account_id text,
      name text, name_en text, barcode text, sku text,
      catalog_updated_at timestamptz, item_type text, item_kind text,
      style_code text, color text, size text, bin_location text,
      track_serials boolean, category_id bigint, supplier_id bigint,
      cost_price numeric, retail_price numeric, wholesale_price numeric,
      half_wholesale_price numeric,
      credit_price numeric, consumer_price numeric, min_selling_price numeric,
      stock_qty numeric, min_stock_qty numeric, default_location_id bigint,
      notes text, metadata jsonb, is_active boolean,
      calories numeric, allergens jsonb, is_spicy boolean,
      is_vegetarian boolean, is_gluten_free boolean,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE product_units (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text,
      name text, multiplier numeric, barcode text,
      is_base_unit boolean, is_sale_unit_default boolean, is_purchase_unit_default boolean
    );
    CREATE TABLE product_offers (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text,
      offer_type text, value numeric, start_date text, end_date text, is_active boolean
    );
    CREATE TABLE product_customer_prices (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text,
      customer_id bigint, price numeric
    );
    CREATE TABLE manufacturing_boms (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text, is_active boolean
    );
    CREATE TABLE stock_locations (
      id bigserial PRIMARY KEY, tenant_id text, account_id text,
      name text, is_active boolean, location_type text
    );
    CREATE TABLE product_location_stock (
      id bigserial PRIMARY KEY, product_id bigint, location_id bigint, branch_id bigint,
      tenant_id text, account_id text, qty numeric, reserved_qty numeric
    );
    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric,
      unit_cost numeric, total_cost numeric, reason text, note text,
      reference_type text, reference_id bigint, branch_id bigint, location_id bigint,
      created_by bigint, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE import_shipment_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text);
    CREATE TABLE purchase_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text, net_unit_price numeric, net_line_total numeric, allocated_discount numeric, allocated_tax numeric);
  `);
  return { pg, db };
}

function makeCatalogService(db: Kysely<Database>): CatalogProductService {
  const fakeAudit: any = { log: async () => undefined };
  return new CatalogProductService(db as any, fakeAudit, {} as any);
}

function createPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'صنف بلا سعر',
    barcode: 'ZP-1',
    itemType: 'product',
    itemKind: 'standard',
    costPrice: 10,
    retailPrice: 0,
    wholesalePrice: 0,
    minStock: 0,
    units: [{ name: 'قطعة', multiplier: 1, barcode: 'ZP-1', isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true }],
    offers: [],
    customerPrices: [],
    fashionVariants: [],
    ...overrides,
  };
}

async function catalogProductCount(db: Kysely<Database>): Promise<number> {
  const row = (await (db as any)
    .selectFrom('products')
    .select(sql`count(*)`.as('c'))
    .where('tenant_id', '=', CAT_TENANT)
    .executeTakeFirstOrThrow()) as any;
  return Number(row.c);
}

async function catalogProductRow(db: Kysely<Database>, id: number): Promise<any> {
  return (db as any).selectFrom('products').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
}

// ---------------------------------------------------------------------------
// Van-sale side: real VanSalesService on PGlite
// ---------------------------------------------------------------------------

async function makeVanDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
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
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, is_van_rep boolean DEFAULT false, permissions jsonb, updated_at timestamptz DEFAULT NOW(), branch_id bigint, rep_type text, metadata jsonb);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, half_wholesale_price numeric DEFAULT 0, credit_price numeric DEFAULT 0, consumer_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, default_location_id bigint, updated_at timestamptz, bonus_enabled boolean NOT NULL DEFAULT false);
      CREATE TABLE IF NOT EXISTS product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, account_id text, product_id bigint, name text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30) NOT NULL, quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number varchar(100) NOT NULL, expiry_date varchar(30), quantity numeric(14,3) DEFAULT 0 NOT NULL, unit_cost numeric(14,3) DEFAULT 0 NOT NULL, location_id integer, supplier_name varchar(150), status varchar(50) DEFAULT 'active' NOT NULL, notes text, created_at timestamptz DEFAULT NOW() NOT NULL, updated_at timestamptz DEFAULT NOW() NOT NULL);
      CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, variance numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, status text, payment_type text, payment_channel text, collection_status text, customer_id bigint, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, sale_origin text, exchange_return_id bigint, is_credit_overridden boolean DEFAULT false, credit_override_by_user_id bigint, credit_override_reason text, transfer_reference text, transfer_receipt_url text, recipient_name text, recipient_phone text, recipient_role text, recipient_signature text, note text, delivery_gps_lat numeric, delivery_gps_lng numeric, delivery_proof_photo text, packaging_breakdown text, system_cash_discount_amount numeric, gps_missing_reason text, received_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, sale_id bigint, product_id bigint, product_name text, qty numeric, unit_price numeric, line_total numeric, net_unit_price numeric, net_line_total numeric, allocated_discount numeric DEFAULT 0, allocated_tax numeric DEFAULT 0, cost_price numeric, consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, line_discount numeric DEFAULT 0, unit_name text, unit_multiplier numeric, is_bonus boolean DEFAULT false, bonus_reason text, tenant_id text, account_id text, modifiers jsonb);
      CREATE TABLE sale_pharmacy_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, pharmacy_batch_id bigint, quantity numeric);
      CREATE TABLE sale_inventory_batch_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, sale_item_id bigint, product_id bigint, inventory_batch_id bigint, quantity numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text, tenant_id text, account_id text);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, gps_lat numeric, gps_lng numeric, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, product_id bigint, offer_type text, value numeric, min_qty numeric, start_date text, end_date text, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, happy_hour_start text, happy_hour_end text, days_of_week text, tenant_id text, is_active boolean DEFAULT true);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id bigint, location_url text, metadata text, is_active boolean DEFAULT true, updated_at timestamptz, address text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric, created_at timestamptz DEFAULT NOW());
    `);
  return { pg, db };
}

async function seedVanFoundation(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('settings').values({ tenant_id: VAN_TENANT, key: 'currency', value: 'EGP' }).execute();
  // Week-1 feature lock defaults off; this spec drives the gated BOGO path, so enable explicitly.
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: VAN_TENANT, key: 'vanPreSalesEnabled', value: 'true' })
    .execute();
  await anyDb.insertInto('settings').values({ tenant_id: VAN_TENANT, key: 'vanBogoEnabled', value: 'true' }).execute();
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: VAN_TENANT, key: 'vanAutoCommissionEnabled', value: 'true' })
    .execute();
  await anyDb
    .insertInto('settings')
    .values({ tenant_id: VAN_TENANT, key: 'vanRepDiscountCapPercent', value: '100' })
    .execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: VAN_TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  await anyDb.insertInto('users').values({ id: 1, tenant_id: VAN_TENANT, username: 'sys', is_active: true }).execute();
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
      .values({ id, tenant_id: VAN_TENANT, code, name_ar: code, account_type: type, is_active: true, is_tax: false })
      .execute();
  }
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: VAN_TENANT,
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
      tenant_id: VAN_TENANT,
      account_id: VAN_ACCOUNT,
      name: 'Main warehouse',
      location_type: 'internal_warehouse',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values({
      id: 20,
      tenant_id: VAN_TENANT,
      account_id: VAN_ACCOUNT,
      name: 'Van',
      location_type: 'van',
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: 1,
      tenant_id: VAN_TENANT,
      account_id: VAN_ACCOUNT,
      name: 'Rep 1',
      van_location_id: 20,
      is_van_rep: true,
      permissions: JSON.stringify({
        can_give_discount: true,
        can_give_invoice_discount: true,
        max_discount_percent: 0,
        can_collect_cash: true,
      }),
    })
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({ id: 1, tenant_id: VAN_TENANT, account_id: VAN_ACCOUNT, rep_id: 1, van_location_id: 20, status: 'open' })
    .execute();
}

async function seedVanProduct(
  db: Kysely<Database>,
  id: number,
  tiers: { retail?: number; wholesale?: number; halfWholesale?: number; credit?: number; cost?: number },
  vanQty: number,
): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('products')
    .values({
      id,
      tenant_id: VAN_TENANT,
      account_id: VAN_ACCOUNT,
      name: `Product ${id}`,
      stock_qty: vanQty,
      cost_price: tiers.cost ?? 0,
      retail_price: tiers.retail ?? 0,
      wholesale_price: tiers.wholesale ?? 0,
      half_wholesale_price: tiers.halfWholesale ?? 0,
      credit_price: tiers.credit ?? 0,
      is_active: true,
      bonus_enabled: true,
    })
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({ tenant_id: VAN_TENANT, account_id: VAN_ACCOUNT, product_id: id, location_id: 20, qty: vanQty })
    .execute();
}

function buildVanService(db: Kysely<Database>): VanSalesService {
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
    tenantId: VAN_TENANT,
    accountId: VAN_ACCOUNT,
  });
  return service;
}

async function vanSalesCount(db: Kysely<Database>): Promise<number> {
  const row = (await (db as any)
    .selectFrom('sales')
    .select(sql`count(*)`.as('c'))
    .where('tenant_id', '=', VAN_TENANT)
    .executeTakeFirstOrThrow()) as any;
  return Number(row.c);
}

async function vanStockQty(db: Kysely<Database>, productId: number): Promise<number> {
  const row = await (db as any)
    .selectFrom('product_location_stock')
    .select('qty')
    .where('product_id', '=', productId)
    .where('location_id', '=', 20)
    .executeTakeFirstOrThrow();
  return Number(row.qty);
}

async function main(): Promise<void> {
  // -- Create side ---------------------------------------------------------
  // 1. All sale tiers 0/unset, no confirm: refused 400, nothing stored.
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      await assert.rejects(
        catalog.createProduct(createPayload() as never, catAuth),
        isCode('PRODUCT_ZERO_PRICE_CONFIRM_REQUIRED', 400),
      );
      assert.equal(await catalogProductCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 2. All sale tiers 0, explicit confirm: creates, 0 prices stored.
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      const result = (await catalog.createProduct(
        createPayload({ confirmZeroPrice: true }) as never,
        catAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true);
      const row = await catalogProductRow(db, Number(result.id));
      assert.equal(Number(row.retail_price), 0);
      assert.equal(Number(row.wholesale_price), 0);
    } finally {
      await db.destroy();
    }
  }

  // 3. Retail > 0: creates without any confirm.
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      const result = (await catalog.createProduct(
        createPayload({ retailPrice: 70, wholesalePrice: 60 }) as never,
        catAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true);
      assert.equal(await catalogProductCount(db), 1);
    } finally {
      await db.destroy();
    }
  }

  // 4. Only the credit tier set (retail/wholesale 0): creates, no confirm.
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      const result = (await catalog.createProduct(createPayload({ creditPrice: 50 }) as never, catAuth)) as Record<
        string,
        unknown
      >;
      assert.equal(result.ok, true);
      const row = await catalogProductRow(db, Number(result.id));
      assert.equal(Number(row.credit_price), 50);
    } finally {
      await db.destroy();
    }
  }

  // 5. Cost > 0 but every sale tier 0: refused — zero COST is allowed,
  // zero SELLING price is what gates.
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      await assert.rejects(
        catalog.createProduct(createPayload({ costPrice: 50 }) as never, catAuth),
        isCode('PRODUCT_ZERO_PRICE_CONFIRM_REQUIRED', 400),
      );
      assert.equal(await catalogProductCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // 6. Raw material, all tiers 0, no confirm: creates — it is never sold
  // and carries no selling tiers by design (manufacturing components).
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      const result = (await catalog.createProduct(
        createPayload({ itemType: 'raw_material' }) as never,
        catAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true);
      assert.equal(await catalogProductCount(db), 1);
    } finally {
      await db.destroy();
    }
  }

  // 7. Fashion: parent tiers 0 but one variant priced: creates (the
  // variant's own retail counts for its draft).
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      const result = (await catalog.createProduct(
        createPayload({
          itemKind: 'fashion',
          fashionVariants: [{ color: 'أحمر', size: 'M', barcode: '', stock: 0, retailPrice: 25 }],
        }) as never,
        catAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true);
      assert.equal(await catalogProductCount(db), 1);
    } finally {
      await db.destroy();
    }
  }

  // 8. Fashion: parent tiers 0 and every variant 0: refused.
  {
    const { db } = await makeCatalogDb();
    try {
      const catalog = makeCatalogService(db);
      await assert.rejects(
        catalog.createProduct(
          createPayload({
            itemKind: 'fashion',
            fashionVariants: [
              { color: 'أحمر', size: 'M', barcode: '', stock: 0, retailPrice: 0, wholesalePrice: 0 },
              { color: 'أزرق', size: 'L', barcode: '', stock: 0 },
            ],
          }) as never,
          catAuth,
        ),
        isCode('PRODUCT_ZERO_PRICE_CONFIRM_REQUIRED', 400),
      );
      assert.equal(await catalogProductCount(db), 0);
    } finally {
      await db.destroy();
    }
  }

  // -- Van-sale side -------------------------------------------------------
  // 9. RED case: catalog-derived 0 (no client unitPrice) on a product
  // whose every tier is 0: refused INVALID_SALE_PRICE 400, no sale row,
  // van stock untouched (the in-transaction deduction rolls back).
  {
    const { pg, db } = await makeVanDb();
    try {
      await seedVanFoundation(db);
      await seedVanProduct(db, 101, { retail: 0, wholesale: 0, halfWholesale: 0, credit: 0, cost: 10 }, 10);
      const service = buildVanService(db);
      await assert.rejects(
        service.executeFieldSale(1, VAN_TENANT, VAN_ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 0,
          items: [{ productId: 101, qty: 1 }],
        }),
        isCode('INVALID_SALE_PRICE', 400),
      );
      assert.equal(await vanSalesCount(db), 0);
      assert.equal(await vanStockQty(db, 101), 10);
    } finally {
      await db.destroy();
    }
  }

  // 10. Priced product: the same catalog-derived sale posts (regression).
  {
    const { pg, db } = await makeVanDb();
    try {
      await seedVanFoundation(db);
      await seedVanProduct(db, 102, { retail: 100, cost: 50 }, 10);
      const service = buildVanService(db);
      const res = await service.executeFieldSale(1, VAN_TENANT, VAN_ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 100,
        items: [{ productId: 102, qty: 1 }],
      });
      assert.equal(res.total, 100);
      assert.equal(await vanSalesCount(db), 1);
      assert.equal(await vanStockQty(db, 102), 9);
    } finally {
      await db.destroy();
    }
  }

  // 11. Zero COST with a positive retail: still sells (cost is not the
  // gate — gifted stock / samples).
  {
    const { pg, db } = await makeVanDb();
    try {
      await seedVanFoundation(db);
      await seedVanProduct(db, 103, { retail: 100, cost: 0 }, 10);
      const service = buildVanService(db);
      const res = await service.executeFieldSale(1, VAN_TENANT, VAN_ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 100,
        items: [{ productId: 103, qty: 1 }],
      });
      assert.equal(res.total, 100);
      assert.equal(await vanSalesCount(db), 1);
    } finally {
      await db.destroy();
    }
  }

  // 12. Genuine bonus line (explicit bonus + active BOGO) at 0: still
  // posts at 0 — the block is for non-bonus lines only.
  {
    const { pg, db } = await makeVanDb();
    try {
      await seedVanFoundation(db);
      await seedVanProduct(db, 104, { retail: 100, cost: 50 }, 10);
      await (db as any)
        .insertInto('product_offers')
        .values({
          product_id: 104,
          offer_type: 'bogo',
          value: 100,
          min_qty: 1,
          bogo_buy_qty: 1,
          bogo_get_qty: 1,
          bogo_discount_percent: 100,
          tenant_id: VAN_TENANT,
          is_active: true,
        })
        .execute();
      const service = buildVanService(db);
      const res = await service.executeFieldSale(1, VAN_TENANT, VAN_ACCOUNT, {
        tripId: 1,
        paymentMethod: 'cash',
        paidAmount: 0,
        items: [{ productId: 104, qty: 2, isBonus: true, unitPrice: 0 }],
      });
      assert.equal(res.total, 0);
      assert.equal(await vanSalesCount(db), 1);
    } finally {
      await db.destroy();
    }
  }

  // 13. Client-sent unitPrice 0 with no BOGO: still the bonus gate
  // (BONUS_REQUIRES_BOGO_PROMOTION 403), not INVALID_SALE_PRICE — a
  // client-sent 0 infers bonus, and the bonus gate owns that path.
  {
    const { pg, db } = await makeVanDb();
    try {
      await seedVanFoundation(db);
      await seedVanProduct(db, 105, { retail: 100, cost: 50 }, 10);
      const service = buildVanService(db);
      await assert.rejects(
        service.executeFieldSale(1, VAN_TENANT, VAN_ACCOUNT, {
          tripId: 1,
          paymentMethod: 'cash',
          paidAmount: 0,
          items: [{ productId: 105, qty: 1, unitPrice: 0 }],
        }),
        isCode('BONUS_REQUIRES_BOGO_PROMOTION', 403),
      );
      assert.equal(await vanSalesCount(db), 0);
      assert.equal(await vanStockQty(db, 105), 10);
    } finally {
      await db.destroy();
    }
  }

  // 14. Source pins: the create gate + flag live in the write slice and
  // the DTO; the van block mirrors the POS throw exactly; both INVs are
  // pinned once in the invariants file. (The guard tail is NOT pinned
  // here: the tail moves with every later package, so a guard pin
  // would break on the next merge; the tail itself is covered by
  // architecture-guard.spec.ts, F12 §3 and the 54-spec sweep.)
  {
    const writeSlice = readFileSync(
      resolve(__dirname, '../../src/modules/catalog/services/catalog-product-write.service.ts'),
      'utf8',
    );
    assert.ok(writeSlice.includes('PRODUCT_ZERO_PRICE_CONFIRM_REQUIRED'), 'write slice must carry the confirm code');
    assert.ok(writeSlice.includes('confirmZeroPrice'), 'write slice must read the confirm flag');
    const dto = readFileSync(resolve(__dirname, '../../src/modules/catalog/dto/upsert-product.dto.ts'), 'utf8');
    assert.ok(dto.includes('confirmZeroPrice'), 'UpsertProductDto must declare confirmZeroPrice');
    const vanSlice = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts'),
      'utf8',
    );
    assert.ok(vanSlice.includes('INVALID_SALE_PRICE'), 'van slice must carry the POS block code');
    assert.ok(vanSlice.includes('Sale item price must be greater than zero'), 'van slice must mirror the POS message');
    const pos = readFileSync(
      resolve(__dirname, '../../src/modules/sales/services/create-sale/prepare-sale-items.ts'),
      'utf8',
    );
    assert.ok(
      pos.includes(`throw new AppError('Sale item price must be greater than zero', 'INVALID_SALE_PRICE', 400);`),
      'POS mirror throw must still exist unchanged',
    );
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    for (const inv of [NEW_INV_WARN, NEW_INV_BLOCK, NEW_INV_TOTAL]) {
      const count = (invariants.match(new RegExp(inv, 'g')) || []).length;
      assert.equal(count, 1, `${inv} must appear exactly once in ARCHITECTURE_INVARIANTS.md`);
    }
  }

  // 15. Frontend zero-total guard (R10-P0-6, frontend only): the tab
  // submit is disabled with a zero-total warning when the cart total
  // is 0 or holds no charged line, and the checkout modal refuses
  // to confirm a 0-total sale with an explicit validation error —
  // even with a supervisor PIN. The server still accepts a
  // PIN-approved 0-total sale (open product decision); no backend
  // total guard is pinned here.
  {
    const checkout = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/delivery-reps/components/van-sale/sale-checkout.tsx'),
      'utf8',
    );
    assert.ok(checkout.includes('isZeroTotal'), 'tab submit must compute the zero-total state');
    assert.ok(checkout.includes('disabled={isSubmitting || isZeroTotal}'), 'tab submit must disable on a zero total');
    assert.ok(checkout.includes('hasChargedLine'), 'tab submit must check for a charged (non-bonus) line');
    const modal = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.tsx'),
      'utf8',
    );
    assert.ok(modal.includes('isZeroTotalSale'), 'modal must compute the zero-total sale state');
    assert.ok(modal.includes('إجمالي الفاتورة 0.00'), 'modal must carry the explicit zero-total validation error');
  }

  console.log('product-zero-price: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
