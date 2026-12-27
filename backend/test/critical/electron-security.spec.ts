import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const shell = read('frontend/electron/main.cjs');
// Window settings and secrets live in their own modules; the shell must use them.
assert.ok(shell.includes("require('./window-security.cjs')"), 'main must use the shared window settings');
assert.equal(shell.match(/webPreferences: appWebPreferences\(currentConfig\)/g)?.length, 2, 'both app windows');
assert.equal(shell.match(/guardAppWindow\((mainWindow|subWin), \{ shell \}\)/g)?.length, 2, 'both app windows');
assert.ok(shell.includes('loadOrCreateSecrets({ dataDir, safeStorage })'), 'main must use the secrets module');
const main = [shell, read('frontend/electron/window-security.cjs'), read('frontend/electron/install-secrets.cjs')].join(
  '\n',
);

assert.ok(main.includes('sandbox: true'), 'windows must be sandboxed');
assert.ok(
  main.includes('devTools: isDevelopment()') && main.includes("NODE_ENV === 'development'"),
  'devTools dev only',
);
assert.ok(main.includes("'F12'"), 'F12 must be blocked in production');
assert.ok(main.includes('will-navigate') && main.includes('setWindowOpenHandler'), 'navigation handlers must exist');
// The hidden print window lives in the silent printer; the shell must use it.
assert.ok(shell.includes('createSilentPrinter('), 'main must use the silent printer');
assert.ok(!shell.includes('webContents.print('), 'main must not print outside the silent printer');
assert.match(
  read('frontend/electron/silent-print.cjs'),
  /sandbox: true, javascript: false/,
  'print window must be sandboxed with javascript disabled',
);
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
assert.ok(!/developerMasterPassword[^\n]*\|\| '/.test(main), 'no fixed developer password fallback');
// ETA signer + bridge pairing/CORS, Android env signing.
const eta = read('tools/zs-eta-signer/server.js');
assert.ok(!eta.includes("Allow-Origin', '*'"), 'eta signer must not use wildcard CORS');
assert.ok(eta.includes('ZS_ETA_PAIRING_TOKEN'), 'eta signer pairing token must exist');
// The shipped C# signer must enforce the same closure as server.js: the
// invariant claim covers the exe source, not only the Node fallback.
const etaCs = read('tools/zs-eta-signer/Program.cs');
assert.ok(!etaCs.includes('"Access-Control-Allow-Origin", "*"'), 'eta signer exe must not use wildcard CORS');
assert.ok(etaCs.includes('ZS_ETA_PAIRING_TOKEN'), 'eta signer exe pairing token must exist');
assert.ok(etaCs.includes('ZS_ETA_ALLOWED_ORIGINS'), 'eta signer exe origin allowlist must exist');
assert.ok(etaCs.includes('IsTrustedOrigin'), 'eta signer exe must gate on trusted origins');
// No shipped default credentials / dev-machine paths (Axis3 leftovers).
const firstRun = read('frontend/src/features/activation/hooks/useFirstRunSetupPageController.ts');
assert.ok(!firstRun.includes('infoadmin'), 'first-run setup must not prefill a default admin password');
for (const tpl of ['portable/config/.env.offline.template']) {
  assert.ok(/^DB_PASSWORD=\s*$/m.test(read(tpl)), `${tpl} must ship a blank DB_PASSWORD`);
}
for (const tpl of ['backend/.env.example', 'backend/.env.development.example']) {
  assert.ok(/^DATABASE_PASSWORD=\s*$/m.test(read(tpl)), `${tpl} must ship a blank DATABASE_PASSWORD`);
}
const applyPs1 = read('portable/tools/launcher/scripts/ApplyAndRestart.ps1');
assert.ok(!applyPs1.includes('D:\\zn'), 'update apply must not fall back to a dev-machine path');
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
// electron-builder 26 rejects signingHashAlgorithms directly under win;
// it belongs under win.signtoolOptions (owner 1.1.43 build failure).
assert.ok(!('signingHashAlgorithms' in pkg.build.win), 'signingHashAlgorithms must not sit directly under build.win');
assert.deepEqual(
  pkg.build.win.signtoolOptions?.signingHashAlgorithms,
  ['sha256'],
  'signingHashAlgorithms must live under build.win.signtoolOptions',
);
// The offline-releases passcodes page must be reachable from the SaaS
// sidebar, not only by direct URL: every saas-group variant lists its
// key, and the key resolves to the platform-only routes entry.
const sidebarGroups = read('frontend/src/shared/layout/app-shell/use-sidebar-groups.ts');
const saasGroupLists = sidebarGroups.match(/key: 'saas-group'/g) || [];
const offlineReleasesKeys = sidebarGroups.match(/'saas-admin-offline-releases'/g) || [];
assert.ok(saasGroupLists.length > 0, 'sidebar must define saas-group variants');
assert.equal(
  offlineReleasesKeys.length,
  saasGroupLists.length,
  'every saas-group variant must list saas-admin-offline-releases',
);
const saasRoutes = read('frontend/src/features/saas-admin/routes.tsx');
assert.ok(
  saasRoutes.includes("key: 'saas-admin-offline-releases'") &&
    saasRoutes.includes("to: '/saas-admin/offline-releases'") &&
    saasRoutes.includes('platformOnly: true'),
  'saas-admin-offline-releases must resolve to the platform-only routes entry',
);
console.log('electron-security.spec: ok');
