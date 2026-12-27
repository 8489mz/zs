/**
 * INV-VALUATION-COST-WRITERS: every place that writes a column which
 * values stock is listed here with what kind of write it is. A new
 * writer, or a second write in a listed file, fails until it is
 * classified. Keys are file + table, so moving lines changes nothing.
 *
 * Kinds:
 *   receipt blend      - products WAC changes because value arrived
 *   return revaluation - products WAC re-blends after stock leaves at original cost
 *   opening value      - first cost of a new product, serial or surplus layer
 *   manual edit        - a person changes the cost on the product screen
 *   import             - spreadsheet import
 *   receipt layer      - batch/serial/lot layer created at the received cost
 *   layer copy         - an existing layer cost carried to a moved or split row
 *   layer revaluation  - late import cost added to an existing lot layer
 */
import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import { scanCostWriteSource, scanCostWriteTree } from '../helpers/cost-write-scanner';

type Kind =
  | 'receipt blend'
  | 'return revaluation'
  | 'opening value'
  | 'manual edit'
  | 'import'
  | 'receipt layer'
  | 'layer copy'
  | 'layer revaluation';

const M = 'backend/src/modules';
const WRITERS: Record<string, Kind[]> = {
  // products.cost_price through the valuation writers:
  // valueStockReceipt, revalueStockReturn, revalueStockCost (landed/late cost).
  'backend/src/common/utils/inventory-valuation.util.ts [products]': [
    'receipt blend',
    'return revaluation',
    'receipt blend',
  ],

  // products.cost_price written directly.
  [`${M}/catalog/services/catalog-product-fashion.service.ts [products]`]: ['manual edit', 'opening value'],
  [`${M}/catalog/services/catalog-product-write.service.ts [products]`]: ['opening value', 'manual edit'],
  [`${M}/import-sales/services/import-shipments.service.ts [products]`]: ['opening value'],
  [`${M}/settings/services/demo-data/settings-demo-data-seed.ts [products]`]: ['opening value'],
  [`${M}/settings/services/settings-import/settings-import-products.ts [products]`]: ['import', 'import'],
  [`${M}/settings/services/settings-import/settings-import-products.ts [assigned]`]: ['import'],
  [`${M}/settings/services/settings-import/settings-import-products-update.ts [assigned]`]: ['import'],
  [`${M}/tradein/tradein.service.ts [products]`]: ['opening value'],

  // Serial, batch and import-lot cost layers.
  [`${M}/catalog/services/product-serials.service.ts [product_serials]`]: ['opening value'],
  [`${M}/delivery-reps/services/van-inventory-batches.helper.ts [inventory_batches]`]: ['layer copy'],
  [`${M}/delivery-reps/services/van-inventory-batches.helper.ts [pharmacy_batches]`]: ['layer copy'],
  [`${M}/delivery-reps/van-sales/stock-batch-helpers.ts [pharmacy_batches]`]: ['layer copy'],
  [`${M}/import-sales/helpers/import-lot-allocation.helper.ts [import_inventory_lots]`]: ['layer copy'],
  [`${M}/import-sales/services/import-cost-revaluation.service.ts [import_inventory_lots]`]: ['layer revaluation'],
  [`${M}/import-sales/services/import-receipt-posting.service.ts [import_inventory_lots]`]: ['receipt layer'],
  [`${M}/inventory/helpers/direct-tracked-stock-move.helper.ts [inventory_batches]`]: ['layer copy'],
  [`${M}/inventory/helpers/direct-tracked-stock-move.helper.ts [pharmacy_batches]`]: ['layer copy'],
  [`${M}/inventory/helpers/stock-count-trace.helper.ts [inventory_batches]`]: ['opening value'],
  [`${M}/inventory/helpers/stock-count-trace.helper.ts [pharmacy_batches]`]: ['opening value'],
  [`${M}/inventory/helpers/stock-count-trace.helper.ts [product_serials]`]: ['opening value'],
  [`${M}/inventory/helpers/stock-transfer-trace.helper.ts [batch]`]: ['layer copy'],
  [`${M}/inventory/helpers/stock-transfer-trace.helper.ts [inventory_batches]`]: ['layer copy'],
  [`${M}/inventory/helpers/stock-transfer-trace.helper.ts [pharmacy_batches]`]: ['layer copy'],
  [`${M}/inventory/helpers/tracked-stock-increase.helper.ts [inventory_batches]`]: ['opening value', 'opening value'],
  [`${M}/inventory/helpers/tracked-stock-increase.helper.ts [pharmacy_batches]`]: ['opening value', 'opening value'],
  [`${M}/inventory/helpers/tracked-stock-increase.helper.ts [product_serials]`]: ['opening value'],
  [`${M}/inventory/services/quality-assurance.service.ts [batch]`]: ['layer copy'],
  [`${M}/manufacturing/services/manufacturing-tracked.helper.ts [batch]`]: ['receipt layer'],
  [`${M}/manufacturing/services/manufacturing-tracked.helper.ts [product_serials]`]: ['receipt layer'],
  [`${M}/pharmacy/pharmacy/batches.slice.ts [pharmacy_batches]`]: ['opening value'],
  [`${M}/purchases/helpers/inventory-batch-receipt.helper.ts [inventory_batches]`]: ['receipt layer', 'receipt layer'],
  [`${M}/purchases/helpers/receive-goods-serials.helper.ts [product_serials]`]: ['receipt layer'],
  [`${M}/purchases/services/goods-receipt-post.service.ts [pharmacy_batches]`]: ['receipt layer', 'receipt layer'],
  [`${M}/purchases/services/purchases-write-create.service.ts [pharmacy_batches]`]: ['receipt layer', 'receipt layer'],
  [`${M}/purchases/services/purchases-write-receive-goods.service.ts [product_serials]`]: ['receipt layer'],
  [`${M}/tradein/tradein.service.ts [product_serials]`]: ['receipt layer'],
};

