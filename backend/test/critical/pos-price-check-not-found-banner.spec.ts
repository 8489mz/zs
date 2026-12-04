// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * New file: backend/test/critical/pos-price-check-not-found-banner.spec.ts
 * Pins INV-POS-PRICE-CHECK-NOT-FOUND-BANNER, driving the REAL gate
 * in frontend/src/features/pos/components/pos-workspace/
 * pos-price-check-not-found.ts (imported from production code) plus
 * source pins on the price-check modal that renders the banner.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node, not
 * ts-node, because the frontend package is ESM ("type": "module") and
 * ts-node's CJS loader refuses it — so its imports MUST carry the
 * explicit `.ts` extensions Node ESM resolution needs. The backend
 * tsconfig (CommonJS, no allowImportingTsExtensions) rejects exactly
 * those extensions (TS5097), so type-checking this file would fail
 * the repo typecheck on import syntax alone. The file's value is its
 * runtime assertions (it imports the real gate and executes it); a
 * passing run proves it, no type checking of the spec file itself is
 * needed. Do NOT "fix" this by dropping the extensions (plain Node
 * would fail to resolve) or by moving the spec under ts-node (CJS
 * require of the ESM helper fails).
 *
 * WHAT THE SUPERVISOR SWEEP FOUND (live, Round 9 P2 #15): the
 * price-check modal showed its "not found" banner next to visible
 * matches. The banner and the live suggestions are independent
 * renders: a name matching two or more products fell through to a
 * barcode lookup that cannot match a name, and the failed lookup set
 * `notFoundQuery` while the matches stayed on screen — the modal
 * told the cashier nothing was found and showed the products at the
 * same time.
 *
 * WHAT THIS PINS:
 * Gate truth table (textMatchCount, barcodeLookupMatched):
 * 1. (0, false) -> true: nothing matched anywhere, the banner shows.
 * 2. (0, true) -> false: the barcode lookup found it, no banner.
 * 3. (1, false) -> false: a single name match is auto-selected
 *    before the banner decision is ever reached.
 * 4. (1, true) -> false: found twice over, no banner.
 * 5. (2, false) -> false: THE BUG — a name matching two products
 *    leaves visible suggestions, so no banner may show.
 * 6. (6, false) -> false: many matches, still no banner.
 * 7. (2, true) -> false: barcode found one of them, no banner.
 * Modal (source pins — the modal itself is a React component, so
 * the wiring is pinned by reading its source):
 * 8. The modal imports the gate and calls it with the name-match
 *    count and the barcode-lookup outcome; the old unconditional
 *    `setNotFoundQuery(raw)` at the end of the lookup (6-space
 *    indent, straight after the loop) is gone.
 * 9. The banner itself still exists (it must still show for a
 *    genuinely unmatched query) and the live suggestions still
 *    render.
 * 10. The invariant entry exists exactly once in
 *     ARCHITECTURE_INVARIANTS.md.
 *
 * RED: run this spec BEFORE the helper exists — the import fails
 * (the module does not exist). After the helper lands, the gate
 * cases pass but §8 still fails until the modal is reworked; only
 * the full fix turns the spec green.
 *
 * Run with plain Node from `backend/` (NOT ts-node: the frontend
 * package is ESM, so ts-node's CJS loader refuses it):
 *   `node test/critical/pos-price-check-not-found-banner.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively; the `.ts`
 * extensions on the imports below are what ESM resolution needs.
 * It is not in the `test:critical` chain in package.json: wiring
 * is a separate later step, like the other unwired van specs.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldShowPriceCheckNotFound } from '../../../frontend/src/features/pos/components/pos-workspace/pos-price-check-not-found.ts';

const NEW_INV = 'INV-POS-PRICE-CHECK-NOT-FOUND-BANNER';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '../../..');
const MODAL = path.join(REPO_ROOT, 'frontend/src/features/pos/components/pos-workspace/PosPriceCheckModal.tsx');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');

function main(): void {
  // §1-§7: gate truth table.
  assert.equal(
    shouldShowPriceCheckNotFound(0, false),
    true,
    '0 name matches and a failed barcode lookup shows the banner',
  );
  assert.equal(shouldShowPriceCheckNotFound(0, true), false, '0 name matches but a barcode match shows no banner');
  assert.equal(
    shouldShowPriceCheckNotFound(1, false),
    false,
    'a single name match shows no banner (it is auto-selected)',
  );
  assert.equal(shouldShowPriceCheckNotFound(1, true), false, 'found by both paths shows no banner');
  assert.equal(
    shouldShowPriceCheckNotFound(2, false),
    false,
    '2 name matches with a failed barcode lookup shows NO banner — the bug',
  );
  assert.equal(
    shouldShowPriceCheckNotFound(6, false),
    false,
    'many name matches with a failed barcode lookup shows no banner',
  );
  assert.equal(shouldShowPriceCheckNotFound(2, true), false, 'name matches plus a barcode match shows no banner');
  console.log('  gate truth table passed');

  // §8-§9: modal source pins.
  const modalSrc = fs.readFileSync(MODAL, 'utf8');
  assert.ok(modalSrc.includes("from './pos-price-check-not-found'"), 'the modal must import the not-found gate');
  assert.ok(
    modalSrc.includes('shouldShowPriceCheckNotFound(textMatches.length, barcodeMatched)'),
    'the modal must gate the banner on the name-match count and the barcode-lookup outcome',
  );
  assert.ok(
    !modalSrc.includes('\n      setNotFoundQuery(raw);'),
    'the old unconditional setNotFoundQuery(raw) at the end of the lookup must be gone',
  );
  assert.ok(modalSrc.includes('role="alert"'), 'the not-found banner must still render');
  assert.ok(
    modalSrc.includes('notFoundQuery'),
    'the modal must still track the not-found query for a genuinely unmatched search',
  );
  assert.ok(
    modalSrc.includes('liveSuggestions.length > 0'),
    'the live suggestions must still render alongside the gated banner',
  );
  console.log('  modal source pins passed');

  // §10: the invariant entry exists exactly once in
  // ARCHITECTURE_INVARIANTS.md (never quote another INV id
  // literally — the exactly-once guard counts occurrences).
  const invariants = fs.readFileSync(INVARIANTS, 'utf8');
  const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
  assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the new INV exactly once');
  console.log('  invariant pin passed');

  console.log('pos price-check not-found banner checks passed');
}

main();
