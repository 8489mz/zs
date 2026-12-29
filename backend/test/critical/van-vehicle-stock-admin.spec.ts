/*
 * INV-VAN-SUPERVISOR-VEHICLE-STOCK (2026-12-27, owner: supervisor
 * had to leave إدارة الفان for the sidebar locations page to see
 * what is in a vehicle, count it next morning, or pull part/all
 * back): vehicle stock, the morning count and direct return live
 * inside أذونات التحميل ← مخزن السيارة. Pins, real service +
 * accounting posting on PGlite:
 * 1. List names rep/plate/items/open-trip/pending morning count.
 * 2. Direct return works mid-trip, but refuses while a morning
 *    count is pending (count first), while settlement is
 *    submitted, and while a field return / damaged swap for the
 *    rep is pending_approval. Cost is products.cost_price.
 * 3. Return part: one VLR document, paired movements, balanced
 *    unload journal, audit; clientTxId retry returns it, no dup.
 * 4. Over-vehicle qty and wrong supervisor password refuse.
 * The morning-count resolution itself is the deferred-count
 * engine pinned by van-deferred-stock-count.spec.ts; the
 * supervisor endpoint delegates to it with the actor stamped.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanVehicleStockAdminService } from '../../src/modules/delivery-reps/services/van-vehicle-stock-admin.service';
import { resolveDeferredStockCount } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/deferred-stock-count.slice';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

const TENANT = 't1';
const ACCOUNT = 'a1';
const WH = 4;
const VAN = 7;
const REP = 101;
const P1 = 1;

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
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text, is_active boolean DEFAULT true, password_hash text, password_salt text);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, updated_at timestamptz);
    CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text, name_en text, account_type text, parent_id bigint, normal_balance text, is_active boolean, is_system boolean DEFAULT false, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, description_ar text, sort_order int);
    CREATE UNIQUE INDEX uq_accounting_accounts_tenant_code ON accounting_accounts(tenant_id, code);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, supplier_id bigint, category_id bigint, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, is_active boolean DEFAULT true, default_location_id bigint, metadata text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric DEFAULT 0, before_qty numeric DEFAULT 0, after_qty numeric DEFAULT 0, unit_cost numeric DEFAULT 0, total_cost numeric DEFAULT 0, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, from_location_id bigint, to_location_id bigint, from_branch_id bigint, to_branch_id bigint, status text, note text, recipient_name text, carrier_employee_id bigint, carrier_name text, in_transit_alerted_at timestamptz, created_by bigint, received_by bigint, cancelled_by bigint, received_at timestamptz, cancelled_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_transfer_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, transfer_id bigint, product_id bigint, product_name text, qty numeric, dispatched_qty numeric, received_qty numeric, variance_qty numeric, variance_reason text, serial_tracking jsonb, batch_tracking jsonb);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, business_day date, loaded_amount numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz, stock_count_deferred_at timestamptz, stock_count_snapshot jsonb, stock_count_resolved_at timestamptz, stock_count_resolved_by bigint, stock_variance_amount numeric, stock_variance_details jsonb);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, plate_number text, assigned_rep_id bigint, van_location_id bigint);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, location_id bigint, status text, unit_cost numeric DEFAULT 0, supplier_name text, updated_at timestamptz);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, location_id bigint, status text, unit_cost numeric DEFAULT 0, supplier_name text, updated_at timestamptz);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, status text);
    CREATE TABLE van_damaged_swaps (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, status text);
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
  const record = await createPasswordRecord('supervisor-pass-1');
  await anyDb
    .insertInto('users')
    .values({
      id: 1,
      tenant_id: TENANT,
      username: 'admin',
      role: 'admin',
      is_active: true,
      password_hash: record.hash,
      password_salt: record.salt || '',
    })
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
  await anyDb
    .insertInto('stock_locations')
    .values([
      {
        id: WH,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Warehouse',
        code: 'WH',
        is_active: true,
        location_type: 'branch_stock',
      },
      {
        id: VAN,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van',
        code: 'VAN',
        is_active: true,
        location_type: 'van_stock',
      },
    ])
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({
      id: REP,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Rep',
      vehicle_plate: '1961',
      van_location_id: VAN,
      is_van_rep: true,
    })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: P1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Item One',
      cost_price: 10,
      retail_price: 20,
      stock_qty: 100,
      reserved_qty: 0,
      is_active: true,
    })
    .execute();
  // 90 in warehouse + 10 loaded on the van by the dispatched permit.
  await anyDb
    .insertInto('product_location_stock')
    .values([
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: P1,
        branch_id: 1,
        location_id: WH,
        qty: 90,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: P1,
        branch_id: 1,
        location_id: VAN,
        qty: 10,
        reserved_qty: 0,
      },
    ])
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: 55,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: REP,
      van_location_id: VAN,
      source_warehouse_id: WH,
      status: 'settled',
      settlement_status: 'settled',
      loaded_amount: 200,
      stock_count_deferred_at: new Date(),
      stock_count_snapshot: JSON.stringify([
        { productId: P1, productName: 'Item One', expectedQty: 10, costPrice: 10 },
      ]),
    })
    .execute();
  await anyDb
    .insertInto('fleet_vehicles')
    .values({ id: 9, tenant_id: TENANT, plate_number: '1961', assigned_rep_id: REP, van_location_id: VAN })
    .execute();
}

async function expectCode(promise: Promise<unknown>, code: string, label: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code} (${err.message})`);
    return;
  }
  assert.fail(`${label}: expected ${code}, but the call succeeded`);
}

async function locationQty(db: any, loc: number): Promise<number> {
  const row = await db
    .selectFrom('product_location_stock')
    .select('qty')
    .where('product_id', '=', P1)
    .where('location_id', '=', loc)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirst();
  return Number(row?.qty || 0);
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
    const service = new VanVehicleStockAdminService(db, auditStub, accounting);

    // 1. List: rep, plate, items, pending morning count named.
    const listed: any = await service.listVehicleStock(TENANT);
    assert.equal(listed.vehicles.length, 1);
    const vehicle = listed.vehicles[0];
    assert.equal(vehicle.repId, REP);
    assert.equal(vehicle.vehiclePlate, '1961');
    assert.equal(vehicle.openTrip, null);
    assert.equal(vehicle.items.length, 1);
    assert.equal(vehicle.items[0].qty, 10);
    assert.equal(vehicle.pendingDeferredCount.tripId, 55);
    assert.equal(vehicle.pendingDeferredCount.items[0].expectedQty, 10);

    // 2. Direct return refuses while the morning count is pending.
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: P1, qty: 4 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-1',
        },
        adminAuth,
      ),
      'VAN_DEFERRED_COUNT_PENDING',
      'pending morning count',
    );
    assert.equal(await locationQty(anyDb, VAN), 10);

    // Morning count resolved (engine pinned by its own spec):
    // stamp resolution, then the direct return door opens.
    await anyDb
      .updateTable('van_sales_trips')
      .set({ stock_count_resolved_at: new Date(), stock_count_resolved_by: 1 })
      .where('id', '=', 55)
      .execute();

    // Two dispatched permits containing the item: LIFO allocation
    // must hit the LATEST permit (11) before the older one (10).
    await anyDb
      .insertInto('van_load_requisitions')
      .values([
        {
          id: 10,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'REQ-OLD',
          rep_id: REP,
          source_warehouse_id: WH,
          status: 'dispatched',
          requested_items: JSON.stringify([{ productId: P1, qty: 6 }]),
          approved_items: JSON.stringify([{ productId: P1, qty: 6 }]),
          trip_id: 55,
        },
        {
          id: 11,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'REQ-NEW',
          rep_id: REP,
          source_warehouse_id: WH,
          status: 'dispatched',
          requested_items: JSON.stringify([{ productId: P1, qty: 4 }]),
          approved_items: JSON.stringify([{ productId: P1, qty: 4 }]),
          trip_id: 55,
        },
      ])
      .execute();

    // Wrong supervisor password: refused, nothing moves.
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        { warehouseId: WH, items: [{ productId: P1, qty: 4 }], supervisorPassword: 'wrong-pass-9', clientTxId: 'tx-2' },
        adminAuth,
      ),
      'MANAGER_AUTH_INVALID',
      'wrong supervisor password',
    );
    assert.equal(await locationQty(anyDb, VAN), 10);
    assert.equal(await locationQty(anyDb, WH), 90);

    // Over-vehicle qty refuses.
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: P1, qty: 11 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-3',
        },
        adminAuth,
      ),
      'RETURN_QTY_EXCEEDS_VAN_STOCK',
      'over vehicle qty',
    );

    // 3. Return part (4 of 10): one VLR document, stock back,
    // paired movements, balanced journal, audit.
    const res: any = await service.returnVehicleStock(
      TENANT,
      ACCOUNT,
      REP,
      {
        warehouseId: WH,
        items: [{ productId: P1, qty: 4 }],
        supervisorPassword: 'supervisor-pass-1',
        clientTxId: 'tx-4',
      },
      adminAuth,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(
      res.allocations,
      [{ requisitionId: 11, docNo: 'REQ-NEW', productId: P1, qty: 4 }],
      'LIFO: latest permit first',
    );
    assert.match(res.docNo, /^VLR-/);
    assert.equal(await locationQty(anyDb, VAN), 6);
    assert.equal(await locationQty(anyDb, WH), 94);
    const movements = await anyDb
      .selectFrom('stock_movements')
      .selectAll()
      .where('reference_type', '=', 'transfer')
      .where('reference_id', '=', res.transferId)
      .execute();
    assert.equal(movements.length, 2, 'paired out/in movements');
    const legs = await anyDb
      .selectFrom('journal_entry_lines as l')
      .innerJoin('journal_entries as e', 'e.id', 'l.journal_entry_id')
      .select(['l.debit', 'l.credit', 'l.location_id as locationId'])
      .where('e.tenant_id', '=', TENANT)
      .where('e.source_type', '=', 'van_vehicle_stock_return')
      .where('e.source_id', '=', res.transferId)
      .execute();
    assert.equal(legs.length, 2, 'balanced unload journal');
    assert.equal(
      legs.reduce((sum: number, l: any) => sum + Number(l.debit), 0),
      40,
    );
    assert.equal(
      legs.reduce((sum: number, l: any) => sum + Number(l.credit), 0),
      40,
    );
    assert.equal(auditCalls.length, 1);
    // Settled permit (trip 55 settled): allocation is a linked
    // movement dated today; closed settlement numbers never change.
    const settledTrip = await anyDb
      .selectFrom('van_sales_trips')
      .select(['loaded_amount'])
      .where('id', '=', 55)
      .executeTakeFirst();
    assert.equal(Number(settledTrip.loaded_amount), 200, 'settled loaded_amount untouched');
    const allocMovement = movements.find((m: any) =>
      String(m.note || '').includes('[van-load-reversal:req:11:product:1:qty:4]'),
    );
    assert.ok(allocMovement, 'allocation marker on linked movement');
    assert.equal(
      new Date(allocMovement.created_at).toDateString(),
      new Date().toDateString(),
      'linked movement dated today',
    );

    // Retry with the same clientTxId returns the first document.
    const retry: any = await service.returnVehicleStock(
      TENANT,
      ACCOUNT,
      REP,
      {
        warehouseId: WH,
        items: [{ productId: P1, qty: 4 }],
        supervisorPassword: 'supervisor-pass-1',
        clientTxId: 'tx-4',
      },
      adminAuth,
    );
    assert.equal(retry.docNo, res.docNo);
    assert.equal(retry.duplicate, true);
    assert.equal(await locationQty(anyDb, VAN), 6);

    // Open trip: direct return allowed mid-trip (client request).
    await anyDb
      .insertInto('van_sales_trips')
      .values({
        id: 56,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        rep_id: REP,
        van_location_id: VAN,
        source_warehouse_id: WH,
        status: 'open',
        settlement_status: null,
        loaded_amount: 0,
      })
      .execute();
    const midTrip: any = await service.returnVehicleStock(
      TENANT,
      ACCOUNT,
      REP,
      {
        warehouseId: WH,
        items: [{ productId: P1, qty: 1 }],
        supervisorPassword: 'supervisor-pass-1',
        clientTxId: 'tx-5',
      },
      adminAuth,
    );
    assert.equal(midTrip.ok, true);
    assert.deepEqual(
      midTrip.allocations,
      [{ requisitionId: 10, docNo: 'REQ-OLD', productId: P1, qty: 1 }],
      'LIFO: spills to older permit',
    );
    assert.equal(await locationQty(anyDb, VAN), 5);

    // Not in vehicle at all: clear named refusal, nothing moves.
    await anyDb
      .insertInto('products')
      .values({
        id: 2,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Not Loaded',
        cost_price: 5,
        retail_price: 9,
        stock_qty: 20,
        reserved_qty: 0,
        is_active: true,
      })
      .execute();
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: 2, qty: 1 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-6',
        },
        adminAuth,
      ),
      'ITEM_NOT_IN_VEHICLE',
      'item not in vehicle',
    );
    // Duplicate lines aggregate before the cap (3 + 3 > 5 on van).
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [
            { productId: P1, qty: 3 },
            { productId: P1, qty: 3 },
          ],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-7',
        },
        adminAuth,
      ),
      'RETURN_QTY_EXCEEDS_VAN_STOCK',
      'duplicate lines aggregate',
    );
    assert.equal(await locationQty(anyDb, VAN), 5);

    // Submitted settlement: return locked until receipt confirmed.
    await anyDb
      .updateTable('van_sales_trips')
      .set({ settlement_status: 'submitted_by_rep' })
      .where('id', '=', 56)
      .execute();
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: P1, qty: 1 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-sub',
        },
        adminAuth,
      ),
      'VAN_SETTLEMENT_SUBMITTED_RETURN_LOCKED',
      'submitted settlement locks return',
    );
    assert.equal(await locationQty(anyDb, VAN), 5);
    await anyDb.updateTable('van_sales_trips').set({ settlement_status: null }).where('id', '=', 56).execute();

    // Pending supervisor approvals block the vehicle return: a
    // field return or damaged swap still pending_approval for
    // THIS rep would move stock/money after the vehicle emptied.
    // Another rep's pending row must not block this vehicle.
    await anyDb
      .insertInto('van_field_returns')
      .values([
        { id: 1, tenant_id: TENANT, account_id: ACCOUNT, trip_id: 56, rep_id: REP, status: 'pending_approval' },
        { id: 2, tenant_id: TENANT, account_id: ACCOUNT, trip_id: 99, rep_id: 999, status: 'pending_approval' },
      ])
      .execute();
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: P1, qty: 1 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-pending-return',
        },
        adminAuth,
      ),
      'VAN_PENDING_APPROVALS_RETURN_LOCKED',
      'pending field return blocks vehicle return',
    );
    const listedWithPending = await service.listVehicleStock(TENANT);
    const pendingVehicle = listedWithPending.vehicles.find((v) => v.repId === REP);
    assert.deepEqual(pendingVehicle?.pendingApprovals, { returns: 1, swaps: 0 });
    assert.equal(await locationQty(anyDb, VAN), 5);
    await anyDb.updateTable('van_field_returns').set({ status: 'rejected' }).where('id', '=', 1).execute();
    await anyDb
      .insertInto('van_damaged_swaps')
      .values({ id: 1, tenant_id: TENANT, account_id: ACCOUNT, trip_id: 56, rep_id: REP, status: 'pending_approval' })
      .execute();
    await expectCode(
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          returnAll: true,
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-pending-swap',
        },
        adminAuth,
      ),
      'VAN_PENDING_APPROVALS_RETURN_LOCKED',
      'pending damaged swap blocks return-all',
    );
    assert.equal(await locationQty(anyDb, VAN), 5);
    await anyDb.updateTable('van_damaged_swaps').set({ status: 'rejected' }).where('id', '=', 1).execute();

    // Batch-shortfall warning; LIKE wildcards in
    // clientTxId must not match another return's marker.
    await anyDb
      .insertInto('inventory_batches')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: P1,
        batch_number: 'B1',
        expiry_date: '2099-01-01',
        quantity: 1,
        location_id: VAN,
        status: 'active',
        unit_cost: 4,
      })
      .execute();
    const batchRes: any = await service.returnVehicleStock(
      TENANT,
      ACCOUNT,
      REP,
      {
        warehouseId: WH,
        items: [{ productId: P1, qty: 2 }],
        supervisorPassword: 'supervisor-pass-1',
        clientTxId: 'tx_%',
      },
      adminAuth,
    );
    // Cost is products.cost_price (10) — the same single source
    // loading / deferred count / settlement price from. The
    // vehicle batch unit_cost (4) must NOT reprice the return;
    // batches still travel back and shortfall still warns.
    assert.equal(batchRes.totalCost, 20, 'cost_price 10 x 2, batch unit_cost ignored for pricing');
    assert.equal(batchRes.batchWarnings.length, 1, 'batch shortfall warned');
    assert.equal(batchRes.batchWarnings[0].batchMovedQty, 1);
    assert.equal(await locationQty(anyDb, VAN), 3);
    const notDuplicate: any = await service.returnVehicleStock(
      TENANT,
      ACCOUNT,
      REP,
      {
        warehouseId: WH,
        items: [{ productId: P1, qty: 1 }],
        supervisorPassword: 'supervisor-pass-1',
        clientTxId: 'tx_X',
      },
      adminAuth,
    );
    assert.notEqual(notDuplicate.docNo, batchRes.docNo, 'underscore in clientTxId is literal, not a wildcard');
    assert.equal(await locationQty(anyDb, VAN), 2);

    // Concurrent identical retries: one document, stock moves once.
    const [c1, c2]: any[] = await Promise.all([
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: P1, qty: 1 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-conc',
        },
        adminAuth,
      ),
      service.returnVehicleStock(
        TENANT,
        ACCOUNT,
        REP,
        {
          warehouseId: WH,
          items: [{ productId: P1, qty: 1 }],
          supervisorPassword: 'supervisor-pass-1',
          clientTxId: 'tx-conc',
        },
        adminAuth,
      ),
    ]);
    assert.equal(c1.docNo, c2.docNo, 'concurrent retry same document');
    assert.equal(await locationQty(anyDb, VAN), 1);

    // Return-all is server-side: stale screen items ignored, a
    // product loaded after the screen opened still returns.
    await anyDb
      .insertInto('products')
      .values({
        id: 3,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Loaded Later',
        cost_price: 2,
        retail_price: 5,
        stock_qty: 2,
        reserved_qty: 0,
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('product_location_stock')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: 3,
        branch_id: 1,
        location_id: VAN,
        qty: 2,
        reserved_qty: 0,
      })
      .execute();
    const allRes: any = await service.returnVehicleStock(
      TENANT,
      ACCOUNT,
      REP,
      {
        warehouseId: WH,
        returnAll: true,
        items: [{ productId: P1, qty: 1 }],
        supervisorPassword: 'supervisor-pass-1',
        clientTxId: 'tx-all',
      },
      adminAuth,
    );
    assert.equal(allRes.returnedItems, 2, 'return-all read current vehicle stock');
    assert.equal(await locationQty(anyDb, VAN), 0);
    const p3Van = await anyDb
      .selectFrom('product_location_stock')
      .select('qty')
      .where('product_id', '=', 3)
      .where('location_id', '=', VAN)
      .executeTakeFirst();
    assert.equal(Number(p3Van.qty), 0);

    // Vehicle list: inactive rep holding goods still shows; two
    // reps on one van location show ONE card (active rep wins).
    await anyDb
      .insertInto('stock_locations')
      .values({
        id: 8,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van2',
        code: 'VAN2',
        is_active: true,
        location_type: 'van_stock',
      })
      .execute();
    await anyDb
      .insertInto('delivery_representatives')
      .values([
        {
          id: 102,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'Same Vehicle',
          vehicle_plate: '1961',
          van_location_id: VAN,
          is_van_rep: true,
          is_active: true,
        },
        {
          id: 103,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'Stopped Rep',
          vehicle_plate: '9471',
          van_location_id: 8,
          is_van_rep: true,
          is_active: false,
        },
      ])
      .execute();
    await anyDb
      .insertInto('product_location_stock')
      .values({
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: P1,
        branch_id: 1,
        location_id: 8,
        qty: 1,
        reserved_qty: 0,
      })
      .execute();
    const listed2: any = await service.listVehicleStock(TENANT);
    assert.equal(listed2.vehicles.length, 2, 'one card per vehicle, inactive holder visible');
    assert.equal(listed2.vehicles[0].repId, REP);
    assert.equal(listed2.vehicles[1].repActive, false);

    // Cumulative deferred morning count parity: when new stock is loaded
    // (or live stock changes) after a trip deferred its count, listVehicleStock
    // must return the exact cumulative union (all unresolved snapshots +
    // current non-zero vehicle stock at live qty) that resolveDeferredStockCount
    // validates, so the supervisor screen never deadlocks on VAN_DEFERRED_COUNT_INCOMPLETE.
    const VAN_CUM = 10;
    const REP_CUM = 104;
    const P4 = 4;
    const P5 = 5;
    await anyDb
      .insertInto('stock_locations')
      .values({
        id: VAN_CUM,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van Cumulative',
        code: 'VANCUM',
        is_active: true,
        location_type: 'van_stock',
      })
      .execute();
    await anyDb
      .insertInto('delivery_representatives')
      .values({
        id: REP_CUM,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        name: 'Cumulative Rep',
        vehicle_plate: '7777',
        van_location_id: VAN_CUM,
        is_van_rep: true,
        is_active: true,
      })
      .execute();
    await anyDb
      .insertInto('products')
      .values([
        {
          id: P4,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'Loaded Later Item',
          cost_price: 15,
          retail_price: 25,
          stock_qty: 50,
          reserved_qty: 0,
          is_active: true,
        },
        {
          id: P5,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'Sold Out Snapshot Item',
          cost_price: 8,
          retail_price: 12,
          stock_qty: 0,
          reserved_qty: 0,
          is_active: true,
        },
      ])
      .execute();
    await anyDb
      .insertInto('product_location_stock')
      .values([
        {
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: P1,
          branch_id: 1,
          location_id: VAN_CUM,
          qty: 8,
          reserved_qty: 0,
        },
        {
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: P4,
          branch_id: 1,
          location_id: VAN_CUM,
          qty: 5,
          reserved_qty: 0,
        },
      ])
      .execute();
    await anyDb
      .insertInto('van_sales_trips')
      .values([
        {
          id: 53,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: REP_CUM,
          van_location_id: VAN_CUM,
          source_warehouse_id: WH,
          status: 'settled',
          settlement_status: 'settled',
          loaded_amount: 100,
          stock_count_deferred_at: new Date('2026-12-26T20:00:00.000Z'),
          stock_count_snapshot: JSON.stringify([
            { productId: P5, productName: 'Sold Out Snapshot Item', expectedQty: 3, costPrice: 8 },
          ]),
        },
        {
          id: 54,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          rep_id: REP_CUM,
          van_location_id: VAN_CUM,
          source_warehouse_id: WH,
          status: 'settled',
          settlement_status: 'settled',
          loaded_amount: 200,
          stock_count_deferred_at: new Date('2026-12-27T20:00:00.000Z'),
          stock_count_snapshot: JSON.stringify([
            { productId: P1, productName: 'Item One', expectedQty: 10, costPrice: 10 },
          ]),
        },
      ])
      .execute();
    const listedCum = await service.listVehicleStock(TENANT);
    const cumVehicle = listedCum.vehicles.find((v) => v.repId === REP_CUM);
    assert.ok(cumVehicle?.pendingDeferredCount, 'cumulative deferred vehicle must report pendingDeferredCount');
    assert.equal(cumVehicle.pendingDeferredCount.tripId, 54);
    const expectedByPid = new Map(
      cumVehicle.pendingDeferredCount.items.map((i: { productId: number; expectedQty: number }) => [
        i.productId,
        i.expectedQty,
      ]),
    );
    assert.equal(
      expectedByPid.size,
      3,
      'cumulative list must union older snapshot + latest snapshot + newly loaded stock',
    );
    assert.equal(
      expectedByPid.get(P1),
      8,
      'P1 expectedQty must reflect current live book qty (8), not stale snapshot (10)',
    );
    assert.equal(expectedByPid.get(P4), 5, 'newly loaded item P4 must appear in pendingDeferredCount.items');
    assert.equal(expectedByPid.get(P5), 0, 'sold-out item P5 from older pending trip must stay with expectedQty 0');

    // Feed listVehicleStock output straight into resolveDeferredStockCount:
    // proves zero mismatch / no VAN_DEFERRED_COUNT_INCOMPLETE deadlock.
    const resolveRes = await resolveDeferredStockCount(
      {
        db,
        accountingPosting: accounting,
        resolveSystemAuthContext: async () => adminAuth,
        moveVanStock: async () => ({ scopeBefore: 0, scopeAfter: 0 }),
        deductVanSalePharmacyBatches: async () => [],
        deductVanSaleInventoryBatches: async () => [],
        moveVanPharmacyBatches: async () => 0,
        moveVanInventoryBatches: async () => 0,
      },
      REP_CUM,
      TENANT,
      ACCOUNT,
      {
        countedStock: cumVehicle.pendingDeferredCount.items.map((i: { productId: number; expectedQty: number }) => ({
          productId: i.productId,
          countedQty: i.expectedQty,
        })),
        returnMode: 'keep',
        actorUserId: 1,
      },
    );
    assert.equal(resolveRes.ok, true);
    assert.equal(resolveRes.shortageCost, 0);
    assert.equal(resolveRes.overageCost, 0);
    const afterResolve = await service.listVehicleStock(TENANT);
    const cumAfter = afterResolve.vehicles.find((v) => v.repId === REP_CUM);
    assert.equal(cumAfter.pendingDeferredCount, null, 'all pending deferred trips resolved cleanly');

    // Lock order (canonical, applyStockDelta): products locked
    // sorted first, vehicle stock re-read under lock after —
    // return-all must not lock product_location_stock before
    // products or it deadlocks against a concurrent sale/load.
    // PGlite is single-connection, so this order is source-pinned.
    const serviceSource = readFileSync(
      join(__dirname, '../../src/modules/delivery-reps/services/van-vehicle-stock-admin.service.ts'),
      'utf8',
    );
    assert.ok(
      !serviceSource.includes('resolveBusinessDateKey'),
      'no direct accounting-engine import (module boundary): cost_price needs no business date',
    );
    const productsLockAt = serviceSource.indexOf('productsById');
    const stockRereadAt = serviceSource.indexOf('stockByProductId');
    assert.ok(productsLockAt >= 0 && stockRereadAt > productsLockAt, 'products locked sorted before stock re-read');

    console.log('van-vehicle-stock-admin: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
