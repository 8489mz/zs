/**
 * INV-NEGATIVE-STOCK-ALLOWANCE: the stock ledger refuses to take a balance
 * below zero unless a caller passes allowNegative. Every place that passes
 * it (or allowNegativeStock, which sales resolve into it) is listed here
 * with the value written and what stands behind it. The list is exact: a
 * new site, a changed value or a new literal true fails.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

type Entry = { values: string[]; reason: string };

const SITES: Record<string, Entry> = {
  'modules/catalog/services/catalog-product-archive.service.ts': {
    values: ['true', 'true', 'true'],
    reason: 'archive zeroes each balance by its own quantity (a negative one is added back); write-off approval',
  },
  'modules/catalog/services/catalog-product-fashion.service.ts': {
    values: ['false', 'true', 'true', 'false'],
    reason: 'true: a variant target that only adds, and zeroing a removed variant by its own quantity',
  },
  'modules/import-sales/services/import-container-preorders.service.ts': {
    values: ['false'],
    reason: 'reservation delivery respects the floor',
  },
  'modules/import-sales/services/import-receipt-posting.service.ts': {
    values: ['true', 'false'],
    reason: 'true: a receipt only adds; false: receipt reversal',
  },
  'modules/maintenance/maintenance/delete-ticket.slice.ts': {
    values: ['true'],
    reason: 'returns spare parts of a deleted ticket: only adds',
  },
  'modules/maintenance/maintenance/ticket-parts.slice.ts': {
    values: ['true'],
    reason: 'returns a spare part removed from a ticket: only adds',
  },
  'modules/purchases/services/goods-receipt-post.service.ts': {
    values: ['true'],
    reason: 'goods receipt only adds',
  },
  'modules/returns/returns-sale-return.service.ts': {
    values: ['true', 'true'],
    reason: 'sale return only adds',
  },
  'modules/sales/services/create-sale/insert-sale-and-stock.ts': {
    values: ['effectiveAllowNegativeStock', 'effectiveAllowNegativeStock'],
    reason: 'setting allowNegativeStockSales, or the server-built checkout terms of a storefront order',
  },
  'modules/sales/services/restaurant-food-waste.service.ts': {
    values: ['false', 'false'],
    reason: 'food waste respects the floor',
  },
  'modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts': {
    values: ['true'],
    reason: 'cancelling a sale only adds',
  },
  'modules/sales/services/sales-edit-and-cancel/update-sale.service.ts': {
    values: ['allowNegativeStockSales', 'allowNegativeStockSales'],
    reason: 'setting allowNegativeStockSales',
  },
  'modules/sales/services/sales-restaurant-and-serials.service.ts': {
    values: ['false'],
    reason: 'restaurant consumption respects the floor',
  },
  'modules/sales/services/sales-write.service.ts': {
    values: ['existing?.allowNegativeStock === true'],
    reason: 'carries the server-built checkout terms through; not read from a request body',
  },
  'modules/storefront/services/marketplace-sync-simulation.service.ts': {
    values: ['allowNegative'],
    reason: 'simulated marketplace order follows the tenant negative-stock setting, read as sales read it',
  },
  'modules/storefront/services/storefront-order-convert.service.ts': {
    values: ['storefrontAllowOutOfStock'],
    reason: 'storefront out-of-stock ordering setting of the tenant',
  },
  'modules/tradein/tradein.service.ts': {
    values: ['false'],
    reason: 'trade-in respects the floor',
  },
};

const NAMES = /^allowNegative(Stock)?$/;

export function allowanceValues(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const values: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && NAMES.test(node.name.getText().replace(/['"]/g, ''))) {
      values.push(node.initializer.getText());
    } else if (ts.isShorthandPropertyAssignment(node) && NAMES.test(node.name.text)) {
      values.push(node.name.text);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      NAMES.test(node.left.name.text)
    ) {
      values.push(node.right.getText());
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return values;
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : [];
  });
}

// The scanner sees each way the flag can be written.
assert.deepEqual(
  allowanceValues('a.ts', 'f({ allowNegative: true }); f({ allowNegative }); p.allowNegativeStock = true;'),
  ['true', 'allowNegative', 'true'],
);

const root = path.join(__dirname, '../../src');
const found: Record<string, string[]> = {};
for (const full of sourceFiles(root)) {
  const file = path.relative(root, full).replace(/\\/g, '/');
  const source = fs.readFileSync(full, 'utf8');
  if (!source.includes('allowNegative')) continue;
  const values = allowanceValues(file, source);
  if (values.length) found[file] = values;
}

const expected = Object.fromEntries(Object.entries(SITES).map(([file, entry]) => [file, entry.values]));
const sorted = (map: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
assert.deepEqual(sorted(found), sorted(expected), 'the list of allowNegative sites changed');

const total = Object.values(found).reduce((sum, values) => sum + values.length, 0);
console.log(`negative-stock-allowance: ${total} listed sites — PASS`);
