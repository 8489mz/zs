'use strict';
const fs = require('fs');
const path = require('path');

function normalizeWinPath(value) {
  return String(value || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}
function isPathInside(candidate, root) {
  const c = normalizeWinPath(candidate);
  const r = normalizeWinPath(root);
  return Boolean(c && r && (c === r || c.startsWith(r + '\\')));
}
function exists(file) {
  try { return fs.existsSync(file); } catch { return false; }
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function timestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function detectLayout(baseDir) {
  const base = path.resolve(baseDir);
  let kind = 'electron';
  let installRoot = base;
  const electronMarkers = exists(path.join(base, 'ZSystems POS.exe'))
    || exists(path.join(base, 'resources', 'app.asar.unpacked'));
  const portableMarkers = exists(path.join(base, 'app', 'backend'))
    || exists(path.join(base, 'config', '.env.offline.template'))
    || exists(path.join(base, 'config', '.env.offline'));
  if (!electronMarkers && portableMarkers) {
    kind = 'portable';
  } else if (!electronMarkers && !portableMarkers
    && (exists(path.join(base, 'portable', 'runtime')) || exists(path.join(base, 'portable', 'config')))) {
    // Repository checkout: the portable bundle source lives under portable/.
    // Never fall back to a fixed drive path belonging to another install.
    kind = 'portable';
    installRoot = path.join(base, 'portable');
  }
  const runtimeDir = path.join(installRoot, 'runtime');
  const backendDir = kind === 'electron'
    ? path.join(installRoot, 'resources', 'app.asar.unpacked', 'electron', 'backend')
    : path.join(installRoot, 'app', 'backend');
  const frontendDir = kind === 'electron'
    ? path.join(installRoot, 'resources', 'app.asar.unpacked', 'dist')
    : path.join(installRoot, 'app', 'frontend');
  return {
    kind,
    baseDir: base,
    installRoot,
    runtimeDir,
    dataDir: path.join(runtimeDir, 'data'),
    logsDir: path.join(runtimeDir, 'logs'),
    runDir: path.join(runtimeDir, 'run'),
    backupsDir: path.join(runtimeDir, 'backups'),
    postgresBinDir: path.join(runtimeDir, 'postgres', 'bin'),
    backendDir,
    frontendDir,
    exePath: path.join(installRoot, 'ZSystems POS.exe'),
    configPath: path.join(installRoot, 'config', '.env.offline'),
    configTemplatePath: path.join(installRoot, 'config', '.env.offline.template'),
  };
}

function parseEnvFile(file) {
  const values = {};
  if (!exists(file)) return values;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    values[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^"|"$/g, '');
  }
  return values;
}

function readPgCredentials(layout) {
  const dataAuth = path.join(layout.dataDir, '.postgres-auth.json');
  const legacyAuth = path.join(layout.runtimeDir, '.postgres-auth.json');
  const authPath = exists(dataAuth) ? dataAuth : (exists(legacyAuth) ? legacyAuth : null);
  if (!authPath) return null;
  let auth;
  try {
    auth = readJson(authPath);
  } catch (error) {
    throw new Error(`PostgreSQL credential file is corrupted: ${authPath} (${error.message})`);
  }
  const valid = (value) => value === 'postgres' || /^[a-f0-9]{48}$/.test(String(value || ''));
  if (!valid(auth.password)) {
    throw new Error(`PostgreSQL credential file is invalid: ${authPath}`);
  }
  const candidates = [auth.password];
  if (auth.pendingPassword) {
    if (!/^[a-f0-9]{48}$/.test(String(auth.pendingPassword))) {
      throw new Error(`PostgreSQL pending credential is invalid: ${authPath}`);
    }
    if (!candidates.includes(auth.pendingPassword)) candidates.push(auth.pendingPassword);
  }
  return { authPath, passwordCandidates: candidates };
}

function resolveDatabaseConfig(layout) {
  const credentials = readPgCredentials(layout);
  if (layout.kind === 'electron' || credentials) {
    return {
      host: '127.0.0.1',
      port: '5444',
      user: 'postgres',
      database: 'zs_offline',
      passwordCandidates: credentials ? credentials.passwordCandidates : ['postgres'],
      credentialSource: credentials ? credentials.authPath : 'legacy-default',
    };
  }
  const env = exists(layout.configPath)
    ? parseEnvFile(layout.configPath)
    : parseEnvFile(layout.configTemplatePath);
  const host = env.DB_HOST || '127.0.0.1';
  const port = env.DB_PORT || '5432';
  const user = env.DB_USER || 'postgres';
  const database = env.DB_NAME || 'zs_offline';
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(`ZMT only maintains this install's local PostgreSQL cluster; configured DB_HOST is ${host}`);
  }
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error(`Invalid DB_PORT in portable config: ${port}`);
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(user) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(database)) {
    throw new Error('Invalid DB_USER or DB_NAME in portable config');
  }
  return {
    host: '127.0.0.1',
    port,
    user,
    database,
    passwordCandidates: [env.DB_PASSWORD || 'postgres'],
    credentialSource: exists(layout.configPath) ? layout.configPath : layout.configTemplatePath,
  };
}

