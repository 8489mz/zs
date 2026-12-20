import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLOUD_ONLY_SCHEDULERS, isCloudOnlySchedulerEligible } from '../../src/config/scheduler-eligibility';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

for (const name of CLOUD_ONLY_SCHEDULERS) {
  assert.equal(isCloudOnlySchedulerEligible(name, 'SELF_CONTAINED'), false, `${name} must be off on desktop`);
  assert.equal(isCloudOnlySchedulerEligible(name, 'CLOUD_SAAS'), true, `${name} must run on cloud`);
}
const gated: Record<string, string> = {
  'owner-alert-scheduler': 'backend/src/core/owner-alerts/services/owner-alert-scheduler.service.ts',
  'owner-alert-outbox-worker': 'backend/src/core/owner-alerts/services/owner-alert-outbox-worker.service.ts',
  'marketplace-sync-repricing': 'backend/src/modules/storefront/services/marketplace-sync-repricing.service.ts',
  'storefront-reservation-scheduler':
    'backend/src/modules/storefront/services/storefront-reservation-scheduler.service.ts',
  'maritime-automation-scheduler': 'backend/src/modules/maritime-freight/maritime-automation-scheduler.service.ts',
  'telegram-alerts': 'backend/src/core/alerts/telegram-alerts.service.ts',
};
for (const [name, file] of Object.entries(gated)) {
  assert.ok(read(file).includes(`isCloudOnlySchedulerEligible('${name}')`), `${file} must gate ${name}`);
}
// Diagnostics lighter on desktop.
const diagnostics = read('backend/src/modules/settings/services/diagnostics-scheduler.service.ts');
assert.ok(diagnostics.includes('6 * 60 * 60 * 1000'), 'diagnostics interval must be lighter (6h)');
console.log('desktop-schedulers-isolation.spec: ok');
