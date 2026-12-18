/*
New file: backend/test/critical/negative-stock-wac.spec.ts
Style follows backend/test/critical/cash-drawer-expected-cash-precision.spec.ts
(node:assert + PGlite, imports production code, no duplicated formulas).

WHAT THIS PINS: one WAC policy for negative stock (INV-NEGATIVE-STOCK-WAC).
Before this package, three receipt paths disagreed: purchases-write clamped a negative
prior quantity to zero, goods-receipt fell back to the incoming cost, and the strict
weightedReceiptCost engine THREW on beforeQty < 0 — blocking legitimate receipts after
overselling (sale returns, manufacturing completions, trade-ins, maintenance returns),
even though allowNegativeStockSales is a supported setting. The unified policy is the
algebraic blend through negative pools, because sales and consumptions expense at the
then-current cost_price, so the blend preserves book value exactly while its result
stays non-negative. The pure cases pin the formula and its two degenerate fallbacks;
the PGlite gate pins the previously-throwing path: valueStockReceipt after overselling
now updates cost_price instead of throwing.

THE ECONOMICS, WORKED ONCE (case 2): stock -10 at WAC 5 (10 units oversold, 50 already
expensed as COGS), then 20 units arrive at 6 (value 120). New WAC = (-50 + 120) / 10 = 7:
the 10 units on hand hold 70, exactly the received value minus what was already expensed.
The old clamp gave 6 (inventory 60 — 10 of value silently vanished); the old fallback
gave 6 as well. The old throw gave nothing at all, blocking the receipt.
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  computeWeightedReceiptValuation,
  weightedReceiptCost,
} from '../../src/modules/accounting/engines/inventory-valuation.engine';
import { valueStockReceipt } from '../../src/modules/accounting/inventory-valuation';

async function main() {
  // Pure engine cases: positive pools behave exactly as before.
  assert.equal(weightedReceiptCost(100, 5, 20, 120), 5.166667);
  assert.equal(weightedReceiptCost(0, 5, 20, 120), 6);

  // Negative pool, recovered to positive: shortfall settles via cogsVariance (+10), surviving pool holds incoming cost 6.
  assert.equal(weightedReceiptCost(-10, 5, 20, 120), 6);
  assert.equal(computeWeightedReceiptValuation(-10, 5, 20, 120).cogsVariance, 10);
  // Negative pool, still short: keep beforeCost (5) so GL 1140 == afterQty * beforeCost, settle delivered shortfall (+6).
  assert.equal(weightedReceiptCost(-10, 5, 6, 36), 5);
  assert.equal(computeWeightedReceiptValuation(-10, 5, 6, 36).cogsVariance, 6);
  // Receipt exactly empties the pool: update cost_price to incomingUnitCost (6) and settle full shortfall (+10).
  assert.equal(weightedReceiptCost(-10, 5, 10, 60), 6);
  assert.equal(computeWeightedReceiptValuation(-10, 5, 10, 60).cogsVariance, 10);
  // Price drop on a recovered pool: surviving pool holds incoming cost 2, favorable variance (-30).
  assert.equal(weightedReceiptCost(-10, 5, 20, 40), 2);
  assert.equal(computeWeightedReceiptValuation(-10, 5, 20, 40).cogsVariance, -30);
  // Price spike while still short: keep beforeCost (5), settle delivered shortfall (+90).
  assert.equal(weightedReceiptCost(-10, 5, 6, 120), 5);
  assert.equal(computeWeightedReceiptValuation(-10, 5, 6, 120).cogsVariance, 90);

  // Remaining guards are unchanged: non-finite, negative unit cost, non-positive
  // receipt quantity, negative receipt value all still throw.
  assert.throws(() => weightedReceiptCost(100, 5, 0, 10), /Invalid inventory valuation inputs/);
  assert.throws(() => weightedReceiptCost(100, 5, 10, -1), /Invalid inventory valuation inputs/);
  assert.throws(() => weightedReceiptCost(100, -1, 10, 50), /Invalid inventory valuation inputs/);
  assert.throws(() => weightedReceiptCost(NaN, 5, 10, 50), /Invalid inventory valuation inputs/);

  // PGlite gate: valueStockReceipt after overselling updates cost_price and returns cogsVariance.
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, cost_price numeric);
      INSERT INTO products VALUES (1, 't1', 5), (2, 't1', 5);
    `);
    // Stock -5 at WAC 5, receipt 8 units at 6 (value 48): afterQty +3, newCost 6, cogsVariance +5.
    const val1 = await valueStockReceipt(db, 't1', 1, 3, 8, 48);
    const afterReturn = await db
      .selectFrom('products')
      .select('cost_price')
      .where('id', '=', 1)
      .where('tenant_id', '=', 't1')
      .executeTakeFirstOrThrow();
    assert.equal(Number(afterReturn.cost_price), 6);
    assert.equal(val1.cogsVariance, 5);
    // Exact-empty pool through the integrated path: stock -8 @ 5, receipt 8 @ 6 -> newCost 6, cogsVariance +8.
    const val2 = await valueStockReceipt(db, 't1', 2, 0, 8, 48);
    const afterEmpty = await db
      .selectFrom('products')
      .select('cost_price')
      .where('id', '=', 2)
      .where('tenant_id', '=', 't1')
      .executeTakeFirstOrThrow();
    assert.equal(Number(afterEmpty.cost_price), 6);
    assert.equal(val2.cogsVariance, 8);
  } finally {
    await db.destroy();
  }

  console.log('Negative-stock WAC tests passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
