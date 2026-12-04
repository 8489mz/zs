// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Load-requisition print menu dismissal (INV-VAN-LOAD-REQ-PRINT-MENU-CLOSE, Round 9 P2 #1).
 *
 * THE GAP (#8, G4): the split print button on the load-requisitions
 * admin tab opened a floating A4 / receipt menu that could only be
 * dismissed by picking a format or by clicking the full-screen
 * backdrop div — and that backdrop swallowed the first click on any
 * other button (dispatch, reject, delete, review, direct print), so
 * the supervisor had to click twice. Escape did nothing at all:
 * there was no keydown handler anywhere in delivery-reps.
 *
 * THE RULE: the menu closes on a document mousedown outside the
 * split-button wrapper (mirroring ReportPrintMenu) and on Escape,
 * and the backdrop div is gone — so the first click on another
 * button reaches that button. Picking a format still closes the
 * menu before printing, and the direct-print button closes an open
 * menu too. The menu, the formats and the print wiring are
 * unchanged.
 *
 * HARNESS: source pins on the real component
 * (frontend/src/features/delivery-reps/components/van-load-requisitions/requisitions-table.tsx).
 * No DOM, no React render, no DB: the dismissal is a document
 * listener + a container ref, pinned by the exact listener
 * registrations, the outside check and the cleanup. The live
 * behaviour (Escape closes, outside click closes, first click on
 * another button works) is verified by the frontend suite in CI.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because it lives next to specs that import the
 * frontend tree under ESM ("type": "module") and ts-node's CJS
 * loader refuses it — so its imports MUST carry the explicit `.ts`
 * extensions Node ESM resolution needs. The backend tsconfig
 * (CommonJS, no allowImportingTsExtensions) rejects exactly those
 * extensions (TS5097), so type-checking this file would fail the
 * repo typecheck on import syntax alone. The file's value is its
 * runtime assertions; a passing run proves it, no type checking of
 * the spec file itself is needed. Do NOT "fix" this by dropping
 * the extensions (plain Node would fail to resolve) or by moving
 * the spec under ts-node (CJS require of the ESM helper fails).
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-load-req-print-menu.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-LOAD-REQ-PRINT-MENU-CLOSE';

async function main(): Promise<void> {
  const src = readFileSync(
    resolve(
      __dirname,
      '../../../frontend/src/features/delivery-reps/components/van-load-requisitions/requisitions-table.tsx',
    ),
    'utf8',
  );

  // 1. The backdrop is gone: no full-screen div sits between the
  // menu and the other row buttons any more, so the first click on
  // dispatch / reject / delete / review / direct print reaches its
  // button instead of being swallowed by the backdrop.
  assert.ok(!src.includes('Backdrop to close print dropdown'), 'the print-menu backdrop must be deleted');
  assert.ok(!src.includes("position: 'fixed', inset: 0"), 'no fixed inset-0 backdrop div may remain in the table');

  // 2. A document mousedown listener closes the menu (mirroring
  // ReportPrintMenu, which registers exactly this listener).
  assert.ok(
    src.includes("document.addEventListener('mousedown'"),
    'the table must register a document mousedown listener',
  );
  assert.ok(
    src.includes("document.removeEventListener('mousedown'"),
    'the mousedown listener must be removed on cleanup',
  );

  // 3. Escape closes the menu too — there was no keydown handler
  // anywhere in delivery-reps before this fix.
  assert.ok(src.includes("document.addEventListener('keydown'"), 'the table must register a document keydown listener');
  assert.ok(src.includes("event.key === 'Escape'"), 'the keydown listener must close the menu on Escape');
  assert.ok(src.includes("document.removeEventListener('keydown'"), 'the keydown listener must be removed on cleanup');

  // 4. The outside click closes only when the press lands OUTSIDE
  // the split-button wrapper: the wrapper (toggle + floating menu)
  // is held in a ref and the handler checks containment, so clicks
  // on the toggle and on the format buttons do not close-then-reopen
  // or swallow the click.
  assert.ok(src.includes('menuContainerRef'), 'the split-button wrapper must be held in a container ref');
  assert.ok(
    src.includes('menuContainerRef.current.contains(event.target as Node)'),
    'the mousedown handler must check containment against the wrapper ref',
  );
  assert.ok(
    src.includes('ref={activePrintMenuId === r.id ? menuContainerRef : undefined}'),
    'the ref must attach to the wrapper of the row whose menu is open',
  );

  // 5. The listeners live only while a menu is open: the effect
  // returns early when no menu is active, so no document listener
  // is registered (or left behind) while every menu is closed.
  {
    const effectAt = src.indexOf('useEffect(() => {');
    assert.ok(effectAt > 0, 'the table must have a dismiss effect');
    const effectBody = src.slice(effectAt, effectAt + 400);
    assert.ok(
      effectBody.includes('if (activePrintMenuId === null) return;'),
      'the dismiss effect must return early when no print menu is open',
    );
  }

  // 6. Picking a format still closes the menu before printing, and
  // the direct-print button closes an open menu too.
  assert.ok(
    /onPrintMenuChange\(null\);\s*onPrint\(r, 'a4'\)/.test(src),
    'picking A4 must close the menu before printing',
  );
  assert.ok(
    /onPrintMenuChange\(null\);\s*onPrint\(r, 'receipt'\)/.test(src),
    'picking receipt must close the menu before printing',
  );
  assert.ok(
    /onPrintMenuChange\(null\);\s*onPrint\(r\)/.test(src),
    'direct print must close an open menu before printing',
  );

  // 7. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the P1 #11 spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-load-req-print-menu: all cases passed');
}

main()
  .then(async () => {
    console.log('van-load-req-print-menu: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
