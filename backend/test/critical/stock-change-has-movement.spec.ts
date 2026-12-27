/**
 * INV-STOCK-CHANGE-HAS-MOVEMENT: a quantity change through the stock
 * ledger writes a stock_movements row on the same transaction handle,
 * in the same method. The exceptions below change no physical stock
 * (or are demo data); each is listed with its reason.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

/** Ledger functions that move quantities. */
const MUTATOR =
  /^(applyStockDelta|setScopedStockQty|relocateStockBetweenLocations|beginLocationTransfer|receiveLocationTransfer|restoreLocationTransfer|resetTenantStockToZero|clearZeroSumLocationDrift)$/;
/** Calls that write the row; recordBinMovement delegates to recordStockMovementRow. */
const ROW_WRITER =
  /^(recordStockMovement|recordStockMovementSet|recordStockRelocation|recordStockMovementRow|recordBinMovement|insertMovementRow)$/;
/** The ledger composes its own functions; rows are its callers' job. */
const LEDGER = 'common/utils/location-stock-ledger.ts';
const STOCK_TABLE = /^(insertInto|updateTable|deleteFrom)$/;

const EXCEPTIONS: Record<string, string> = {
  'modules/inventory/services/inventory-scope.service.ts applyStockDelta':
    'delta 0: makes a product visible at a location; no quantity changes',
  'modules/catalog/services/catalog-product-archive.service.ts clearZeroSumLocationDrift':
    'clears location rows that sum to zero; the product total does not change',
  'modules/settings/services/demo-data/settings-demo-data-wipe.ts resetTenantStockToZero':
    'demo-data wipe deletes the movement history too',
  'modules/settings/services/demo-data/settings-demo-data-seed.ts insertInto(product_location_stock)':
    'demo-data seed for a fresh demo tenant',
  'modules/settings/services/demo-data/settings-demo-data-clear.ts deleteFrom(product_location_stock)':
    'demo-data removal deletes the demo products and their balances',
  'modules/settings/services/demo-data/settings-demo-data-wipe.ts deleteFrom(product_location_stock)':
    'demo-data wipe deletes the movement history too',
  'modules/settings/services/settings-demo-data-wipe-tables.ts deleteFrom(product_location_stock)':
    'tenant wipe deletes the movement history too',
};

type Change = { key: string; line: number; recorded: boolean };

function calleeName(call: ts.CallExpression): string {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
}

/** The method (or top-level function) a node belongs to; inline callbacks are part of it. */
function owningMethod(node: ts.Node): ts.Node {
  let current = node;
  while (current.parent && !ts.isMethodDeclaration(current) && !ts.isFunctionDeclaration(current)) {
    current = current.parent;
  }
  return current;
}

const handleOf = (call: ts.CallExpression): string => (call.arguments[0]?.getText() ?? '').replace(/ as \w+$/, '');

function scan(file: string, source: string): Change[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);

  const changes: Change[] = [];
  for (const call of calls) {
    const name = calleeName(call);
    const line = tree.getLineAndCharacterOfPosition(call.getStart()).line + 1;
    if (MUTATOR.test(name)) {
      const method = owningMethod(call);
      const recorded = calls.some(
        (other) =>
          ROW_WRITER.test(calleeName(other)) &&
          owningMethod(other) === method &&
          handleOf(other) === handleOf(call) &&
          other.pos > call.pos,
      );
      changes.push({ key: `${file} ${name}`, line, recorded });
    }
    const [table] = call.arguments;
    if (STOCK_TABLE.test(name) && table && ts.isStringLiteralLike(table) && table.text === 'product_location_stock') {
      changes.push({ key: `${file} ${name}(product_location_stock)`, line, recorded: false });
    }
  }
  return changes;
}

function walk(dir: string, root: string, out: Change[]): Change[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!/^(migrations|legacy-migration)$/.test(entry.name)) walk(full, root, out);
    } else if (entry.name.endsWith('.ts') && !/\.(spec|test|d)\.ts$/.test(entry.name)) {
      const file = path.relative(root, full).replace(/\\/g, '/');
      if (file !== LEDGER) out.push(...scan(file, fs.readFileSync(full, 'utf8')));
    }
  }
  return out;
}

function main(): void {
  const check = (body: string) => scan('x.ts', `class A { async run() { ${body} } }`).map((c) => c.recorded);
  assert.deepEqual(check('await applyStockDelta(trx, p); await recordStockMovementRow(trx, r);'), [true]);
  assert.deepEqual(check('await applyStockDelta(trx, p);'), [false]);
  assert.deepEqual(check('await applyStockDelta(trx, p); await recordStockMovementRow(other, r);'), [false]);
  assert.deepEqual(check("await trx.updateTable('product_location_stock').set(x).execute();"), [false]);

  const root = path.resolve(__dirname, '../../src');
  const changes = walk(root, root, []);
  const unrecorded = changes.filter((change) => !change.recorded);
  for (const change of unrecorded) {
    assert.ok(EXCEPTIONS[change.key], `stock changes without a movement row: ${change.key} (line ${change.line})`);
  }
  assert.deepEqual(
    [...new Set(unrecorded.map((change) => change.key))].sort(),
    Object.keys(EXCEPTIONS).sort(),
    'the exception list is exact',
  );
  console.log(`stock-change-has-movement: ${changes.length} ledger changes, ${unrecorded.length} exceptions — PASS`);
}

main();
