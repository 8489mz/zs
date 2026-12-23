/*
New file: backend/test/critical/van-settlement-flags-sales.spec.ts

WHAT THIS PINS (INV-STOCK-COUNT-LEAVE-PROTECTION): settling
a van trip stamps the trip's own sales settled in the same
transaction (delivery_status='settled', driver_cash_settled=true,
settled_at, settled_by), and the custody / KPI / settlements-list /
summary detectors read a sale on an already-settled trip as settled
even when it predates the stamp. Before this, settleTrip flipped only
the trip row, so settled-trip invoices kept flagging as unsettled
custody (live: custody 3,440 over 4 invoices, 0% delivery success,
0.00 collected while the van module showed the trips settled).
Prospective only: historical settled-trip sales are not rewritten;
the read-side settled-trip join covers them.

WHAT IS DRIVEN: the real settleTrip on a recording mock database
(the book-digits harness pattern; only the database is mocked), and
the real DeliveryRepsAdminService.list custody aggregate plus the
real DeliveryRepsReadsService getRepKPIs / listSettlements /
getRepSummary on PGlite with a historical unstamped settled-trip
sale and one open-trip sale. The per-order cash-due basis is a
constructor dep of the reads slice and is stubbed to the seeded
amounts; the basis itself is pinned by its own spec.

NOT DRIVEN: a live sale-to-settlement run on Postgres; the audit
radar / daily-digest / custody-cap predicates (same NOT EXISTS
fragment, source-pinned below); treasury card rendering (the scope
label helper has its own frontend spec).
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
import { DeliveryRepsAdminService } from '../../src/modules/delivery-reps/delivery-reps-admin.service';
import { DeliveryRepsReadsService } from '../../src/modules/delivery-reps/delivery-reps-reads.service';

const TENANT = 't1';
const adminAuth: any = {
  tenantId: TENANT,
  accountId: 'a1',
  userId: 99,
  username: 'admin',
  role: 'admin',
  permissions: ['deliveryReps', 'accounting'],
};

/* ---------- Part A: real settleTrip stamps the trip's sales ---------- */

type Update = { table: string; values: Record<string, unknown>; wheres: unknown[] };

function makeMockDb(updates: Update[]): Record<string, any> {
  const trip = {
    id: 11,
    tenant_id: TENANT,
    rep_id: 4,
    status: 'open',
    settlement_status: 'open',
    start_odometer: 100,
    end_odometer: null,
    cash_collected: 3440,
    van_location_id: 10,
    vehicle_id: null,
    source_warehouse_id: 1,
    sales_amount: 3440,
    credit_sales: 0,
    returns_amount: 0,
    cash_refunds: 0,
    total_instapay_sales: 0,
    total_instapay_collections: 0,
  };
  const selectFrom = (table: string) => {
    const key = String(table);
    const rowFor = (): Record<string, unknown> | null => {
      if (key.startsWith('van_sales_trips')) return trip;
      if (key === 'delivery_representatives') return { id: 4, name: 'Rep', phone: null };
      if (key === 'van_trip_expenses') return { totalExpenses: 0 };
      if (key === 'settings') return { value: 'EGP' };
      if (key === 'currency_exchange_rates') return { currency_code: 'EGP', exchange_rate: 1 };
      if (key === 'stock_locations') return { branch_id: 1 };
      if (key === 'cashier_shifts') return { id: 7, branch_id: 1, location_id: 10 };
      if (key.startsWith('product_location_stock')) return null;
      if (
        key === 'sales' ||
        key === 'customer_payments' ||
        key === 'van_field_returns' ||
        key === 'van_damaged_swaps' ||
        key === 'stock_movements'
      )
        return null;
      throw new Error(`unexpected selectFrom table ${key}`);
    };
    const builder: Record<string, any> = {};
    for (const name of [
      'select',
      'selectAll',
      'where',
      'innerJoin',
      'leftJoin',
      'orderBy',
      'limit',
      'offset',
      'forUpdate',
      'groupBy',
    ]) {
      builder[name] = () => builder;
    }
    builder.executeTakeFirst = async () => rowFor();
    builder.execute = async () => {
      if (key === 'information_schema.columns')
        return ['van_field_returns', 'van_damaged_swaps'].flatMap((table_name) =>
          ['tenant_id', 'trip_id', 'status'].map((column_name) => ({ table_name, column_name })),
        );
      if (key === 'currency_exchange_rates') return [{ currency_code: 'EGP', exchange_rate: 1 }];
      if (key.startsWith('product_location_stock')) return [];
      if (key === 'settings') return [{ value: 'EGP' }];
      const row = rowFor();
      return row === null ? [] : [row];
    };
    return builder;
  };
  const updateTable = (table: string) => {
    const update: Update = { table, values: {}, wheres: [] };
    const builder: Record<string, any> = {};
    builder.set = (next: Record<string, unknown>) => {
      update.values = next;
      return builder;
    };
    builder.where = (...args: unknown[]) => {
      if (typeof args[0] === 'function') {
        const eb: any = (...a: unknown[]) => ({ ebCall: a });
        eb.or = (parts: unknown[]) => ({ or: parts });
        eb.and = (parts: unknown[]) => ({ and: parts });
        update.wheres.push((args[0] as any)(eb));
      } else {
        update.wheres.push(args);
      }
      return builder;
    };
    builder.execute = async () => {
      updates.push(update);
      return [];
    };
    return builder;
  };
  const insertInto = (_table: string) => {
    const builder: Record<string, any> = {};
    builder.values = () => builder;
    builder.where = () => builder;
    builder.onConflict = () => builder;
    builder.execute = async () => [];
    builder.returning = () => builder;
    builder.executeTakeFirstOrThrow = async () => ({ id: 9001 });
    return builder;
  };
  const db: Record<string, any> = {
    selectFrom,
    updateTable,
    insertInto,
    transaction: () => ({
      execute: async (callback: (trx: Record<string, any>) => Promise<unknown>) =>
        callback({ ...db, isTransaction: true }),
    }),
  };
  return db;
}

