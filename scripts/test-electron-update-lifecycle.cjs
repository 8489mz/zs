#!/usr/bin/env node
// Cheap release gate for the exact regression that left customer Electron running
// while a detached updater attempted to replace its ASAR-unpacked files.
// This is an invariant/source contract, NOT a substitute for a Windows EXE E2E test.
const { readFileSync } = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const electron = readFileSync(path.join(root, 'frontend/electron/main.cjs'), 'utf8');
const pgManager = readFileSync(path.join(root, 'frontend/electron/postgres-manager.cjs'), 'utf8');
const updater = readFileSync(path.join(root, 'portable/tools/launcher/scripts/ApplyAndRestart.ps1'), 'utf8');
const service = readFileSync(path.join(root, 'backend/src/modules/settings/services/offline-releases/offline-releases-apply.ts'), 'utf8')
  + readFileSync(path.join(root, 'backend/src/modules/settings/services/offline-releases/offline-releases-zip-version.ts'), 'utf8');

const updateHandler = electron.match(/backendProcess\.on\('exit',[\s\S]*?\n\s*}\);/)?.[0];
assert.ok(updateHandler, 'Electron backend exit event missing');
assert.match(updateHandler, /code === 0[\s\S]*?isForceClosing = true;\s*app\.quit\(\)/,
  'Controlled update exit must bypass the normal customer confirmation dialog');
assert.doesNotMatch(updateHandler, /code === 0[\s\S]*?isQuitting = true;\s*app\.quit\(\)/,
  'Setting isQuitting before before-quit skips PostgreSQL clean shutdown');
assert.match(electron, /app\.on\('before-quit',[\s\S]*?cleanShutdown\(\)/,
  'Before quit must invoke cleanShutdown to release bundled database and handles');
assert.match(electron, /ELECTRON_MAIN_PID: String\(process\.pid\)/,
  'Backend must get the Electron PID for exact process exit coordination');
assert.match(electron, /PG_DUMP_PATH:/,
  'Backend must receive bundled PG_DUMP_PATH for pre-migration backups');
assert.match(pgManager, /'stop', '-m', 'fast', '-w'/,
  'PostgreSQL stopServer must wait (-w) until database handles are released');

assert.doesNotMatch(service, /const psCommand = 'cmd\.exe'/,
  'Offline updater must not use cmd.exe /c start quoting and asynchronous shell handoff');
assert.match(service, /const psCommand = 'powershell\.exe'/,
  'Offline updater should start powershell.exe detached and check process creation');

const pidCount = (service.match(/electronMainPid: Number\(process\.env\.ELECTRON_MAIN_PID/g) || []).length;
assert.equal(pidCount, 3, 'All three update entry points must hand off parent Electron PID');
assert.match(updater, /Wait-Process -Id \$previousElectronPid -Timeout/,
  'Updater must wait for old Electron process exit, not assume fixed delay suffices');
assert.match(updater, /if \(Get-Process -Id \$previousElectronPid/,
  'Updater must abort rather than replacing locked executable files');
assert.match(updater, /Complete PostgreSQL cluster and authentication backup verified/,
  'Database credentials must be snapshotted with PostgreSQL cluster');
assert.match(updater, /Restored complete pre-update PostgreSQL cluster and credentials/,
  'Rollback must restore database credentials');
assert.match(updater, /New Electron release did not become healthy/,
  'Update should rollback after failed health check');
assert.match(updater, /Get-FileHash -Path \$zipPath -Algorithm SHA256/,
  'Downloaded patch must be authenticated before unpacking');
assert.match(updater, /Invoke-DownloadWithContentLength/,
  'Updater must verify Content-Length with download retries');
assert.match(updater, /Expand-ZipSafely/,
  'Updater must check every ZIP entry against Zip Slip before extracting');
assert.match(updater, /Invoke-AtomicSwapComponent/,
  'Updater must stage and swap live directories atomically');
assert.match(updater, /Invoke-WithFileLockRetry/,
  'Updater must retry transient Windows file locks (EBUSY/EPERM/Defender)');
assert.match(updater, /Resolve-DynamicBackendPort/,
  'Updater must re-read .backend_port dynamically during Electron readiness checks');
assert.match(updater, /updater\.log/,
  'Updater must write phased diagnostics to updater.log');
assert.match(updater, /updater-status\.json/,
  'Updater must persist structured updater-status.json for UI diagnostics');
console.log('Electron update lifecycle regression contracts passed.');