function processField(processInfo, names) {
  for (const name of names) {
    if (processInfo[name] !== undefined && processInfo[name] !== null) return processInfo[name];
  }
  return '';
}
function normalizeProcess(processInfo) {
  return {
    pid: Number(processField(processInfo, ['pid', 'ProcessId', 'processId'])),
    parentPid: Number(processField(processInfo, ['parentPid', 'ParentProcessId', 'parentProcessId'])),
    name: String(processField(processInfo, ['name', 'Name']) || ''),
    executablePath: String(processField(processInfo, ['executablePath', 'ExecutablePath']) || ''),
    commandLine: String(processField(processInfo, ['commandLine', 'CommandLine']) || ''),
  };
}

function trackedPortablePids(layout) {
  const pids = new Set();
  if (!layout || !layout.runDir) return pids;
  for (const name of ['backend.pid', 'frontend.pid']) {
    try {
      const pid = Number(fs.readFileSync(path.join(layout.runDir, name), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    } catch {}
  }
  return pids;
}

function classifyProcesses(processes, layout, selfPid) {
  const list = processes.map(normalizeProcess).filter((p) => p.pid > 0);
  const trackedPids = trackedPortablePids(layout);
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const protectedPids = new Set();
  let cursor = byPid.get(Number(selfPid));
  while (cursor && !protectedPids.has(cursor.pid)) {
    protectedPids.add(cursor.pid);
    cursor = byPid.get(cursor.parentPid);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of list) {
      if (protectedPids.has(p.parentPid) && !protectedPids.has(p.pid)) {
        protectedPids.add(p.pid);
        grew = true;
      }
    }
  }
  const depth = (p) => {
    let d = 0;
    let current = p;
    const seen = new Set();
    while (current && byPid.has(current.parentPid) && !seen.has(current.pid)) {
      seen.add(current.pid);
      d += 1;
      current = byPid.get(current.parentPid);
    }
    return d;
  };
  const targets = [];
  const database = [];
  const blockers = [];
  const root = layout.installRoot;
  for (const p of list) {
    if (protectedPids.has(p.pid)) continue;
    const name = p.name.toLowerCase();
    const exe = normalizeWinPath(p.executablePath);
    const cmd = normalizeWinPath(p.commandLine);
    const exeInRoot = isPathInside(exe, root);
    const cmdInRoot = cmd.includes(normalizeWinPath(root));
    const isZmt = cmd.includes('\\scripts\\zmt.cjs') || cmd.includes('\\scripts\\zmt.ps1');
    const isUpdater = cmd.includes('applyandrestart.ps1') || cmd.includes('apply-update.ps1');
    const isPgTool = ['pg_ctl.exe', 'psql.exe', 'vacuumdb.exe', 'reindexdb.exe', 'pg_dump.exe', 'pg_restore.exe'].includes(name)
      && (exeInRoot || cmdInRoot);
    if ((isZmt || isUpdater || isPgTool) && (exeInRoot || cmdInRoot || isUpdater)) {
      blockers.push(p);
      continue;
    }
    if (name === 'postgres.exe' && (exeInRoot || isPathInside(cmd, layout.dataDir) || cmd.includes(normalizeWinPath(layout.dataDir)))) {
      database.push(p);
      continue;
    }
    const isElectronExe = (name === 'zsystems pos.exe' || name === 'electron.exe') && exeInRoot;
    const backendCommand = cmd.includes('electron\\backend\\dist\\main.js')
      || cmd.includes('app\\backend\\dist\\main.js')
      || cmd.includes('dist\\main.js')
      || cmd.includes('dist\\database\\migrate.js')
      || cmd.includes('serve-frontend')
      || cmd.includes(normalizeWinPath(path.join(layout.backendDir, 'dist', 'main.js')));
    const isBackendNode = name === 'node.exe' && backendCommand
      && (exeInRoot || cmdInRoot || trackedPids.has(p.pid));
    if (isElectronExe || isBackendNode) targets.push(p);
  }
  // Auxiliary children of a target (for example the drawer-kick PowerShell)
  // belong to this install even when their own executable is a Windows tool.
  grew = true;
  while (grew) {
    grew = false;
    const targetPids = new Set(targets.map((p) => p.pid));
    for (const p of list) {
      if (protectedPids.has(p.pid) || targetPids.has(p.pid)) continue;
      if (database.some((d) => d.pid === p.pid) || blockers.some((b) => b.pid === p.pid)) continue;
      if (targetPids.has(p.parentPid)) {
        targets.push(p);
        grew = true;
      }
    }
  }
  targets.sort((a, b) => depth(b) - depth(a) || b.pid - a.pid);
  return { targets, database, blockers, protectedPids: [...protectedPids] };
}

function menuDecision(answer, appRunning) {
  const choice = String(answer || '').trim();
  if (choice === '' || choice === '4') return 'exit';
  if (choice === '1') return appRunning ? 'blocked-running' : 'maintenance';
  if (choice === '2') return appRunning ? 'blocked-running' : 'rollback';
  if (choice === '3') return 'force-close';
  return 'invalid';
}
function confirmationDecision(kind, answer) {
  const value = String(answer || '').trim();
  if (kind === 'rollback') return value === 'ROLLBACK';
  return ['y', 'yes'].includes(value.toLowerCase());
}

function buildCleanupSql(existingTables) {
  const tables = new Set(existingTables);
  const statements = [];
  if (tables.has('sessions')) statements.push('DELETE FROM sessions WHERE expires_at < NOW();');
  if (tables.has('operation_executions')) {
    statements.push("DELETE FROM operation_executions WHERE status IN ('committed', 'failed') AND completed_at IS NOT NULL AND completed_at < NOW() - INTERVAL '30 days';");
  }
  if (tables.has('auth_rate_limits')) statements.push("DELETE FROM auth_rate_limits WHERE reset_at < NOW() - INTERVAL '1 hour';");
  return statements.join('\n');
}

function cleanPgEnv(password) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('PG')) env[key] = value;
  }
  env.PGPASSWORD = password;
  env.PGCONNECT_TIMEOUT = '5';
  env.PGOPTIONS = '-c lock_timeout=30000';
  return env;
}
function resultText(result) {
  return [result && result.stderr, result && result.stdout, result && result.error && result.error.message]
    .filter(Boolean).join('\n').trim();
}
async function runChecked(runner, file, args, options, label) {
  const result = await runner(file, args, options || {});
  if (!result || result.status !== 0) {
    const detail = resultText(result).split(/\r?\n/).filter(Boolean).slice(-5).join(' | ');
    throw new Error(`${label} failed${detail ? `: ${detail}` : ` (exit ${result && result.status})`}`);
  }
  return result;
}

