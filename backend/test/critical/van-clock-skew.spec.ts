import assert from 'node:assert/strict';
import { checkVanDeviceClock, computeVanClockSkew } from '../../src/modules/delivery-reps/van-clock-skew.helper';
import { AUDIT_EVENT_CODES } from '../../src/core/audit/audit.service';
import { FmcgVisitExecutionEngine } from '../../src/modules/delivery-reps/fmcg-visit-execution.engine';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Owner case 2026-12-25: rep phone 2h behind the server at trip open.
const serverNow = new Date('2026-12-25T07:00:00.000Z'); // 09:00 Cairo
const device2hBehind = '2026-12-25T05:00:00.000Z'; // phone reads 07:00 Cairo

async function main() {
  // Pure skew: signed, threshold strictly beyond 5 minutes.
  assert.deepEqual(computeVanClockSkew(device2hBehind, serverNow), {
    clockSkewMinutes: -120,
    exceedsThreshold: true,
  });
  assert.deepEqual(computeVanClockSkew('2026-12-25T07:05:00.000Z', serverNow), {
    clockSkewMinutes: 5,
    exceedsThreshold: false,
  });
  assert.deepEqual(computeVanClockSkew('2026-12-25T06:54:00.000Z', serverNow), {
    clockSkewMinutes: -6,
    exceedsThreshold: true,
  });
  assert.equal(computeVanClockSkew(undefined, serverNow), null);
  assert.equal(computeVanClockSkew('not-a-date', serverNow), null);

  // Beyond threshold: radar DATE_CHANGE_ATTEMPT, wasBlocked=false,
  // skew + context in metadata; response carries the clock fields.
  const recorded: any[] = [];
  const result = await checkVanDeviceClock({
    deviceTime: device2hBehind,
    timezone: 'Africa/Cairo',
    context: 'trip-open',
    tenantId: 'tenant-1',
    accountId: 'account-1',
    repId: 7,
    tripId: 42,
    recordSuspicionEvent: async (p) => {
      recorded.push(p);
    },
    serverNow,
  });
  assert.equal(result.serverTime, serverNow.toISOString());
  assert.equal(result.timezone, 'Africa/Cairo');
  assert.equal(result.clockSkewMinutes, -120);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].eventCode, AUDIT_EVENT_CODES.VAN_SUSPICION_DATE_CHANGE_ATTEMPT);
  assert.equal(recorded[0].wasBlocked, false);
  assert.equal(recorded[0].repId, 7);
  assert.equal(recorded[0].tripId, 42);
  assert.equal(recorded[0].metadata.context, 'trip-open');
  assert.equal(recorded[0].metadata.clockSkewMinutes, -120);

  // Within threshold: no radar event, skew still reported.
  const quiet: any[] = [];
  const ok = await checkVanDeviceClock({
    deviceTime: '2026-12-25T07:02:00.000Z',
    timezone: 'Africa/Cairo',
    context: 'login',
    tenantId: 'tenant-1',
    repId: 7,
    recordSuspicionEvent: async (p) => {
      quiet.push(p);
    },
    serverNow,
  });
  assert.equal(ok.clockSkewMinutes, 2);
  assert.equal(quiet.length, 0);

  // No deviceTime (old build): fields still returned, skew null.
  const legacy = await checkVanDeviceClock({
    timezone: 'Africa/Cairo',
    context: 'login',
    tenantId: 'tenant-1',
    repId: 7,
    serverNow,
  });
  assert.equal(legacy.clockSkewMinutes, null);
  assert.equal(legacy.serverTime, serverNow.toISOString());

  // Radar failure never blocks the rep.
  const survived = await checkVanDeviceClock({
    deviceTime: device2hBehind,
    timezone: 'Africa/Cairo',
    context: 'login',
    tenantId: 'tenant-1',
    repId: 7,
    recordSuspicionEvent: async () => {
      throw new Error('radar down');
    },
    serverNow,
  });
  assert.equal(survived.clockSkewMinutes, -120);

  // Visit duration is real elapsed seconds, never a fabricated
  // default: 45s at the shop is 45, not a rounded "1 minute".
  assert.equal(
    FmcgVisitExecutionEngine.calculateDwellTimeSeconds('2026-12-25T07:00:00.000Z', '2026-12-25T07:00:45.000Z'),
    45,
  );
  // Average dwell counts only visits whose duration is known; a
  // direct sale without check-in (dwell_known=false) neither adds
  // a fake 60s nor drags the average.
  const metrics = FmcgVisitExecutionEngine.calculateStrikeRateMetrics([
    { has_sale: true, sale_amount: 100, dwell_time_seconds: 600 },
    { has_sale: true, sale_amount: 200, dwell_time_seconds: 0, dwell_known: false },
  ]);
  assert.equal(metrics.avgDwellTimeMinutes, 10);
  assert.equal(metrics.totalVisits, 2);
  // Source pin: the supervisor history must never fabricate a
  // 60-second dwell for a direct sale again.
  const historySource = readFileSync(
    resolve(
      __dirname,
      '../../src/modules/delivery-reps/services/van-field-execution/van-field-execution-history.slice.ts',
    ),
    'utf8',
  );
  assert.ok(!historySource.includes('dwell_time_seconds: 60'), 'fabricated 60s dwell is back');
  assert.ok(historySource.includes('dwell_known: false'), 'direct sale dwell must stay unknown');

  console.log('van clock skew tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
