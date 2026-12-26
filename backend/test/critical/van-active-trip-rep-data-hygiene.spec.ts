/*
 * P1-42 (Pack 1, rep data hygiene): the rep-facing active-trip
 * response carried every van product's costPrice and EVERY active
 * tenant price list with all of its items, so a rep's phone held
 * the company's costs and every customer's pricing rules.
 *
 * RULES PINNED HERE, driving the REAL GetActiveTripService on
 * PGlite (minimal schema, injected deps stubbed):
 * 1. No cost/margin key anywhere in the response, nested included
 *    (inventory items carry selling prices only).
 * 2. priceLists holds only the lists assigned to THIS rep's scoped
 *    customers plus the tenant default list — another rep's
 *    customer's list and an unassigned customer's list never leave
 *    the server, and customers stay rep-scoped as before.
 * 3. List items cover only van products / van categories: a rule
 *    for a product not in the van and a rule for a category with
 *    no van product are both dropped.
 * 4. A markup_cost list is resolved server-side into per-product
 *    fixed prices (product rule beats category rule, list default
 *    fills the rest) with defaultDiscountPercent zeroed, so the
 *    rep preview stays exact without the cost: product 1 (cost 80,
 *    product rule +10%, category rule +50% at qty 5) resolves to
 *    88 at every tier; product 2 (cost 50, no rule, list default
 *    +25%) resolves to 62.50.
 * 5. The no-active-trip response obeys the same rules.
 * 6. receiptSettings carries ONLY the whitelisted shop-identity /
 *    print keys for THIS tenant (JSON values parsed) — a secret key,
 *    an unrelated operational key, another tenant's identity and a
 *    planted object value under a whitelisted key never ship.
 *
 * RED-PROVEN by construction: before the fix the inventory item
 * carried costPrice, priceLists held all four seeded lists with
 * their raw items (product 3 and category 9 rules included), and
 * the markup list shipped its raw discount percents.
 *
 * Run from backend/: npx ts-node --transpile-only test/critical/van-active-trip-rep-data-hygiene.spec.ts
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadVanReceiptSettings } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/active-trip-reads.helper';
import { GetActiveTripService } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/get-active-trip.service';

const TENANT = 't-rep-hygiene';
const ACCOUNT = 'a-rep-hygiene';
const REP_ID = 4;
const VAN_LOCATION_ID = 20;

function collectKeys(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, into);
  } else if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      into.push(key);
      collectKeys(nested, into);
    }
  }
  return into;
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text, location_type text, is_active boolean DEFAULT true);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, plate_number text, model_name text, vehicle_type text, current_odometer numeric, fuel_type text, license_expires_at timestamptz, status text, assigned_rep_id bigint, van_location_id bigint);
      CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric(12,2), end_odometer numeric(12,2), van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, opened_at timestamptz, closed_at timestamptz, submitted_at timestamptz, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, variance numeric DEFAULT 0, distance_km numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, night_stock_approved boolean, notes text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, barcode text, metadata text, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, credit_price numeric, category_id bigint);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, location_id bigint, qty numeric DEFAULT 0);
      CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric, is_base_unit boolean, is_sale_unit_default boolean);
      CREATE TABLE product_offers (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, offer_type text, value numeric, start_date text, end_date text, min_qty numeric, bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric, is_active boolean DEFAULT true);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, location_id bigint, product_id bigint, movement_type text, qty numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, phone text, address text, metadata text, customer_type text, credit_limit numeric DEFAULT 0, balance numeric DEFAULT 0, is_active boolean DEFAULT true, price_list_id bigint);
      CREATE TABLE price_lists (id bigint PRIMARY KEY, tenant_id text, name text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true);
      CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, price_list_id bigint, product_id bigint, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric);
      CREATE TABLE IF NOT EXISTS return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_type text, invoice_id bigint, doc_no text, total numeric DEFAULT 0, total_amount numeric DEFAULT 0, settlement_mode text, refund_method text, status text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), exchange_tip_relief numeric DEFAULT 0, exchange_courier_relief numeric DEFAULT 0);
      CREATE TABLE IF NOT EXISTS customer_payments (rep_id bigint, id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, amount numeric DEFAULT 0, note text, payment_channel text, branch_id bigint, location_id bigint, van_trip_id bigint, created_by bigint, payment_date timestamptz DEFAULT NOW(), created_at timestamptz DEFAULT NOW());
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, total numeric DEFAULT 0, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, payment_type text, created_at timestamptz DEFAULT NOW(), customer_id bigint, van_trip_id bigint, delivery_rep_id bigint, status text);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, amount numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), note text, gps_lat numeric, gps_lng numeric, van_trip_id bigint, entry_type text, reference_id bigint, reference_type text);
      CREATE TABLE van_field_returns (approved_at timestamptz, sale_id bigint, id bigint PRIMARY KEY, tenant_id text, doc_no text, total_amount numeric DEFAULT 0, return_reason text, refund_method text, status text, created_at timestamptz DEFAULT NOW(), customer_id bigint, trip_id bigint, rep_id bigint);
      CREATE TABLE van_damaged_swaps (id bigint PRIMARY KEY, tenant_id text, damaged_product_id bigint, damaged_qty numeric, damage_reason text, replacement_product_id bigint, replacement_qty numeric, price_difference numeric, notes text, created_at timestamptz DEFAULT NOW(), customer_id bigint, trip_id bigint);
      CREATE TABLE delivery_rep_targets (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, period_month text, target_amount numeric DEFAULT 0, collection_target numeric, visits_target numeric);
      CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, visited_at timestamptz);
      CREATE TABLE hr_holidays (id bigserial PRIMARY KEY, tenant_id text, start_date date, end_date date);
    `);

    await pg.query(
      `INSERT INTO settings (tenant_id, key, value) VALUES ($1, 'currency', 'EGP'), ($1, 'timezone', 'Africa/Cairo')`,
      [TENANT],
    );
    // Receipt identity/print settings (JSON-stored like the real
    // settings save) plus rows that must never reach the rep.
    await pg.query(
      `INSERT INTO settings (tenant_id, key, value) VALUES
        ($1, 'brandName', '"عماد فخرى"'),
        ($1, 'phone', '"01001234567"'),
        ($1, 'logoData', '"data:image/png;base64,AAA"'),
        ($1, 'posReceiptTheme', '"ultra-compact"'),
        ($1, 'printShowLogo', 'true'),
        ($1, 'vanPrintShowCustomerBalance', 'false'),
        ($1, 'printShowBranch', 'true'),
        ($1, 'printShowLocation', '"false"'),
        ($1, 'printCompactReceipt', '"false"'),
        ($1, 'printShowSavingsBanner', 'false'),
        ($1, 'vanPrintShowWarehouse', '"false"'),
        ($1, 'receiptWidthMm', '80'),
        ($1, 'walletNumber', '{"planted":true}'),
        ($1, 'managerPin', '"secret-hash"'),
        ($1, 'posModuleEnabled', 'true'),
        ('t-other-tenant', 'brandName', '"محل آخر"')`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ($1, 'EGP', 1, true)`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO stock_locations (id, tenant_id, name, location_type) VALUES (10, $1, 'Main warehouse', 'internal_warehouse'), (20, $1, 'Van 4', 'van_stock')`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO delivery_representatives (id, tenant_id, name) VALUES (4, $1, 'Rep 4'), (9, $1, 'Rep 9')`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO van_sales_trips (id, tenant_id, rep_id, van_location_id, source_warehouse_id, status, settlement_status, opened_at) VALUES (10, $1, 4, 20, 10, 'open', 'open', NOW())`,
      [TENANT],
    );
    // Products 1+2 ride in the van; product 3 (cost 999) never does.
    await pg.query(
      `INSERT INTO products (id, tenant_id, name, barcode, cost_price, retail_price, wholesale_price, credit_price, category_id) VALUES
        (1, $1, 'Product A', '111', 80, 100, 90, 95, 7),
        (2, $1, 'Product B', '222', 50, 70, 60, 65, 8),
        (3, $1, 'Product C', '333', 999, 1000, 990, 995, 9)`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO product_location_stock (tenant_id, product_id, location_id, qty) VALUES ($1, 1, 20, 10), ($1, 2, 20, 5), ($1, 3, 10, 7)`,
      [TENANT],
    );
    // Customers: 101+102 belong to rep 4; 103 to rep 9; 104 unassigned.
    await pg.query(
      `INSERT INTO customers (id, tenant_id, name, metadata, customer_type, price_list_id) VALUES
        (101, $1, 'Mine Markup', '{"assigned_rep_ids":[4]}', 'cash', 201),
        (102, $1, 'Mine Default', '{"assigned_rep_ids":[4]}', 'cash', NULL),
        (103, $1, 'Other Rep', '{"assigned_rep_ids":[9]}', 'cash', 203),
        (104, $1, 'Unassigned', '{}', 'cash', 204)`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO price_lists (id, tenant_id, name, type, default_discount_percent, is_default, is_active) VALUES
        (201, $1, 'Markup mine', 'markup_cost', 25, false, true),
        (202, $1, 'Tenant default', 'percentage', 5, true, true),
        (203, $1, 'Other rep list', 'percentage', 99, false, true),
        (204, $1, 'Unassigned list', 'markup_cost', 99, false, true)`,
      [TENANT],
    );
    await pg.query(
      `INSERT INTO price_list_items (tenant_id, price_list_id, product_id, category_id, min_quantity, fixed_price, discount_percent) VALUES
        ($1, 201, 1, NULL, 1, NULL, 10),
        ($1, 201, NULL, 7, 5, NULL, 50),
        ($1, 201, 3, NULL, 1, NULL, 10),
        ($1, 201, NULL, 9, 1, NULL, 10),
        ($1, 202, 2, NULL, 1, 66, NULL),
        ($1, 202, NULL, 8, 2, NULL, 10),
        ($1, 202, 3, NULL, 1, 1, NULL),
        ($1, 202, NULL, 9, 1, NULL, 90),
        ($1, 203, 1, NULL, 1, 1, NULL),
        ($1, 204, 1, NULL, 1, NULL, 99)`,
      [TENANT],
    );

    const service = new GetActiveTripService(
      db as never,
      async () => ({ id: VAN_LOCATION_ID, name: 'Van 4' }),
      async () => new Set<number>(),
      async () => false,
      async () => false,
    );

    const assertHygiene = (result: Awaited<ReturnType<GetActiveTripService['getActiveTrip']>>, label: string) => {
      // 1. No cost/margin key anywhere, nested included.
      const offending = collectKeys(result).filter((key) => /cost|margin/i.test(key));
      assert.deepEqual(offending, [], `${label}: cost/margin keys leaked: ${offending.join(', ')}`);
      assert.ok(!JSON.stringify(result).includes('costPrice'), `${label}: costPrice in serialized response`);

      // Inventory is the van scope with selling prices intact.
      assert.deepEqual(
        result.inventory.map((it) => it.productId).sort(),
        [1, 2],
        `${label}: inventory holds van products only`,
      );
      const productA = result.inventory.find((it) => it.productId === 1) as unknown as Record<string, unknown>;
      assert.equal(productA.retailPrice, 100, `${label}: retail selling price survives`);
      assert.equal(productA.wholesalePrice, 90, `${label}: wholesale selling price survives`);

      // 2. Customers and lists are rep-scoped.
      assert.deepEqual(result.customers.map((c) => c.id).sort(), [101, 102], `${label}: only the rep's customers`);
      assert.deepEqual(
        result.priceLists.map((pl) => pl.id).sort(),
        [201, 202],
        `${label}: only the rep customers' list plus the tenant default list`,
      );

      // 3+4. Markup list resolved to fixed prices, van scope only.
      const markup = result.priceLists.find((pl) => pl.id === 201)!;
      assert.equal(markup.defaultDiscountPercent, 0, `${label}: markup default baked in, not re-sent`);
      assert.ok(
        markup.items.every((it) => it.productId === 1 || it.productId === 2),
        `${label}: markup items cover van products only (no product 3, no category 9)`,
      );
      const markupA = markup.items.filter((it) => it.productId === 1);
      assert.deepEqual(
        markupA.map((it) => [it.minQuantity, it.fixedPrice]),
        [[1, 88]],
        `${label}: product rule +10% on cost 80 wins at every tier (category +50% never applies)`,
      );
      const markupB = markup.items.filter((it) => it.productId === 2);
      assert.deepEqual(
        markupB.map((it) => [it.minQuantity, it.fixedPrice]),
        [[1, 62.5]],
        `${label}: list default +25% on cost 50 resolves to 62.50`,
      );

      // 3. Default percentage list keeps its shape, van scope only.
      const fallback = result.priceLists.find((pl) => pl.id === 202)!;
      assert.equal(fallback.defaultDiscountPercent, 5, `${label}: percentage default percent untouched`);
      assert.ok(
        fallback.items.every((it) => it.productId !== 3 && it.categoryId !== 9),
        `${label}: default list drops non-van product/category rules`,
      );
      assert.ok(
        fallback.items.some((it) => it.productId === 2 && it.fixedPrice === 66),
        `${label}: van product fixed rule survives`,
      );
      assert.ok(
        fallback.items.some((it) => it.productId === null && it.categoryId === 8 && it.discountPercent === 10),
        `${label}: van category rule survives`,
      );

      // 6. Receipt settings: whitelist only, this tenant only,
      // JSON values parsed, planted object value dropped.
      assert.deepEqual(
        result.receiptSettings,
        {
          currency: 'EGP',
          brandName: 'عماد فخرى',
          phone: '01001234567',
          logoData: 'data:image/png;base64,AAA',
          posReceiptTheme: 'ultra-compact',
          printShowLogo: true,
          vanPrintShowCustomerBalance: false,
          printShowBranch: true,
          printShowLocation: false,
          printCompactReceipt: false,
          printShowSavingsBanner: false,
          // Double-encoded OFF must arrive as boolean false, never
          // the truthy string "false" (warehouse printed while the
          // van toggle was unchecked, general toggles on).
          vanPrintShowWarehouse: false,
          receiptWidthMm: 80,
        },
        `${label}: receiptSettings is exactly the whitelisted scalar subset`,
      );
      assert.ok(!JSON.stringify(result).includes('secret-hash'), `${label}: secret setting leaked`);
      assert.ok(!JSON.stringify(result).includes('محل آخر'), `${label}: other tenant identity leaked`);
    };

    const withTrip = await service.getActiveTrip(REP_ID, TENANT, ACCOUNT);
    assert.equal(withTrip.hasActiveTrip, true);
    assertHygiene(withTrip, 'active trip');
    console.log(
      '1-4. active-trip response: no cost/margin keys, rep-scoped lists, markup resolved to fixed prices, passed',
    );

    // 5. Same hygiene with no open trip.
    await pg.query(`UPDATE van_sales_trips SET status = 'settled', settlement_status = 'settled' WHERE id = 10`);
    const withoutTrip = await service.getActiveTrip(REP_ID, TENANT, ACCOUNT);
    assert.equal(withoutTrip.hasActiveTrip, false);
    assertHygiene(withoutTrip, 'no active trip');
    console.log('5. no-active-trip response obeys the same hygiene, passed');

    // 6. Fast /receipt-settings read uses the exact same whitelisted loader & no-store header (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS).
    const fastSlice = await loadVanReceiptSettings(db as never, TENANT);
    assert.deepEqual(fastSlice, withoutTrip.receiptSettings, 'fast receipt-settings slice matches active-trip slice');
    assert.equal(fastSlice.vanPrintShowWarehouse, false, 'fast slice coerces double-encoded false to boolean false');
    const controllerSrc = readFileSync(
      resolve(__dirname, '../../src/modules/delivery-reps/van-sales.controller.ts'),
      'utf8',
    );
    assert.match(
      controllerSrc,
      /@Get\('receipt-settings'\)[\s\S]*?@Header\('Cache-Control',\s*'private, no-cache, no-store, must-revalidate'\)/,
      'VanSalesController exposes GET receipt-settings with Cache-Control no-store',
    );
    console.log('6. fast GET /receipt-settings endpoint hygiene and no-store header, passed');

    // 7. Phones that were not updated keep reading the same
    // offer-inclusive fields; the new pricing inputs sit beside them.
    await pg.query(
      `INSERT INTO product_offers (tenant_id, product_id, offer_type, value, start_date, end_date, min_qty) VALUES
        ($1, 1, 'percent', 10, '2020-01-01', '2999-12-31', 1)`,
      [TENANT],
    );
    const offered = (await service.getActiveTrip(REP_ID, TENANT, ACCOUNT)).inventory.find((it) => it.productId === 1);
    assert.deepEqual(
      {
        retailPrice: offered?.retailPrice,
        originalPrice: offered?.originalPrice,
        offerBadge: offered?.offerBadge,
        hasActiveOffer: offered?.hasActiveOffer,
        discountPerUnit: offered?.discountPerUnit,
      },
      { retailPrice: 90, originalPrice: 100, offerBadge: 'خصم 10%', hasActiveOffer: true, discountPerUnit: 10 },
    );
    assert.equal(offered?.baseRetailPrice, 100);
    assert.equal(offered?.halfWholesalePrice, 0);
    assert.deepEqual(offered?.offers, [
      {
        offerType: 'percent',
        value: 10,
        minQty: 1,
        startDate: '2020-01-01',
        endDate: '2999-12-31',
        bogoBuyQty: null,
        bogoGetQty: null,
        bogoDiscountPercent: null,
        happyHourStart: null,
        happyHourEnd: null,
        daysOfWeek: null,
      },
    ]);
    console.log('7. offer fields unchanged for older phones, pricing inputs added, passed');

    console.log('van-active-trip-rep-data-hygiene: all cases passed');
  } finally {
    await db.destroy();
  }
}

void main();
