/*
 * INV-VAN-LOAD-SOURCE-AND-STOCK-GUARDS-PACK3
 * Package 3 slice C — van load-source guards, van_stock custody
 * guard, inter-van transfer integrity + journal, reload journals.
 *
 * WHAT THIS PINS (real services on PGlite, real stock ledger, real
 * accounting posting through insertPostedJournal):
 * 1. Load source whitelist: submit (explicit, per-item, default),
 *    review (switch + per-item), driver warehouse list and both
 *    load executors refuse damaged / quarantine / in_transit /
 *    another van / inactive / nonexistent sources with
 *    400 INVALID_SOURCE_WAREHOUSE naming the location type; the
 *    submit default is the first OPERATIONAL warehouse even when a
 *    damaged location has a lower id.
 * 2. Generic inventory writes on van_stock are refused
 *    409 VAN_STOCK_LOCATION_RESTRICTED (adjustment + transfer, both
 *    directions); reads stay allowed.
 * 3. Reload journals are separate per requisition
 *    (van_reload_transfer / requisition id), movements reference
 *    the requisition, credit legs group by actual source location
 *    (initial load too), and a same-identity retry dedups.
 * 4. Inter-van: creation is atomic (aggregate stock check, bad
 *    product -> no header/items), acceptance locks both stored
 *    trips and refuses when either side settled
 *    (409 VAN_TRIP_SETTLED_TRANSFER_LOCKED), loaded_amount moves
 *    symmetrically with no sender clamp, the journal is balanced
 *    Dr 1140 @to-van / Cr 1140 @from-van at snapshot cost with
 *    source van_inter_van_transfer / transfer id, acceptance is
 *    audited, double-accept / reject-after-decision fail closed,
 *    and a locked accounting period refuses acceptance with full
 *    rollback (stock, status, loaded_amount), then the same
 *    transfer accepts once unlocked with exactly one journal.
 *
 * NOT DRIVEN: two-connection concurrency (PGlite is
 * single-connection; the FOR UPDATE locks + conditional flips are
 * the Postgres mechanism, proven here sequentially); the unique
 * index migration (owned by the wiring slice — this spec creates
 * the proposed index shape locally to prove the dedup backstop).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanRequisitionsService } from '../../src/modules/delivery-reps/services/van-requisitions.service';
import { assertVanLoadSourceLocation } from '../../src/modules/delivery-reps/services/van-requisitions-driver-warehouses.helper';
import { TripOpenLoadService } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/trip-open-load.service';
import { VanTransfersService } from '../../src/modules/delivery-reps/services/van-transfers.service';
import {
  getOrCreateVanLocation,
  moveVanStock,
  sortItemsByProductId,
} from '../../src/modules/delivery-reps/services/van-common.util';
import {
  moveVanInventoryBatches,
  moveVanPharmacyBatchesHelper,
} from '../../src/modules/delivery-reps/services/van-inventory-batches.helper';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { InventoryAdjustmentService } from '../../src/modules/inventory/services/inventory-adjustment.service';
import { InventoryTransferService } from '../../src/modules/inventory/services/inventory-transfer.service';

const TENANT = 't1';
const ACCOUNT = 'a1';
const DAMAGED = 1;
const QUARANTINE = 2;
const IN_TRANSIT = 3;
const WH_BRANCH = 4;
const WH_INTERNAL = 5;
const WH_EXTERNAL = 6;
const VAN_A = 7;
const VAN_B = 8;
const VAN_C = 9;
const INACTIVE_WH = 10;
const REP_A = 101;
const REP_B = 102;
const REP_C = 103;
const P1 = 1; // cost 10, retail 20
const P2 = 2; // cost 5, retail 8

const adminAuth: any = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['accounting'],
  tenantId: TENANT,
  accountId: ACCOUNT,
};

async function makeDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const origDestroy = db.destroy.bind(db);
  (db as any).destroy = async () => {
    try {
      await origDestroy();
    } finally {
      try {
        await pg.close();
      } catch {
        /* already closed */
      }
    }
  };
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE sales_orders (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_name text, warehouse_location_id bigint, order_source text, status text, load_requisition_id bigint, assigned_rep_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), delivered_at timestamptz, actual_payment_method text, sale_id bigint, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text, delivery_date timestamptz, notes text, order_number text, customer_phone text, customer_address text, payment_terms text, discount_amount numeric DEFAULT 0, tax_amount numeric DEFAULT 0);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, is_active boolean DEFAULT true);
    CREATE TABLE user_branches (id bigserial PRIMARY KEY, tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint, sales_stock_mode text, allow_external_sales_stock boolean DEFAULT false);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, updated_at timestamptz);
    CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text, name_en text, account_type text, parent_id bigint, normal_balance text, is_active boolean, is_system boolean DEFAULT false, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, description_ar text, sort_order int);
    CREATE UNIQUE INDEX uq_accounting_accounts_tenant_code ON accounting_accounts(tenant_id, code);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
      CREATE TABLE IF NOT EXISTS treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, request_key text, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, payment_channel text, chart_account_id bigint, cashier_shift_id bigint, created_at timestamptz DEFAULT NOW());
      
    CREATE UNIQUE INDEX idx_journal_entries_van_sales_uniq ON journal_entries(tenant_id, source_type, source_id) WHERE source_type IN ('van_trip_settlement', 'van_field_collection', 'van_field_return', 'van_damaged_swap', 'van_load_transfer', 'van_unload_transfer', 'van_reload_transfer', 'van_inter_van_transfer');
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, supplier_id bigint, category_id bigint, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, is_active boolean DEFAULT true, default_location_id bigint, metadata text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text, multiplier numeric DEFAULT 1, is_base_unit boolean DEFAULT false, is_sale_unit_default boolean DEFAULT false);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric DEFAULT 0, before_qty numeric DEFAULT 0, after_qty numeric DEFAULT 0, unit_cost numeric DEFAULT 0, total_cost numeric DEFAULT 0, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE sales_order_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint, product_id bigint, product_name text, reserved_quantity numeric DEFAULT 0);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, current_odometer numeric, plate_number text);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, business_day date, loaded_amount numeric DEFAULT 0, sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0, returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0, total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0, variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text, night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text, distance_km numeric, notes text, opened_at timestamptz, submitted_at timestamptz, closed_at timestamptz, settled_by bigint, supervisor_id bigint, updated_at timestamptz);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_stock_transfers (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, transfer_no text, from_rep_id bigint, from_trip_id bigint, from_van_location_id bigint, to_rep_id bigint, to_trip_id bigint, to_van_location_id bigint, status text, total_items_count int, total_qty numeric, notes text, accepted_at timestamptz, rejected_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_stock_transfer_items (id bigserial PRIMARY KEY, transfer_id bigint, tenant_id text, product_id bigint, qty numeric, unit_cost numeric, unit_price numeric);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, location_id bigint, status text, unit_cost numeric DEFAULT 0, supplier_name text, updated_at timestamptz);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, location_id bigint, status text, unit_cost numeric DEFAULT 0, supplier_name text, updated_at timestamptz);
  `);
  return db;
}

async function seed(db: Kysely<Database>): Promise<void> {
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
  await anyDb.insertInto('branches').values({ id: 1, tenant_id: TENANT, name: 'Main', is_active: true }).execute();
  for (const [id, code, type] of [
    [1110, '1110', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [4100, '4100', 'revenue'],
    [5100, '5100', 'expense'],
  ] as const) {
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
      account_id: ACCOUNT,
      cash_account_id: 1110,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      cogs_account_id: 5100,
    })
    .execute();
  const locations: Array<[number, string, string, number | null, boolean]> = [
    [DAMAGED, 'Damaged', 'damaged', 1, true],
    [QUARANTINE, 'Quarantine', 'quarantine', 1, true],
    [IN_TRANSIT, 'In transit', 'in_transit', 1, true],
    [WH_BRANCH, 'Branch WH', 'branch_stock', 1, true],
    [WH_INTERNAL, 'Internal WH', 'internal_warehouse', 1, true],
    [WH_EXTERNAL, 'External WH', 'external_warehouse', null, true],
    [VAN_A, 'Van A', 'van_stock', 1, true],
    [VAN_B, 'Van B', 'van_stock', 1, true],
    [VAN_C, 'Van C', 'van_stock', 1, true],
    [INACTIVE_WH, 'Inactive WH', 'internal_warehouse', 1, false],
  ];
  for (const [id, name, type, branchId, active] of locations) {
    await anyDb
      .insertInto('stock_locations')
      .values({
        id,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: branchId,
        name,
        code: `LOC${id}`,
        is_active: active,
        location_type: type,
      })
      .execute();
  }
  for (const [id, name, van] of [
    [REP_A, 'Rep A', VAN_A],
    [REP_B, 'Rep B', VAN_B],
    [REP_C, 'Rep C', VAN_C],
  ] as const) {
    await anyDb
      .insertInto('delivery_representatives')
      .values({ id, tenant_id: TENANT, account_id: ACCOUNT, name, phone: null, van_location_id: van, is_van_rep: true })
      .execute();
  }
  // P1 located sum = 100+100+50+50 = 300 = global. P2 = 50+50 = 100.
  await anyDb
    .insertInto('products')
    .values({
      id: P1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Item One',
      cost_price: 10,
      retail_price: 20,
      stock_qty: 300,
      reserved_qty: 0,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: P2,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Item Two',
      cost_price: 5,
      retail_price: 8,
      stock_qty: 100,
      reserved_qty: 0,
      is_active: true,
    })
    .execute();
  for (const pid of [P1, P2]) {
    await anyDb
      .insertInto('product_units')
      .values({ tenant_id: TENANT, product_id: pid, name: 'قطعة', multiplier: 1, is_base_unit: true })
      .execute();
  }
  const stock: Array<[number, number, number]> = [
    [P1, WH_BRANCH, 100],
    [P1, WH_INTERNAL, 100],
    [P1, DAMAGED, 50],
    [P1, QUARANTINE, 50],
    [P2, WH_BRANCH, 50],
    [P2, WH_INTERNAL, 50],
  ];
  for (const [pid, loc, qty] of stock) {
    await anyDb
      .insertInto('product_location_stock')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: pid,
        branch_id: null,
        location_id: loc,
        qty,
        reserved_qty: 0,
      })
      .execute();
  }
}

async function expectCode(promise: Promise<unknown>, code: string, label: string): Promise<any> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code} (${err.message})`);
    return err;
  }
  assert.fail(`${label}: expected ${code}, but the call succeeded`);
}