function main(): void {
  // The scanner sees each way a new write could be spelled.
  const caught = [
    "trx.updateTable('products').set({ cost_price: 1 }).execute();",
    "trx.insertInto('products').values({ ...(x !== undefined ? { cost_price: x } : {}) });",
    "const patch = { cost_price: 2 }; trx.updateTable('products').set(patch);",
    "const rows = list.map((r) => ({ unit_cost: r.c })); insertBatchRow(trx, 'inventory_batches', rows);",
    'updateBatchRow(trx, table, tenant, id, { unit_cost: 3 });',
    'patch.cost_price = 4;',
    'sql`UPDATE products SET cost_price = 0`;',
  ];
  for (const source of caught) assert.equal(scanCostWriteSource('x.ts', source).length, 1, source);
  const ignored = [
    "trx.updateTable('sale_items').set({ cost_price: 1 });",
    "trx.updateTable('products').set({ retail_price: 1 });",
    'const line = { cost_price: product.cost_price };',
  ];
  for (const source of ignored) assert.equal(scanCostWriteSource('x.ts', source).length, 0, source);

  const repo = path.resolve(__dirname, '../../..');
  const found = new Map<string, number[]>();
  for (const site of scanCostWriteTree(path.join(repo, 'backend/src'), repo)) {
    const key = `${site.file} [${site.table}]`;
    found.set(key, [...(found.get(key) || []), site.line]);
  }
  for (const [key, lines] of found) {
    assert.equal(
      lines.length,
      WRITERS[key]?.length ?? 0,
      `cost writers changed for ${key} (lines ${lines.join(', ')}): classify each write in this spec`,
    );
  }
  for (const key of Object.keys(WRITERS)) assert.ok(found.has(key), `listed cost writer no longer found: ${key}`);

  const total = [...found.values()].reduce((sum, lines) => sum + lines.length, 0);
  console.log(`cost-writers-inventory: ${total} classified writes — PASS`);
}

main();
