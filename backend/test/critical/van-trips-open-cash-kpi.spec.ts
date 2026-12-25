/*
 * INV-MONEY-4-INDICATORS (4b): the van-center cash KPI must come from
 * the server, not from a client-side sum over the visible trip list.
 *
 * LIVE CASE on emad 2026-12-03: the van-center "cash collected" card
 * showed 1,260 while the trip settlement expected 2,120. The card
 * summed `cashCollected` over the trips the tab had fetched — a list
 * that is status-filtered by the tab and capped at 50 rows server-side
 * (`listTripsForAdmin` limit 50), and cached client-side on a 25s
 * interval — so the number silently followed the filter, the page cap
 * and the cache instead of the money. The fix: `listTripsForAdmin`
 * returns `{ trips, kpi }` where `kpi` is a fresh server-side aggregate
 * over OPEN trips only (no list filter, no page cap), with the scope
 * carried literally as `scope: 'open-trips-only'` so the card can label
 * it. Settled trips are excluded by design: their cash was already
 * supplied to the treasury at settlement, so counting it again would
 * overstate the cash still with the reps.
 *
 * RULES PINNED HERE, driving the REAL TripAdminReadsService on PGlite:
 * 1. The KPI sums open trips only: two open trips (cash 1,260 + 860)
 *    read as cashCollected 2,120, count 2; a settled trip holding
 *    2,120 is excluded (the live shape: settled trip #10's 2,120 must
 *    not leak into the open-trips KPI).
 * 2. The KPI ignores the list filters: with status='settled' the
 *    `trips` array holds only the settled row, but `kpi` still sums
 *    the open trips (2,120 / 2) — the KPI is never the filtered-list sum.
 * 3. The KPI ignores the rep filter the same way: repId 999 returns
 *    zero rows but the same open-trips KPI.
 * 4. Tenant isolation + empty: another tenant's open trip (999) does
 *    not move this tenant's KPI, and a tenant with no trips reads
 *    zeros with count 0.
 * 5. Book-digits rounding: two open trips at 60.125 + 40.001 sum to
 *    100.126 and the KPI rounds to 100.13 (EGP 2dp).
 * 6. INV-MONEY-4-INDICATORS (4d): a second server-side KPI covers ALL
 *    trips, so a settled trip never reads as "no van sales" once the
 *    open-only KPI drops to 0.00: over the same fixture the all-trips
 *    KPI reads cash 4,240 (2,120 open + 2,120 settled), sales 5,160,
 *    loaded 8,510, 3 trips of which 1 settled. It ignores the list
 *    filters exactly like the open KPI, and an empty tenant reads
 *    zeros. The open-only KPI is unchanged by it.
 * 7. Day-cash cards: van cash is today's dated cash events (cash
 *    sale + split cash leg + cash collection - approved cash
 *    refund), even when the still-open trip's business_day is
 *    yesterday; the trip's cumulative cash_collected and yesterday's
 *    sale stay out. dayCashTotal = opening + POS cash + van cash.
 *
 * RED-PROVEN: before the fix `listTripsForAdmin` returned a bare
 * array, so `result.kpi` is undefined and every case below throws.
 * The all-trips KPI is RED-proven the same way: before its fix
 * `result.allTripsKpi` is undefined and case 6 throws.
 * Prospective only; PGlite only. NOT wired into critical-specs.json
 * — an orphan spec by design, like the other round-9 package specs;
 * the inventory is derived from disk and the wired lists, so the
 * one new file needs no re-pin.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TripAdminReadsService } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/trip-admin-reads.service';

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  try {
    await pg.exec(`
      CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, phone text, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, plate_number text, model_name text);
      CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, rep_id bigint, vehicle_id bigint, shift_name text, start_odometer numeric, end_odometer numeric, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, opened_at timestamptz, closed_at timestamptz, submitted_at timestamptz, loaded_amount numeric, sales_amount numeric, cash_collected numeric, credit_sales numeric, returns_amount numeric, cash_refunds numeric, variance numeric, distance_km numeric, stock_variance_amount numeric, night_stock_approved boolean, notes text, business_day date);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, total numeric, paid_amount numeric, status text, payment_type text, payment_channel text, van_trip_id bigint, created_at timestamptz);
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, opening_cash numeric, created_at timestamptz);
      CREATE TABLE customer_payments (id bigint PRIMARY KEY, tenant_id text, van_trip_id bigint, amount numeric, payment_channel text, created_at timestamptz);
      CREATE TABLE customer_ledger (id bigint PRIMARY KEY, tenant_id text, reference_id bigint, reference_type text, entry_type text, amount numeric, created_at timestamptz);
      CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, trip_id bigint, total_amount numeric, refund_method text, status text, created_at timestamptz);
    `);

    await pg.query(`INSERT INTO settings (tenant_id, key, value) VALUES ('t1', 'currency', 'EGP')`);
    await pg.query(
      `INSERT INTO stock_locations (id, tenant_id, name) VALUES (1, 't1', 'Van 1'), (2, 't1', 'Warehouse 1')`,
    );
    await pg.query(
      `INSERT INTO delivery_representatives (id, tenant_id, name, phone) VALUES (4, 't1', 'Mohsen', '01000000004')`,
    );
    await pg.query(
      `INSERT INTO fleet_vehicles (id, tenant_id, plate_number, model_name) VALUES (1, 't1', 'ABC-123', 'Van')`,
    );

    // Live-shaped rows: two OPEN trips (cash 1,260 + 860 = 2,120),
    // one SETTLED trip holding 2,120 that must NOT leak into the KPI.
    await pg.query(`
      INSERT INTO van_sales_trips (id, tenant_id, rep_id, vehicle_id, shift_name, start_odometer, end_odometer, van_location_id, source_warehouse_id, status, settlement_status, opened_at, closed_at, submitted_at, loaded_amount, sales_amount, cash_collected, credit_sales, returns_amount, cash_refunds, variance, distance_km, stock_variance_amount, night_stock_approved, notes) VALUES
        (10, 't1', 4, 1, 'صباحي', 0, NULL, 1, 2, 'open', 'open', '2026-12-03T06:00:00Z', NULL, NULL, 3440, 1720, 1260, 460, 0, 0, 0, 0, 0, false, ''),
        (11, 't1', 4, 1, 'مسائي', 0, NULL, 1, 2, 'open', 'open', '2026-12-03T14:00:00Z', NULL, NULL, 860, 860, 860, 0, 0, 0, 0, 0, 0, false, ''),
        (9, 't1', 4, 1, 'صباحي', 0, 100, 1, 2, 'settled', 'settled', '2026-12-02T06:00:00Z', '2026-12-02T16:00:00Z', '2026-12-02T16:00:00Z', 4210, 2580, 2120, 860, 0, 0, 0, 0, 0, false, ''),
        (20, 't2', 4, 1, 'صباحي', 0, NULL, 1, 2, 'open', 'open', '2026-12-03T06:00:00Z', NULL, NULL, 999, 999, 999, 0, 0, 0, 0, 0, 0, false, '')
    `);

    // listTripsForAdmin never calls the day-bucket computer; a dummy
    // that throws if ever touched keeps the harness honest.
    const service = new TripAdminReadsService(
      db as never,
      (() => {
        throw new Error('computeTripDayBuckets must not run for the trips list');
      }) as never,
    );

    // The envelope type, cast through unknown: before the fix the
    // method returns a bare array, so this cast compiles pre-fix and
    // the cases below fail at runtime on the missing `kpi` (RED),
    // instead of failing to compile on the old return type.
    type TripsListResult = {
      trips: Array<{ id: number; cashCollected: number }>;
      kpi: {
        scope: string;
        openTripsCount: number;
        cashCollected: number;
        salesAmount: number;
        loadedAmount: number;
      };
      allTripsKpi: {
        scope: string;
        tripsCount: number;
        settledTripsCount: number;
        cashCollected: number;
        salesAmount: number;
        loadedAmount: number;
      };
      dayKpi: {
        posSalesTotal: number;
        posCashTotal: number;
        openingCash: number;
        vanCashCollected: number;
        dayCashTotal: number;
        reps?: Array<{
          repName: string;
          sales: number;
          cash: number;
          credit: number;
          transfer: number;
          remainingVehicle: number;
        }>;
      };
    };
    const list = async (
      tenantId: string,
      filters?: { repId?: number; status?: string; dateFrom?: string; dateTo?: string },
    ): Promise<TripsListResult> => (await service.listTripsForAdmin(tenantId, filters)) as unknown as TripsListResult;

    // 1. Open trips only: the settled trip's 2,120 stays out.
    {
      const result = await list('t1');
      assert.equal(result.trips.length, 3, 'the list still returns all three t1 trips unfiltered');
      assert.equal(result.kpi.scope, 'open-trips-only');
      assert.equal(result.kpi.openTripsCount, 2);
      assert.equal(result.kpi.cashCollected, 2120, '1,260 + 860 open cash; settled 2,120 excluded');
      assert.equal(result.kpi.salesAmount, 2580, '1,720 + 860 open sales');
      assert.equal(result.kpi.loadedAmount, 4300, '3,440 + 860 open loaded');
      console.log('1. KPI sums open trips only (cash 2,120 / 2 trips, settled 2,120 excluded), passed');
    }

    // 2. The KPI ignores the list status filter.
    {
      const result = await list('t1', { status: 'settled' });
      assert.equal(result.trips.length, 1, 'the filtered list holds only the settled row');
      assert.equal(result.trips[0].id, 9);
      assert.equal(result.kpi.cashCollected, 2120, 'the KPI is not the filtered-list sum');
      assert.equal(result.kpi.openTripsCount, 2);
      console.log('2. status=settled filters the list but not the KPI (still 2,120 / 2), passed');
    }

    // 3. The KPI ignores the rep filter the same way.
    {
      const result = await list('t1', { repId: 999 });
      assert.equal(result.trips.length, 0, 'no trip belongs to rep 999');
      assert.equal(result.kpi.cashCollected, 2120);
      assert.equal(result.kpi.openTripsCount, 2);
      console.log('3. repId=999 empties the list but not the KPI, passed');
    }

    // 4. Tenant isolation + empty tenant.
    {
      const t2 = await list('t2');
      assert.equal(t2.trips.length, 1);
      assert.equal(t2.kpi.cashCollected, 999);
      assert.equal(t2.kpi.openTripsCount, 1);
      const t3 = await list('t3');
      assert.equal(t3.trips.length, 0);
      assert.equal(t3.kpi.scope, 'open-trips-only');
      assert.equal(t3.kpi.openTripsCount, 0);
      assert.equal(t3.kpi.cashCollected, 0);
      assert.equal(t3.kpi.salesAmount, 0);
      assert.equal(t3.kpi.loadedAmount, 0);
      console.log('4. tenant isolation holds (t2 999 / 1) and an empty tenant reads zeros, passed');
    }

    // 5. Book-digits rounding on the KPI sums (EGP 2dp).
    await pg.query(`
      INSERT INTO van_sales_trips (id, tenant_id, rep_id, vehicle_id, shift_name, start_odometer, end_odometer, van_location_id, source_warehouse_id, status, settlement_status, opened_at, closed_at, submitted_at, loaded_amount, sales_amount, cash_collected, credit_sales, returns_amount, cash_refunds, variance, distance_km, stock_variance_amount, night_stock_approved, notes) VALUES
        (30, 't4', 4, 1, 'صباحي', 0, NULL, 1, 2, 'open', 'open', '2026-12-03T06:00:00Z', NULL, NULL, 0, 60.125, 60.125, 0, 0, 0, 0, 0, 0, false, ''),
        (31, 't4', 4, 1, 'مسائي', 0, NULL, 1, 2, 'open', 'open', '2026-12-03T14:00:00Z', NULL, NULL, 0, 40.001, 40.001, 0, 0, 0, 0, 0, 0, false, '')
    `);
    {
      const result = await list('t4');
      assert.equal(result.kpi.openTripsCount, 2);
      assert.equal(result.kpi.cashCollected, 100.13, '60.125 + 40.001 = 100.126 rounds to 100.13');
      assert.equal(result.kpi.salesAmount, 100.13);
      console.log('5. KPI sums round to book digits (100.126 -> 100.13), passed');
    }

    // 6. The all-trips KPI counts settled trips too: over the case-1
    // fixture (open cash 2,120 / sales 2,580 / loaded 4,300 plus the
    // settled trip's 2,120 / 2,580 / 4,210) it reads cash 4,240,
    // sales 5,160, loaded 8,510, 3 trips of which 1 settled — while
    // the open-only KPI on the same call still reads 2,120 / 2.
    // The t2 tenant (one open trip, 999) and the empty t3 tenant pin
    // the per-tenant scope and the zeros.
    {
      const result = await list('t1');
      assert.equal(result.allTripsKpi.scope, 'all-trips');
      assert.equal(result.allTripsKpi.tripsCount, 3);
      assert.equal(result.allTripsKpi.settledTripsCount, 1);
      assert.equal(result.allTripsKpi.cashCollected, 4240, '2,120 open + 2,120 settled');
      assert.equal(result.allTripsKpi.salesAmount, 5160, '2,580 open + 2,580 settled');
      assert.equal(result.allTripsKpi.loadedAmount, 8510, '4,300 open + 4,210 settled');
      assert.equal(result.kpi.cashCollected, 2120, 'the open-only KPI is unchanged by the all-trips KPI');
      assert.equal(result.kpi.openTripsCount, 2);
      const t2 = await list('t2');
      assert.equal(t2.allTripsKpi.tripsCount, 1);
      assert.equal(t2.allTripsKpi.settledTripsCount, 0);
      assert.equal(t2.allTripsKpi.cashCollected, 999);
      const t3 = await list('t3');
      assert.equal(t3.allTripsKpi.scope, 'all-trips');
      assert.equal(t3.allTripsKpi.tripsCount, 0);
      assert.equal(t3.allTripsKpi.settledTripsCount, 0);
      assert.equal(t3.allTripsKpi.cashCollected, 0);
      assert.equal(t3.allTripsKpi.salesAmount, 0);
      assert.equal(t3.allTripsKpi.loadedAmount, 0);
      console.log(
        '6. all-trips KPI counts settled too (cash 4,240 / sales 5,160 / 3 trips, 1 settled), open KPI unchanged, passed',
      );
    }

    // 7. Day cash: the trip opened yesterday and is still open, so
    // filtering trips by business_day = today drops today's van cash
    // (live shape: opening 100,000 + POS 355 read as the whole day).
    // Van cash must come from today's dated events instead, never
    // from the trip's cumulative cash_collected (8,888 here).
    await pg.query(
      `INSERT INTO delivery_representatives (id, tenant_id, name, phone) VALUES (5, 't5', 'Sayed', '01000000005')`,
    );
    await pg.query(`
      INSERT INTO van_sales_trips (id, tenant_id, rep_id, vehicle_id, shift_name, van_location_id, source_warehouse_id, status, settlement_status, opened_at, loaded_amount, sales_amount, cash_collected, credit_sales, business_day) VALUES
        (50, 't5', 5, 1, 'صباحي', 1, 2, 'open', 'open', now() - interval '1 day', 10000, 9999, 8888, 0, (now() at time zone 'Africa/Cairo')::date - 1)
    `);
    await pg.exec(`
      INSERT INTO cashier_shifts (id, tenant_id, opening_cash, created_at) VALUES (1, 't5', 100000, now());
      INSERT INTO sales (id, tenant_id, total, paid_amount, status, payment_type, payment_channel, van_trip_id, created_at) VALUES
        (1, 't5', 355, 355, 'posted', 'cash', 'cash', NULL, now()),
        (2, 't5', 1000, 0, 'posted', 'cash', 'cash', 50, now()),
        (3, 't5', 500, 0, 'posted', 'split', 'mixed', 50, now()),
        (4, 't5', 400, 0, 'posted', 'credit', 'credit', 50, now()),
        (5, 't5', 600, 600, 'posted', 'instapay', 'bank_transfer', 50, now()),
        (6, 't5', 777, 0, 'posted', 'cash', 'cash', 50, now() - interval '1 day'),
        (7, 't2', 555, 0, 'posted', 'cash', 'cash', 50, now());
      INSERT INTO customer_ledger (id, tenant_id, reference_id, reference_type, entry_type, amount, created_at) VALUES
        (1, 't5', 3, 'sale', 'sale_credit', 200, now());
      INSERT INTO customer_payments (id, tenant_id, van_trip_id, amount, payment_channel, created_at) VALUES
        (1, 't5', 50, 250, 'cash', now()),
        (2, 't5', 50, 150, 'instapay', now());
      INSERT INTO van_field_returns (id, tenant_id, trip_id, total_amount, refund_method, status, created_at) VALUES
        (1, 't5', 50, 50, 'cash', 'approved', now());
    `);
    {
      const result = await list('t5');
      assert.equal(result.dayKpi.openingCash, 100000);
      assert.equal(result.dayKpi.posSalesTotal, 355);
      assert.equal(result.dayKpi.posCashTotal, 355);
      assert.equal(
        result.dayKpi.vanCashCollected,
        1500,
        'cash sale 1,000 + split cash 300 + collection 250 - refund 50; yesterday 777 and cumulative 8,888 excluded',
      );
      assert.equal(result.dayKpi.dayCashTotal, 101855, '100,000 opening + 355 POS cash + 1,500 van cash');
      assert.equal(result.dayKpi.reps?.length, 1);
      assert.equal(result.dayKpi.reps?.[0].sales, 2500, 'today van sales only');
      assert.equal(result.dayKpi.reps?.[0].cash, 1500);
      assert.equal(result.dayKpi.reps?.[0].credit, 600, 'credit sale 400 + split credit 200');
      assert.equal(result.dayKpi.reps?.[0].transfer, 750, 'transfer sale 600 + transfer collection 150');
      assert.equal(result.dayKpi.reps?.[0].remainingVehicle, 1, 'loaded 10,000 - cumulative sales 9,999');
      console.log('7. day cash includes today van cash from a yesterday-open trip (total 101,855), passed');
    }

    console.log('van-trips-open-cash-kpi: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
