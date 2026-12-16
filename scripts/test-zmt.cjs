#!/usr/bin/env node
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const core = require('./zmt-core.cjs');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'zmt-test-'));
}
function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function electronLayout(root) {
  write(path.join(root, 'ZSystems POS.exe'));
  write(path.join(root, 'resources/app.asar.unpacked/electron/backend/dist/main.js'), 'new-backend');
  write(path.join(root, 'resources/app.asar.unpacked/electron/backend/package.json'), JSON.stringify({ version: '2.0.0' }));
  write(path.join(root, 'resources/app.asar.unpacked/dist/index.html'), 'new-frontend');
  write(path.join(root, 'resources/app.asar.unpacked/dist/stale-only-new.js'), 'stale');
  write(path.join(root, 'runtime/data/PG_VERSION'), '17');
  write(path.join(root, 'runtime/data/current.txt'), 'current-data');
  write(path.join(root, 'runtime/postgres/bin/pg_ctl.exe'));
  write(path.join(root, 'runtime/postgres/bin/psql.exe'));
  fs.mkdirSync(path.join(root, 'runtime/logs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'runtime/run'), { recursive: true });
  fs.mkdirSync(path.join(root, 'runtime/backups'), { recursive: true });
  return core.detectLayout(root);
}
function completeBackup(layout, name = 'pre-update-v2.0.0-20261216-120000') {
  const backup = path.join(layout.backupsDir, name);
  write(path.join(backup, 'backend/dist/main.js'), 'old-backend');
  write(path.join(backup, 'backend/package.json'), JSON.stringify({ version: '1.0.0' }));
  write(path.join(backup, 'frontend/dist/index.html'), 'old-frontend');
  write(path.join(backup, 'postgres-data/PG_VERSION'), '17');
  write(path.join(backup, 'postgres-data/restored.txt'), 'restored-data');
  write(path.join(backup, 'postgres-auth.absent'), 'not-present-before-update');
  return backup;
}

test('process classification is scoped to this install and protects ZMT ancestry', () => {
  const root = tmp();
  const layout = electronLayout(root);
  const winRoot = 'D:\\Client A\\Z-ERP-Offline-v1.1.42-win-x64';
  const fakeLayout = { ...layout, installRoot: winRoot, runtimeDir: `${winRoot}\\runtime`, dataDir: `${winRoot}\\runtime\\data` };
  const processes = [
    { pid: 10, parentPid: 1, name: 'cmd.exe', executablePath: 'C:\\Windows\\System32\\cmd.exe', commandLine: 'cmd.exe /c zmt.bat' },
    { pid: 11, parentPid: 10, name: 'node.exe', executablePath: `${winRoot}\\runtime\\node\\node.exe`, commandLine: `"${winRoot}\\runtime\\node\\node.exe" "${winRoot}\\scripts\\zmt.cjs"` },
    { pid: 12, parentPid: 11, name: 'powershell.exe', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', commandLine: 'powershell -Command Get-CimInstance Win32_Process' },
    { pid: 20, parentPid: 1, name: 'ZSystems POS.exe', executablePath: `${winRoot}\\ZSystems POS.exe`, commandLine: `"${winRoot}\\ZSystems POS.exe"` },
    { pid: 21, parentPid: 20, name: 'ZSystems POS.exe', executablePath: `${winRoot}\\ZSystems POS.exe`, commandLine: `"${winRoot}\\ZSystems POS.exe" --type=renderer` },
    { pid: 22, parentPid: 20, name: 'ZSystems POS.exe', executablePath: `${winRoot}\\ZSystems POS.exe`, commandLine: `"${winRoot}\\resources\\app.asar.unpacked\\electron\\backend\\dist\\main.js"` },
    { pid: 23, parentPid: 20, name: 'powershell.exe', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', commandLine: `powershell -File "${winRoot}\\resources\\app.asar.unpacked\\electron\\kick-drawer.ps1"` },
    { pid: 30, parentPid: 1, name: 'postgres.exe', executablePath: `${winRoot}\\runtime\\postgres\\bin\\postgres.exe`, commandLine: `"${winRoot}\\runtime\\postgres\\bin\\postgres.exe" -D "${winRoot}\\runtime\\data"` },
    { pid: 40, parentPid: 1, name: 'electron.exe', executablePath: 'C:\\Other\\electron.exe', commandLine: 'C:\\Other\\electron.exe' },
    { pid: 41, parentPid: 1, name: 'ZSystems POS.exe', executablePath: 'E:\\Client B\\ZSystems POS.exe', commandLine: '"E:\\Client B\\ZSystems POS.exe"' },
    { pid: 42, parentPid: 1, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node C:\\work\\server.js' },
  ];
  const result = core.classifyProcesses(processes, fakeLayout, 11);
  assert.deepEqual(result.targets.map((p) => p.pid).sort((a, b) => a - b), [20, 21, 22, 23]);
  assert.deepEqual(result.database.map((p) => p.pid), [30]);
  assert.deepEqual(result.blockers, []);
  assert.ok(!result.targets.some((p) => [10, 11, 12, 40, 41, 42].includes(p.pid)));
});

test('portable relative backend entry and tracked system Node are this install targets', () => {
  const root = tmp();
  write(path.join(root, 'app/backend/dist/main.js'));
  write(path.join(root, 'app/frontend/index.html'));
  write(path.join(root, 'runtime/run/backend.pid'), '61');
  write(path.join(root, 'runtime/run/frontend.pid'), '62');
  const layout = core.detectLayout(root);
  const winRoot = 'D:\\Portable Shop';
  const fakeLayout = {
    ...layout,
    installRoot: winRoot,
    runtimeDir: `${winRoot}\\runtime`,
    dataDir: `${winRoot}\\runtime\\data`,
    backendDir: `${winRoot}\\app\\backend`,
  };
  const result = core.classifyProcesses([
    { pid: 60, parentPid: 1, name: 'node.exe', executablePath: `${winRoot}\\runtime\\node\\node.exe`, commandLine: `"${winRoot}\\runtime\\node\\node.exe" dist/main.js` },
    { pid: 61, parentPid: 1, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node dist/main.js' },
    { pid: 62, parentPid: 1, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node serve-frontend.mjs' },
    { pid: 63, parentPid: 1, name: 'node.exe', executablePath: 'C:\\Program Files\\nodejs\\node.exe', commandLine: 'node dist/main.js' },
  ], fakeLayout, 99);
  assert.deepEqual(result.targets.map((p) => p.pid).sort((a, b) => a - b), [60, 61, 62]);
});

test('updater and another ZMT instance are blockers, never force-close targets', () => {
  const layout = electronLayout(tmp());
  const winRoot = 'D:\\Shop\\ZSystems';
  const fakeLayout = { ...layout, installRoot: winRoot, runtimeDir: `${winRoot}\\runtime`, dataDir: `${winRoot}\\runtime\\data` };
  const result = core.classifyProcesses([
    { pid: 50, parentPid: 1, name: 'powershell.exe', executablePath: 'C:\\Windows\\powershell.exe', commandLine: `powershell -File "${winRoot}\\tools\\launcher\\scripts\\ApplyAndRestart.ps1"` },
    { pid: 51, parentPid: 1, name: 'node.exe', executablePath: `${winRoot}\\runtime\\node\\node.exe`, commandLine: `node "${winRoot}\\scripts\\zmt.cjs"` },
  ], fakeLayout, 99);
  assert.deepEqual(result.targets, []);
  assert.deepEqual(result.blockers.map((p) => p.pid), [50, 51]);
});

test('menu defaults to exit and blocks maintenance/rollback while app runs', () => {
  assert.equal(core.menuDecision('', true), 'exit');
  assert.equal(core.menuDecision('', false), 'exit');
  assert.equal(core.menuDecision('1', true), 'blocked-running');
  assert.equal(core.menuDecision('2', true), 'blocked-running');
  assert.equal(core.menuDecision('3', true), 'force-close');
  assert.equal(core.menuDecision('4', true), 'exit');
  assert.equal(core.menuDecision('9', false), 'invalid');
  assert.equal(core.confirmationDecision('yes-no', ''), false);
  assert.equal(core.confirmationDecision('yes-no', 'y'), true);
  assert.equal(core.confirmationDecision('rollback', 'y'), false);
  assert.equal(core.confirmationDecision('rollback', 'ROLLBACK'), true);
});

test('database config reads provisioned Electron credentials and portable env, with no fixed-drive fallback', () => {
  const root = tmp();
  const layout = electronLayout(root);
  const password = 'a'.repeat(48);
  const pending = 'b'.repeat(48);
  write(path.join(layout.dataDir, '.postgres-auth.json'), JSON.stringify({ password, pendingPassword: pending }));
  const electron = core.resolveDatabaseConfig(layout);
  assert.equal(electron.host, '127.0.0.1');
  assert.equal(electron.port, '5444');
  assert.equal(electron.database, 'zs_offline');
  assert.deepEqual(electron.passwordCandidates, [password, pending]);

  const portableRoot = tmp();
  write(path.join(portableRoot, 'config/.env.offline'), 'DB_HOST=127.0.0.1\nDB_PORT=8489\nDB_USER=postgres\nDB_PASSWORD=portable-secret\nDB_NAME=zs_offline\n');
  write(path.join(portableRoot, 'app/backend/dist/main.js'));
  write(path.join(portableRoot, 'app/frontend/index.html'));
  write(path.join(portableRoot, 'runtime/data/PG_VERSION'), '17');
  const portableLayout = core.detectLayout(portableRoot);
  assert.equal(portableLayout.kind, 'portable');
  assert.equal(portableLayout.frontendDir, path.join(portableRoot, 'app/frontend'));
  const portable = core.resolveDatabaseConfig(portableLayout);
  assert.equal(portable.port, '8489');
  assert.deepEqual(portable.passwordCandidates, ['portable-secret']);

  const coreSource = fs.readFileSync(path.join(ROOT, 'scripts/zmt-core.cjs'), 'utf8');
  assert.doesNotMatch(coreSource, /C:\\\\zn|D:\\\\zn/);
});

test('cleanup SQL only deletes from tables that exist', () => {
  const sql = core.buildCleanupSql(['sessions', 'auth_rate_limits']);
  assert.match(sql, /DELETE FROM sessions/);
  assert.match(sql, /DELETE FROM auth_rate_limits/);
  assert.doesNotMatch(sql, /operation_executions/);
});

test('maintenance verifies identity, checks every step, and stops only a cluster it started', async () => {
  const layout = electronLayout(tmp());
  write(path.join(layout.dataDir, '.postgres-auth.json'), JSON.stringify({ password: 'c'.repeat(48) }));
  const calls = [];
  const runner = (file, args) => {
    calls.push([path.basename(file), ...args].join(' '));
    const joined = args.join(' ');
    if (args.includes('status')) return { status: 3, stdout: '', stderr: 'not running' };
    if (joined.includes('SHOW data_directory')) return { status: 0, stdout: layout.dataDir + '\n', stderr: '' };
    if (joined.includes('pg_stat_activity')) return { status: 0, stdout: '0\n', stderr: '' };
    if (joined.includes('information_schema.tables')) return { status: 0, stdout: 'sessions\noperation_executions\nauth_rate_limits\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const result = await core.runMaintenance({ layout, runner, assertAppClosed: async () => {}, log: () => {} });
  assert.equal(result.ok, true);
  assert.ok(calls.some((c) => c.includes('VACUUM (ANALYZE)')));
  assert.ok(calls.some((c) => c.includes('REINDEX DATABASE')));
  assert.ok(calls.some((c) => c.includes('stop -m fast')));
  assert.ok(!calls.some((c) => c.includes('VACUUM FULL')));
});

test('maintenance failure is truthful and still stops a cluster it started', async () => {
  const layout = electronLayout(tmp());
  const calls = [];
  const runner = (file, args) => {
    const joined = args.join(' ');
    calls.push(joined);
    if (args.includes('status')) return { status: 3, stdout: '', stderr: '' };
    if (joined.includes('SHOW data_directory')) return { status: 0, stdout: layout.dataDir, stderr: '' };
    if (joined.includes('pg_stat_activity')) return { status: 0, stdout: '0', stderr: '' };
    if (joined.includes('information_schema.tables')) return { status: 0, stdout: 'sessions', stderr: '' };
    if (joined.includes('VACUUM')) return { status: 1, stdout: '', stderr: 'vacuum exploded' };
    return { status: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(
    core.runMaintenance({ layout, runner, assertAppClosed: async () => {}, log: () => {} }),
    /VACUUM.*vacuum exploded/,
  );
  assert.ok(calls.some((c) => c.includes('stop -m fast')));
  assert.ok(!calls.some((c) => c.includes('REINDEX DATABASE')));
});

test('maintenance refuses a different cluster or live client sessions', async () => {
  const layout = electronLayout(tmp());
  const wrongCluster = (file, args) => {
    const joined = args.join(' ');
    if (args.includes('status')) return { status: 0, stdout: '', stderr: '' };
    if (joined.includes('SHOW data_directory')) return { status: 0, stdout: 'D:\\Other\\runtime\\data', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(
    core.runMaintenance({ layout, runner: wrongCluster, assertAppClosed: async () => {}, log: () => {} }),
    /different PostgreSQL cluster/,
  );

  const liveSessions = (file, args) => {
    const joined = args.join(' ');
    if (args.includes('status')) return { status: 0, stdout: '', stderr: '' };
    if (joined.includes('SHOW data_directory')) return { status: 0, stdout: layout.dataDir, stderr: '' };
    if (joined.includes('pg_stat_activity')) return { status: 0, stdout: '2', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(
    core.runMaintenance({ layout, runner: liveSessions, assertAppClosed: async () => {}, log: () => {} }),
    /client session/,
  );
});

test('force close kills only classified targets, stops PostgreSQL safely, and verifies', async () => {
  const layout = electronLayout(tmp());
  let round = 0;
  const killed = [];
  const logs = [];
  const listProcesses = async () => {
    round += 1;
    if (round === 1) {
      return [
        { pid: 20, parentPid: 1, name: 'ZSystems POS.exe', executablePath: path.join(layout.installRoot, 'ZSystems POS.exe'), commandLine: '' },
        { pid: 21, parentPid: 20, name: 'ZSystems POS.exe', executablePath: path.join(layout.installRoot, 'ZSystems POS.exe'), commandLine: 'backend' },
        { pid: 30, parentPid: 1, name: 'postgres.exe', executablePath: path.join(layout.runtimeDir, 'postgres/bin/postgres.exe'), commandLine: '' },
      ];
    }
    return [];
  };
  const result = await core.executeForceClose({
    layout,
    selfPid: 99,
    listProcesses,
    killPid: async (pid) => killed.push(pid),
    stopPostgres: async () => ({ stopped: true, wasRunning: true }),
    sleep: async () => {},
    log: (line) => logs.push(line),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(killed, [21, 20]);
  assert.ok(logs.some((line) => line.includes('force-close')));
});

test('rollback validation rejects incomplete backups and selects latest complete pre-update backup', () => {
  const layout = electronLayout(tmp());
  const complete = completeBackup(layout, 'pre-update-v2.0.0-20261216-110000');
  const incomplete = path.join(layout.backupsDir, 'pre-update-v3.0.0-20261216-130000');
  write(path.join(incomplete, 'backend/dist/main.js'));
  write(path.join(layout.backupsDir, 'manual-copy/backend/dist/main.js'));
  const listed = core.listRollbackBackups(layout);
  assert.equal(listed.complete[0].path, complete);
  assert.equal(listed.complete[0].restoredVersion, '1.0.0');
  assert.equal(listed.incomplete.length, 1);
  assert.throws(() => core.validateRollbackBackup(layout, incomplete), /incomplete/);
});

test('rollback swaps code and database, removes stale files, snapshots current state, and verifies', async () => {
  const layout = electronLayout(tmp());
  write(path.join(layout.runDir, '.app_version'), '2.0.0');
  write(path.join(layout.runDir, '.update_pending'), '{"version":"3.0.0"}');
  const backup = completeBackup(layout);
  let verified = false;
  const result = await core.performRollback({
    layout,
    backupDir: backup,
    verifyRestored: async () => { verified = true; },
    log: () => {},
  });
  assert.equal(verified, true);
  assert.equal(fs.readFileSync(path.join(layout.backendDir, 'dist/main.js'), 'utf8'), 'old-backend');
  assert.equal(fs.readFileSync(path.join(layout.frontendDir, 'index.html'), 'utf8'), 'old-frontend');
  assert.equal(fs.existsSync(path.join(layout.frontendDir, 'stale-only-new.js')), false);
  assert.equal(fs.readFileSync(path.join(layout.dataDir, 'restored.txt'), 'utf8'), 'restored-data');
  assert.equal(fs.readFileSync(path.join(layout.runDir, '.app_version'), 'utf8').trim(), '1.0.0');
  assert.equal(fs.existsSync(path.join(layout.runDir, '.update_pending')), false);
  assert.equal(fs.readFileSync(path.join(result.snapshotDir, 'backend/dist/main.js'), 'utf8'), 'new-backend');
  assert.equal(fs.readFileSync(path.join(result.snapshotDir, 'postgres-data/current.txt'), 'utf8'), 'current-data');
});

test('rollback verification failure restores the pre-rollback snapshot', async () => {
  const layout = electronLayout(tmp());
  write(path.join(layout.runDir, '.app_version'), '2.0.0');
  const backup = completeBackup(layout);
  await assert.rejects(
    core.performRollback({
      layout,
      backupDir: backup,
      verifyRestored: async () => { throw new Error('database did not open'); },
      log: () => {},
    }),
    /database did not open.*pre-rollback state restored/i,
  );
  assert.equal(fs.readFileSync(path.join(layout.backendDir, 'dist/main.js'), 'utf8'), 'new-backend');
  assert.equal(fs.readFileSync(path.join(layout.frontendDir, 'index.html'), 'utf8'), 'new-frontend');
  assert.equal(fs.readFileSync(path.join(layout.dataDir, 'current.txt'), 'utf8'), 'current-data');
  assert.equal(fs.readFileSync(path.join(layout.runDir, '.app_version'), 'utf8').trim(), '2.0.0');
});

test('root and portable ZMT copies stay identical and packaging carries every file', () => {
  for (const [rootFile, portableFile] of [
    ['zmt.bat', 'portable/zmt.bat'],
    ['scripts/zmt.cjs', 'portable/scripts/zmt.cjs'],
    ['scripts/zmt-core.cjs', 'portable/scripts/zmt-core.cjs'],
    ['scripts/zmt.ps1', 'portable/scripts/zmt.ps1'],
  ]) {
    assert.equal(
      fs.readFileSync(path.join(ROOT, rootFile), 'utf8'),
      fs.readFileSync(path.join(ROOT, portableFile), 'utf8'),
      `${rootFile} drifted from ${portableFile}`,
    );
  }
  const bat = fs.readFileSync(path.join(ROOT, 'zmt.bat'), 'utf8');
  assert.match(bat, /EnableDelayedExpansion/);
  assert.match(bat, /!ERRORLEVEL!/);
  assert.ok(bat.indexOf('runtime\\node\\node.exe') < bat.indexOf('where node'), 'bundled Node must be preferred');
  const frontendPkg = fs.readFileSync(path.join(ROOT, 'frontend/package.json'), 'utf8');
  assert.match(frontendPkg, /scripts\/zmt-core\.cjs/);
  const patchBuilder = fs.readFileSync(path.join(ROOT, 'scripts/build-update-patch.cjs'), 'utf8');
  assert.match(patchBuilder, /zmt-core\.cjs/);
  const releaseBuilder = fs.readFileSync(path.join(ROOT, 'scripts/build-electron-release.cjs'), 'utf8');
  assert.match(releaseBuilder, /scripts\/zmt-core\.cjs/);
});

test('console labels are readable English and PowerShell fallback carries the same safeguards', () => {
  const cjs = fs.readFileSync(path.join(ROOT, 'scripts/zmt.cjs'), 'utf8');
  const ps1 = fs.readFileSync(path.join(ROOT, 'scripts/zmt.ps1'), 'utf8');
  for (const label of [
    '[1] Database Maintenance (VACUUM ANALYZE + REINDEX)',
    '[2] Emergency Rollback to Previous Version',
    '[3] Force Close ZSystems',
    '[4] Exit',
  ]) {
    assert.ok(cjs.includes(label), `zmt.cjs missing ${label}`);
    assert.ok(ps1.includes(label), `zmt.ps1 missing ${label}`);
  }
  for (const marker of ['.postgres-auth.json', 'SHOW data_directory', 'pg_stat_activity', 'ROLLBACK', 'pre-zmt-rollback', 'postgres-data', 'Force Close ZSystems']) {
    assert.ok(ps1.includes(marker), `zmt.ps1 missing safeguard ${marker}`);
  }
  assert.doesNotMatch(cjs + ps1, /VACUUM FULL/);
});
