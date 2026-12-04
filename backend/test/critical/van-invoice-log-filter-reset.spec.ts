// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Invoice-log filter reset (INV-VAN-INVOICE-LOG-FILTER-RESET, Round 9 P2 #12).
 *
 * THE GAP (#18, G5): in the rep portal invoice log
 * (frontend/src/features/delivery-reps/components/VanSalesHistoryTab.tsx)
 * the "المخصومة فقط" (discounted only) toggle stayed on when the
 * payment pill changed. The list then filtered by BOTH at once, so
 * switching the payment filter while the toggle was on showed an
 * empty list on a tenant with no discounted invoices (emad has
 * none) — the rep saw "no invoices" although invoices exist for
 * that payment method.
 *
 * THE RULE: picking any payment pill clears the discounted-only
 * toggle, so the list shows that payment method's invoices. The
 * toggle itself still works when switched on deliberately and
 * still narrows the list to discounted invoices; the query still
 * sends discountedOnly to the server.
 *
 * SORT HALF NOT BUILT: the plan's sort half is pending
 * identification because no sort control exists in the invoice
 * log at all — there is no sort state, no sort control and no
 * sort parameter in the log component or its driver API, so there
 * is nothing to reset. Case 4 pins that ground: if a sort
 * control is ever added, it fails and the sort half must be
 * built then.
 *
 * HARNESS: source pins on the real component
 * (frontend/src/features/delivery-reps/components/VanSalesHistoryTab.tsx).
 * No DOM, no React render, no DB: the reset is a setState call
 * inside the pill onClick, pinned by the exact handler text. The
 * live behaviour (pill click clears the toggle, list repopulates)
 * is verified by the frontend suite in CI.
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
 *   `node test/critical/van-invoice-log-filter-reset.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-INVOICE-LOG-FILTER-RESET';

async function main(): Promise<void> {
  const src = readFileSync(
    resolve(__dirname, '../../../frontend/src/features/delivery-reps/components/VanSalesHistoryTab.tsx'),
    'utf8',
  );

  // 1. Picking any payment pill clears the discounted-only toggle:
  // the pill onClick (the one that sets the payment filter) must
  // also reset discountedOnly to false, so the list no longer
  // filters by both at once. RED: pre-fix the pill onClick only
  // set the payment filter and the toggle stuck on.
  {
    const at = src.indexOf('setPaymentFilter(pm.id as any)');
    assert.ok(at > 0, 'the payment pills must set the payment filter');
    const handler = src.slice(Math.max(0, at - 60), at + 120);
    assert.ok(
      handler.includes('setDiscountedOnly(false)'),
      'the payment-pill onClick must also reset discountedOnly to false',
    );
  }

  // 2. The toggle itself still toggles: the fix must not delete or
  // neuter the "المخصومة فقط" button — switching it on
  // deliberately still narrows the list to discounted invoices.
  assert.ok(
    src.includes('setDiscountedOnly((prev) => !prev)'),
    'the discounted-only toggle must still flip its own state',
  );
  assert.ok(src.includes('المخصومة فقط'), 'the discounted-only toggle label must still render');

  // 3. The query still sends discountedOnly to the server, so the
  // toggle keeps working when it is on — the reset only clears it
  // on a pill change, it does not drop the filter from the query.
  assert.ok(
    src.includes('discountedOnly: discountedOnly || undefined'),
    'the sales query must still pass discountedOnly to the API',
  );
  assert.ok(src.includes('discountedOnly]'), 'the query key must still include discountedOnly so the list refetches');

  // 4. GROUND PIN (sort half): no sort control exists in the
  // invoice log — no sort state, no sort control, no sort
  // parameter — so there is nothing to reset and the sort half
  // of #18 is not built. If a sort control is ever added, this
  // case fails and the sort half must be built then.
  assert.ok(!/sort/i.test(src), 'the invoice log must have no sort control (sort half of #18 stays unbuilt)');

  // 5. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the P1 #11 spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-invoice-log-filter-reset: all cases passed');
}

main()
  .then(async () => {
    console.log('van-invoice-log-filter-reset: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
