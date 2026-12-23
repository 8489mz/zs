/*
 * Van distribution reports V1 acceptance (2026-12-21).
 *
 * Drives the REAL production engine/aggregation, the REAL
 * PermissionsGuard and the REAL settled-shortage query on PGlite —
 * no formula is re-implemented here. The ten locked cases:
 * 1. Verified split 1000 = 400 cash + 600 credit (ledger leg).
 * 2. Split 500 with no ledger leg: gross/net/count only, the whole
 *    500 unverified, zero cash/credit/receipts/net-credit.
 * 3. Cash return 200 on a 1000 cash sale: net 800, expected cash to
 *    hand over 800 (trip counter already net — never double-netted).
 * 4. Non-cash collection 500: receipts + net-credit move, expected
 *    cash does not.
 * 5. Pending shortage 1000 + settled overage 1000 stay separate for
 *    one rep and across two reps (never netted to zero).
 * 6. Expenses 600 > cash 400 on an open trip: hand-over 0,
 *    reimbursement due 200.
 * 7. Visits: two invoices same rep/customer/day = one sale visit;
 *    collection + negative same day = collection_only.
 * 8. A `reports`-only holder passes the reports routes and is 403 on
 *    the van admin controller.
 * 9. last_7_days is exactly 7 tenant days; current_week differs
 *    between saturday and monday week starts.
 * 10. Business-day cohort (owner decision 2026-12-22, keep
 *    business_day): a trip opened day 1 and settled day 2 reports
 *    its pending cash shortage on day 1 after settlement, never on
 *    the settlement/closed day, and nowhere before settlement; the
 *    card label names the settled-trips business-day scope.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../src/core/auth/guards/permissions.guard';
import { PermissionService } from '../../src/core/auth/services/permission.service';
import { VanReportsController } from '../../src/modules/delivery-reps/van-reports/van-reports.controller';
import { VanSalesAdminController } from '../../src/modules/delivery-reps/van-sales-admin.controller';
import {
  classifyVisits,
  resolveVanReportRange,
  splitPaymentLegs,
} from '../../src/modules/delivery-reps/van-reports/van-reports.engine';
import {
  aggregateVanReports,
  type AggregateInput,
} from '../../src/modules/delivery-reps/van-reports/van-reports-aggregate.engine';
import { fetchSettledShortageOverage } from '../../src/modules/delivery-reps/van-reports/van-reports-query2.helper';
import type { VanReportContext } from '../../src/modules/delivery-reps/van-reports/van-reports-context.helper';

function baseInput(overrides: Partial<AggregateInput>): AggregateInput {
  return {
    reps: [
      { repId: 1, repName: 'مندوب أ' },
      { repId: 2, repName: 'مندوب ب' },
    ],
    sales: [],
    collections: [],
    approvedReturns: [],
    trips: [],
    settlements: [],
    swaps: [],
    visits: [],
    pendingReturnsByRep: new Map(),
    openTripRepIds: new Set(),
    posOnTripCount: 0,
    ...overrides,
  };
}

async function main(): Promise<void> {
  // 1. Verified split: credit leg 600 from the ledger, cash 400.
  {
    const legs = splitPaymentLegs('split', 1000, 600);
    assert.equal(legs.cashLeg, 400);
    assert.equal(legs.creditLeg, 600);
    assert.equal(legs.unverifiedSplit, false);
    const result = aggregateVanReports(
      baseInput({
        sales: [{ repId: 1, total: 1000, taxAmount: 0, paymentType: 'split', splitCreditLeg: 600 }],
      }),
    );
    assert.equal(result.cards.paymentMix.cashSales, 400);
    assert.equal(result.cards.paymentMix.creditSales, 600);
    assert.equal(result.cards.receipts.cashInHand, 400);
    console.log('1. verified split 1000 = 400 cash + 600 credit, passed');
  }

  // 2. Unverified split: no ledger leg (also negative / above total).
  {
    for (const leg of [null, -50, 1500]) {
      const legs = splitPaymentLegs('split', 500, leg);
      assert.equal(legs.unverifiedSplit, true);
      assert.equal(legs.unverifiedSplitAmount, 500);
      assert.equal(legs.cashLeg + legs.creditLeg + legs.electronicLeg, 0);
    }
    const result = aggregateVanReports(
      baseInput({
        sales: [{ repId: 1, total: 500, taxAmount: 0, paymentType: 'split', splitCreditLeg: null }],
      }),
    );
    assert.equal(result.cards.netSales.grossSales, 500);
    assert.equal(result.cards.netSales.netSalesInclTax, 500);
    assert.equal(result.cards.netSales.invoiceCount, 1);
    assert.equal(result.cards.netSales.unverifiedSplitAmount, 500);
    assert.equal(result.cards.paymentMix.cashSales, 0);
    assert.equal(result.cards.paymentMix.creditSales, 0);
    assert.equal(result.cards.receipts.total, 0);
    assert.equal(result.totals.netCreditMovement, 0);
    console.log('2. unverified split 500 counts in gross/net only, passed');
  }

  // 3. Cash return: net and expected cash both 800, no double netting.
  {
    const result = aggregateVanReports(
      baseInput({
        sales: [{ repId: 1, total: 1000, taxAmount: 0, paymentType: 'cash', splitCreditLeg: null }],
        approvedReturns: [{ repId: 1, totalAmount: 200, refundMethod: 'cash', taxShare: 0 }],
        // Trip counter is already net of the approved cash return.
        trips: [{ repId: 1, cashCollected: 800, expenses: 0 }],
      }),
    );
    assert.equal(result.cards.netSales.netSalesInclTax, 800);
    assert.equal(result.cards.cashToHandOver.expectedCashToHandOver, 800);
    assert.equal(result.cards.receipts.cashInHand, 800);
    console.log('3. cash return 200 of 1000: net 800, expected cash 800, passed');
  }

  // 4. Non-cash collection: receipts and net credit move, cash does not.
  {
    const result = aggregateVanReports(
      baseInput({
        collections: [{ repId: 1, amount: 500, paymentChannel: 'instapay' }],
        trips: [{ repId: 1, cashCollected: 0, expenses: 0 }],
      }),
    );
    assert.equal(result.cards.receipts.total, 500);
    assert.equal(result.cards.receipts.electronic, 500);
    assert.equal(result.cards.receipts.cashInHand, 0);
    assert.equal(result.totals.netCreditMovement, -500);
    assert.equal(result.cards.cashToHandOver.expectedCashToHandOver, 0);
    console.log('4. non-cash collection 500: receipts/net-credit only, passed');
  }

  // 5. Shortage and overage never net — same rep, and across reps.
  {
    const result = aggregateVanReports(
      baseInput({
        settlements: [
          { repId: 1, entryType: 'cash_shortage', amount: 1000 },
          { repId: 1, entryType: 'cash_overage', amount: 1000 },
          { repId: 2, entryType: 'cash_shortage', amount: 1000 },
          { repId: 2, entryType: 'cash_overage', amount: 1000 },
        ],
      }),
    );
    const rep1 = result.reps.find((rep) => rep.repId === 1);
    assert.equal(rep1?.shortage, 1000);
    assert.equal(rep1?.overage, 1000);
    assert.equal(result.cards.cashToHandOver.shortage, 2000);
    assert.equal(result.cards.cashToHandOver.overage, 2000);
    // The query layer must not filter settlement status: the shortage
    // row stays 'pending' while the overage is 'settled'.
    const querySource = fs.readFileSync(
      path.join(__dirname, '../../src/modules/delivery-reps/van-reports/van-reports-query2.helper.ts'),
      'utf8',
    );
    assert.ok(querySource.includes("'cash_shortage', 'cash_overage'"));
    assert.ok(!querySource.includes("where('s.status'"), 'settled shortage/overage query must not filter s.status');
    console.log('5. shortage/overage separate per rep and in totals, passed');
  }

  // 6. Expenses above cash on an open trip: reimbursement due.
  {
    const result = aggregateVanReports(baseInput({ trips: [{ repId: 1, cashCollected: 400, expenses: 600 }] }));
    assert.equal(result.cards.cashToHandOver.expectedCashToHandOver, 0);
    assert.equal(result.cards.cashToHandOver.expenseReimbursementDue, 200);
    assert.equal(result.cards.cashToHandOver.expenses, 600);
    console.log('6. expenses 600 > cash 400: reimbursement due 200, passed');
  }

  // 7. Visit dedupe and priority.
  {
    const visits = classifyVisits([
      { repId: 1, customerId: 10, day: '2026-12-21', kind: 'sale', saleId: 101 },
      { repId: 1, customerId: 10, day: '2026-12-21', kind: 'sale', saleId: 102 },
      { repId: 1, customerId: 11, day: '2026-12-21', kind: 'negative', reason: 'no_cash' },
      { repId: 1, customerId: 11, day: '2026-12-21', kind: 'collection', paymentId: 55 },
    ]);
    assert.equal(visits.length, 2);
    assert.equal(visits.find((v) => v.customerId === 10)?.result, 'sale');
    assert.equal(visits.find((v) => v.customerId === 11)?.result, 'collection_only');
    console.log('7. visits deduped (rep,customer,day), collection beats negative, passed');
  }

  // 8. reports-only holder: 200 on reports routes, 403 on van admin.
  {
    const guard = new PermissionsGuard(
      new Reflector(),
      new PermissionService(),
      { hasFeature: () => true, hasFeatureForAuth: () => true } as never,
      {} as never,
    );
    const auth = {
      userId: 7,
      sessionId: 'sess-van-reports',
      username: 'accountant',
      role: 'admin',
      permissions: ['reports'],
      tenantId: 't-van-reports',
      accountId: 'a-van-reports',
      planId: 'plan_ultimate',
    };
    const contextFor = (controller: object, handler: unknown) =>
      ({
        getHandler: () => handler,
        getClass: () => controller,
        switchToHttp: () => ({ getRequest: () => ({ url: '/api/van-sales/reports', authContext: auth }) }),
      }) as Parameters<PermissionsGuard['canActivate']>[0];
    for (const handler of [
      VanReportsController.prototype.getFilters,
      VanReportsController.prototype.getOverview,
      VanReportsController.prototype.getTab,
      VanReportsController.prototype.getExport,
    ]) {
      assert.equal(guard.canActivate(contextFor(VanReportsController, handler)), true);
    }
    assert.throws(
      () => guard.canActivate(contextFor(VanSalesAdminController, VanSalesAdminController.prototype.listTrips)),
      ForbiddenException,
    );
    console.log('8. reports permission opens reports, not van admin, passed');
  }

  // 9. Presets resolve in tenant time: last_7 = 7 days; week start matters.
  {
    // Monday 2026-12-21 12:00 Cairo (UTC+2).
    const now = new Date('2026-12-21T10:00:00.000Z');
    const last7 = resolveVanReportRange({
      preset: 'last_7_days',
      timezone: 'Africa/Cairo',
      weekStartDay: 'saturday',
      now,
    });
    assert.equal(last7.fromDate, '2026-12-15');
    assert.equal(last7.toDate, '2026-12-21');
    const last30 = resolveVanReportRange({
      preset: 'last_30_days',
      timezone: 'Africa/Cairo',
      weekStartDay: 'saturday',
      now,
    });
    assert.equal(last30.fromDate, '2026-11-22');
    assert.equal(last30.toDate, '2026-12-21');
    const weekSaturday = resolveVanReportRange({
      preset: 'current_week',
      timezone: 'Africa/Cairo',
      weekStartDay: 'saturday',
      now,
    });
    const weekMonday = resolveVanReportRange({
      preset: 'current_week',
      timezone: 'Africa/Cairo',
      weekStartDay: 'monday',
      now,
    });
    assert.equal(weekSaturday.fromDate, '2026-12-19');
    assert.equal(weekMonday.fromDate, '2026-12-21');
    assert.notEqual(weekSaturday.fromDate, weekMonday.fromDate);
    console.log('9. last_7_days = 7 days; current_week honors week_start_day, passed');
  }

  // 10. Business-day cohort: opened day 1, settled day 2.
  {
    const pg: PGlite = await freshPGlite();
    const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
    try {
      await pg.exec(`
        CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text);
        CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint);
        CREATE TABLE van_sales_trips (
          id bigint PRIMARY KEY, tenant_id text, rep_id bigint, van_location_id bigint,
          source_warehouse_id bigint, vehicle_id bigint, status text, settlement_status text,
          business_day date, opened_at timestamptz, closed_at timestamptz
        );
        CREATE TABLE van_rep_financial_settlements (
          id bigint PRIMARY KEY, tenant_id text, rep_id bigint, trip_id bigint,
          entry_type text, amount numeric, status text
        );
        INSERT INTO delivery_representatives VALUES (1, 't-van-reports', 'مندوب أ');
        INSERT INTO stock_locations VALUES (1, 't-van-reports', 1);
        INSERT INTO van_sales_trips VALUES (
          1, 't-van-reports', 1, 1, 1, NULL, 'open', 'submitted_by_rep',
          '2026-12-20', '2026-12-20T08:00:00Z', NULL
        );
      `);
      const ctxFor = (day: string): VanReportContext => ({
        tenantId: 't-van-reports',
        timezone: 'Africa/Cairo',
        weekStartDay: 'saturday',
        range: resolveVanReportRange({
          preset: 'custom',
          fromDate: day,
          toDate: day,
          timezone: 'Africa/Cairo',
          weekStartDay: 'saturday',
        }),
        filters: { repId: null, warehouseId: null, vehicleId: null, branchId: null },
        digits: 2,
      });

      // Before settlement the trip is still pending/unsettled and the
      // shortage appears on neither day.
      const before = await pg.query<{ status: string; settlement_status: string }>(
        'SELECT status, settlement_status FROM van_sales_trips WHERE id = 1',
      );
      assert.equal(before.rows[0].status, 'open');
      assert.equal(before.rows[0].settlement_status, 'submitted_by_rep');
      assert.deepEqual(await fetchSettledShortageOverage(db, ctxFor('2026-12-20')), []);
      assert.deepEqual(await fetchSettledShortageOverage(db, ctxFor('2026-12-21')), []);

      // Settled on day 2: closed_at moves to day 2, business_day
      // stays day 1, and the cash shortage row stays 'pending'.
      await pg.exec(`
        UPDATE van_sales_trips
           SET status = 'settled', settlement_status = 'settled',
               closed_at = '2026-12-21T09:00:00Z'
         WHERE id = 1;
        INSERT INTO van_rep_financial_settlements
          VALUES (1, 't-van-reports', 1, 1, 'cash_shortage', 350, 'pending');
      `);
      const day1 = await fetchSettledShortageOverage(db, ctxFor('2026-12-20'));
      assert.equal(day1.length, 1, 'shortage must appear on the trip business day after settlement');
      assert.equal(day1[0].tripId, 1);
      assert.equal(day1[0].entryType, 'cash_shortage');
      assert.equal(day1[0].amount, 350);
      assert.equal(day1[0].status, 'pending', 'pending shortage row is counted, never hidden');
      assert.deepEqual(
        await fetchSettledShortageOverage(db, ctxFor('2026-12-21')),
        [],
        'settlement/closed day must not carry the shortage',
      );

      // The card label names the settled-trips business-day scope.
      const cards = fs.readFileSync(
        path.join(__dirname, '../../../frontend/src/features/delivery-reps/components/van-reports/reports-cards.tsx'),
        'utf8',
      );
      assert.ok(cards.includes('لرحلات الفترة المسوّاة — بيوم الشغل'), 'card label must name business day');
      assert.ok(!cards.includes('بتاريخ التسوية'), 'old settlement-date label must be gone');
      const en = fs.readFileSync(path.join(__dirname, '../../../frontend/src/locales/en.json'), 'utf8');
      assert.ok(en.includes('settled_trips_by_business_day'), 'en locale key must follow the rename');
      assert.ok(!en.includes('by_settlement_date'), 'old en locale key must be gone');
      console.log('10. shortage on business day 1 after day-2 settlement, pending before, passed');
    } finally {
      await db.destroy();
    }
  }


  // 11. Settled status, not variance rows, drives hasSettledTrip
  // (2026-12-23): an exactly-settled trip (760 counted = 760
  // expected, no shortage/overage row) is a settled trip; an open
  // trip is not; a shortage trip stays settled with its shortage;
  // one rep with an open + a settled trip carries both flags.
  {
    const exact = aggregateVanReports(
      baseInput({ trips: [{ repId: 1, status: 'settled', cashCollected: 760, expenses: 0 }] }),
    );
    const exactRep = exact.reps.find((rep) => rep.repId === 1);
    assert.equal(exactRep?.hasSettledTrip, true, 'zero-variance settled trip must read settled');
    assert.equal(exactRep?.hasOpenTrip, false);
    assert.equal(exactRep?.expectedCashToHandOver, 760);
    assert.equal(exactRep?.shortage, 0);
    assert.equal(exactRep?.overage, 0);
    assert.equal(exact.totals.hasSettledTrip, true);

    const open = aggregateVanReports(
      baseInput({
        trips: [{ repId: 1, status: 'open', cashCollected: 760, expenses: 0 }],
        openTripRepIds: new Set([1]),
      }),
    );
    const openRep = open.reps.find((rep) => rep.repId === 1);
    assert.equal(openRep?.hasSettledTrip, false, 'open trip is not settled');
    assert.equal(openRep?.hasOpenTrip, true);

    const shortage = aggregateVanReports(
      baseInput({
        trips: [{ repId: 1, status: 'settled', cashCollected: 760, expenses: 0 }],
        settlements: [{ repId: 1, entryType: 'cash_shortage', amount: 40 }],
      }),
    );
    const shortageRep = shortage.reps.find((rep) => rep.repId === 1);
    assert.equal(shortageRep?.hasSettledTrip, true);
    assert.equal(shortageRep?.shortage, 40);

    const mixed = aggregateVanReports(
      baseInput({
        trips: [
          { repId: 1, status: 'settled', cashCollected: 760, expenses: 0 },
          { repId: 1, status: 'open', cashCollected: 100, expenses: 0 },
        ],
        openTripRepIds: new Set([1]),
      }),
    );
    const mixedRep = mixed.reps.find((rep) => rep.repId === 1);
    assert.equal(mixedRep?.hasSettledTrip, true, 'settled trip in period keeps the settled flag');
    assert.equal(mixedRep?.hasOpenTrip, true, 'open trip in period keeps the open badge');
    console.log('11. settled status drives hasSettledTrip (exact 760, open, shortage, mixed), passed');
  }

  console.log('van-reports-v1: all 11 acceptance cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