async function partA(): Promise<void> {
  const updates: Update[] = [];
  const service = Object.create(VanSalesService.prototype) as any;
  service.db = makeMockDb(updates);
  service.accountingPosting = {
    postVanTripSettlement: async () => ({}),
    postVanStockTransfer: async () => ({}),
  };
  service.recordSuspicionEvent = async () => {};
  service.resolveSystemAuthContext = async () => {
    throw new Error('resolveSystemAuthContext must not run when authContext is supplied');
  };
  service.moveVanStock = async () => {
    throw new Error('moveVanStock must not run with empty van stock and no unload');
  };
  service.deductVanSalePharmacyBatches = async () => {};
  service.deductVanSaleInventoryBatches = async () => {};
  service.moveVanPharmacyBatches = async () => {};
  service.moveVanInventoryBatches = async () => {};

  const result = await service.settleTrip(
    4,
    TENANT,
    'a1',
    { tripId: 11, countedCash: 3440, unloadRemainingToWarehouse: false, endOdometer: 120 },
    adminAuth,
  );
  assert.equal(result.status, 'settled');

  const salesStamp = updates.filter((u) => u.table === 'sales');
  assert.equal(salesStamp.length, 1, 'settleTrip must stamp the trip sales exactly once');
  assert.equal(salesStamp[0].values.delivery_status, 'settled');
  assert.equal(salesStamp[0].values.driver_cash_settled, true);
  assert.ok(salesStamp[0].values.settled_at, 'settled_at must be stamped');
  assert.equal(salesStamp[0].values.settled_by, 99);
  const whereText = JSON.stringify(salesStamp[0].wheres);
  assert.ok(whereText.includes('"van_trip_id","=",11'), 'stamp is scoped to the settled trip');
  assert.ok(whereText.includes('"delivery_rep_id","=",4'), 'stamp is scoped to the trip rep');
  assert.ok(whereText.includes('"status","!=","cancelled"'), 'cancelled sales are never stamped');
  assert.ok(whereText.includes('"delivery_status","!=","settled"'), 'already-settled sales keep their stamp');
}

/* ---------- Part B: historical settled-trip sale reads settled ---------- */

