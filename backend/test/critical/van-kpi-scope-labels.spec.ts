// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain Node ESM spec, see header.
// @ts-nocheck
/*
 * Van KPI scope labels (INV-VAN-KPI-SCOPE-LABELS).
 *
 * Source pins: the open-trips KPI locale values carry the scope in
 * ar and en, the all-trips cards use their own s115/s116 keys (never
 * the s10/s11 refresh keys), and the trail/detail payment labels name
 * instapay/vodafone_cash/card instead of collapsing to credit.
 *
 * Run with plain Node from backend/:
 *   node test/critical/van-kpi-scope-labels.spec.ts
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

async function main(): Promise<void> {
  const tab = read('../../../frontend/src/features/delivery-reps/components/VanTripsTab.tsx');
  const ar = JSON.parse(read('../../../frontend/src/locales/ar.json')).delivery_reps.van_trips_tab;
  const en = JSON.parse(read('../../../frontend/src/locales/en.json')).delivery_reps.van_trips_tab;

  assert.ok(ar.s0.includes('(الرحلات المفتوحة فقط)'), 'ar s0 must carry the open-trips scope');
  assert.ok(ar.s1.includes('(الرحلات المفتوحة فقط)'), 'ar s1 must carry the open-trips scope');
  assert.ok(ar.s2.includes('(الرحلات المفتوحة فقط)'), 'ar s2 must carry the open-trips scope');
  assert.ok(en.s0.includes('(open trips only)'), 'en s0 must carry the open-trips scope');
  assert.ok(en.s1.includes('(open trips only)'), 'en s1 must carry the open-trips scope');
  assert.ok(en.s2.includes('(open trips only)'), 'en s2 must carry the open-trips scope');
  assert.ok(ar.s115.includes('(كل الرحلات)'), 'ar s115 must be the all-trips sales label');
  assert.ok(ar.s116.includes('(كل الرحلات)'), 'ar s116 must be the all-trips cash label');
  assert.ok(en.s115.includes('(all trips)'), 'en s115 must be the all-trips sales label');
  assert.ok(en.s116.includes('(all trips)'), 'en s116 must be the all-trips cash label');
  assert.ok(tab.includes('van_trips_tab.s115'), 'all-trips sales card must use s115');
  assert.ok(tab.includes('van_trips_tab.s116'), 'all-trips cash card must use s116');
  assert.ok(
    !tab.includes("van_trips_tab.s10', __t('delivery_reps.van_trips_tab.s10', \"إجمالي"),
    'all-trips cards must not reuse the s10 refresh key',
  );
  for (const label of ['إنستاباي', 'فودافون كاش', 'بطاقة']) {
    assert.ok(tab.includes(label), `trail/detail payment labels must name ${label}`);
  }
  assert.ok(tab.includes("s.paymentMethod === 'instapay'"), 'instapay payment method must be labelled');
  assert.ok(tab.includes("s.paymentMethod === 'vodafone_cash'"), 'vodafone_cash payment method must be labelled');
  assert.ok(tab.includes("s.paymentMethod === 'card'"), 'card payment method must be labelled');

  const invariants = read('../../../ARCHITECTURE_INVARIANTS.md');
  const invCount = (invariants.match(/INV-VAN-KPI-SCOPE-LABELS/g) || []).length;
  assert.equal(invCount, 1, 'INV-VAN-KPI-SCOPE-LABELS must appear exactly once in ARCHITECTURE_INVARIANTS.md');

  console.log('van-kpi-scope-labels: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
