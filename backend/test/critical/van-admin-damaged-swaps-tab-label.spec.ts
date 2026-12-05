// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM); it reads only text/JSON, imports no frontend modules, and @ts-nocheck keeps the backend tsconfig (CommonJS, no allowImportingTsExtensions) from ever type-checking it.
// @ts-nocheck
/*
 * Damaged-swaps tab label (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL, Round 10 P1 A1).
 *
 * THE GAP: the damaged-swaps tab in the van admin nav
 * (frontend/src/features/delivery-reps/pages/van-admin/admin-nav-tabs.tsx)
 * used the i18n key `delivery_reps.van_sales_admin_management_page.s16`
 * with the correct fallback "استبدال التالف" — but ar.json already
 * defines s16 as the drivers heading "سائقي ومناديب التوزيع الميداني
 * (Van Drivers)", so i18n returned the defined value, the fallback
 * never fired, and the tab showed the drivers text. One key, two
 * meanings: the tab was slotted in later reusing the already-claimed
 * s16 instead of a fresh key (the other tabs use s4-s15 sequentially).
 *
 * THE RULE: the damaged-swaps tab has its own key, s65, defined in
 * ar.json as "استبدال التالف". s16 stays exactly the drivers text
 * and stays the drivers-page heading in admin-drivers.tsx:70 — that
 * use is correct and must not change.
 *
 * HARNESS: source pins on the real tab file, the ar.json namespace
 * table, the drivers page, and the invariant entry. No DOM, no React
 * render, no DB: the label is a render-time string, pinned by the
 * exact key text. The live behaviour (the tab renders "استبدال
 * التالف", the drivers heading still renders the drivers text) is
 * verified by the frontend suite in CI.
 *
 * RED-PROOF: before the fix this spec failed — s65 did not exist in
 * ar.json and the damaged-swaps tab block used s16.
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-admin-damaged-swaps-tab-label.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json: the new backend spec
 * is unwired by design, wiring is a separate step.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const REPO_ROOT = resolve(__dirname, '../../..');
const TABS_PATH = resolve(REPO_ROOT, 'frontend/src/features/delivery-reps/pages/van-admin/admin-nav-tabs.tsx');
const DRIVERS_PATH = resolve(REPO_ROOT, 'frontend/src/features/delivery-reps/pages/van-admin/admin-drivers.tsx');
const AR_PATH = resolve(REPO_ROOT, 'frontend/src/locales/ar.json');

async function main(): Promise<void> {
  const tabs = readFileSync(TABS_PATH, 'utf8');
  const drivers = readFileSync(DRIVERS_PATH, 'utf8');
  const ar = JSON.parse(readFileSync(AR_PATH, 'utf8')) as {
    delivery_reps: { van_sales_admin_management_page: Record<string, string> };
  };
  const ns = ar.delivery_reps.van_sales_admin_management_page;

  // 1. The namespace holds exactly s0-s65 — s65 is the fresh key,
  // and no key past it is claimed yet.
  {
    const keys = Object.keys(ns).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    const expected = Array.from({ length: 66 }, (_v, i) => `s${i}`);
    assert.deepEqual(keys, expected, 'the namespace must hold exactly s0-s65');
  }

  // 2. s65 is the damaged-swaps label; s16 is still the drivers text.
  {
    assert.equal(ns.s65, 'استبدال التالف', 's65 must be the damaged-swaps label');
    assert.equal(ns.s16, 'سائقي ومناديب التوزيع الميداني (Van Drivers)', 's16 must stay the drivers heading text');
    assert.notEqual(ns.s65, ns.s16, 'the tab key and the drivers key must not collide');
  }

  // 3. The damaged-swaps tab block uses s65 with the swaps fallback
  // and never s16.
  {
    const start = tabs.indexOf("key: 'damaged_swaps'");
    assert.ok(start >= 0, 'the damaged-swaps tab must exist in admin-nav-tabs.tsx');
    const end = tabs.indexOf("key: '", start + 1);
    const block = tabs.slice(start, end >= 0 ? end : undefined);
    assert.ok(block.includes('van_sales_admin_management_page.s65'), 'the damaged-swaps tab must use its own key s65');
    assert.ok(block.includes('"استبدال التالف"'), 'the tab must keep the swaps fallback text');
    assert.ok(
      !block.includes('van_sales_admin_management_page.s16'),
      'the damaged-swaps tab must not use the drivers key s16',
    );
  }

  // 4. The other tabs are untouched — they still use s4-s9.
  {
    assert.ok(tabs.includes('van_sales_admin_management_page.s4'), 'the nav tabs must still use s4');
    assert.ok(tabs.includes('van_sales_admin_management_page.s5'), 'the nav tabs must still use s5');
    assert.ok(tabs.includes('van_sales_admin_management_page.s6'), 'the nav tabs must still use s6');
    assert.ok(tabs.includes('van_sales_admin_management_page.s7'), 'the nav tabs must still use s7');
    assert.ok(tabs.includes('van_sales_admin_management_page.s8'), 'the nav tabs must still use s8');
    assert.ok(tabs.includes('van_sales_admin_management_page.s9'), 'the nav tabs must still use s9');
  }

  // 5. The drivers-page heading still uses s16 with the drivers
  // fallback — that use is correct and must not change.
  {
    assert.ok(
      drivers.includes(
        't(\'delivery_reps.van_sales_admin_management_page.s16\', "سائقي ومناديب التوزيع الميداني (Van Drivers)")',
      ),
      'the drivers-page heading must stay on s16',
    );
    assert.ok(!drivers.includes('s65'), 'the drivers page must not use the swaps key s65');
  }

  // 6. Invariant pin — the approval INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard-tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the sibling R9 specs do.)
  {
    const invariants = readFileSync(resolve(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = invariants.split('INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL').length - 1;
    assert.equal(invCount, 1, 'the approval INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-admin-damaged-swaps-tab-label: all cases passed');
}

main()
  .then(async () => {
    console.log('van-admin-damaged-swaps-tab-label: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
