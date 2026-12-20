import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  countMatchingComponents,
  componentHashesPresent,
} from '../../src/modules/activation/utils/machine-fingerprint';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

// 2-of-3 live components: one replaced part still matches, two do not.
const live = { machineGuid: 'A'.repeat(64), boardBios: 'B'.repeat(64), disk: 'C'.repeat(64) };
assert.equal(countMatchingComponents({ ...live, disk: 'D'.repeat(64) }, live), 2);
assert.equal(
  countMatchingComponents({ machineGuid: live.machineGuid, boardBios: 'E'.repeat(64), disk: 'F'.repeat(64) }, live),
  1,
);
assert.equal(componentHashesPresent(live), 3);
assert.equal(componentHashesPresent(undefined), 0);

// Frontend holds no license check and no fixed salt.
const feActivation = read('frontend/src/lib/activation.ts');
assert.ok(!/SECRET_SALT|verifyLicense|generateLicenseKey/.test(feActivation), 'FE activation must not check licenses');
const guard = read('frontend/src/shared/components/ActivationGuard.tsx');
assert.ok(
  !/verifyLicense|localStorage|getHardwareId/.test(guard),
  'ActivationGuard must be backend-gated pass-through',
);

// Backend is the only verifier: signature + HWID + monotonic, every status/boot.
const service = read('backend/src/modules/activation/activation.service.ts');
for (const needle of [
  'verifyStoredRecord',
  'resolveMonotonicNow',
  'monotonicLastSeenAt',
  'onModuleInit',
  'ACTIVATION_ENFORCED',
  'EMBEDDED_ACTIVATION_PUBLIC_KEY',
  'countMatchingComponents',
  'plan',
  'maxBranches',
  'maxDevices',
]) {
  assert.ok(service.includes(needle), `activation service must include ${needle}`);
}
assert.ok(service.includes('execFileSync'), 'registry monotonic must use execFileSync (no shell)');

// Electron never stores hardwareId/license; live id only, regex-validated.
const main = read('frontend/electron/main.cjs');
assert.ok(
  !main.includes('writeRegistryLicense') && !main.includes('ZSystemsLicense'),
  'electron must not store license/hardwareId',
);
assert.ok(main.includes('LICENSE_CODE_REGEX'), 'electron must regex-validate license codes');
assert.ok(!/execSync\(/.test(main), 'electron main must not use shell execSync');

// Studio issues the same payload shape (plan/features/branches/devices/components).
const studio = read('tools/activation-studio/index.mjs');
for (const needle of ['componentHashes', 'maxBranches', 'maxDevices', 'features', 'ed25519', 'RSA-SHA256']) {
  assert.ok(studio.includes(needle), `activation-studio must include ${needle}`);
}
console.log('desktop-licensing-hardening.spec: ok');
