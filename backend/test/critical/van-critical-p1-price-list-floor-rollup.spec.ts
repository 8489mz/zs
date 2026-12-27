/*
 * Van critical P1 items 2 + 6.
 *
 * Item 2: a legacy price list (no recorded creator) at 90% off or
 * below cost lowered every seller's POS floor and applied with no
 * PIN, and the van sale path had no selling-floor check at all.
 * Now every applied list line is judged at sale time against the
 * discount cap and the floor (evaluateAppliedPriceListLine),
 * whoever created the list: above the cap or below the floor it
 * does not lower the floor and needs a manager/supervisor PIN in
 * POS and van alike; the van path also runs the POS floor check
 * (findBelowFloorSaleItems) on the discount-allocated net lines.
 *
 * Item 6: the daily commercial rollup counted draft/pending sales
 * (status != 'cancelled') and counted output VAT as profit. Now
 * only status = 'posted' documents enter, and sales_total /
 * returns_total are net of tax (total - tax_amount in both
 * prices_include_tax modes; returns net of allocated_tax), while
 * cash/credit totals stay gross collections.
 *
 * HARNESS: the real cap engine + the real POS floor helper + the
 * real DailyCommercialRollupService on PGlite. The POS/van wiring
 * pins read the production sources so removing a call site fails
 * here even though the pure verdict still passes.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { ensureReportSummaryTables } from '../helpers/report-summary-tables';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  evaluateAppliedPriceListLine,
  priceListIsOwn,
} from '../../src/modules/sales/engines/price-list-discount-cap.engine';
import { findBelowFloorSaleItems } from '../../src/modules/sales/helpers/sales-write.helper';
import { DailyCommercialRollupService } from '../../src/modules/reports/services/daily-commercial-rollup.service';

const TENANT = 't-van-p1-rollup';

function judge(over: Record<string, unknown>) {
  return evaluateAppliedPriceListLine({
    basePrice: 100,
    effectivePrice: 95,
    costPrice: 60,
    minSellingPrice: 70,
    capPercent: 10,
    fixedCapAmount: null,
    ...over,
  } as never);
}

function item2(): void {
  // Legacy list: no creator, so not "own" — and no longer exempt.
  assert.equal(priceListIsOwn({ createdBy: null, updatedBy: null }, 3), false);
  const legacy90 = judge({ effectivePrice: 10 });
  assert.equal(legacy90.discountPercent, 90);
  assert.equal(legacy90.belowFloor, true, '90% list prices below max(cost, min_selling)');
  assert.equal(legacy90.exceedsCap, true);
  assert.equal(legacy90.needsManagerPin, true, 'legacy deep list needs a PIN whoever sells');

  // Above the cap but above the floor still needs a PIN (the old POS
  // floor-only check let this through for every creator).
  const aboveCap = judge({ effectivePrice: 80 });
  assert.equal(aboveCap.belowFloor, false);
  assert.equal(aboveCap.exceedsCap, true);
  assert.equal(aboveCap.needsManagerPin, true);

  // Below the floor inside the cap still needs a PIN.
  const belowFloorInCap = judge({ basePrice: 75, effectivePrice: 69 });
  assert.equal(belowFloorInCap.exceedsCap, false);
  assert.equal(belowFloorInCap.belowFloor, true);
  assert.equal(belowFloorInCap.needsManagerPin, true);

  // Inside cap and above floor: applies with no PIN.
  assert.equal(judge({ effectivePrice: 95 }).needsManagerPin, false);
  // Exactly on the cap / exactly on the floor: no PIN.
  assert.equal(judge({ effectivePrice: 90 }).needsManagerPin, false);
  assert.equal(judge({ basePrice: 75, effectivePrice: 70 }).needsManagerPin, false);
  // Fixed-amount cap mode compares amounts, not percents.
  assert.equal(judge({ effectivePrice: 80, fixedCapAmount: 25 }).needsManagerPin, false);
  assert.equal(judge({ effectivePrice: 80, fixedCapAmount: 5 }).needsManagerPin, true);

  // The van floor shape: a PIN-needing list line keeps the tier
  // base as its approved-terms price, so the net line is below the
  // floor; the old behaviour (list price as approved terms) hid it.
  const line = {
    productId: 7,
    costPrice: 60,
    unitMultiplier: 1,
    qty: 2,
    minSellingPrice: 70,
    netLineTotal: 100, // 50/unit from the legacy list
  };
  assert.deepEqual(findBelowFloorSaleItems([{ ...line, effectiveAllowedUnitPrice: 100 }]), [7]);
  assert.deepEqual(findBelowFloorSaleItems([{ ...line, effectiveAllowedUnitPrice: 50 }]), []);

  // Wiring pins: both sale paths judge the list and gate on PIN.
  const read = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');
  const prepare = read('../../src/modules/sales/services/create-sale/prepare-sale-items.ts');
  const gates = read('../../src/modules/sales/services/create-sale/compute-totals-and-gates.ts');
  const van = read('../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts');
  // The smart-discount gate (cap + cost floor, PIN-or-reduce) was
  // extracted to its own helper for the file-size cap; the selling-
  // floor refusal lives there and the sale path must still call it.
  const vanGate = read('../../src/modules/delivery-reps/services/van-field-sales/van-smart-discount-gate.helper.ts');
  // The POS judgement lives in the line-price function sale, edit and hold share.
  const linePrice = read('../../src/modules/sales/services/sale-line-allowed-price.ts');
  assert.ok(
    prepare.includes('judgeSaleLineList') && linePrice.includes('evaluateAppliedPriceListLine'),
    'POS judges applied list lines',
  );
  assert.ok(prepare.includes('priceListNeedsManagerPin'), 'POS carries the PIN flag');
  assert.ok(gates.includes('priceListNeedsManagerPin'), 'POS gates the sale on manager PIN');
  assert.ok(van.includes('evaluateAppliedPriceListLine'), 'van judges applied list lines');
  assert.ok(van.includes('PRICE_LIST_DISCOUNT_ABOVE_CAP'), 'van refuses a deep list without supervisor PIN');
  assert.ok(van.includes('findBelowFloorSaleItems'), 'van runs the POS floor check');
  assert.ok(van.includes('assertAboveSellingFloor'), 'van sale path calls the selling-floor gate');
  assert.ok(vanGate.includes('VAN_SALE_BELOW_FLOOR'), 'van refuses below-floor net lines without supervisor PIN');
}

async function item6(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      INSERT INTO settings VALUES ('${TENANT}','currency','EGP'), ('${TENANT}','timezone','Africa/Cairo');
      INSERT INTO currency_exchange_rates VALUES ('${TENANT}','EGP',true,1);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, status text, created_at timestamptz, branch_id bigint,
        total numeric, payment_type text, payment_channel text, tax_amount numeric, prices_include_tax boolean);
      CREATE TABLE sale_items (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, qty numeric, cost_price numeric);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, amount numeric, expense_date timestamptz, cancelled_at timestamptz);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, return_type text, invoice_id bigint, total numeric, created_at timestamptz, branch_id bigint);
      CREATE TABLE return_items (id bigint PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
      CREATE TABLE daily_commercial_rollups (tenant_id text, rollup_date date, branch_id bigint, branch_key bigint,
        sales_count bigint, sales_total numeric, cash_sales_total numeric, credit_sales_total numeric, cogs_total numeric,
        gross_profit numeric, returns_count bigint, returns_total numeric, expenses_total numeric, net_profit numeric, updated_at timestamptz,
        UNIQUE (tenant_id, rollup_date, branch_key));

      -- Posted, tax EXCLUSIVE: 1000 + 140 VAT = 1140 collected.
      INSERT INTO sales VALUES (1,'${TENANT}','posted','2026-11-09 10:00:00+02',NULL,1140,'cash','cash',140,false);
      INSERT INTO sale_items VALUES (1,'${TENANT}',1,10,50);
      -- Posted, tax INCLUSIVE: 570 shelf total, 70 of it VAT.
      INSERT INTO sales VALUES (2,'${TENANT}','posted','2026-11-09 11:00:00+02',NULL,570,'credit','credit',70,true);
      INSERT INTO sale_items VALUES (2,'${TENANT}',2,5,40);
      -- Draft / pending / cancelled: never revenue, never COGS.
      INSERT INTO sales VALUES (3,'${TENANT}','draft','2026-11-09 12:00:00+02',NULL,9999,'cash','cash',0,false);
      INSERT INTO sale_items VALUES (3,'${TENANT}',3,99,99);
      INSERT INTO sales VALUES (4,'${TENANT}','pending','2026-11-09 12:00:00+02',NULL,8888,'cash','cash',0,false);
      INSERT INTO sale_items VALUES (4,'${TENANT}',4,88,88);
      INSERT INTO sales VALUES (5,'${TENANT}','cancelled','2026-11-09 12:00:00+02',NULL,7777,'cash','cash',0,false);
      INSERT INTO sale_items VALUES (5,'${TENANT}',5,77,77);
      -- Return: 228 gross, 28 of it VAT, 2 units at cost 50.
      INSERT INTO return_documents VALUES (601,'${TENANT}','a1','sale',1,228,'2026-11-09 13:00:00+02',NULL);
      INSERT INTO return_items VALUES (601,'${TENANT}',601,1,2,50,28);
      INSERT INTO expenses VALUES (1,'${TENANT}',NULL,50,'2026-11-09 14:00:00+02',NULL);
      INSERT INTO expenses VALUES (2,'${TENANT}',NULL,400,'2026-11-09 14:00:00+02','2026-11-09 15:00:00+02');
    `);
    await ensureReportSummaryTables(pg);

    const rollup = new DailyCommercialRollupService(db);
    const day = await rollup.computeAndStoreDailyRollup(TENANT, '2026-11-09');
    assert.equal(day.salesCount, 2, 'only posted sales count (draft/pending/cancelled excluded)');
    assert.equal(day.salesTotal, 1500, 'revenue net of VAT: (1140-140) + (570-70)');
    assert.equal(day.cashSalesTotal, 1140, 'cash collections stay gross, VAT included');
    assert.equal(day.creditSalesTotal, 570, 'credit owed stays gross, VAT included');
    assert.equal(day.returnsTotal, 200, 'returns net of VAT: 228 - 28');
    assert.equal(day.cogsTotal, 600, 'posted COGS 700 - returned COGS 100');
    assert.equal(day.grossProfit, 700, '1500 - 200 - 600, no VAT in profit');
    assert.equal(day.expensesTotal, 50);
    assert.equal(day.netProfit, 650);

    const stored = (await (db as any)
      .selectFrom('daily_commercial_rollups')
      .selectAll()
      .where('tenant_id', '=', TENANT)
      .executeTakeFirstOrThrow()) as any;
    assert.equal(
      Number(stored.sales_total) - Number(stored.returns_total) - Number(stored.cogs_total),
      Number(stored.gross_profit),
      'stored row reconciles from its own columns',
    );
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  item2();
  await item6();
  console.log('van-critical-p1-price-list-floor-rollup.spec: ok');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