async function runMaintenance({ layout, runner, assertAppClosed, log = () => {} }) {
  const pgCtl = path.join(layout.postgresBinDir, 'pg_ctl.exe');
  const psql = path.join(layout.postgresBinDir, 'psql.exe');
  for (const file of [pgCtl, psql]) {
    if (!exists(file)) throw new Error(`Required PostgreSQL tool is missing: ${file}`);
  }
  if (!exists(path.join(layout.dataDir, 'PG_VERSION'))) {
    throw new Error(`PostgreSQL data directory was not found for this install: ${layout.dataDir}`);
  }
  const config = resolveDatabaseConfig(layout);
  await assertAppClosed();
  fs.mkdirSync(layout.logsDir, { recursive: true });
  const status = await runner(pgCtl, ['-D', layout.dataDir, 'status'], {});
  let startedByZmt = false;
  let failure = null;
  try {
    if (!status || status.status !== 0) {
      await runChecked(runner, pgCtl, [
        '-D', layout.dataDir, '-w', '-l', path.join(layout.logsDir, 'maint_pg.log'),
        '-o', `-p ${config.port} -h 127.0.0.1`, 'start',
      ], {}, 'PostgreSQL start');
      startedByZmt = true;
      log(`maintenance started PostgreSQL port=${config.port} data=${layout.dataDir}`);
    }
    const psqlArgs = (database, sql) => [
      '-h', '127.0.0.1', '-p', config.port, '-U', config.user, '-d', database,
      '-w', '-v', 'ON_ERROR_STOP=1', '-tAc', sql,
    ];
    let password = null;
    let identityError = null;
    for (const candidate of config.passwordCandidates) {
      const probe = await runner(psql, psqlArgs('postgres', 'SHOW data_directory;'), { env: cleanPgEnv(candidate) });
      if (probe && probe.status === 0) {
        const actual = String(probe.stdout || '').trim();
        if (normalizeWinPath(actual) !== normalizeWinPath(layout.dataDir)) {
          throw new Error(`Port ${config.port} belongs to a different PostgreSQL cluster: ${actual}`);
        }
        password = candidate;
        break;
      }
      identityError = probe;
    }
    if (!password) {
      const detail = resultText(identityError).split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
      throw new Error(`Could not authenticate to this install's PostgreSQL cluster${detail ? `: ${detail}` : ''}`);
    }
    const env = cleanPgEnv(password);
    const sessions = await runChecked(runner, psql, psqlArgs('postgres',
      `SELECT count(*) FROM pg_stat_activity WHERE datname = '${config.database}' AND pid <> pg_backend_pid() AND backend_type = 'client backend';`),
    { env }, 'Client-session check');
    const sessionCount = Number(String(sessions.stdout || '').trim());
    if (!Number.isFinite(sessionCount)) throw new Error('Client-session check returned an invalid result');
    if (sessionCount > 0) {
      throw new Error(`ZSystems still has ${sessionCount} client session(s) connected to ${config.database}; close the program first`);
    }
    await assertAppClosed();
    const tablesResult = await runChecked(runner, psql, psqlArgs(config.database,
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name IN ('sessions', 'operation_executions', 'auth_rate_limits');"),
    { env }, 'Cleanup table check');
    const cleanupSql = buildCleanupSql(String(tablesResult.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
    if (cleanupSql) {
      await runChecked(runner, psql, psqlArgs(config.database, cleanupSql), { env }, 'Expired-record cleanup');
      log('maintenance step=cleanup result=ok');
    }
    await runChecked(runner, psql, psqlArgs(config.database, 'VACUUM (ANALYZE);'), { env }, 'VACUUM ANALYZE');
    log('maintenance step=vacuum-analyze result=ok');
    await runChecked(runner, psql, psqlArgs('postgres', `REINDEX DATABASE "${config.database}";`), { env }, 'REINDEX DATABASE');
    log('maintenance step=reindex result=ok');
  } catch (error) {
    failure = error;
  }
  if (startedByZmt) {
    try {
      await runChecked(runner, pgCtl, ['-D', layout.dataDir, 'stop', '-m', 'fast', '-w', '-t', '30'], {}, 'PostgreSQL stop');
      log('maintenance stopped PostgreSQL result=ok');
    } catch (stopError) {
      failure = failure
        ? new Error(`${failure.message}; additionally ${stopError.message}`)
        : stopError;
    }
  }
  if (failure) {
    log(`maintenance result=failed error=${failure.message}`);
    throw failure;
  }
  log('maintenance result=ok');
  return { ok: true, startedByZmt, config: { ...config, passwordCandidates: undefined } };
}

async function executeForceClose({ layout, selfPid, listProcesses, killPid, stopPostgres, sleep, log = () => {} }) {
  const startedAt = new Date().toISOString();
  let classified = classifyProcesses(await listProcesses(), layout, selfPid);
  if (classified.blockers.length) {
    throw new Error(`Another ZMT/updater process is active (PID ${classified.blockers.map((p) => p.pid).join(', ')}); wait for it to finish`);
  }
  const initialTargets = classified.targets.map((p) => `${p.name}:${p.pid}`);
  log(`force-close start=${startedAt} install=${layout.installRoot} targets=${initialTargets.join(',') || 'none'} database=${classified.database.map((p) => p.pid).join(',') || 'none'}`);
  const killed = [];
  for (let round = 0; round < 3 && classified.targets.length; round += 1) {
    for (const target of classified.targets) {
      await killPid(target.pid);
      killed.push(target.pid);
      log(`force-close killed pid=${target.pid} name=${target.name}`);
    }
    await sleep(700);
    classified = classifyProcesses(await listProcesses(), layout, selfPid);
    if (classified.blockers.length) {
      throw new Error(`An updater/ZMT process appeared during force close (PID ${classified.blockers.map((p) => p.pid).join(', ')})`);
    }
  }
  if (classified.targets.length) {
    throw new Error(`ZSystems processes are still running after force close: ${classified.targets.map((p) => `${p.name}:${p.pid}`).join(', ')}`);
  }
  const pg = await stopPostgres();
  log(`force-close postgres wasRunning=${Boolean(pg && pg.wasRunning)} stopped=${Boolean(pg && pg.stopped)}`);
  classified = classifyProcesses(await listProcesses(), layout, selfPid);
  if (classified.targets.length || classified.database.length) {
    const remaining = [...classified.targets, ...classified.database].map((p) => `${p.name}:${p.pid}`).join(', ');
    throw new Error(`Force close verification failed; still running: ${remaining}`);
  }
  log(`force-close result=ok killed=${killed.join(',') || 'none'}`);
  return { ok: true, killed, postgres: pg };
}

function backupRequiredFiles(layout) {
  const common = ['backend/dist/main.js', 'backend/package.json', 'frontend/dist/index.html'];
  return layout.kind === 'electron'
    ? [...common, 'postgres-data/PG_VERSION']
    : [...common, 'database.sql'];
}
function validateRollbackBackup(layout, backupDir) {
  const resolved = path.resolve(backupDir);
  if (!isPathInside(resolved, layout.backupsDir) || resolved === path.resolve(layout.backupsDir)) {
    throw new Error(`Rollback backup is outside this install's backup folder: ${resolved}`);
  }
  const name = path.basename(resolved);
  if (!name.startsWith('pre-update-')) {
    throw new Error(`Rollback backup is not an updater pre-update backup: ${name}`);
  }
  const missing = backupRequiredFiles(layout).filter((rel) => !exists(path.join(resolved, rel)));
  if (layout.kind === 'electron'
    && !exists(path.join(resolved, 'postgres-auth.json'))
    && !exists(path.join(resolved, 'postgres-auth.absent'))) {
    missing.push('postgres-auth.json or postgres-auth.absent');
  }
  if (missing.length) {
    throw new Error(`Rollback backup is incomplete (${name}); missing: ${missing.join(', ')}`);
  }
  let restoredVersion = '';
  try { restoredVersion = String(readJson(path.join(resolved, 'backend/package.json')).version || ''); } catch {}
  if (!/^\d+\.\d+\.\d+$/.test(restoredVersion)) {
    throw new Error(`Rollback backup is incomplete (${name}); backend version is missing or invalid`);
  }
  const attempted = /^pre-update-v(\d+\.\d+\.\d+)-/.exec(name);
  return {
    path: resolved,
    name,
    restoredVersion,
    attemptedVersion: attempted ? attempted[1] : '',
    mtimeMs: fs.statSync(resolved).mtimeMs,
  };
}
function listRollbackBackups(layout) {
  const complete = [];
  const incomplete = [];
  if (!exists(layout.backupsDir)) return { complete, incomplete };
  for (const entry of fs.readdirSync(layout.backupsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('pre-update-')) continue;
    const full = path.join(layout.backupsDir, entry.name);
    try {
      complete.push(validateRollbackBackup(layout, full));
    } catch (error) {
      incomplete.push({ path: full, name: entry.name, error: error.message, mtimeMs: fs.statSync(full).mtimeMs });
    }
  }
  complete.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  incomplete.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return { complete, incomplete };
}

function directorySize(dir) {
  let total = 0;
  if (!exists(dir)) return 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += directorySize(full);
    else if (entry.isFile()) total += fs.statSync(full).size;
  }
  return total;
}
function movePath(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try {
    fs.renameSync(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    fs.cpSync(source, destination, { recursive: true, force: true });
    fs.rmSync(source, { recursive: true, force: true });
  }
}
function copyPath(source, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.cpSync(source, destination, { recursive: true, force: true });
}
function uniqueDir(parent, prefix) {
  let candidate = path.join(parent, prefix);
  let suffix = 2;
  while (exists(candidate)) {
    candidate = path.join(parent, `${prefix}-${suffix}`);
    suffix += 1;
  }
  fs.mkdirSync(candidate, { recursive: true });
  return candidate;
}
function snapshotFile(source, destination) {
  if (exists(source)) copyPath(source, destination);
  else writeAbsent(destination);
}
function writeAbsent(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.absent`, 'not-present-before-zmt-rollback', 'utf8');
}
function restoreSnapshotFile(snapshot, destination) {
  if (exists(snapshot)) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(snapshot, destination);
  } else if (exists(`${snapshot}.absent`)) {
    fs.rmSync(destination, { force: true });
  }
}

async function performRollback({
  layout,
  backupDir,
  verifyRestored = async () => {},
  snapshotDatabase = null,
  restoreDatabase = null,
  freeBytes = null,
  now = new Date(),
  log = () => {},
}) {
  const backup = validateRollbackBackup(layout, backupDir);
  const currentBackendDist = path.join(layout.backendDir, 'dist');
  const currentPackage = path.join(layout.backendDir, 'package.json');
  for (const required of [currentBackendDist, currentPackage, layout.frontendDir, layout.dataDir]) {
    if (!exists(required)) throw new Error(`Current install is incomplete; missing: ${required}`);
  }
  if (layout.kind === 'portable' && (!snapshotDatabase || !restoreDatabase)) {
    throw new Error('Portable rollback requires database snapshot/restore handlers');
  }
  const stageBytes = directorySize(path.join(backup.path, 'backend/dist'))
    + directorySize(path.join(backup.path, 'frontend/dist'))
    + (layout.kind === 'electron'
      ? directorySize(path.join(backup.path, 'postgres-data'))
      : 2 * fs.statSync(path.join(backup.path, 'database.sql')).size);
  let available = freeBytes;
  if (available === null && typeof fs.statfsSync === 'function') {
    try {
      const stats = fs.statfsSync(layout.runtimeDir);
      available = Number(stats.bavail) * Number(stats.bsize);
    } catch { available = null; }
  }
  if (available !== null && available < stageBytes + 100 * 1024 * 1024) {
    throw new Error(`Not enough free disk space for a safe rollback staging copy (need ${(stageBytes / 1048576).toFixed(0)} MB plus 100 MB margin)`);
  }
  fs.mkdirSync(layout.backupsDir, { recursive: true });
  const stamp = timestamp(now);
  const snapshotDir = uniqueDir(layout.backupsDir, `pre-zmt-rollback-${stamp}`);
  const stagingDir = uniqueDir(layout.backupsDir, `.zmt-stage-${stamp}`);
  const manifestPath = path.join(snapshotDir, 'zmt-rollback-manifest.json');
  const manifest = {
    state: 'prepared',
    createdAt: now.toISOString(),
    installRoot: layout.installRoot,
    layout: layout.kind,
    sourceBackup: backup.path,
    restoredVersion: backup.restoredVersion,
    attemptedVersion: backup.attemptedVersion,
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  let swapped = false;
  let databaseRestoreAttempted = false;
  try {
    copyPath(path.join(backup.path, 'backend/dist'), path.join(stagingDir, 'backend/dist'));
    copyPath(path.join(backup.path, 'frontend/dist'), path.join(stagingDir, 'frontend/dist'));
    if (layout.kind === 'electron') {
      copyPath(path.join(backup.path, 'postgres-data'), path.join(stagingDir, 'postgres-data'));
    } else {
      copyPath(path.join(backup.path, 'database.sql'), path.join(stagingDir, 'database.sql'));
      await snapshotDatabase(snapshotDir);
      if (!exists(path.join(snapshotDir, 'database.sql'))) {
        throw new Error('Current database snapshot was not created; rollback aborted before replacing files');
      }
    }
    snapshotFile(currentPackage, path.join(snapshotDir, 'backend/package.json'));
    snapshotFile(path.join(layout.runDir, '.app_version'), path.join(snapshotDir, 'markers/.app_version'));
    snapshotFile(path.join(layout.runDir, '.update_pending'), path.join(snapshotDir, 'markers/.update_pending'));
    snapshotFile(path.join(layout.dataDir, '.postgres-auth.json'), path.join(snapshotDir, 'postgres-auth-data.json'));
    snapshotFile(path.join(layout.runtimeDir, '.postgres-auth.json'), path.join(snapshotDir, 'postgres-auth-legacy.json'));

    swapped = true;
    movePath(currentBackendDist, path.join(snapshotDir, 'backend/dist'));
    movePath(layout.frontendDir, path.join(snapshotDir, 'frontend/dist'));
    if (layout.kind === 'electron') movePath(layout.dataDir, path.join(snapshotDir, 'postgres-data'));
    movePath(path.join(stagingDir, 'backend/dist'), currentBackendDist);
    movePath(path.join(stagingDir, 'frontend/dist'), layout.frontendDir);
    if (layout.kind === 'electron') {
      movePath(path.join(stagingDir, 'postgres-data'), layout.dataDir);
      const backupAuth = path.join(backup.path, 'postgres-auth.json');
      const dataAuth = path.join(layout.dataDir, '.postgres-auth.json');
      const legacyAuth = path.join(layout.runtimeDir, '.postgres-auth.json');
      if (exists(backupAuth)) {
        if (exists(dataAuth)) {
          fs.copyFileSync(backupAuth, dataAuth);
          fs.rmSync(legacyAuth, { force: true });
        } else {
          fs.copyFileSync(backupAuth, legacyAuth);
          fs.rmSync(dataAuth, { force: true });
        }
      } else {
        fs.rmSync(dataAuth, { force: true });
        fs.rmSync(legacyAuth, { force: true });
      }
    } else {
      databaseRestoreAttempted = true;
      await restoreDatabase(path.join(stagingDir, 'database.sql'));
    }
    fs.copyFileSync(path.join(backup.path, 'backend/package.json'), currentPackage);
    fs.mkdirSync(layout.runDir, { recursive: true });
    const versionTmp = path.join(layout.runDir, '.app_version.zmt-tmp');
    fs.writeFileSync(versionTmp, backup.restoredVersion, 'ascii');
    fs.renameSync(versionTmp, path.join(layout.runDir, '.app_version'));
    fs.rmSync(path.join(layout.runDir, '.update_pending'), { force: true });
    await verifyRestored({ layout, backup, snapshotDir });
    manifest.state = 'complete';
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    log(`rollback result=ok backup=${backup.name} restoredVersion=${backup.restoredVersion} snapshot=${snapshotDir}`);
    return { ok: true, backup, snapshotDir, restoredVersion: backup.restoredVersion };
  } catch (error) {
    if (!swapped) {
      manifest.state = 'aborted-before-swap';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      log(`rollback result=aborted-before-swap error=${error.message} snapshot=${snapshotDir}`);
      throw error;
    }
    try {
      const failedDir = path.join(snapshotDir, 'failed-restore');
      const restoreComponent = (snapshot, live, failed) => {
        if (!exists(snapshot)) return;
        if (exists(live)) movePath(live, failed);
        movePath(snapshot, live);
      };
      restoreComponent(
        path.join(snapshotDir, 'backend/dist'),
        currentBackendDist,
        path.join(failedDir, 'backend/dist'),
      );
      restoreComponent(
        path.join(snapshotDir, 'frontend/dist'),
        layout.frontendDir,
        path.join(failedDir, 'frontend/dist'),
      );
      if (layout.kind === 'electron') {
        restoreComponent(
          path.join(snapshotDir, 'postgres-data'),
          layout.dataDir,
          path.join(failedDir, 'postgres-data'),
        );
      } else if (databaseRestoreAttempted) {
        await restoreDatabase(path.join(snapshotDir, 'database.sql'));
      }
      restoreSnapshotFile(path.join(snapshotDir, 'backend/package.json'), currentPackage);
      restoreSnapshotFile(path.join(snapshotDir, 'markers/.app_version'), path.join(layout.runDir, '.app_version'));
      restoreSnapshotFile(path.join(snapshotDir, 'markers/.update_pending'), path.join(layout.runDir, '.update_pending'));
      restoreSnapshotFile(path.join(snapshotDir, 'postgres-auth-data.json'), path.join(layout.dataDir, '.postgres-auth.json'));
      restoreSnapshotFile(path.join(snapshotDir, 'postgres-auth-legacy.json'), path.join(layout.runtimeDir, '.postgres-auth.json'));
      manifest.state = 'failed-restored';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      log(`rollback result=failed-restored error=${error.message} snapshot=${snapshotDir}`);
      throw new Error(`${error.message}; pre-rollback state restored from ${snapshotDir}`);
    } catch (restoreError) {
      if (restoreError.message.includes('pre-rollback state restored')) throw restoreError;
      manifest.state = 'failed-restore-incomplete';
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
      throw new Error(`${error.message}; CRITICAL: restoring the pre-rollback state also failed: ${restoreError.message}; snapshot kept at ${snapshotDir}`);
    }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

module.exports = {
  normalizeWinPath,
  isPathInside,
  detectLayout,
  parseEnvFile,
  readPgCredentials,
  resolveDatabaseConfig,
  classifyProcesses,
  menuDecision,
  confirmationDecision,
  buildCleanupSql,
  runMaintenance,
  executeForceClose,
  validateRollbackBackup,
  listRollbackBackups,
  performRollback,
};
