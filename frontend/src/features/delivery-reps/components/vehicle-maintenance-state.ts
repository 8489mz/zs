/*
 * Vehicle maintenance explicit states (Round 9 P2 #14).
 *
 * The maintenance modal used to treat the absence of alerts as proof
 * of validity: with no expiry date recorded the backend emits no
 * license alert, and with no oil change ever recorded it emits no
 * oil alert — yet the modal showed a hardcoded green box claiming
 * the oil was valid and the license renewed and valid. Nothing had
 * measured either fact.
 *
 * This module is the single source for the two states, mirroring
 * the backend alert engine (van-fleet-maintenance.slice.ts) so the
 * modal and the alert list can never disagree:
 * - license: the 30-day warning window (expired at/below 0 days
 *   remaining, expiring-soon at/below 30 days).
 * - oil: the latest active change by createdAt; overdue at/below 0
 *   km remaining, due-soon at/below alertKmBefore (default 500 km).
 *
 * A state is claimed 'valid' only from a measured fact — a future
 * expiry date, or an active oil change whose next-due reading is
 * still ahead of the odometer. Anything unmeasured is 'unknown',
 * never valid. Pure functions, no imports at runtime (type-only
 * imports); imported identically by the modal and by the backend
 * pinning spec.
 */

import type { FleetVehicle } from '../api/van-sales/van-sales-types-a';
import type { FleetOilChangeRecord } from '../api/van-sales/van-sales-types-c';

export type VehicleLicenseState = 'unknown' | 'valid' | 'expiring-soon' | 'expired';
export type VehicleOilState = 'unknown' | 'valid' | 'due-soon' | 'overdue';

export interface VehicleMaintenanceSummary {
  license: VehicleLicenseState;
  oil: VehicleOilState;
  /** True only when the license AND the oil are both measured valid. */
  allVerified: boolean;
  /** Next-due odometer of the active oil change, or null when there is none. */
  oilNextDueOdometer: number | null;
  /** Kilometres left until the active oil change is due, or null when there is none. */
  oilKmRemaining: number | null;
}

/** Days before expiry at which the backend raises the license warning. */
const LICENSE_EXPIRY_WARNING_DAYS = 30;

export function deriveLicenseState(
  licenseExpiresAt: string | null | undefined,
  now: Date = new Date(),
): VehicleLicenseState {
  if (!licenseExpiresAt) return 'unknown';
  const expiry = new Date(licenseExpiresAt);
  if (Number.isNaN(expiry.getTime())) return 'unknown';
  const diffDays = Math.ceil((expiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return 'expired';
  if (diffDays <= LICENSE_EXPIRY_WARNING_DAYS) return 'expiring-soon';
  return 'valid';
}

function latestActiveOilChange(
  oilChanges: ReadonlyArray<FleetOilChangeRecord>,
): FleetOilChangeRecord | undefined {
  const active = oilChanges.filter((oc) => oc.status === 'active');
  active.sort(
    (a, b) => (new Date(b.createdAt).getTime() || 0) - (new Date(a.createdAt).getTime() || 0),
  );
  return active[0];
}

export function deriveOilState(
  oilChanges: ReadonlyArray<FleetOilChangeRecord>,
  currentOdometer: number,
): VehicleOilState {
  const active = latestActiveOilChange(oilChanges);
  if (!active) return 'unknown';
  const kmRemaining = Number(active.nextDueOdometer) - Number(currentOdometer || 0);
  if (kmRemaining <= 0) return 'overdue';
  if (kmRemaining <= Number(active.alertKmBefore || 500)) return 'due-soon';
  return 'valid';
}

export function deriveVehicleMaintenanceSummary(
  vehicle: Pick<FleetVehicle, 'licenseExpiresAt' | 'currentOdometer'>,
  oilChanges: ReadonlyArray<FleetOilChangeRecord>,
  now: Date = new Date(),
): VehicleMaintenanceSummary {
  const license = deriveLicenseState(vehicle.licenseExpiresAt, now);
  const active = latestActiveOilChange(oilChanges);
  const oilKmRemaining =
    active === undefined
      ? null
      : Number(active.nextDueOdometer) - Number(vehicle.currentOdometer || 0);
  const oil = deriveOilState(oilChanges, vehicle.currentOdometer);
  return {
    license,
    oil,
    allVerified: license === 'valid' && oil === 'valid',
    oilNextDueOdometer: active === undefined ? null : Number(active.nextDueOdometer),
    oilKmRemaining,
  };
}
