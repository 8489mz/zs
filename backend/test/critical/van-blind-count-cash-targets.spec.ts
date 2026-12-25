import assert from 'node:assert/strict';
import { resolveVanBlindSettings } from '../../src/modules/delivery-reps/services/van-blind-settings.helper';

// Defaults: blind count ON, blind cash ON, targets shown.
assert.deepEqual(resolveVanBlindSettings({}), { blindCount: true, blindCash: true, showRepTargets: true });
// Legacy explicit off honoured for both sides until split keys set.
assert.deepEqual(resolveVanBlindSettings({ vanSettlementBlindMode: 'false' }), {
  blindCount: false,
  blindCash: false,
  showRepTargets: true,
});
// Split toggles independent; targets hide only when turned off.
assert.deepEqual(
  resolveVanBlindSettings({ vanBlindCountMode: true, vanBlindCashMode: false, vanShowRepTargets: false }),
  { blindCount: true, blindCash: false, showRepTargets: false },
);
assert.deepEqual(resolveVanBlindSettings({ vanSettlementBlindMode: false, vanBlindCashMode: true }), {
  blindCount: false,
  blindCash: true,
  showRepTargets: true,
});
console.log('van blind count/cash/targets tests passed');
