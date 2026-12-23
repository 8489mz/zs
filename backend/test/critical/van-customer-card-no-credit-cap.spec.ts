// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Customer card uncapped credit (INV-VAN-CUSTOMER-CARD-NO-CREDIT-CAP, Round 9 P2 #13).
 *
 * THE GAP (#20, G5): in the rep portal itinerary hub the selected
 * customer's card (frontend/src/features/delivery-reps/components/
 * van-itinerary/van-itinerary-hub-top.tsx) showed "بيع نقدي فوري"
 * under a credit limit of 0. That label is stale: round 8 removed
 * the cash-only gate, so a limit of 0 now means NO cap — unlimited
 * credit — not "cash only". The card told the rep the customer
 * could only pay cash while the engine happily sold him on credit.
 *
 * THE RULE: when creditLimit <= 0 the card shows "بدون سقف ائتمان"
 * as the limit value and "المتاح: بلا حد" as the available line.
 * The creditLimit > 0 branch is unchanged: the limit number, the
 * remaining-available amount, and the over-limit "المتاح: 0" stay
 * exactly as they were.
 *
 * HARNESS: source pins on the real component
 * (frontend/src/features/delivery-reps/components/van-itinerary/
 * van-itinerary-hub-top.tsx) plus the ar/en locale tables that
 * actually render the strings. No DOM, no React render, no DB:
 * the stale label is a render-time string, pinned by the exact
 * branch text. The live behaviour (limit 0 renders the uncapped
 * labels, a positive limit still renders its number) is verified
 * by the frontend suite in CI.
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
 *   `node test/critical/van-customer-card-no-credit-cap.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-CUSTOMER-CARD-NO-CREDIT-CAP';

async function main(): Promise<void> {
  const src = readFileSync(
    resolve(
      __dirname,
      '../../../frontend/src/features/delivery-reps/components/van-itinerary/van-itinerary-hub-top.tsx',
    ),
    'utf8',
  );
  const ar = JSON.parse(readFileSync(resolve(__dirname, '../../../frontend/src/locales/ar.json'), 'utf8')) as {
    delivery_reps: { van_itinerary_tab: Record<string, string> };
  };
  const en = JSON.parse(readFileSync(resolve(__dirname, '../../../frontend/src/locales/en.json'), 'utf8')) as {
    delivery_reps: { van_itinerary_tab: Record<string, string> };
  };
  const arTab = ar.delivery_reps.van_itinerary_tab;
  const enTab = en.delivery_reps.van_itinerary_tab;

  // 1. The stale label is gone from the customer card: no
  // "بيع نقدي فوري" anywhere in the hub-top component. RED:
  // pre-fix the creditLimit <= 0 sub-line rendered exactly that.
  assert.ok(
    !src.includes('بيع نقدي فوري'),
    'the customer card must not render the stale "بيع نقدي فوري" label anywhere',
  );

  // 2. The limit value for an uncapped customer reads
  // "بدون سقف ائتمان" (new s149 key), not a "0" number. RED:
  // pre-fix the capsule value rendered the number unconditionally.
  assert.ok(
    src.includes(`t('delivery_reps.van_itinerary_tab.s149', "بدون سقف ائتمان")`),
    'the uncapped branch must render "بدون سقف ائتمان" as the limit value',
  );
  assert.equal(arTab.s149, 'بدون سقف ائتمان', 'ar locale s149 must be "بدون سقف ائتمان"');
  assert.equal(enTab.s149, 'No credit cap', 'en locale s149 must be "No credit cap"');

  // 3. The available line for an uncapped customer reads
  // "المتاح: بلا حد" (s14 reworded). RED: pre-fix s14 defaulted
  // to the stale label.
  assert.ok(
    src.includes(`t('delivery_reps.van_itinerary_tab.s14', "المتاح: بلا حد")`),
    'the uncapped branch must render "المتاح: بلا حد" as the available line',
  );
  assert.equal(arTab.s14, 'المتاح: بلا حد', 'ar locale s14 must be "المتاح: بلا حد"');
  assert.equal(enTab.s14, 'Available: unlimited', 'en locale s14 must be "Available: unlimited"');

  // 4. The limited branch is kept, now through the shared credit
  // view (INV-VAN-CUSTOMER-TOTAL-DEBT-VISIBLE): the uncapped label
  // renders only when creditView.unlimited, the limit number only
  // in the else branch, and the two available sub-lines (remaining
  // amount / over-limit 0) stay for limited customers.
  {
    const capsule = src.slice(src.indexOf('سقف الائتمان'));
    assert.ok(capsule.length > 0, 'the credit-limit capsule must still carry its label');
    const guardAt = capsule.indexOf('creditView.unlimited ? (');
    const uncappedAt = capsule.indexOf('بدون سقف ائتمان');
    const numberAt = capsule.indexOf('Number(creditView.creditLimit.toFixed(0))');
    assert.ok(guardAt > 0, 'the capsule value must still be gated on the unlimited flag');
    assert.ok(uncappedAt > guardAt, 'the uncapped label must render inside the unlimited branch');
    assert.ok(numberAt > uncappedAt, 'the limit number must render only in the limited else branch');
    assert.ok(
      capsule.includes(`t('delivery_reps.van_itinerary_tab.s13', "المتاح:")`),
      'the remaining-available sub-line must stay for limited customers',
    );
    assert.ok(
      capsule.includes(`t('delivery_reps.van_itinerary_tab.s12', "المتاح: 0")`),
      'the over-limit "المتاح: 0" sub-line must stay for limited customers',
    );
    // The shared view derives unlimited from the server flag, with
    // the legacy reading (no flag + limit <= 0 = no cap) preserved.
    const creditUtil = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/delivery-reps/utils/van-customer-credit.ts'),
      'utf8',
    );
    assert.ok(
      creditUtil.includes('customer.creditUnlimited === true') &&
        creditUtil.includes('(customer.creditUnlimited == null && creditLimit <= 0)'),
      'unlimited must come from the server flag, legacy limit<=0 reading kept when the flag is absent',
    );
  }

  // 5. The debt capsule still flags over-limit only for limited
  // customers — an uncapped customer can never trip it.
  assert.ok(
    src.includes('!creditView.unlimited && creditView.totalKnown && totalDebt > creditView.creditLimit'),
    'the debt capsule over-limit flag must still require a limited customer',
  );

  // 6. Round 10 A21: the /customers register card mirrors the same
  // rule. Its credit-limit cell rendered formatCurrency(0) = "0.00"
  // unconditionally; now creditLimit <= 0 reads "بدون سقف ائتمان"
  // (new s34 key) and a positive limit still renders its number.
  // The register shows no available line, so none is added. RED:
  // pre-fix the cell had no <= 0 branch at all.
  {
    const register = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/customers/pages/customers-page/CustomersRegisterCard.tsx'),
      'utf8',
    );
    assert.ok(
      register.includes(
        `Number(customer.creditLimit || 0) <= 0\n          ? __t('customers.customers_page.customers_register_card.s34', "بدون سقف ائتمان")\n          : formatCurrency(customer.creditLimit)`,
      ),
      'the register credit cell must show "بدون سقف ائتمان" when creditLimit <= 0 and the number otherwise',
    );
    assert.ok(
      !register.includes('formatCurrency(customer.creditLimit || 0)'),
      'the register credit cell must not render the limit number unconditionally',
    );
    const arRegister = (ar as any).customers.customers_page.customers_register_card;
    const enRegister = (en as any).customers.customers_page.customers_register_card;
    assert.equal(arRegister.s34, 'بدون سقف ائتمان', 'ar register s34 must be "بدون سقف ائتمان"');
    assert.equal(enRegister.s34, 'No credit cap', 'en register s34 must be "No credit cap"');
  }

  // 7. Round 10 A21: the three customer-profile credit-limit hints
  // (maritime, distribution, general) no longer teach the stale
  // reading — 0 means no cap, in both languages. RED: pre-fix all
  // three said "0 = نقدي فقط" / "0 = cash only".
  {
    const profiles = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/customers/constants/customer-profiles.ts'),
      'utf8',
    );
    assert.ok(!profiles.includes('0 = نقدي فقط'), 'no profile hint may say "0 = نقدي فقط"');
    assert.ok(!profiles.includes('0 = cash only'), 'no profile hint may say "0 = cash only"');
    assert.equal((profiles.match(/0 = بدون سقف/g) || []).length, 3, 'the three Arabic hints must say "0 = بدون سقف"');
    assert.equal((profiles.match(/0 = no cap/g) || []).length, 3, 'the three English hints must say "0 = no cap"');
    const dictionary = readFileSync(resolve(__dirname, '../../../frontend/src/lib/ui-dictionary.json'), 'utf8');
    assert.ok(!dictionary.includes('0 = نقدي فقط'), 'the auto-translator dictionary must not keep the stale hint text');
  }

  // 8. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the P1 #11 spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-customer-card-no-credit-cap: all cases passed');
}

main()
  .then(async () => {
    console.log('van-customer-card-no-credit-cap: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
