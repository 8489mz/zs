// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Repeat usual order keeps the previous order's unit
 * (INV-VAN-SUGGESTED-ORDER-UNIT, Round 9 P5 #1).
 *
 * THE GAP: "repeat the usual order" (تكرار الطلب المعتاد) in the rep
 * portal added every suggested line to the cart in the DEFAULT sale
 * unit and capped the quantity with Math.min(van stock in pieces,
 * suggested qty in the sale unit) — a usual order of 2 cartons
 * became 2 PIECES in the cart (150.00 instead of 1800.00 at 75.00 a
 * piece, 12 pieces a carton), and a usual order of 5 cartons
 * against 24 pieces on the van was capped to 5 pieces instead of
 * the 2 cartons the van can fill. The suggested-order endpoint
 * already returns the previous line's unitName and unitMultiplier
 * per item; the tab ignored both.
 *
 * THE RULE: (1) the cap is computed in the sale unit — van stock
 * in pieces is floored down to whole sale units before it is
 * compared with the suggested qty; (2) the cart line is switched
 * to the previous order's unit and factor through the existing
 * changeCartItemUnit (onChangeUnit) right after the add, before
 * the quantity is raised; (3) van stock below one whole sale unit
 * counts as missing stock (warned, nothing added) instead of
 * silently adding pieces. The already-in-cart skip, the stock
 * gate, and both toasts are unchanged.
 *
 * HARNESS: source pins on the real file
 * (frontend/src/features/delivery-reps/components/VanSaleTab.tsx)
 * plus the API return shape
 * (frontend/src/features/delivery-reps/api/van-sales/van-sales-fraud-promotions.ts).
 * No DOM, no React render, no DB: the defect is a dropped unit
 * plus a mixed-unit cap, pinned by the exact call text. The live
 * behaviour (2 cartons land as 2 cartons; the cap fills 2 cartons
 * of 5 against 24 pieces; sub-carton stock adds nothing) is
 * verified by the frontend suite in CI.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because it lives next to specs that import the
 * frontend tree under ESM ("type": "module") and ts-node's CJS
 * loader refuses it — and it derives __dirname from import.meta.url,
 * which the backend tsconfig (CommonJS, no allowImportingTsExtensions)
 * rejects (TS1470), so type-checking this file would fail the repo
 * typecheck on import syntax alone. The file's value is its runtime
 * assertions; a passing run proves it, no type checking of the spec
 * file itself is needed. Do NOT "fix" this by dropping the import.meta
 * derivation (plain Node ESM has no __dirname) or by moving the spec
 * under ts-node (CJS require of the ESM helper fails).
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-suggested-order-unit.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-SUGGESTED-ORDER-UNIT';

async function main(): Promise<void> {
  const tab = readFileSync(
    resolve(__dirname, '../../../frontend/src/features/delivery-reps/components/VanSaleTab.tsx'),
    'utf8',
  );
  const api = readFileSync(
    resolve(__dirname, '../../../frontend/src/features/delivery-reps/api/van-sales/van-sales-fraud-promotions.ts'),
    'utf8',
  );

  // The suggested-order handler block: from its declaration to the
  // next declaration that follows it. Every handler assertion below
  // is scoped to this block, so a unit call anywhere else in the
  // file cannot satisfy it.
  const handlerStart = tab.indexOf('const handleLoadSuggestedOrder = async () => {');
  assert.ok(handlerStart >= 0, 'handleLoadSuggestedOrder must exist in VanSaleTab');
  const handlerEnd = tab.indexOf('const availableInventory', handlerStart);
  assert.ok(handlerEnd > handlerStart, 'availableInventory must follow the handler');
  const handler = tab.slice(handlerStart, handlerEnd);

  // 1. The cap is computed in the sale unit: van stock (pieces) is
  // floored down to whole sale units before it meets the suggested
  // qty. RED: pre-fix the cap was Math.min(invItem.qty,
  // item.suggestedQty) — pieces against cartons — so 5 cartons
  // against 24 pieces capped to 5 pieces.
  assert.ok(
    handler.includes('Math.floor(invItem.qty / mult)'),
    'the cap must floor van stock (pieces) down to whole sale units',
  );
  assert.ok(
    handler.includes('Math.min(maxInSaleUnit, item.suggestedQty'),
    'the cap must compare the floored sale-unit stock with the suggested qty',
  );
  assert.ok(
    !handler.includes('Math.min(invItem.qty, item.suggestedQty'),
    'the old mixed-unit cap (pieces against sale units) must be gone',
  );

  // 2. The cart line keeps the previous order's unit and factor:
  // the existing changeCartItemUnit (onChangeUnit) runs right after
  // the add and before the quantity is raised. RED: pre-fix the
  // handler never called onChangeUnit, so the line stayed in the
  // default unit and 2 cartons landed as 2 pieces.
  const addAt = handler.indexOf('onAddToCart(invItem)');
  assert.ok(addAt >= 0, 'the handler must still add the stock item to the cart');
  const unitAt = handler.indexOf('onChangeUnit(item.productId, item.unitName, mult)');
  assert.ok(unitAt > addAt, 'the handler must apply the previous order unit through onChangeUnit after the add');
  const qtyAt = handler.indexOf('onUpdateCartQty(item.productId, qtyToAdd - convertedQty)');
  assert.ok(qtyAt > unitAt, 'the quantity raise must come after the unit switch');
  assert.ok(
    handler.includes('Number(item.unitMultiplier || 1)'),
    'the conversion factor must come from the previous order line, defaulting to 1',
  );

  // 3. Van stock below one whole sale unit counts as missing stock
  // instead of silently adding pieces. RED: pre-fix 5 pieces of
  // stock against a 2-carton usual order added 2 pieces.
  const floorAt = handler.indexOf('Math.floor(invItem.qty / mult)');
  const missingAt = handler.indexOf('missingStockCount++', floorAt);
  assert.ok(missingAt > floorAt, 'sub-one-unit stock must count as missing');
  assert.ok(
    handler.indexOf('maxInSaleUnit <= 0') > 0 && handler.indexOf('maxInSaleUnit <= 0') < missingAt,
    'the missing-stock branch must be gated on zero whole sale units in stock',
  );

  // 4. The rest of the handler is unchanged: the stock gate, the
  // already-in-cart skip, and both toasts keep their exact text.
  assert.ok(
    handler.includes('if (invItem && invItem.qty > 0 && onAddToCart)'),
    'the handler must still gate on positive van stock',
  );
  assert.ok(
    handler.includes('const alreadyInCart = cart.find((c) => c.productId === item.productId);'),
    'the handler must still skip items already in the cart',
  );
  assert.ok(
    handler.includes('تم إدراج') && handler.includes('غير متوفرة في سيارة التوزيع'),
    'the handler must keep the success and missing-stock toasts',
  );

  // 5. The API already carries the unit — no endpoint change is
  // part of this package: the suggested-order items type declares
  // the previous line's unit name and factor.
  const itemsAt = api.indexOf('getCustomerSuggestedOrder');
  assert.ok(itemsAt >= 0, 'getCustomerSuggestedOrder must exist in the API');
  const itemsBlock = api.slice(itemsAt, api.indexOf('getCustomerLastSoldPrices', itemsAt));
  assert.ok(itemsBlock.includes('unitName: string;'), 'the suggested item must carry unitName');
  assert.ok(itemsBlock.includes('unitMultiplier: number;'), 'the suggested item must carry unitMultiplier');

  // 6. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the P1 #11 spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-suggested-order-unit: all cases passed');
}

main()
  .then(async () => {
    console.log('van-suggested-order-unit: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
