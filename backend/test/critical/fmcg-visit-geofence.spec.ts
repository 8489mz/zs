import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FmcgVisitExecutionEngine } from '../../src/modules/delivery-reps/fmcg-visit-execution.engine';

/**
 * INV-VAN-GEOFENCE-NO-COORDS — geofence without shop coordinates is
 * not a pass.
 *
 * GROUNDING (live supervisor sweep 2026-12-03): a shop with NO
 * coordinates showed geofence "مطابق (0م)" in the supervisor visits
 * table. The engine returned isValid:true at distance 0 for
 * unmapped shops, the visit row dropped the isUnmappedCustomer
 * flag, and direct (unlinked) field sales hardcoded valid/0 — so
 * the display had no way to tell "verified at the shop" from
 * "never checked".
 *
 * The rule: no shop coordinates => isValid:false, distanceMeters:
 * null (never 0 — 0 renders as a verified pass), and
 * isUnmappedCustomer:true so the caller persists the flag and the
 * UI renders "بدون إحداثيات للمحل". Unknown is not a breach: the
 * unmapped flag is what keeps the fraud radar from treating it as
 * a geofence violation.
 */
describe('FMCG visit geofence without shop coordinates (INV-VAN-GEOFENCE-NO-COORDS)', () => {
  const repLat = 30.05;
  const repLng = 31.24;

  it('a shop with null coordinates is NOT a pass: invalid, null distance, unmapped flag set', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(null, null, repLat, repLng, 300);
    assert.equal(result.isValid, false);
    assert.equal(result.distanceMeters, null);
    assert.equal(result.isUnmappedCustomer, true);
  });

  it('a shop with undefined coordinates is NOT a pass', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(undefined, undefined, repLat, repLng, 300);
    assert.equal(result.isValid, false);
    assert.equal(result.distanceMeters, null);
    assert.equal(result.isUnmappedCustomer, true);
  });

  it('a shop with only one coordinate is NOT a pass', () => {
    const latOnly = FmcgVisitExecutionEngine.evaluateGeofence(30.05, null, repLat, repLng, 300);
    assert.equal(latOnly.isValid, false);
    assert.equal(latOnly.distanceMeters, null);
    assert.equal(latOnly.isUnmappedCustomer, true);

    const lngOnly = FmcgVisitExecutionEngine.evaluateGeofence(null, 31.24, repLat, repLng, 300);
    assert.equal(lngOnly.isValid, false);
    assert.equal(lngOnly.distanceMeters, null);
    assert.equal(lngOnly.isUnmappedCustomer, true);
  });

  it('a shop with NaN coordinates is NOT a pass', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(Number('x'), Number('y'), repLat, repLng, 300);
    assert.equal(result.isValid, false);
    assert.equal(result.distanceMeters, null);
    assert.equal(result.isUnmappedCustomer, true);
  });

  it('an unmapped shop is not a pass even when the rep has no GPS either', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(null, null, null, null, 300);
    assert.equal(result.isValid, false);
    assert.equal(result.distanceMeters, null);
    assert.equal(result.isUnmappedCustomer, true);
  });

  it('a mapped shop with the rep on site still passes, with a real measured distance', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(30.05, 31.24, 30.0504, 31.24, 300);
    assert.equal(result.isValid, true);
    assert.equal(result.isUnmappedCustomer, false);
    assert.ok(typeof result.distanceMeters === 'number' && result.distanceMeters < 300);
  });

  it('a mapped shop with the rep far away still fails as a breach, with a real distance', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(30.05, 31.24, 30.0555, 31.24, 300);
    assert.equal(result.isValid, false);
    assert.equal(result.isUnmappedCustomer, false);
    assert.ok(typeof result.distanceMeters === 'number' && result.distanceMeters > 300);
  });

  it('a mapped shop with no rep GPS fails but is NOT unmapped (missing rep GPS is not a missing shop)', () => {
    const result = FmcgVisitExecutionEngine.evaluateGeofence(30.05, 31.24, null, null, 300);
    assert.equal(result.isValid, false);
    assert.equal(result.isUnmappedCustomer, false);
  });
});