async function locationQty(db: any, pid: number, loc: number): Promise<number> {
  const row = await db
    .selectFrom('product_location_stock')
    .select('qty')
    .where('product_id', '=', pid)
    .where('location_id', '=', loc)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirst();
  return Number(row?.qty || 0);
}

async function journalLegs(db: any, sourceType: string, sourceId: number): Promise<any[]> {
  return db
    .selectFrom('journal_entry_lines as l')
    .innerJoin('journal_entries as e', 'e.id', 'l.journal_entry_id')
    .select(['l.account_id as accountId', 'l.debit', 'l.credit', 'l.location_id as locationId', 'e.id as entryId'])
    .where('e.tenant_id', '=', TENANT)
    .where('e.source_type', '=', sourceType)
    .where('e.source_id', '=', sourceId)
    .orderBy('l.id', 'asc')
    .execute();
}

function legSummary(legs: any[]): string[] {
  return legs
    .map((l) => `${Number(l.accountId)}@${Number(l.locationId)} Dr${Number(l.debit)} Cr${Number(l.credit)}`)
    .sort();
}

async function main(): Promise<void> {
  const db = await makeDb();
  const anyDb = db as any;
  try {
    await seed(db);
    const accounting = new AccountingPostingService(new AccountingTenantFoundationService());
    const auditCalls: any[] = [];
    const auditStub: any = {
      logWithExecutor: async (_trx: any, action: string, details: string, actor: any, opts: any) => {
        auditCalls.push({ action, details, actor, opts });
      },
    };
    const requisitions = new VanRequisitionsService(db);
    const tripLoad = new TripOpenLoadService(
      db,
      auditStub,
      accounting,
      (repId: number, tenantId: string, accountId: string) => getOrCreateVanLocation(db, repId, tenantId, accountId),
      sortItemsByProductId,
      moveVanStock,
      moveVanPharmacyBatchesHelper as any,
      moveVanInventoryBatches as any,
      async () => adminAuth,
    );
    const transfers = new VanTransfersService(db, auditStub, accounting);
    const scope = new InventoryScopeService(db);

    // ---- 1. Submit source whitelist (explicit + per-item) ----
    for (const [loc, typeName] of [
      [DAMAGED, 'damaged'],
      [QUARANTINE, 'quarantine'],
      [IN_TRANSIT, 'in_transit'],
      [VAN_B, 'van_stock'],
      [INACTIVE_WH, 'internal_warehouse'],
    ] as const) {
      const err = await expectCode(
        requisitions.submitLoadRequisition(REP_A, TENANT, ACCOUNT, {
          sourceWarehouseId: loc,
          items: [{ productId: P1, qty: 1 }],
        }),
        'INVALID_SOURCE_WAREHOUSE',
        `submit explicit source ${typeName}`,
      );
      assert.ok(
        String(err.message).includes(typeName),
        `submit refusal must name the type ${typeName}: ${err.message}`,
      );
      assert.equal(err.statusCode ?? err.status, 400, 'invalid source is a 400');
    }
    await expectCode(
      requisitions.submitLoadRequisition(REP_A, TENANT, ACCOUNT, {
        sourceWarehouseId: 9999,
        items: [{ productId: P1, qty: 1 }],
      }),
      'INVALID_SOURCE_WAREHOUSE',
      'submit nonexistent source',
    );
    await expectCode(
      requisitions.submitLoadRequisition(REP_A, TENANT, ACCOUNT, {
        items: [{ productId: P1, qty: 1, sourceWarehouseId: QUARANTINE }],
      }),
      'INVALID_SOURCE_WAREHOUSE',
      'submit per-item quarantine source',
    );
    const reqCount = await anyDb.selectFrom('van_load_requisitions').select('id').execute();
    assert.equal(reqCount.length, 0, 'refused submits write no permit rows');

    // Branch-scope arm of the shared assertion (no production caller
    // passes branchId — no rep/van branch binding exists — but the
    // guard itself is pinned).
    await expectCode(
      assertVanLoadSourceLocation(anyDb, TENANT, WH_BRANCH, 2),
      'INVALID_SOURCE_WAREHOUSE',
      'source pinned to another branch',
    );
    const external = await assertVanLoadSourceLocation(anyDb, TENANT, WH_EXTERNAL, 2);
    assert.equal(external.locationType, 'external_warehouse', 'branch-less external warehouse stays loadable');

    // Driver list: operational only.
    const driverWh = await requisitions.getDriverWarehouses(TENANT);
    assert.deepEqual(
      driverWh.map((w: any) => w.id),
      [WH_BRANCH, WH_INTERNAL, WH_EXTERNAL],
      'driver warehouse list is the operational whitelist only',
    );

    // Submit default: first operational warehouse (WH_BRANCH), even
    // though damaged/quarantine/in_transit have lower ids.
    const defaultPermit = await requisitions.submitLoadRequisition(REP_C, TENANT, ACCOUNT, {
      items: [{ productId: P1, qty: 1 }],
    });
    const defaultRow = await anyDb
      .selectFrom('van_load_requisitions')
      .select(['source_warehouse_id'])
      .where('id', '=', defaultPermit.requisitionId)
      .executeTakeFirst();
    assert.equal(
      Number(defaultRow.source_warehouse_id),
      WH_BRANCH,
      'submit default is the first operational warehouse',
    );

    // ---- Review source whitelist ----
    await expectCode(
      requisitions.reviewLoadRequisition(
        TENANT,
        defaultPermit.requisitionId,
        [{ productId: P1, qty: 1 }],
        undefined,
        DAMAGED,
      ),
      'INVALID_SOURCE_WAREHOUSE',
      'review switch to damaged',
    );
    await expectCode(
      requisitions.reviewLoadRequisition(TENANT, defaultPermit.requisitionId, [
        { productId: P1, qty: 1, sourceWarehouseId: VAN_A },
      ]),
      'INVALID_SOURCE_WAREHOUSE',
      'review per-item van source',
    );
    const afterReview = await anyDb
      .selectFrom('van_load_requisitions')
      .select(['source_warehouse_id', 'status'])
      .where('id', '=', defaultPermit.requisitionId)
      .executeTakeFirst();
    assert.equal(Number(afterReview.source_warehouse_id), WH_BRANCH, 'refused review leaves the source unchanged');
    assert.equal(afterReview.status, 'pending', 'refused review leaves the permit pending');
    await requisitions.deleteLoadRequisition(TENANT, defaultPermit.requisitionId);

    // ---- Load executors refuse non-operational sources ----
    await expectCode(
      tripLoad.openTripAndLoad(REP_A, TENANT, ACCOUNT, {
        sourceWarehouseId: DAMAGED,
        items: [{ productId: P1, qty: 1 }],
      }),
      'INVALID_SOURCE_WAREHOUSE',
      'open trip load from damaged',
    );
    await expectCode(
      tripLoad.openTripAndLoad(REP_A, TENANT, ACCOUNT, {
        sourceWarehouseId: WH_BRANCH,
        items: [{ productId: P1, qty: 1, sourceWarehouseId: VAN_B }],
      }),
      'INVALID_SOURCE_WAREHOUSE',
      'open trip per-item load from another van',
    );
    const tripsAfterRefusal = await anyDb.selectFrom('van_sales_trips').select('id').execute();
    assert.equal(tripsAfterRefusal.length, 0, 'refused open loads create no trip');
    assert.equal(await locationQty(anyDb, P1, DAMAGED), 50, 'damaged stock untouched by refused load');

    // ---- Initial load: multi-source, grouped credit legs ----
    const opened = await tripLoad.openTripAndLoad(REP_A, TENANT, ACCOUNT, {
      sourceWarehouseId: WH_BRANCH,
      items: [
        { productId: P1, qty: 2, sourceWarehouseId: WH_BRANCH },
        { productId: P2, qty: 2, sourceWarehouseId: WH_INTERNAL },
      ],
    });
    const tripA = opened.tripId;
    assert.deepEqual(
      legSummary(await journalLegs(anyDb, 'van_load_transfer', tripA)),
      [`1140@${VAN_A} Dr30 Cr0`, `1140@${WH_BRANCH} Dr0 Cr20`, `1140@${WH_INTERNAL} Dr0 Cr10`].sort(),
      'initial load journal credits each actual source warehouse',
    );

    await expectCode(
      tripLoad.loadSupplementaryStockToActiveTrip(REP_A, TENANT, ACCOUNT, tripA, {
        sourceWarehouseId: QUARANTINE,
        items: [{ productId: P1, qty: 1 }],
      }),
      'INVALID_SOURCE_WAREHOUSE',
      'supplementary load from quarantine',
    );

    // ---- Reload journals: separate per requisition ----
    await tripLoad.loadSupplementaryStockToActiveTrip(REP_A, TENANT, ACCOUNT, tripA, {
      sourceWarehouseId: WH_INTERNAL,
      items: [{ productId: P1, qty: 1 }],
      requisitionId: 501,
    } as any);
    await tripLoad.loadSupplementaryStockToActiveTrip(REP_A, TENANT, ACCOUNT, tripA, {
      sourceWarehouseId: WH_BRANCH,
      items: [
        { productId: P1, qty: 1, sourceWarehouseId: WH_BRANCH },
        { productId: P2, qty: 2, sourceWarehouseId: WH_INTERNAL },
      ],
      requisitionId: 502,
    } as any);
    assert.deepEqual(
      legSummary(await journalLegs(anyDb, 'van_reload_transfer', 501)),
      [`1140@${VAN_A} Dr10 Cr0`, `1140@${WH_INTERNAL} Dr0 Cr10`].sort(),
      'first reload journals under its own requisition identity',
    );
    assert.deepEqual(
      legSummary(await journalLegs(anyDb, 'van_reload_transfer', 502)),
      [`1140@${VAN_A} Dr20 Cr0`, `1140@${WH_BRANCH} Dr0 Cr10`, `1140@${WH_INTERNAL} Dr0 Cr10`].sort(),
      'second reload journals separately with grouped source credits',
    );
    const reloadMovements = await anyDb
      .selectFrom('stock_movements')
      .select(['movement_type', 'reference_type', 'reference_id'])
      .where('reference_type', '=', 'van_load_requisitions')
      .where('reference_id', '=', 502)
      .execute();
    assert.equal(reloadMovements.length, 4, 'reload movements (out+in per line) reference the requisition');
    // Same-identity retry dedups to the existing entry.
    const dedupRetry = await (accounting as any).postVanStockTransfer(
      db,
      tripA,
      {
        sourceLocationId: WH_INTERNAL,
        targetLocationId: VAN_A,
        totalCost: 10,
        type: 'reload',
        journalSourceType: 'van_reload_transfer',
        journalSourceId: 501,
      },
      adminAuth,
    );
    assert.equal(dedupRetry.posted, false, 'same requisition identity dedups');
    const reloadEntries = await anyDb
      .selectFrom('journal_entries')
      .select('id')
      .where('source_type', '=', 'van_reload_transfer')
      .execute();
    assert.equal(reloadEntries.length, 2, 'exactly two reload journals exist');

    // ---- Generic inventory writes on van_stock refused ----
    const readVan = await scope.assertLocationScope(VAN_A, adminAuth, false, 'read');
    assert.equal(readVan.locationType, 'van_stock', 'van_stock reads stay allowed');
    const adjustment = new InventoryAdjustmentService(
      db,
      {} as any,
      auditStub,
      {} as any,
      scope,
      {} as any,
      accounting,
    );
    const adjErr = await expectCode(
      adjustment.createInventoryAdjustment(
        { productId: P1, qty: 1, actionType: 'add', reason: 'spec', locationId: VAN_A } as any,
        adminAuth,
      ),
      'VAN_STOCK_LOCATION_RESTRICTED',
      'generic adjustment on van_stock',
    );
    assert.equal(adjErr.statusCode ?? adjErr.status, 409, 'van_stock write refusal is a 409');
    const genericTransfer = new InventoryTransferService(db, {} as any, auditStub, scope, {} as any, accounting);
    await expectCode(
      genericTransfer.createStockTransfer(
        { fromLocationId: VAN_A, toLocationId: WH_BRANCH, items: [{ productId: P1, qty: 1 }] } as any,
        adminAuth,
      ),
      'VAN_STOCK_LOCATION_RESTRICTED',
      'generic transfer out of van_stock',
    );
    await expectCode(
      genericTransfer.createStockTransfer(
        { fromLocationId: WH_BRANCH, toLocationId: VAN_A, items: [{ productId: P1, qty: 1 }] } as any,
        adminAuth,
      ),
      'VAN_STOCK_LOCATION_RESTRICTED',
      'generic transfer into van_stock',
    );

    // ---- Inter-van: atomic creation ----
    const openedB = await tripLoad.openTripAndLoad(REP_B, TENANT, ACCOUNT, {
      sourceWarehouseId: WH_BRANCH,
      items: [{ productId: P2, qty: 1 }],
    });
    const tripB = openedB.tripId;
    // Van A holds P1 x4 (2 initial + 1 + 1 reloads). Two lines of 2
    // each pass alone but aggregate to 4... use 3+3 to exceed.
    await expectCode(
      transfers.createInterVanTransfer(TENANT, ACCOUNT, REP_A, {
        clientTxId: 'p7-van-pack3-van-guards-tra-1',
        toRepId: REP_B,
        items: [
          { productId: P1, qty: 3 },
          { productId: P1, qty: 3 },
        ],
      }),
      'INSUFFICIENT_STOCK_FOR_TRANSFER',
      'duplicate lines aggregate against sender stock',
    );
    await expectCode(
      transfers.createInterVanTransfer(TENANT, ACCOUNT, REP_A, {
        clientTxId: 'p7-van-pack3-van-guards-tra-2',
        toRepId: REP_B,
        items: [
          { productId: P1, qty: 1 },
          { productId: 9999, qty: 1 },
        ],
      }),
      'PRODUCT_NOT_FOUND',
      'unknown product refuses the whole creation',
    );
    const transferRowsAfterFailures = await anyDb.selectFrom('van_stock_transfers').select('id').execute();
    const itemRowsAfterFailures = await anyDb.selectFrom('van_stock_transfer_items').select('id').execute();
    assert.equal(transferRowsAfterFailures.length, 0, 'failed creations leave no transfer header');
    assert.equal(itemRowsAfterFailures.length, 0, 'failed creations leave no transfer items');

    // Symmetric loaded_amount with no sender clamp: sender trip
    // holds 30, transfer retail is 40 -> sender -10, receiver +40.
    await anyDb.updateTable('van_sales_trips').set({ loaded_amount: 30 }).where('id', '=', tripA).execute();
    await anyDb.updateTable('van_sales_trips').set({ loaded_amount: 5 }).where('id', '=', tripB).execute();
    const created = await transfers.createInterVanTransfer(TENANT, ACCOUNT, REP_A, {
      clientTxId: 'p7-van-pack3-van-guards-tra-3',
      toRepId: REP_B,
      items: [{ productId: P1, qty: 2 }],
    });
    const storedTransfer = await anyDb
      .selectFrom('van_stock_transfers')
      .select(['from_trip_id', 'to_trip_id', 'status'])
      .where('id', '=', created.transferId)
      .executeTakeFirst();
    assert.equal(Number(storedTransfer.from_trip_id), tripA, 'creation stores the resolved sender trip');
    assert.equal(Number(storedTransfer.to_trip_id), tripB, 'creation stores the resolved receiver trip');

    const auditBeforeAccept = auditCalls.length;
    await transfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, created.transferId);
    assert.equal(await locationQty(anyDb, P1, VAN_A), 2, 'sender van stock after accept');
    assert.equal(await locationQty(anyDb, P1, VAN_B), 2, 'receiver van stock after accept');
    const tripAAfter = await anyDb
      .selectFrom('van_sales_trips')
      .select('loaded_amount')
      .where('id', '=', tripA)
      .executeTakeFirst();
    const tripBAfter = await anyDb
      .selectFrom('van_sales_trips')
      .select('loaded_amount')
      .where('id', '=', tripB)
      .executeTakeFirst();
    assert.equal(Number(tripAAfter.loaded_amount), -10, 'sender loaded_amount drops by the full retail (no clamp)');
    assert.equal(Number(tripBAfter.loaded_amount), 45, 'receiver loaded_amount gains the same retail value');
    assert.deepEqual(
      legSummary(await journalLegs(anyDb, 'van_inter_van_transfer', created.transferId)),
      [`1140@${VAN_A} Dr0 Cr20`, `1140@${VAN_B} Dr20 Cr0`].sort(),
      'inter-van journal Dr 1140 @to-van / Cr 1140 @from-van at snapshot cost, balanced',
    );
    assert.ok(
      auditCalls.slice(auditBeforeAccept).some((c) => String(c.action).includes('قبول')),
      'acceptance writes its own audit row',
    );
    await expectCode(
      transfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, created.transferId),
      'ALREADY_PROCESSED',
      'double accept',
    );
    await expectCode(
      transfers.rejectInterVanTransfer(TENANT, REP_B, created.transferId),
      'ALREADY_PROCESSED',
      'reject after accept',
    );

    // ---- Settled trips lock acceptance on BOTH sides ----
    const settledGuardTransfer = await transfers.createInterVanTransfer(TENANT, ACCOUNT, REP_A, {
      clientTxId: 'p7-van-pack3-van-guards-tra-4',
      toRepId: REP_B,
      items: [{ productId: P1, qty: 1 }],
    });
    const setTripStatus = async (tripId: number, status: string) => {
      await anyDb
        .updateTable('van_sales_trips')
        .set({ status, settlement_status: status })
        .where('id', '=', tripId)
        .execute();
    };
    await setTripStatus(tripA, 'settled');
    await expectCode(
      transfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, settledGuardTransfer.transferId),
      'VAN_TRIP_SETTLED_TRANSFER_LOCKED',
      'accept with settled sender trip',
    );
    await setTripStatus(tripA, 'open');
    await setTripStatus(tripB, 'settled');
    await expectCode(
      transfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, settledGuardTransfer.transferId),
      'VAN_TRIP_SETTLED_TRANSFER_LOCKED',
      'accept with settled receiver trip',
    );
    // Creation naming a settled trip explicitly is refused too.
    await expectCode(
      transfers.createInterVanTransfer(TENANT, ACCOUNT, REP_A, {
        clientTxId: 'p7-van-pack3-van-guards-tra-5',
        toRepId: REP_B,
        toTripId: tripB,
        items: [{ productId: P1, qty: 1 }],
      }),
      'VAN_TRIP_SETTLED_TRANSFER_LOCKED',
      'create naming a settled receiver trip',
    );
    await setTripStatus(tripB, 'open');
    const stillPending = await anyDb
      .selectFrom('van_stock_transfers')
      .select('status')
      .where('id', '=', settledGuardTransfer.transferId)
      .executeTakeFirst();
    assert.equal(stillPending.status, 'pending', 'settled refusals leave the transfer pending');
    assert.equal(await locationQty(anyDb, P1, VAN_A), 2, 'settled refusals move no stock');

    // ---- Period lock refuses acceptance, full rollback ----
    await anyDb
      .updateTable('accounting_settings')
      .set({ lock_date_all: '2099-01-01' })
      .where('tenant_id', '=', TENANT)
      .execute();
    // No injected accounting here: the facade-constructed instance
    // (db + audit only) must still journal through the canonical
    // writer, so the period lock must still bite.
    const facadeTransfers = new VanTransfersService(db, auditStub);
    await expectCode(
      facadeTransfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, settledGuardTransfer.transferId),
      'ACCOUNTING_PERIOD_LOCKED',
      'accept inside a locked accounting period',
    );
    const afterLock = await anyDb
      .selectFrom('van_stock_transfers')
      .select('status')
      .where('id', '=', settledGuardTransfer.transferId)
      .executeTakeFirst();
    assert.equal(afterLock.status, 'pending', 'period-lock refusal rolls the status back');
    assert.equal(await locationQty(anyDb, P1, VAN_A), 2, 'period-lock refusal rolls sender stock back');
    assert.equal(await locationQty(anyDb, P1, VAN_B), 2, 'period-lock refusal rolls receiver stock back');
    const lockedJournal = await journalLegs(anyDb, 'van_inter_van_transfer', settledGuardTransfer.transferId);
    assert.equal(lockedJournal.length, 0, 'period-lock refusal posts no journal');

    await anyDb
      .updateTable('accounting_settings')
      .set({ lock_date_all: null })
      .where('tenant_id', '=', TENANT)
      .execute();
    await facadeTransfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, settledGuardTransfer.transferId);
    assert.equal(await locationQty(anyDb, P1, VAN_A), 1, 'unlocked retry accepts and moves sender stock');
    assert.equal(await locationQty(anyDb, P1, VAN_B), 3, 'unlocked retry accepts and moves receiver stock');
    assert.deepEqual(
      legSummary(await journalLegs(anyDb, 'van_inter_van_transfer', settledGuardTransfer.transferId)),
      [`1140@${VAN_A} Dr0 Cr10`, `1140@${VAN_B} Dr10 Cr0`].sort(),
      'unlocked retry posts exactly one balanced inter-van journal',
    );

    // ---- Reject is conditional / fail-closed ----
    const rejectTransfer = await transfers.createInterVanTransfer(TENANT, ACCOUNT, REP_A, {
      clientTxId: 'p7-van-pack3-van-guards-tra-6',
      toRepId: REP_B,
      items: [{ productId: P1, qty: 1 }],
    });
    await transfers.rejectInterVanTransfer(TENANT, REP_B, rejectTransfer.transferId, 'spec');
    await expectCode(
      transfers.rejectInterVanTransfer(TENANT, REP_B, rejectTransfer.transferId),
      'ALREADY_PROCESSED',
      'double reject',
    );
    await expectCode(
      transfers.acceptInterVanTransfer(TENANT, ACCOUNT, REP_B, rejectTransfer.transferId),
      'ALREADY_PROCESSED',
      'accept after reject',
    );

    console.log(
      'van-pack3-van-guards-transfers: all cases passed (source whitelist, van_stock guard, reload journals, inter-van journal/settled/period-lock)',
    );
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
