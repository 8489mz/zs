import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { computeGeofenceComplianceRate } from '../../src/modules/delivery-reps/rep-target.engine';

/**
 * INV-VAN-ROUTES-GEOFENCE-COMPLIANCE-RATE — the routes KPI card
 * must never show a 100% geofence rate it did not measure.
 *
 * GROUNDING (live supervisor sweep 2026-12-03, Round 9 P2 #12ii):
 * the backend never returned a rate at all — getSupervisorRouteKpis
 * sent only the within/outside counts — while the frontend rendered
 * `geofenceComplianceRate ?? 100`, so a tenant with no evaluated
 * visit (or no visits at all) showed "100%" as if every visit had
 * been verified inside the geofence.
 *
 * The rule: the rate is computed server-side over evaluated visits
 * only (within_geofence + outside_geofence). A visit with no rep GPS
 * or no shop coordinates is unevaluated — it is not a pass and not
 * a breach, it is excluded from the denominator and counted
 * separately as unevaluatedCount. When the denominator is 0 the
 * rate is null (never 0, never 100) and the frontend renders "—".
 */
describe('Routes geofence compliance rate (INV-VAN-ROUTES-GEOFENCE-COMPLIANCE-RATE)', () => {
  const within = { status: 'within_geofence' as const };
  const outside = { status: 'outside_geofence' as const };
  const noRepGps = { status: 'no_rep_gps' as const };
  const noCustomerGps = { status: 'no_customer_gps' as const };

  it('3 within / 1 outside evaluates to 75 over 4 evaluated visits', () => {
    const result = computeGeofenceComplianceRate([within, within, within, outside]);
    assert.equal(result.geofenceComplianceRate, 75);
    assert.equal(result.withinGeofenceCount, 3);
    assert.equal(result.outOfGeofenceCount, 1);
    assert.equal(result.unevaluatedCount, 0);
  });

  it('unevaluated visits are excluded from the denominator, not counted as passes or breaches', () => {
    const result = computeGeofenceComplianceRate([within, outside, noRepGps, noCustomerGps]);
    assert.equal(result.geofenceComplianceRate, 50);
    assert.equal(result.withinGeofenceCount, 1);
    assert.equal(result.outOfGeofenceCount, 1);
    assert.equal(result.unevaluatedCount, 2);
  });

  it('all visits unevaluated returns a null rate, never 100 and never 0', () => {
    const result = computeGeofenceComplianceRate([noRepGps, noCustomerGps, noRepGps]);
    assert.equal(result.geofenceComplianceRate, null);
    assert.equal(result.withinGeofenceCount, 0);
    assert.equal(result.outOfGeofenceCount, 0);
    assert.equal(result.unevaluatedCount, 3);
  });

  it('no visits at all returns a null rate with zero unevaluated', () => {
    const result = computeGeofenceComplianceRate([]);
    assert.equal(result.geofenceComplianceRate, null);
    assert.equal(result.withinGeofenceCount, 0);
    assert.equal(result.outOfGeofenceCount, 0);
    assert.equal(result.unevaluatedCount, 0);
  });

  it('all evaluated visits within is a real measured 100', () => {
    const result = computeGeofenceComplianceRate([within, within]);
    assert.equal(result.geofenceComplianceRate, 100);
    assert.equal(result.unevaluatedCount, 0);
  });

  it('all evaluated visits outside is 0', () => {
    const result = computeGeofenceComplianceRate([outside, outside, outside]);
    assert.equal(result.geofenceComplianceRate, 0);
    assert.equal(result.unevaluatedCount, 0);
  });

  it('the rate rounds to one decimal like the strike rate (2 of 3 is 66.7)', () => {
    const result = computeGeofenceComplianceRate([within, within, outside]);
    assert.equal(result.geofenceComplianceRate, 66.7);
  });

  it('a missing rep GPS and a missing shop GPS are both unevaluated, never a breach', () => {
    const onlyNoRep = computeGeofenceComplianceRate([within, noRepGps]);
    assert.equal(onlyNoRep.geofenceComplianceRate, 100);
    assert.equal(onlyNoRep.unevaluatedCount, 1);
    assert.equal(onlyNoRep.outOfGeofenceCount, 0);

    const onlyNoShop = computeGeofenceComplianceRate([outside, noCustomerGps]);
    assert.equal(onlyNoShop.geofenceComplianceRate, 0);
    assert.equal(onlyNoShop.unevaluatedCount, 1);
    assert.equal(onlyNoShop.withinGeofenceCount, 0);
  });
});
