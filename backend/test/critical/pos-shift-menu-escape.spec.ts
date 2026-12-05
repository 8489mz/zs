// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * POS shift-options menu dismissal on Escape (INV-POS-SHIFT-MENU-ESCAPE, Round 10 P2 #3).
 *
 * THE GAP: the "خيارات الوردية" menu in the POS workspace header
 * could only be dismissed by picking an option or by clicking
 * outside it. Escape did nothing at all: the dismiss effect in
 * PosWorkspaceHeader registered only a document mousedown
 * outside-click closer — no keydown listener anywhere in that
 * effect. The cashier had to reach for the mouse to close a menu
 * he opened from the keyboard.
 *
 * THE RULE: the menu closes on Escape, mirroring the
 * load-requisitions print menu, which registers both a document
 * mousedown listener (outside the menu wrapper) and a keydown
 * listener that closes on Escape, only while a menu is open, both
 * removed on cleanup. The outside-click closer, the toggle and
 * the menu itself are unchanged.
 *
 * HARNESS: source pins on the real component
 * (frontend/src/features/pos/components/pos-workspace/PosWorkspaceHeader.tsx).
 * No DOM, no React render, no DB: the dismissal is a document
 * listener + a container ref, pinned by the exact listener
 * registrations, the Escape check, the outside check and the
 * cleanup. The live behaviour (Escape closes the open menu) is
 * verified by the frontend suite in CI.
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
 *   `node test/critical/pos-shift-menu-escape.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-POS-SHIFT-MENU-ESCAPE';

async function main(): Promise<void> {
  const src = readFileSync(
    resolve(
      __dirname,
      '../../../frontend/src/features/pos/components/pos-workspace/PosWorkspaceHeader.tsx',
    ),
    'utf8',
  );

  // 1. A document mousedown listener still closes the menu on an
  // outside click — the pre-existing closer this fix extends, not
  // replaces.
  assert.ok(
    src.includes("document.addEventListener('mousedown'"),
    'the header must register a document mousedown listener',
  );
  assert.ok(
    src.includes("document.removeEventListener('mousedown'"),
    'the mousedown listener must be removed on cleanup',
  );

  // 2. Escape closes the menu too — there was no keydown handler
  // anywhere in the shift-menu effect before this fix.
  assert.ok(src.includes("document.addEventListener('keydown'"), 'the header must register a document keydown listener');
  assert.ok(src.includes("event.key === 'Escape'"), 'the keydown listener must close the menu on Escape');
  assert.ok(src.includes("document.removeEventListener('keydown'"), 'the keydown listener must be removed on cleanup');

  // 3. The Escape branch closes the shift menu (not some other
  // menu): it calls the shift-menu setter.
  assert.ok(
    /if \(event\.key === 'Escape'\) setIsShiftMenuOpen\(false\);/.test(src),
    'the Escape branch must close the shift menu',
  );

  // 4. Both listeners live in the existing shift-menu effect and
  // only while the menu is open: the effect returns early when the
  // menu is closed, so no document listener is registered (or left
  // behind) while the menu is closed.
  {
    const effectAt = src.indexOf('if (!isShiftMenuOpen) return;');
    assert.ok(effectAt > 0, 'the header must have a shift-menu dismiss effect');
    const effectBody = src.slice(effectAt, effectAt + 700);
    assert.ok(
      effectBody.includes("document.addEventListener('mousedown'"),
      'the dismiss effect must register the mousedown listener',
    );
    assert.ok(
      effectBody.includes("document.addEventListener('keydown'"),
      'the dismiss effect must register the keydown listener',
    );
    assert.ok(
      effectBody.includes("document.removeEventListener('mousedown'"),
      'the dismiss effect must remove the mousedown listener on cleanup',
    );
    assert.ok(
      effectBody.includes("document.removeEventListener('keydown'"),
      'the dismiss effect must remove the keydown listener on cleanup',
    );
  }

  // 5. The outside click still closes only when the press lands
  // OUTSIDE the shift-menu wrapper: the wrapper is held in a ref
  // and the handler checks containment, so clicks on the toggle
  // and on the menu options do not close-then-reopen or swallow
  // the click.
  assert.ok(src.includes('shiftMenuRef'), 'the shift-menu wrapper must be held in a ref');
  assert.ok(
    src.includes('shiftMenuRef.current.contains(e.target as Node)'),
    'the mousedown handler must check containment against the wrapper ref',
  );
  assert.ok(
    src.includes('shiftMenuRef={shiftMenuRef}'),
    'the ref must be passed to the shift controls that render the menu',
  );

  // 6. The toggle and the menu are unchanged: the menu still
  // renders only while open, and picking an option still closes
  // it before acting.
  assert.ok(
    src.includes('isShiftMenuOpen={isShiftMenuOpen}'),
    'the open state must still be passed to the shift controls',
  );
  assert.ok(
    src.includes('setIsShiftMenuOpen={setIsShiftMenuOpen}'),
    'the menu setter must still be passed to the shift controls',
  );

  // 7. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the print-menu spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('pos-shift-menu-escape: all cases passed');
}

main()
  .then(async () => {
    console.log('pos-shift-menu-escape: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
