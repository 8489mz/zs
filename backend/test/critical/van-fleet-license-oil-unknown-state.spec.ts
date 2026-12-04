// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * New file: backend/test/critical/van-fleet-license-oil-unknown-state.spec.ts
 * Pins INV-VAN-FLEET-MAINTENANCE-EXPLICIT-STATES, driving the REAL
 * derivation in frontend/src/features/delivery-reps/components/
 * vehicle-maintenance-state.ts (imported from production code) plus
 * source pins on the modal that renders it.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node, not
 * ts-node, because the frontend package is ESM ("type": "module") and
 * ts-node's CJS loader refuses it — so its imports MUST carry the
 * explicit `.ts` extensions Node ESM resolution needs. The backend
 * tsconfig (CommonJS, no allowImportingTsExtensions) rejects exactly
 * those extensions (TS5097), so type-checking this file would fail
 * the repo typecheck on import syntax alone. The file's value is its
 * runtime assertions (it imports the real derivation and executes
 * it); a passing run proves it, no type checking of the spec file
 * itself is needed. Do NOT "fix" this by dropping the extensions
 * (plain Node would fail to resolve) or by moving the spec under
 * ts-node (CJS require of the ESM helper fails).
 *
 * WHAT THE SUPERVISOR SWEEP FOUND (live, Round 9 P2 #14): the
 * vehicle maintenance modal treated the absence of alerts as proof
 * of validity. With `license_expires_at = NULL` the backend emits
 * no license alert at all (the alert builder only runs when an
 * expiry date is set), and with no oil change ever recorded it
 * emits no oil alert either — so a vehicle with no expiry date and
 * no oil history showed the hardcoded green box "غيار الزيت ساري
 * ورخصة المركبة مجددة وصالحة." The green box claimed two facts
 * (oil valid, license renewed and valid) that nothing had measured.
 *
 * WHAT THIS PINS:
 * License derivation (mirrors the backend alert engine's 30-day
 * window, so the modal and the alert list can never disagree):
 * 1. No expiry date (undefined / null / '') -> 'unknown'.
 * 2. An unparseable expiry date -> 'unknown' (cannot be confirmed).
 * 3. An expiry in the past -> 'expired'.
 * 4. An expiry within 30 days -> 'expiring-soon' (30-day boundary
 *    inclusive, 31 days out is 'valid').
 * 5. An expiry further out -> 'valid'.
 * Oil derivation (mirrors the backend alert engine: latest active
 * change, alertKmBefore default 500):
 * 6. No oil changes at all -> 'unknown'.
 * 7. Only completed changes, none active -> 'unknown'.
 * 8. Active change with nextDue past the odometer -> 'valid', with
 *    the remaining kilometres and the next-due reading exposed.
 * 9. Active change within alertKmBefore of the odometer ->
 *    'due-soon' (500 km boundary inclusive).
 * 10. Active change at / past the odometer -> 'overdue'.
 * 11. Two active changes: the latest by createdAt wins.
 * Summary:
 * 12. allVerified is true only when the license AND the oil are
 *     both 'valid'; any unknown / expiring / expired / due-soon /
 *     overdue state clears it.
 * Modal (source pins — the modal itself is a React component, so
 * the wiring is pinned by reading its source):
 * 13. The modal imports the derivation and gates the green box on
 *     it; the old unconditional `{vehicleAlerts.length === 0 ?`
 *     green branch and the old `{vehicle.licenseExpiresAt &&`
 *     banner guard are gone.
 * 14. The explicit unknown-state strings render: the license
 *     "not recorded" warning and the oil "no record" warning,
 *     plus the expired-license and overdue-oil states.
 * 15. The verified green-box claim still exists (it is now shown
 *     only when both states are verified, not removed).
 * 16. The new i18n keys exist in ar.json and en.json.
 * 17. The invariant entry exists exactly once in
 *     ARCHITECTURE_INVARIANTS.md.
 *
 * RED: run this spec BEFORE the helper exists — the import fails
 * (the module does not exist). After the helper lands, the
 * derivation cases pass but §13-§14 still fail until the modal is
 * reworked; only the full fix turns the spec green.
 *
 * Run with plain Node from `backend/` (NOT ts-node: the frontend
 * package is ESM, so ts-node's CJS loader refuses it):
 *   `node test/critical/van-fleet-license-oil-unknown-state.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively; the `.ts`
 * extensions on the imports below are what ESM resolution needs.
 * It is not in the `test:critical` chain in package.json: wiring
 * is a separate later step, like the other unwired van specs.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveLicenseState,
  deriveOilState,
  deriveVehicleMaintenanceSummary,
} from '../../../frontend/src/features/delivery-reps/components/vehicle-maintenance-state.ts';

const NEW_INV = 'INV-VAN-FLEET-MAINTENANCE-EXPLICIT-STATES';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '../../..');
const MODAL = path.join(REPO_ROOT, 'frontend/src/features/delivery-reps/components/VehicleMaintenanceModal.tsx');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');
const AR_LOCALE = path.join(REPO_ROOT, 'frontend/src/locales/ar.json');
const EN_LOCALE = path.join(REPO_ROOT, 'frontend/src/locales/en.json');

// Fixed "now" so the day-boundary cases are deterministic.
const NOW = new Date('2026-12-04T12:00:00.000Z');

function oilChange(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 1,
    vehicleId: 7,
    plateNumber: 'س 1234',
    odometerAtChange: 35000,
    oilType: 'تخليقي 10,000 كم',
    ratedKm: 10000,
    withFilter: true,
    alertKmBefore: 500,
    nextDueOdometer: 60000,
    cost: 0,
    status: 'active',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

function main(): void {
  // §1-§5: license derivation.
  assert.equal(deriveLicenseState(undefined, NOW), 'unknown', 'no expiry (undefined) is unknown');
  assert.equal(deriveLicenseState(null, NOW), 'unknown', 'no expiry (null) is unknown');
  assert.equal(deriveLicenseState('', NOW), 'unknown', 'no expiry (empty) is unknown');
  assert.equal(deriveLicenseState('not-a-date', NOW), 'unknown', 'unparseable expiry is unknown');
  assert.equal(deriveLicenseState('2020-01-01', NOW), 'expired', 'past expiry is expired');
  assert.equal(deriveLicenseState('2026-12-14', NOW), 'expiring-soon', '10 days out is expiring-soon');
  assert.equal(deriveLicenseState('2027-01-03', NOW), 'expiring-soon', '30 days out is expiring-soon');
  assert.equal(deriveLicenseState('2027-01-04', NOW), 'valid', '31 days out is valid');
  assert.equal(deriveLicenseState('2030-06-01', NOW), 'valid', 'far-future expiry is valid');
  console.log('  license derivation passed');

  // §6-§11: oil derivation (odometer 45000).
  assert.equal(deriveOilState([], 45000), 'unknown', 'no oil changes is unknown');
  assert.equal(
    deriveOilState([oilChange({ status: 'completed' }) as never], 45000),
    'unknown',
    'only completed changes is unknown',
  );
  const valid = deriveVehicleMaintenanceSummary(
    { licenseExpiresAt: '2030-06-01', currentOdometer: 45000 },
    [oilChange({}) as never],
    NOW,
  );
  assert.equal(valid.oil, 'valid', 'active change with 15000 km left is valid');
  assert.equal(valid.oilKmRemaining, 15000, 'valid case exposes the remaining kilometres');
  assert.equal(valid.oilNextDueOdometer, 60000, 'valid case exposes the next-due reading');
  assert.equal(
    deriveOilState([oilChange({ nextDueOdometer: 45400 }) as never], 45000),
    'due-soon',
    '400 km left (inside the 500 km alert window) is due-soon',
  );
  assert.equal(
    deriveOilState([oilChange({ nextDueOdometer: 45500 }) as never], 45000),
    'due-soon',
    'exactly 500 km left (alert boundary) is due-soon',
  );
  assert.equal(
    deriveOilState([oilChange({ nextDueOdometer: 45000 }) as never], 45000),
    'overdue',
    'at the due reading is overdue',
  );
  assert.equal(
    deriveOilState([oilChange({ nextDueOdometer: 40000 }) as never], 45000),
    'overdue',
    'past the due reading is overdue',
  );
  assert.equal(
    deriveOilState(
      [
        oilChange({ nextDueOdometer: 40000, createdAt: '2026-10-01T00:00:00.000Z' }),
        oilChange({ nextDueOdometer: 60000, createdAt: '2026-11-01T00:00:00.000Z' }),
      ] as never,
      45000,
    ),
    'valid',
    'the latest active change wins over an older overdue one',
  );
  assert.equal(
    deriveOilState([oilChange({ nextDueOdometer: 45400, alertKmBefore: 0 }) as never], 45000),
    'due-soon',
    'alertKmBefore 0 falls back to the 500 km default, like the backend engine',
  );
  console.log('  oil derivation passed');

  // §12: summary — allVerified needs BOTH states valid.
  const baseVehicle = { licenseExpiresAt: '2030-06-01', currentOdometer: 45000 };
  assert.equal(
    deriveVehicleMaintenanceSummary(baseVehicle, [oilChange({}) as never], NOW).allVerified,
    true,
    'valid license + valid oil is allVerified',
  );
  assert.equal(
    deriveVehicleMaintenanceSummary(
      { licenseExpiresAt: undefined, currentOdometer: 45000 },
      [oilChange({}) as never],
      NOW,
    ).allVerified,
    false,
    'unknown license clears allVerified even with valid oil',
  );
  assert.equal(
    deriveVehicleMaintenanceSummary(baseVehicle, [], NOW).allVerified,
    false,
    'unknown oil clears allVerified even with a valid license',
  );
  assert.equal(
    deriveVehicleMaintenanceSummary(
      { licenseExpiresAt: '2020-01-01', currentOdometer: 45000 },
      [oilChange({ nextDueOdometer: 40000 }) as never],
      NOW,
    ).allVerified,
    false,
    'expired license + overdue oil is not allVerified',
  );
  console.log('  summary passed');

  // §13-§15: modal source pins.
  const modalSrc = fs.readFileSync(MODAL, 'utf8');
  assert.ok(
    modalSrc.includes("from './vehicle-maintenance-state'"),
    'the modal must import the maintenance-state derivation',
  );
  assert.ok(modalSrc.includes('deriveVehicleMaintenanceSummary'), 'the modal must use deriveVehicleMaintenanceSummary');
  assert.ok(
    modalSrc.includes('maintenanceSummary.allVerified'),
    'the green box must be gated on maintenanceSummary.allVerified',
  );
  assert.ok(
    !modalSrc.includes('{vehicle.licenseExpiresAt && ('),
    'the old license banner guard (render only when a date exists) must be gone',
  );
  assert.ok(
    modalSrc.includes('تاريخ انتهاء الرخصة غير مسجل'),
    'the modal must render the license-not-recorded warning',
  );
  assert.ok(
    modalSrc.includes('لا يوجد سجل غيار زيت مسجل لهذه المركبة'),
    'the modal must render the no-oil-record warning',
  );
  assert.ok(modalSrc.includes('رخصة المركبة منتهية'), 'the modal must render the expired-license state');
  assert.ok(modalSrc.includes('غيار الزيت مستحق التغيير'), 'the modal must render the overdue-oil state');
  assert.ok(
    modalSrc.includes('غيار الزيت ساري ورخصة المركبة مجددة وصالحة.'),
    'the verified green-box claim must still exist (shown only when verified)',
  );
  console.log('  modal source pins passed');

  // §16: the new i18n keys exist in ar.json and en.json.
  for (const [label, file] of [
    ['ar', AR_LOCALE],
    ['en', EN_LOCALE],
  ] as const) {
    const locale = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      delivery_reps: { vehicle_maintenance_modal: Record<string, string> };
    };
    const modal = locale.delivery_reps.vehicle_maintenance_modal;
    for (const key of ['s87', 's88', 's89', 's90', 's91', 's92', 's93', 's94', 's95', 's96', 's97']) {
      assert.ok(
        typeof modal[key] === 'string' && modal[key].length > 0,
        `${label}.json vehicle_maintenance_modal must define ${key}`,
      );
    }
    assert.equal(
      modal.s87,
      label === 'ar' ? 'تاريخ انتهاء الرخصة غير مسجل' : 'License expiry date not recorded',
      `${label} s87 must be the license-not-recorded warning`,
    );
  }
  console.log('  locale pins passed');

  // §17: the invariant entry exists exactly once in
  // ARCHITECTURE_INVARIANTS.md (never quote another INV id
  // literally — the exactly-once guard counts occurrences).
  const invariants = fs.readFileSync(INVARIANTS, 'utf8');
  const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
  assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the new INV exactly once');
  console.log('  invariant pin passed');

  console.log('van fleet license/oil unknown-state checks passed');
}

main();