async function partB(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, is_active boolean DEFAULT true, vehicle_plate text, van_location_id bigint, pin_hash text, pin_salt text, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, plate_number text);
    CREATE TABLE fleet_vehicle_drivers (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, vehicle_id bigint, is_active boolean DEFAULT true, shift_name text);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, status text);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, status text, collection_status text, delivery_status text, driver_cash_settled boolean DEFAULT false, delivery_rep_id bigint, van_trip_id bigint, settled_at timestamptz, settled_by bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    INSERT INTO settings VALUES ('${TENANT}', 'currency', 'EGP');
    INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('${TENANT}', 'EGP', 1, true);
    INSERT INTO delivery_representatives (id, tenant_id, account_id, name, is_active) VALUES (4, '${TENANT}', 'a1', 'Rep', true);
    INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, status) VALUES (9, '${TENANT}', 'a1', 4, 'settled'), (10, '${TENANT}', 'a1', 4, 'open');
    INSERT INTO sales (id, tenant_id, account_id, doc_no, total, paid_amount, status, collection_status, delivery_status, driver_cash_settled, delivery_rep_id, van_trip_id)
      VALUES (101, '${TENANT}', 'a1', 'VAN-1', 3440, 0, 'posted', 'prepaid_by_rep', NULL, false, 4, 9);
  `);

  const tenantPredicate = (actor: any) => sql<boolean>`tenant_id = ${actor.tenantId}`;
  const admin = new DeliveryRepsAdminService({
    db,
    audit: {} as any,
    tenantPredicate: tenantPredicate as any,
    tenantFields: (actor: any) => ({ tenant_id: actor.tenantId, account_id: actor.accountId }),
  });
  const reads = new DeliveryRepsReadsService({
    db,
    tenantPredicate: tenantPredicate as any,
    getDeliveryFeeMode: async () => 'store_fleet',
    repOrderCashDue: async (order: any) => (Number(order.id) === 101 ? 3440 : 500),
  } as any);

  // Historical settled-trip sale: custody 0, success 100%, listed as
  // a settlement, collected in the summary — with no row rewrite.
  const listed: any = await admin.list(adminAuth);
  assert.equal(Number(listed.deliveryReps[0].unsettled_cod_cash), 0, 'settled-trip sale is not custody');
  assert.equal(Number(listed.deliveryReps[0].unsettled_orders_count), 0);

  const kpis: any = await reads.getRepKPIs(4, adminAuth);
  assert.equal(kpis.kpis.successfulOrders, 1);
  assert.equal(kpis.kpis.successRate, 100);

  const settlements: any = await reads.listSettlements(4, adminAuth);
  assert.equal(settlements.settlements.length, 1);
  assert.equal(Number(settlements.settlements[0].amount), 3440);

  const summary: any = await reads.getRepSummary(4, adminAuth);
  assert.equal(summary.summary.collectedAmount, 3440);
  assert.equal(summary.summary.pendingAmount, 0);

  // An open-trip sale still counts as custody and pending.
  await pg.exec(`
    INSERT INTO sales (id, tenant_id, account_id, doc_no, total, paid_amount, status, collection_status, delivery_status, driver_cash_settled, delivery_rep_id, van_trip_id)
      VALUES (102, '${TENANT}', 'a1', 'VAN-2', 500, 0, 'posted', 'prepaid_by_rep', NULL, false, 4, 10);
  `);
  const listed2: any = await admin.list(adminAuth);
  assert.equal(Number(listed2.deliveryReps[0].unsettled_cod_cash), 500, 'open-trip sale remains custody');
  assert.equal(Number(listed2.deliveryReps[0].unsettled_orders_count), 1);
  const summary2: any = await reads.getRepSummary(4, adminAuth);
  assert.equal(summary2.summary.pendingAmount, 500);
  assert.equal(summary2.summary.collectedAmount, 3440);

  await db.destroy();
}

/* ---------- Source pins: remaining detectors + labels + INV ---------- */

function partC(): void {
  const root = resolve(__dirname, '../../..');
  const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');
  const fragment = 'FROM van_sales_trips vt WHERE vt.id =';
  for (const rel of [
    'backend/src/modules/sales/services/loss-prevention-command-center.service.ts',
    'backend/src/modules/settings/services/daily-digest.service.ts',
    'backend/src/modules/sales/services/create-sale/allocate-tenders-and-delivery.ts',
    'backend/src/modules/delivery-reps/delivery-reps-driver-orders.service.ts',
  ]) {
    assert.ok(read(rel).includes(fragment), `${rel} must exclude settled-trip sales read-side`);
  }
  const allocate = read('backend/src/modules/sales/services/create-sale/allocate-tenders-and-delivery.ts');
  assert.equal(allocate.split(fragment).length - 1, 2, 'both custody gates exclude settled-trip sales');

  for (const rel of [
    'frontend/src/features/reports/components/sections/TreasuryReportSection.tsx',
    'frontend/src/features/reports/components/sections/PurchasesReportSection.tsx',
    'frontend/src/features/reports/components/sections/OverviewReportSection.tsx',
    'frontend/src/features/accounting/pages/BalanceSheetPage.tsx',
  ]) {
    assert.ok(read(rel).includes('treasury-scope-label'), `${rel} must label its treasury figure scope`);
  }
  assert.ok(
    read('frontend/src/features/dashboard/components/DashboardExecutiveHero.tsx').includes('آخر 30 يوم'),
    'home treasury figure states its 30-day movement scope',
  );

  const invariants = read('ARCHITECTURE_INVARIANTS.md');
  assert.equal(
    invariants.split('INV-STOCK-COUNT-LEAVE-PROTECTION').length - 1,
    1,
    'the invariant entry must exist exactly once',
  );
}

async function main(): Promise<void> {
  await partA();
  await partB();
  partC();
  console.log('van-settlement-flags-sales: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
