/*
 * Core Hardening Package 4 — End-to-end PGlite verification covering:
 *   1. Tenant isolation (`tenant_id`) across accounting recovery, sale-edit
 *      remediation, restaurant F&B slices, and BOM/product joins.
 *   2. Heavy report DB protection (`SET TRANSACTION READ ONLY` + bounded
 *      `SET LOCAL statement_timeout = 8000ms`) without breaking write endpoints
 *      (`saveTemplate` / `deleteTemplate`).
 *   3. Unified operational sellable stock (`operationalSellableQty` excluding
 *      `damaged`, `in_transit`, `quarantine`, `van_stock`) wired into
 *      marketplace sync/mappings, Pre-Sales, storefront checkout, reordering
 *      rules, and `/api/reports/inventory` while preserving `products.stock_qty`
 *      and `GL 1140`.
 *   4. Extended accounting integrity (`STOCK_LOCATION_MOVEMENTS_LEDGER` catching
 *      opposing `+10 / -10` per-location drift with 0 false positives on legacy
 *      pre-multi-location products, plus `STOCK_RESERVED_QTY_INTEGRITY`).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { AccountingRecoveryService } from '../../src/modules/accounting/services/accounting-recovery.service';
import { discoverSaleEditDiscrepancies } from '../../src/modules/accounting/remediation/sale-edit-remediation.engine';
import { inspectAccountingIntegrity } from '../../src/modules/accounting/accounting-integrity';
import { RestaurantFnbStampsCostingSlice } from '../../src/modules/sales/services/restaurant-fnb/restaurant-fnb-stamps-costing';
import { RestaurantFnbConfirmZonesSlice } from '../../src/modules/sales/services/restaurant-fnb/restaurant-fnb-confirm-zones';
import { RestaurantFnbPrepSlice } from '../../src/modules/sales/services/restaurant-fnb/restaurant-fnb-prep';
import { RestaurantFnbUpsellLayoutsSlice } from '../../src/modules/sales/services/restaurant-fnb/restaurant-fnb-upsell-layouts';
import { SalesStockAndPricingHelper } from '../../src/modules/sales/services/sales-stock-and-pricing.helper';
import { runReadOnlyReport } from '../../src/common/utils/read-only-report-tx';
import { loadOperationalSellableStockMap } from '../../src/common/utils/operational-sellable-stock';
import { MarketplaceSyncInventoryService } from '../../src/modules/storefront/services/marketplace-sync-inventory.service';
import { MarketplaceSyncMappingsService } from '../../src/modules/storefront/services/marketplace-sync-mappings.service';
import { CreatePreSalesOrderSlice } from '../../src/modules/delivery-reps/services/van-pre-sales/create-pre-sales-order';
import { StorefrontOrderCreateService } from '../../src/modules/storefront/services/storefront-order-create.service';
import { ReorderingRulesService } from '../../src/modules/inventory/services/reordering-rules.service';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { ReportsAdminService } from '../../src/modules/reports/services/reports-admin.service';
import { DynamicPivotService } from '../../src/modules/reports/services/dynamic-pivot.service';

function makeAuth(tenantId: string, role: AuthContext['role'] = 'admin'): AuthContext {
  return {
    tenantId,
    accountId: `${tenantId}:main`,
    userId: 1,
    username: `user_${tenantId}`,
    role,
    sessionId: `sess_${tenantId}`,
    permissions: ['*', 'reports', 'audit', 'accounting', 'manage_restaurant'],
  };
}

// =========================================================================
// 1. TENANT ISOLATION (tenant_id)
// =========================================================================
async function testTenantIsolation(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE accounting_posting_failures (
        id bigserial PRIMARY KEY,
        tenant_id text,
        account_id text,
        source_type text,
        source_id bigint,
        attempts int DEFAULT 0,
        first_failed_at timestamptz DEFAULT NOW(),
        last_attempt_at timestamptz DEFAULT NOW(),
        resolved_at timestamptz,
        error_message text DEFAULT ''
      );
      CREATE TABLE journal_entries (
        id bigserial PRIMARY KEY,
        tenant_id text,
        account_id text,
        source_type text,
        source_id bigint,
        status text DEFAULT 'posted',
        entry_no text,
        entry_date timestamptz DEFAULT NOW(),
        reversed_by_entry_id bigint
      );
      CREATE TABLE journal_entry_lines (
        id bigserial PRIMARY KEY,
        journal_entry_id bigint,
        tenant_id text,
        account_id bigint,
        debit numeric DEFAULT 0,
        credit numeric DEFAULT 0
      );
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text);
      CREATE TABLE sales (
        id bigint PRIMARY KEY, tenant_id text, doc_no text, customer_id bigint,
        subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_amount numeric DEFAULT 0,
        total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0,
        status text DEFAULT 'posted', sale_origin text, payment_type text DEFAULT 'cash',
        prices_include_tax boolean DEFAULT false, delivery_fee numeric DEFAULT 0,
        service_charge numeric DEFAULT 0, tip_amount numeric DEFAULT 0, exchange_return_id bigint
      );
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, qty numeric, cost_price numeric);
      CREATE TABLE products (
        id bigint PRIMARY KEY, tenant_id text, account_id text, name text,
        price numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0,
        stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0,
        is_active boolean DEFAULT true, deleted_at timestamptz
      );
      CREATE TABLE product_location_stock (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0
      );
      CREATE TABLE manufacturing_boms (id bigint PRIMARY KEY, tenant_id text, product_id bigint, is_active boolean DEFAULT true);
      CREATE TABLE manufacturing_bom_lines (id bigserial PRIMARY KEY, tenant_id text, bom_id bigint, component_product_id bigint, quantity numeric);
      CREATE TABLE restaurant_stamp_cards (
        id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, program_name text,
        target_stamps int, current_stamps int, total_completed_cards int,
        reward_description text, last_stamped_at timestamptz, created_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE restaurant_tip_pools (
        id bigserial PRIMARY KEY, tenant_id text, status text, distributed_by bigint,
        distributed_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE restaurant_prep_sheet_items (
        id bigserial PRIMARY KEY, tenant_id text, product_name text, unit_name text,
        prep_required numeric, prep_actual numeric, status text, updated_at timestamptz
      );
      CREATE TABLE restaurant_table_layouts (
        id bigserial PRIMARY KEY, tenant_id text, branch_id bigint, table_number text,
        zone_code text, shape text, x_pos numeric, y_pos numeric, width numeric, height numeric,
        seats int, rotation numeric, is_active boolean, created_at timestamptz, updated_at timestamptz
      );
    `);

    // 1a. AccountingRecoveryService: all UPDATE statements enforce tenant_id
    const recoverySrc = readFileSync(
      resolve(__dirname, '../../src/modules/accounting/services/accounting-recovery.service.ts'),
      'utf8',
    );
    const updateBlocks = recoverySrc.match(/UPDATE accounting_posting_failures[\s\S]*?WHERE[\s\S]*?`/g) || [];
    // Prompt 5 [A1] added the two permanent cancelled-document
    // resolutions (pre-check + handler refusal): 3 -> 5. Closure
    // batch 2 [A1] merged the cancelled and already-posted
    // pre-check resolutions into the one central-gate resolution:
    // 5 -> 4, every one still tenant-guarded by the loop below.
    assert.equal(
      updateBlocks.length,
      4,
      'accounting-recovery.service.ts must have 4 UPDATE accounting_posting_failures',
    );
    assert.equal(
      recoverySrc.split('Cancelled document: recovery skipped permanently').length - 1,
      2,
      'both cancelled-document resolutions are permanent',
    );
    for (const block of updateBlocks) {
      assert.ok(block.includes('AND tenant_id ='), `Missing tenant_id guard in UPDATE block: ${block}`);
    }

    await pg.query(`INSERT INTO sales (id, tenant_id, doc_no, status) VALUES (1001, 't1', 'S-1001', 'posted')`);
    await pg.query(
      `INSERT INTO accounting_posting_failures (id, tenant_id, account_id, source_type, source_id, attempts, error_message)
       VALUES
         (10, 't1', 't1:main', 'sale', 1001, 0, 'transient'),
         (20, 't2', 't2:main', 'unknown_source_type', 2002, 0, 'initial')`,
    );
    const postedCalls: Array<{ tenantId: string; sourceId: number }> = [];
    const postingStub = {
      postSale: async (trx: any, sourceId: number, auth: AuthContext) => {
        postedCalls.push({ tenantId: String(auth.tenantId || ''), sourceId });
        // Prompt 2: recovery resolves only over an ACTIVE posted
        // journal, so the stub posts one like the real handler.
        await sql`INSERT INTO journal_entries (tenant_id, source_type, source_id, status)
          VALUES ('t1', 'sale', ${sourceId}, 'posted')`.execute(trx);
        return { posted: true, journalEntryId: 1 };
      },
    };
    const recovery = new AccountingRecoveryService(db, {} as never, postingStub as never);
    const retryRes = await recovery.retryFailedPostings();
    assert.equal(retryRes.attempted, 2);
    assert.equal(retryRes.recovered, 1);
    assert.deepEqual(postedCalls, [{ tenantId: 't1', sourceId: 1001 }]);
    const failureRows = (
      await pg.query<{ id: string; tenant_id: string; resolved_at: unknown; attempts: number }>(
        `SELECT id, tenant_id, resolved_at, attempts FROM accounting_posting_failures ORDER BY id`,
      )
    ).rows;
    assert.ok(failureRows[0].resolved_at != null, 't1 failure must be resolved');
    assert.equal(failureRows[1].resolved_at, null, 't2 failure must stay unresolved');
    assert.equal(Number(failureRows[1].attempts), 1, 't2 failure attempts incremented only for t2');

    // 1b. sale-edit-remediation.engine.ts ignores cross-tenant journal_entry_lines rows
    await pg.exec(`
      INSERT INTO accounting_accounts (id, tenant_id, code) VALUES
        (1, 't1', '1110'), (2, 't1', '4100'), (3, 't1', '5100'), (4, 't1', '1140');
      INSERT INTO sales (id, tenant_id, doc_no, subtotal, total, paid_amount, status)
        VALUES (501, 't1', 'S-501', 100, 100, 100, 'posted');
      INSERT INTO sale_items (tenant_id, sale_id, qty, cost_price) VALUES ('t1', 501, 1, 60);
      INSERT INTO journal_entries (id, tenant_id, account_id, source_type, source_id, status, entry_no) VALUES
        (701, 't1', 't1:main', 'sale', 501, 'posted', 'JE-701'),
        (702, 't1', 't1:main', 'sale_edit', 501, 'posted', 'JE-702');
      INSERT INTO journal_entry_lines (journal_entry_id, tenant_id, account_id, debit, credit) VALUES
        (701, 't1', 1, 100, 0),
        (701, 't1', 2, 0, 100),
        (701, 't2', 1, 9999, 0),
        (702, 't1', 1, 120, 0),
        (702, 't1', 2, 0, 120);
    `);
    const candidates = await discoverSaleEditDiscrepancies(db, 't1');
    assert.equal(candidates.length, 1);
    const j701 = candidates[0].journals.find((j) => j.journalId === 701)!;
    assert.equal(j701.totals.cashDebit, 100, 'cross-tenant t2 line (9999) must NEVER be read into t1 journal totals');
    assert.equal(j701.totalDebit, 100);

    // 1c. restaurant-fnb-stamps-costing.ts excludes cross-tenant BOM component cost_price
    await pg.exec(`
      INSERT INTO products (id, tenant_id, account_id, name, price, cost_price) VALUES
        (100, 't1', 't1:main', 'Burger', 100, 30),
        (101, 't1', 't1:main', 'Beef Patty', 0, 20),
        (201, 't2', 't2:main', 'Other Tenant Truffle', 0, 900);
      INSERT INTO manufacturing_boms (id, tenant_id, product_id, is_active) VALUES (1, 't1', 100, true);
      INSERT INTO manufacturing_bom_lines (tenant_id, bom_id, component_product_id, quantity) VALUES ('t1', 1, 101, 2), ('t1', 1, 201, 1);
    `);
    const stampsSlice = new RestaurantFnbStampsCostingSlice(db);
    const fluc = await stampsSlice.getPlateCostFluctuations({ tenantId: 't1', accountId: 't1:main' });
    assert.equal(fluc.length, 1);
    assert.equal(fluc[0].liveCost, 40, 'Cross-tenant component cost (900) must be excluded; only 2 * 20 = 40');

    // 1d. Restaurant F&B update paths cannot mutate another tenant's records
    await pg.exec(`
      INSERT INTO restaurant_tip_pools (id, tenant_id, status) VALUES (301, 't2', 'open');
      INSERT INTO restaurant_prep_sheet_items (id, tenant_id, product_name, unit_name, prep_required, prep_actual, status)
        VALUES (401, 't2', 'Sauce', 'L', 10, 0, 'pending');
      INSERT INTO restaurant_table_layouts (id, tenant_id, table_number, zone_code, shape, x_pos, y_pos, width, height, seats, rotation, is_active)
        VALUES (501, 't2', 'T1', 'main', 'square', 10, 10, 80, 80, 4, 0, true);
    `);
    const confirmZones = new RestaurantFnbConfirmZonesSlice(db, () => undefined);
    await assert.rejects(
      () => confirmZones.confirmTipDistribution({ tenantId: 't1', accountId: 't1:main', role: 'admin' }, 301),
      /مجمع الإكراميات غير موجود/,
    );
    const prepSlice = new RestaurantFnbPrepSlice(db);
    await assert.rejects(
      () => prepSlice.recordPrepProduction({ tenantId: 't1', accountId: 't1:main' }, 401, 5),
      /بند ورقة التحضير غير موجود/,
    );
    const layoutsSlice = new RestaurantFnbUpsellLayoutsSlice(db, () => undefined);
    await layoutsSlice.saveTableLayouts({ tenantId: 't1', accountId: 't1:main', role: 'admin' }, [
      { table_number: 'T1', zone_code: 'vip', x_pos: 99 } as never,
    ]);
    const t2Layout = (
      await pg.query<{ zone_code: string }>(`SELECT zone_code FROM restaurant_table_layouts WHERE id = 501`)
    ).rows[0];
    assert.equal(t2Layout.zone_code, 'main', 't1 saveTableLayouts must never modify t2 layout');

    // 1e. SalesStockAndPricingHelper.lockSaleStockRows ignores cross-tenant BOM components
    const stockHelper = new SalesStockAndPricingHelper({
      authz: {} as never,
      getTenantSettingsMap: async () => new Map(),
      loadFlatAddonCosts: async () => new Map(),
    });
    // Would throw PRODUCT_NOT_FOUND for #201 if cross-tenant component 201 leaked into productIds lock set!
    await stockHelper.lockSaleStockRows(db, { tenantId: 't1', accountId: 't1:main' }, [{ productId: 100 }]);

    // Source pins for update-sale.service.ts and sales-held.service.ts BOM tenant isolation
    for (const rel of [
      '../../src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts',
      '../../src/modules/sales/services/sales-held.service.ts',
      '../../src/modules/sales/services/sales-stock-and-pricing.helper.ts',
    ]) {
      const src = readFileSync(resolve(__dirname, rel), 'utf8');
      assert.ok(
        src.includes("innerJoin('manufacturing_boms as b'") && src.includes("on('b.tenant_id', '=', scope.tenantId)"),
        `${rel}: manufacturing_bom_lines query must enforce b.tenant_id`,
      );
      assert.ok(
        src.includes("on('p.tenant_id', '=', scope.tenantId)"),
        `${rel}: manufacturing_bom_lines product join must enforce p.tenant_id`,
      );
    }

    console.log('  [1/4] Tenant isolation (tenant_id) tests passed');
  } finally {
    await db.destroy();
  }
}

// =========================================================================
// 2. HEAVY REPORTS READ ONLY + statement_timeout PROTECTION
// =========================================================================
async function testReadOnlyReportsGuard(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE custom_bi_pivot_reports (
        id text PRIMARY KEY, tenant_id text, name text, description text, dataset text,
        row_dimension text, col_dimension text, metric text, date_from text, date_to text,
        filters text, created_by bigint, is_favorite boolean, created_at timestamptz, updated_at timestamptz
      );
      CREATE TABLE sales (
        id bigserial PRIMARY KEY, tenant_id text, doc_no text, branch_id bigint, customer_id bigint,
        delivery_rep_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(),
        status text DEFAULT 'posted', total numeric DEFAULT 0, paid_amount numeric DEFAULT 0,
        store_credit_used numeric DEFAULT 0, tax_amount numeric DEFAULT 0,
        delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0,
        payment_type text DEFAULT 'cash', order_type text DEFAULT 'pos', note text DEFAULT ''
      );
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, qty numeric, line_total numeric, net_line_total numeric, cost_price numeric);
      CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, return_type text, invoice_id bigint, total numeric DEFAULT 0, created_by bigint, created_at timestamptz DEFAULT NOW(), doc_no text, note text);
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, qty numeric, line_total numeric, allocated_tax numeric, cost_price numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, name text, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, display_name text, role text, is_active boolean DEFAULT true, last_login_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric, created_by bigint, created_at timestamptz, status text, doc_no text, note text);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, title text, amount numeric, expense_date timestamptz, created_by bigint, note text);
      CREATE TABLE audit_logs (id bigint PRIMARY KEY, tenant_id text, action text, details text, created_by bigint, created_at timestamptz);
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, doc_no text, opened_by bigint, opening_cash numeric, opening_note text, status text, created_at timestamptz);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, cost_price numeric);
    `);

    // 2a. Direct proof that runReadOnlyReport enforces READ ONLY and 8000ms statement_timeout
    const txInfo = await runReadOnlyReport(db, async (trx) => {
      const ro = (await sql<{ v: string }>`SELECT current_setting('transaction_read_only') AS v`.execute(trx)).rows[0]
        ?.v;
      const to = (await sql<{ v: string }>`SELECT current_setting('statement_timeout') AS v`.execute(trx)).rows[0]?.v;
      // Nested call must reuse transaction without deadlock
      const nestedRo = await runReadOnlyReport(trx, async (inner) => {
        return (await sql<{ v: string }>`SELECT current_setting('transaction_read_only') AS v`.execute(inner)).rows[0]
          ?.v;
      });
      return { ro, to, nestedRo };
    });
    assert.equal(txInfo.ro, 'on', 'transaction_read_only must be ON inside runReadOnlyReport');
    assert.equal(txInfo.nestedRo, 'on', 'nested runReadOnlyReport must preserve READ ONLY without deadlock');
    assert.ok(
      txInfo.to === '8s' || txInfo.to === '8000ms',
      `statement_timeout must be 8s/8000ms inside runReadOnlyReport, got ${txInfo.to}`,
    );

    // Attempting a write inside runReadOnlyReport must be rejected by PostgreSQL
    await assert.rejects(
      () =>
        runReadOnlyReport(db, async (trx) => {
          await sql`INSERT INTO settings (tenant_id, key, value) VALUES ('t1', 'bad', '1')`.execute(trx);
        }),
      /read-only transaction/i,
    );

    // 2b. DynamicPivotService: executePivot runs under READ ONLY while saveTemplate/deleteTemplate still write
    const pivot = new DynamicPivotService(db);
    const auth = makeAuth('t1');
    const saved = await pivot.saveTemplate(auth, {
      name: 'Monthly Sales',
      dataset: 'sales',
      rowDimension: 'date_month',
      metric: 'total_amount',
    } as never);
    assert.equal(saved.success, true);
    const pivotRes = await pivot.executePivot(auth, {
      dataset: 'sales',
      rowDimension: 'date_month',
      metric: 'total_amount',
    } as never);
    assert.ok(Array.isArray(pivotRes.rowKeys));
    const del = await pivot.deleteTemplate(auth, saved.id);
    assert.equal(del.success, true);

    // 2c. ReportsAdminService.employeeSummary runs cleanly inside READ ONLY
    const adminReports = new ReportsAdminService(db);
    const empRes = await adminReports.employeeSummary({}, auth);
    assert.ok(Array.isArray(empRes.rows));

    console.log('  [2/4] Heavy reports READ ONLY + statement_timeout tests passed');
  } finally {
    await db.destroy();
  }
}

// =========================================================================
// 3. OPERATIONAL SELLABLE STOCK (EXCLUDING damaged, in_transit, quarantine, van_stock)
// =========================================================================
async function testOperationalSellableStock(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (
        id text PRIMARY KEY, slug text, name text, plan_id text, extra_features jsonb,
        activity_type text, currency text DEFAULT 'EGP'
      );
      CREATE TABLE settings (tenant_id text, key text, value text);
      INSERT INTO settings VALUES ('t1','vanPreSalesEnabled','true'),('t1','vanBogoEnabled','true'),('t1','vanAutoCommissionEnabled','true');
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE branches (
        id bigint PRIMARY KEY, tenant_id text, name text,
        default_stock_location_id bigint, sales_stock_mode text DEFAULT 'all_operational_locations',
        allow_external_sales_stock boolean DEFAULT false, is_active boolean DEFAULT true
      );
      CREATE TABLE stock_locations (
        id bigint PRIMARY KEY, tenant_id text, account_id text, name text,
        branch_id bigint, location_type text, is_active boolean DEFAULT true
      );
      CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, phone text);
      -- Van pack 4: the pre-sales customer lookup/auto-create reads
      -- metadata/balance/customer_type and writes customer_type/
      -- credit_limit/metadata, so the fixture carries those columns;
      -- without them the booking died on a missing column before the
      -- stock-availability refusal below could ever fire.
      CREATE TABLE customers (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, name text,
        phone text, address text, balance numeric DEFAULT 0, is_active boolean DEFAULT true, credit_limit numeric DEFAULT 0, metadata text, customer_type text);
      CREATE TABLE products (
        id bigint PRIMARY KEY, tenant_id text, account_id text, name text,
        barcode text, style_code text, category_id bigint, supplier_id bigint,
        item_type text DEFAULT 'product', is_active boolean DEFAULT true,
        cost_price numeric DEFAULT 10, retail_price numeric DEFAULT 25,
        wholesale_price numeric DEFAULT 20, credit_price numeric DEFAULT 25,
        consumer_price numeric DEFAULT 25, min_stock_qty numeric DEFAULT 30,
        stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0,
        metadata jsonb, updated_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE product_location_stock (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0,
        created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE product_offers (
        id bigserial PRIMARY KEY, tenant_id text, product_id bigint, offer_type text,
        value numeric, min_qty numeric, start_date date, end_date date,
        bogo_buy_qty numeric, bogo_get_qty numeric, bogo_discount_percent numeric,
        happy_hour_start text, happy_hour_end text, days_of_week text, is_active boolean DEFAULT true
      );
      CREATE TABLE sales_orders (client_tx_id text, 
        id bigserial PRIMARY KEY, tenant_id text, account_id text, order_number text,
        customer_id bigint, customer_name text, customer_phone text, customer_address text,
        branch_id bigint, warehouse_location_id bigint, rep_id bigint, order_source text,
        payment_terms text, subtotal numeric, discount_amount numeric, tax_amount numeric,
        total_amount numeric, status text, notes text, delivery_date timestamptz,
        created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, sale_id bigint, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text);
      CREATE TABLE sales_order_items (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint,
        product_id bigint, product_name text, unit_name text, unit_multiplier numeric,
        quantity numeric, reserved_quantity numeric, delivered_quantity numeric,
        unit_price numeric, consumer_price numeric, pricing_tier_type text,
        unit_offer_savings numeric, discount numeric, total numeric, created_at timestamptz DEFAULT NOW(), rejected_quantity numeric DEFAULT 0);
      CREATE TABLE delivery_representatives (
        id bigint PRIMARY KEY, tenant_id text, account_id text, name text,
        van_location_id bigint, is_active boolean DEFAULT true, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
      CREATE TABLE van_sales_trips (
        id bigserial PRIMARY KEY, tenant_id text, rep_id bigint,
        source_warehouse_id bigint, status text
      );
      CREATE TABLE van_load_requisitions (
        id bigserial PRIMARY KEY, tenant_id text, rep_id bigint,
        source_warehouse_id bigint, status text
      );
      CREATE TABLE reordering_rules (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        warehouse_id bigint, branch_id bigint, min_qty numeric, max_qty numeric,
        qty_multiple numeric, preferred_supplier_id bigint, action_mode text,
        is_active boolean DEFAULT true, last_run_at timestamptz, last_trigger_status text,
        last_generated_po_id bigint, notes text, created_by bigint,
        created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE purchase_orders (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, order_number text,
        supplier_id bigint, warehouse_id bigint, status text
      );
      CREATE TABLE purchase_order_items (
        id bigserial PRIMARY KEY, tenant_id text, purchase_order_id bigint,
        product_id bigint, quantity numeric, received_quantity numeric
      );
      CREATE TABLE online_orders (
        id bigserial PRIMARY KEY, tenant_id text, order_number text, idempotency_key text,
        access_token_hash text, total_amount numeric, subtotal numeric, delivery_fee numeric,
        discount_amount numeric, coupon_code text, items_json text
      );
    `);

    await pg.exec(`
      INSERT INTO tenants (id, slug, name, plan_id, activity_type) VALUES ('t1', 'shop1', 'Shop 1', 'pro', 'retail');
      INSERT INTO branches (id, tenant_id, name, default_stock_location_id) VALUES (1, 't1', 'Main Branch', 10);
      INSERT INTO stock_locations (id, tenant_id, account_id, name, branch_id, location_type, is_active) VALUES
        (10, 't1', 't1:main', 'Main Store', 1, 'branch_stock', true),
        (11, 't1', 't1:main', 'Damaged Room', 1, 'damaged', true),
        (12, 't1', 't1:main', 'Quarantine Room', 1, 'quarantine', true),
        (13, 't1', 't1:main', 'Transit Truck', 1, 'in_transit', true),
        (14, 't1', 't1:main', 'Van #1', 1, 'van_stock', true);
      INSERT INTO suppliers (id, tenant_id, name) VALUES (1, 't1', 'Main Supplier');

      -- Product 1: global stock_qty=100, reserved_qty=5
      --   branch_stock=25 (reserved 5 -> sellable 20)
      --   damaged=40, quarantine=20, in_transit=10, van_stock=5 (non-sellable = 75)
      INSERT INTO products (id, tenant_id, account_id, name, barcode, supplier_id, stock_qty, reserved_qty, min_stock_qty, cost_price, retail_price)
        VALUES
          (1, 't1', 't1:main', 'Mixed Stock Item', 'BC-1', 1, 100, 5, 30, 10, 25),
          (2, 't1', 't1:main', 'All Damaged Item', 'BC-2', 1, 30, 0, 5, 10, 25);

      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES
        ('t1', 't1:main', 1, 1, 10, 25, 5),
        ('t1', 't1:main', 1, 1, 11, 40, 0),
        ('t1', 't1:main', 1, 1, 12, 20, 0),
        ('t1', 't1:main', 1, 1, 13, 10, 0),
        ('t1', 't1:main', 1, 1, 14, 5, 0),
        ('t1', 't1:main', 2, 1, 11, 18, 0),
        ('t1', 't1:main', 2, 1, 12, 12, 0);
    `);

    const auth = makeAuth('t1');

    // 3a. Shared operational sellable stock helper
    const stockMap = await loadOperationalSellableStockMap(db, 't1', [1, 2]);
    const snap1 = stockMap.get(1)!;
    assert.equal(snap1.globalStockQty, 100, 'globalStockQty stays 100 for GL 1140 alignment');
    assert.equal(snap1.operationalOnHandQty, 25);
    assert.equal(snap1.operationalSellableQty, 20);
    assert.equal(snap1.nonSellableQty, 75);
    assert.equal(snap1.damagedQty, 40);
    assert.equal(snap1.quarantineQty, 20);
    assert.equal(snap1.inTransitQty, 10);
    assert.equal(snap1.vanStockQty, 5);
    assert.equal(stockMap.get(2)!.operationalSellableQty, 0);

    // 3b. MarketplaceSyncInventoryService & MarketplaceSyncMappingsService push 20 & 0 (never 100 & 30)
    const settingsStore = new Map<string, unknown>();
    settingsStore.set('marketplace_sku_mappings', [
      { id: 'm1', productId: 1, marketplace: 'amazon', marketplaceSku: 'AMZ-1', syncStock: true, currentLocalStock: 0 },
      { id: 'm2', productId: 2, marketplace: 'amazon', marketplaceSku: 'AMZ-2', syncStock: true, currentLocalStock: 0 },
    ]);
    const getSettingJson = async <T>(key: string, _t: string, def: T): Promise<T> =>
      settingsStore.has(key) ? (settingsStore.get(key) as T) : def;
    const setSettingJson = async <T>(key: string, _t: string, value: T): Promise<void> => {
      settingsStore.set(key, value);
    };
    const auditStub = { log: async () => undefined } as never;

    const mpMappings = new MarketplaceSyncMappingsService({ db, audit: auditStub, getSettingJson, setSettingJson });
    const listedMappings = await mpMappings.getMappings(auth);
    assert.equal(listedMappings.find((m) => m.productId === 1)?.currentLocalStock, 20);
    assert.equal(listedMappings.find((m) => m.productId === 2)?.currentLocalStock, 0);

    const mpInventory = new MarketplaceSyncInventoryService({
      db,
      audit: auditStub,
      getSettingJson,
      setSettingJson,
      getConfig: async () =>
        ({ amazon: { enabled: true, autoSyncStock: true }, noon: {}, jumia: {}, trendyol: {} }) as never,
    });
    const syncRes = await mpInventory.syncInventory(auth, 'amazon');
    assert.equal(syncRes.syncedCount, 2);
    assert.equal(syncRes.updatedMappings.find((m) => m.productId === 1)?.lastSyncedStock, 20);
    assert.equal(syncRes.updatedMappings.find((m) => m.productId === 2)?.lastSyncedStock, 0);

    // 3c. Pre-Sales order blocks damaged/quarantine stock & non-sellable warehouse
    const preSales = new CreatePreSalesOrderSlice(db, async () => 10);
    await assert.rejects(
      () =>
        preSales.createPreSalesOrder(1, 't1', 't1:main', {
          clientTxId: 'p7-core-hardening-package4--1',
          customerName: 'Retail Shop',
          paymentMethod: 'cash',
          warehouseLocationId: 10,
          items: [{ productId: 1, qty: 25 }],
        }),
      /لا يكفي/,
      'Pre-Sales must reject qty=25 when operationalSellableQty=20 (even though global available=95)',
    );
    await assert.rejects(
      () =>
        preSales.createPreSalesOrder(1, 't1', 't1:main', {
          clientTxId: 'p7-core-hardening-package4--2',
          customerName: 'Retail Shop',
          paymentMethod: 'cash',
          warehouseLocationId: 11,
          items: [{ productId: 1, qty: 5 }],
        }),
      /غير صالح للبيع/,
      'Pre-Sales must reject booking directly from a damaged warehouse',
    );
    const booked = await preSales.createPreSalesOrder(1, 't1', 't1:main', {
      clientTxId: 'p7-core-hardening-package4--3',
      customerName: 'Retail Shop',
      paymentMethod: 'cash',
      warehouseLocationId: 10,
      items: [{ productId: 1, qty: 10 }],
    });
    assert.equal(booked.ok, true);

    // 3d. Storefront checkout rejects ordering product whose entire stock is damaged/quarantine
    const tenantRow = await db.selectFrom('tenants').selectAll().where('id', '=', 't1').executeTakeFirstOrThrow();
    const storefrontCreate = new StorefrontOrderCreateService({
      db,
      planFeatureService: { hasFeature: () => true, hasFeatureForAuth: () => true } as never,
      getTenantBySlug: async () => tenantRow,
      getTenantSettingsMap: async () => new Map<string, string>([['storefront_enabled', 'true']]),
      claimCouponUse: async () => undefined,
      resolveStorefrontStockScope: async () => ({ branchId: 1, locations: [{ id: 10, branchId: 1 }] }),
      resolveOrderCharges: async () => ({
        deliveryFee: 0,
        deliveryZoneId: null,
        deliveryZoneName: null,
        discountAmount: 0,
        appliedCouponCode: null,
        couponId: null,
      }),
      normalizeOnlineOrderModifiers: () => [],
      onlineOrderModifiersTotal: () => 0,
      enforceOnlineOrderModifierContract: async () => undefined,
      reapExpiredReservations: async () => ({ reapedOrdersCount: 0, reapedOrderNumbers: [], scannedCount: 0 }),
    });
    await assert.rejects(
      () =>
        storefrontCreate.createOnlineOrder('shop1', {
          customerName: 'Online Buyer',
          customerPhone: '01012345678',
          customerAddress: 'Cairo',
          items: [{ productId: 2, quantity: 1 }],
        } as never),
      /نفد|الرصيد|متوفر|غير متاح/,
      'Storefront must reject ordering a product whose 30 units sit only in damaged + quarantine locations',
    );

    // 3e. Reordering rules see operationalOnHandQty=25 (NOT global 100) and detect breach against min_qty=30
    await pg.query(`
      INSERT INTO reordering_rules (tenant_id, account_id, product_id, warehouse_id, min_qty, max_qty, qty_multiple, preferred_supplier_id, action_mode, is_active)
      VALUES ('t1', 't1:main', 1, NULL, 30, 80, 1, 1, 'auto_draft_po', true)
    `);
    const reordering = new ReorderingRulesService(db, auditStub);
    const listedRules = await reordering.listRules({}, auth);
    assert.equal(listedRules.rules.length, 1);
    assert.equal(listedRules.rules[0].onHandQty, 25, 'Reordering rule must ignore 75 non-sellable units');
    assert.equal(
      listedRules.rules[0].isBreached,
      true,
      'Rule must breach when operational stock (25 - 15 res = 10) <= min (30)',
    );

    // 3f. /api/reports/inventory preserves backwards-compatible stockQty AND exposes operational sellable breakdown
    const reports = new ReportsService(db);
    const invReport = (await reports.inventoryReport({ page: 1, pageSize: 20 }, auth)) as any;
    const item1 = invReport.items.find((i: any) => i.id === '1');
    const item2 = invReport.items.find((i: any) => i.id === '2');
    assert.equal(item1.stockQty, 100, 'inventoryReport preserves book stockQty=100 for backwards compatibility');
    assert.equal(item1.operationalOnHandQty, 25);
    assert.equal(item1.operationalSellableQty, 10, '25 branch_stock - 15 reserved (5 initial + 10 pre-sale) = 10');
    assert.equal(item1.nonSellableQty, 75);
    assert.equal(item2.stockQty, 30);
    assert.equal(item2.operationalSellableQty, 0);
    assert.equal(item2.nonSellableQty, 30);
    assert.equal(invReport.summary.operationalOutOfStock, 1, 'Item 2 is operationally out of stock');
    assert.equal(invReport.summary.totalNonSellableQty, 105, '75 + 30 = 105 non-sellable units');

    console.log('  [3/4] Operational sellable stock tests passed');
  } finally {
    await db.destroy();
  }
}

// =========================================================================
// 4. EXTENDED ACCOUNTING INTEGRITY (PER-LOCATION DRIFT + RESERVED_QTY)
// =========================================================================
async function testExtendedIntegrityChecks(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY);
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, default_branch_id bigint);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
      CREATE TABLE accounting_accounts (
        id bigint PRIMARY KEY, tenant_id text, code text, is_cash_bank boolean DEFAULT false,
        is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false
      );
      CREATE TABLE accounting_settings (
        id bigint, tenant_id text, cash_account_id bigint, bank_account_id bigint,
        customer_receivable_account_id bigint, supplier_payable_account_id bigint,
        inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
        cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
        purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint
      );
      CREATE TABLE journal_entries (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text,
        entry_date timestamptz DEFAULT NOW(), source_type text, source_id bigint,
        status text DEFAULT 'posted', branch_id bigint, location_id bigint,
        reversal_of_entry_id bigint, reversed_by_entry_id bigint
      );
      CREATE TABLE journal_entry_lines (
        id bigserial PRIMARY KEY, journal_entry_id bigint, tenant_id text, account_id bigint,
        cost_center_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0,
        partner_type text DEFAULT 'none', partner_id bigint, branch_id bigint, location_id bigint
      );
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
      CREATE TABLE accounting_cheques (id bigint PRIMARY KEY, tenant_id text, type text, status text, journal_entry_id bigint);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0);
      CREATE TABLE customer_ledger (tenant_id text, customer_id bigint, amount numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE supplier_ledger (tenant_id text, supplier_id bigint, amount numeric);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, movement_type text, qty numeric, branch_id bigint, location_id bigint);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, total numeric DEFAULT 0, status text DEFAULT 'posted', exchange_return_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, qty numeric, cost_price numeric);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric DEFAULT 0, status text DEFAULT 'posted', created_at timestamptz DEFAULT NOW());
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, return_type text, total numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
      CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, qty numeric, cost_price numeric);
    `);

    await pg.exec(`
      INSERT INTO tenants (id) VALUES ('t1');
      INSERT INTO branches (id, tenant_id, default_stock_location_id) VALUES (1, 't1', 101);
      INSERT INTO stock_locations (id, tenant_id, branch_id) VALUES (101, 't1', 1), (102, 't1', 1);
      INSERT INTO accounting_accounts (id, tenant_id, code, is_inventory) VALUES (1, 't1', '1140', true), (2, 't1', '3100', false);
      INSERT INTO accounting_settings (id, tenant_id, inventory_account_id) VALUES (1, 't1', 1);

      -- Product 1: clean multi-location (loc 101 = 50, loc 102 = 50, reserved = 5 at loc 101)
      -- Product 2: legacy pre-multi-location product (opening +20 with location_id IS NULL, auto-drained into loc 101 = 20)
      INSERT INTO products (id, tenant_id, name, stock_qty, reserved_qty, cost_price) VALUES
        (1, 't1', 'Modern Multi-Loc', 100, 5, 10),
        (2, 't1', 'Legacy Pre-Multi-Loc', 20, 0, 10);

      INSERT INTO product_location_stock (tenant_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES
        ('t1', 1, 1, 101, 50, 5),
        ('t1', 1, 1, 102, 50, 0),
        ('t1', 2, 1, 101, 20, 0);

      INSERT INTO stock_movements (tenant_id, product_id, movement_type, qty, branch_id, location_id) VALUES
        ('t1', 1, 'opening_balance', 100, 1, 101),
        ('t1', 1, 'transfer_send', -50, 1, 101),
        ('t1', 1, 'transfer_receive', 50, 1, 102),
        ('t1', 2, 'opening_balance', 20, NULL, NULL);

      -- Balanced opening GL for 120 * 10 = 1200
      INSERT INTO journal_entries (id, tenant_id, account_id, entry_no, source_type, status) VALUES (1, 't1', 't1:main', 'JE-1', 'opening_balance', 'posted');
      INSERT INTO journal_entry_lines (journal_entry_id, tenant_id, account_id, debit, credit) VALUES (1, 't1', 1, 1200, 0), (1, 't1', 2, 0, 1200);
    `);

    const getCheck = (report: Awaited<ReturnType<typeof inspectAccountingIntegrity>>, code: string) => {
      const found = report.checks.find((c) => c.code === code);
      assert.ok(found, `Check ${code} must exist in integrity report`);
      return found;
    };

    // 4a. Baseline: clean multi-location + legacy pre-multi-location -> 0 issues (0 false positives!)
    const clean = await inspectAccountingIntegrity(db, 't1');
    assert.equal(
      clean.passed,
      true,
      `Clean baseline failed: ${JSON.stringify(clean.checks.filter((c) => c.count > 0))}`,
    );
    assert.equal(getCheck(clean, 'STOCK_LOCATION_MOVEMENTS_LEDGER').count, 0);
    assert.equal(getCheck(clean, 'STOCK_RESERVED_QTY_INTEGRITY').count, 0);

    // 4b. Opposing +10 / -10 drift between loc 101 and loc 102 (global sums still equal 100!)
    await pg.query(`UPDATE product_location_stock SET qty = 60 WHERE product_id = 1 AND location_id = 101`);
    await pg.query(`UPDATE product_location_stock SET qty = 40 WHERE product_id = 1 AND location_id = 102`);
    const opposing = await inspectAccountingIntegrity(db, 't1');
    assert.equal(getCheck(opposing, 'STOCK_LOCATION_QUANTITIES').count, 0, 'global location sum still cancels out');
    assert.equal(getCheck(opposing, 'STOCK_MOVEMENTS_LEDGER').count, 0, 'global movement sum still cancels out');
    const perLoc = getCheck(opposing, 'STOCK_LOCATION_MOVEMENTS_LEDGER');
    assert.equal(perLoc.count, 2, 'Per-location check MUST catch both +10 and -10 opposing warehouse drift');
    const drifts = perLoc.samples
      .map((s) => ({ loc: Number(s.location_id), drift: Number(s.drift) }))
      .sort((a, b) => a.loc - b.loc);
    assert.deepEqual(drifts, [
      { loc: 101, drift: 10 },
      { loc: 102, drift: -10 },
    ]);

    // Restore clean location quantities
    await pg.query(`UPDATE product_location_stock SET qty = 50 WHERE product_id = 1 AND location_id IN (101, 102)`);

    // 4c. Reserved qty checks: negative reserved_qty & global-vs-location parity drift
    await pg.query(`UPDATE product_location_stock SET reserved_qty = -2 WHERE product_id = 1 AND location_id = 102`);
    const negLoc = await inspectAccountingIntegrity(db, 't1');
    const negLocCheck = getCheck(negLoc, 'STOCK_RESERVED_QTY_INTEGRITY');
    assert.ok(negLocCheck.samples.some((s) => s.issue_type === 'negative_location_reserved'));
    assert.ok(negLocCheck.samples.some((s) => s.issue_type === 'reserved_global_vs_location_drift'));

    await pg.query(`UPDATE product_location_stock SET reserved_qty = 0 WHERE product_id = 1 AND location_id = 102`);
    await pg.query(`UPDATE products SET reserved_qty = -1 WHERE id = 1`);
    const negProd = await inspectAccountingIntegrity(db, 't1');
    const negProdCheck = getCheck(negProd, 'STOCK_RESERVED_QTY_INTEGRITY');
    assert.ok(negProdCheck.samples.some((s) => s.issue_type === 'negative_product_reserved'));

    console.log('  [4/4] Extended accounting integrity (per-location + reserved_qty) tests passed');
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  console.log('Running core-hardening-package4.spec.ts...');
  await testTenantIsolation();
  await testReadOnlyReportsGuard();
  await testOperationalSellableStock();
  await testExtendedIntegrityChecks();
  console.log('core-hardening-package4: ALL PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
