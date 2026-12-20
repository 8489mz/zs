import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const main = read('frontend/electron/main.cjs');

assert.ok(main.includes('sandbox: true'), 'windows must be sandboxed');
assert.ok(main.includes("devTools: process.env.NODE_ENV === 'development'"), 'devTools dev only');
assert.ok(main.includes("'F12'"), 'F12 must be blocked in production');
assert.ok(main.includes('will-navigate') && main.includes('setWindowOpenHandler'), 'navigation handlers must exist');
assert.ok(main.includes('javascript: false'), 'print window must disable javascript');
assert.ok(
  main.includes('safeStorage') && main.includes('icacls'),
  'secrets via safeStorage/DPAPI with icacls fallback',
);
assert.ok(main.includes('PROGRAMDATA'), 'data dir must fall back to ProgramData when not writable');
assert.ok(
  main.includes('allow-lan-firewall') && main.includes('profile=private'),
  'firewall Private button IPC must exist',
);
assert.ok(main.includes('isPrivateLan'), 'drawer kick must validate LAN host');
// No fixed fallback secrets shipped in electron.
assert.ok(
  !/developerMasterPassword = developerMasterPassword \|\| '/.test(main),
  'no fixed developer password fallback',
);
// ETA signer + bridge pairing/CORS, Android env signing.
const eta = read('tools/zs-eta-signer/server.js');
assert.ok(!eta.includes("Allow-Origin', '*'"), 'eta signer must not use wildcard CORS');
assert.ok(eta.includes('ZS_ETA_PAIRING_TOKEN'), 'eta signer pairing token must exist');
const bridge = read('tools/z-systems-bridge/src/server/bridge-server.js');
assert.ok(bridge.includes('ZS_BRIDGE_PAIRING_TOKEN'), 'bridge pairing token must exist');
for (const f of ['android-app/build.ps1', 'android-app-lite/build.ps1']) {
  const ps1 = read(f);
  assert.ok(ps1.includes('ZS_ANDROID_KEYSTORE_PASSWORD'), `${f} signing password must come from env`);
  assert.ok(!/pass:[A-Za-z0-9]/.test(ps1), `${f} must not hardcode signing password`);
}
// Build output exclusions + NSIS cert-ready config.
const pkg = JSON.parse(read('frontend/package.json'));
const filters = JSON.stringify(pkg.build);
for (const needle of ['pgAdmin', 'StackBuilder', 'nsis', 'signingHashAlgorithms']) {
  assert.ok(filters.includes(needle), `build config must include ${needle}`);
}
console.log('electron-security.spec: ok');
