'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const core = require('./zmt-core.cjs');

const layout = core.detectLayout(path.resolve(__dirname, '..'));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const colors = {
  reset: '\x1b[0m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m',
  red: '\x1b[31m', white: '\x1b[37m', gray: '\x1b[90m', bold: '\x1b[1m',
};

function log(line) {
  try {
    fs.mkdirSync(layout.logsDir, { recursive: true });
    fs.appendFileSync(path.join(layout.logsDir, 'zmt.log'), `[${new Date().toISOString()}] ${line}\n`, 'utf8');
  } catch {}
}
function question(prompt) {
  return new Promise((resolve) => rl.question(prompt, resolve));
}
async function waitAndExit(code) {
  await question(`\n${colors.yellow}>> Press Enter to exit...${colors.reset}`);
  rl.close();
  process.exit(code);
}
function showWindowsPopup(title, message, isError = false) {
  try {
    const icon = isError ? 'Warning' : 'Information';
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      `$msg = @'\n${String(message).replace(/'@/g, "' @")}\n'@`,
      `[System.Windows.Forms.MessageBox]::Show($msg, '${String(title).replace(/'/g, "''")}', [System.Windows.Forms.MessageBoxButtons]::OK, [System.Windows.Forms.MessageBoxIcon]::${icon})`,
    ].join('\n');
    spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
      stdio: 'ignore', windowsHide: true, timeout: 15000,
    });
  } catch {}
}
function runner(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 10 * 1024 * 1024,
    ...options,
  });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error || null,
  };
}
async function listProcesses() {
  const script = [
    '$items = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine',
    '@($items) | ConvertTo-Json -Compress',
  ].join('; ');
  const result = runner('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeout: 20000 });
  if (result.status !== 0) {
    throw new Error(`Could not list Windows processes; refusing to guess whether ZSystems is running. ${result.stderr.trim()}`);
  }
  const parsed = JSON.parse(result.stdout || '[]');
  return Array.isArray(parsed) ? parsed : [parsed];
}
async function classified() {
  return core.classifyProcesses(await listProcesses(), layout, process.pid);
}
async function assertAppClosed() {
  const state = await classified();
  if (state.blockers.length) {
    throw new Error(`Another ZMT/updater process is active (PID ${state.blockers.map((p) => p.pid).join(', ')}); wait for it to finish`);
  }
  if (state.targets.length) {
    throw new Error(`ZSystems is still running for this install: ${state.targets.map((p) => `${p.name}:${p.pid}`).join(', ')}`);
  }
  return state;
}
async function killPid(pid) {
  const result = runner('taskkill.exe', ['/PID', String(pid), '/F'], { timeout: 15000 });
  if (result.status !== 0) {
    const detail = `${result.stderr} ${result.stdout}`.trim();
    log(`force-close taskkill pid=${pid} status=${result.status} detail=${detail}`);
    if (!/not found|no running instance/i.test(detail)) {
      throw new Error(`Could not force-close PID ${pid}. Run ZMT as the same Windows user or as Administrator. ${detail}`);
    }
  }
}
function pgCtlPath() {
  return path.join(layout.postgresBinDir, 'pg_ctl.exe');
}
function postgresStatus() {
  if (!fs.existsSync(pgCtlPath()) || !fs.existsSync(path.join(layout.dataDir, 'PG_VERSION'))) return false;
  return runner(pgCtlPath(), ['-D', layout.dataDir, 'status'], { timeout: 15000 }).status === 0;
}
async function stopPostgres() {
  const wasRunning = postgresStatus();
  if (!wasRunning) return { wasRunning: false, stopped: true };
  const result = runner(pgCtlPath(), ['-D', layout.dataDir, 'stop', '-m', 'fast', '-w', '-t', '30'], { timeout: 45000 });
  if (result.status !== 0 || postgresStatus()) {
    throw new Error(`PostgreSQL did not stop safely. It was not force-killed. ${`${result.stderr} ${result.stdout}`.trim()}`);
  }
  return { wasRunning: true, stopped: true };
}
async function startPostgres(config) {
  if (postgresStatus()) return false;
  fs.mkdirSync(layout.logsDir, { recursive: true });
  const result = runner(pgCtlPath(), [
    '-D', layout.dataDir, '-w', '-l', path.join(layout.logsDir, 'zmt_pg.log'),
    '-o', `-p ${config.port} -h 127.0.0.1`, 'start',
  ], { timeout: 60000 });
  if (result.status !== 0) {
    throw new Error(`PostgreSQL did not start. ${`${result.stderr} ${result.stdout}`.trim()}`);
  }
  return true;
}
function pgEnv(password) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith('PG')) env[key] = value;
  }
  env.PGPASSWORD = password;
  env.PGCONNECT_TIMEOUT = '5';
  return env;
}
function psqlChecked(config, database, sql, label) {
  const psql = path.join(layout.postgresBinDir, 'psql.exe');
  let last = null;
  for (const password of config.passwordCandidates) {
    const result = runner(psql, [
      '-h', '127.0.0.1', '-p', config.port, '-U', config.user, '-d', database,
      '-w', '-v', 'ON_ERROR_STOP=1', '-tAc', sql,
    ], { env: pgEnv(password), timeout: 30000 });
    if (result.status === 0) return result;
    last = result;
  }
  throw new Error(`${label} failed. ${`${last && last.stderr} ${last && last.stdout}`.trim()}`);
}

async function runMaintenance() {
  const config = core.resolveDatabaseConfig(layout);
  console.log('');
  console.log(`${colors.yellow}Database maintenance for this install only:${colors.reset}`);
  console.log(`  Install : ${layout.installRoot}`);
  console.log(`  Data    : ${layout.dataDir}`);
  console.log(`  Database: ${config.database} on 127.0.0.1:${config.port}`);
  console.log('  Steps   : delete expired temporary records, VACUUM ANALYZE, REINDEX DATABASE');
  console.log('  VACUUM ANALYZE makes dead space reusable and refreshes statistics; file size may not shrink.');
  const answer = await question(`${colors.yellow}>> Start maintenance? [y/N]: ${colors.reset}`);
  if (!core.confirmationDecision('yes-no', answer)) {
    console.log(`${colors.gray}Maintenance cancelled.${colors.reset}`);
    return 0;
  }
  await core.runMaintenance({ layout, runner, assertAppClosed, log });
  console.log(`${colors.green}[OK] Database maintenance completed successfully.${colors.reset}`);
  showWindowsPopup('ZSystems - Maintenance Complete', 'Database maintenance completed successfully.\n\nExpired temporary records were cleaned, VACUUM ANALYZE completed, and database indexes were rebuilt.');
  return 0;
}

async function verifyElectronRollback() {
  const config = core.resolveDatabaseConfig(layout);
  await startPostgres(config);
  try {
    const identity = psqlChecked(config, 'postgres', 'SHOW data_directory;', 'Restored database identity check');
    if (core.normalizeWinPath(String(identity.stdout).trim()) !== core.normalizeWinPath(layout.dataDir)) {
      throw new Error('Restored PostgreSQL cluster identity does not match this install');
    }
    psqlChecked(config, config.database, 'SELECT 1;', 'Restored database open check');
  } finally {
    await stopPostgres();
  }
}

async function runRollback() {
  await assertAppClosed();
  const listed = core.listRollbackBackups(layout);
  if (!listed.complete.length) {
    const incomplete = listed.incomplete.length
      ? ` Incomplete backup(s) were refused: ${listed.incomplete.map((b) => b.name).join(', ')}.`
      : '';
    throw new Error(`No complete pre-update rollback backup was found in ${layout.backupsDir}.${incomplete}`);
  }
  const backup = listed.complete[0];
  console.log('');
  console.log(`${colors.yellow}Emergency rollback for this install only:${colors.reset}`);
  console.log(`  Install         : ${layout.installRoot}`);
  console.log(`  Backup          : ${backup.name}`);
  console.log(`  Backup date     : ${new Date(backup.mtimeMs).toLocaleString()}`);
  console.log(`  Version restored: ${backup.restoredVersion}`);
  if (backup.attemptedVersion) {
    console.log(`  Update attempted: ${backup.attemptedVersion} (this is the version in the backup folder name)`);
  }
  if (listed.incomplete.length) {
    console.log(`${colors.yellow}  Incomplete backup(s) ignored: ${listed.incomplete.map((b) => b.name).join(', ')}${colors.reset}`);
  }
  console.log(`${colors.red}WARNING: Code and database will both return to the backup state.${colors.reset}`);
  console.log(`${colors.red}All work saved after the backup date will be lost from the live database.${colors.reset}`);
  console.log('A snapshot of the current code and database will be kept under runtime\\backups\\pre-zmt-rollback-* before anything is replaced.');
  const answer = await question(`${colors.yellow}>> Type ROLLBACK to continue, or press Enter to cancel: ${colors.reset}`);
  if (!core.confirmationDecision('rollback', answer)) {
    console.log(`${colors.gray}Rollback cancelled.${colors.reset}`);
    return 0;
  }

  let portableConfig = null;
  let portableStarted = false;
  const ensurePortableDb = async () => {
    portableConfig = core.resolveDatabaseConfig(layout);
    if (await startPostgres(portableConfig)) portableStarted = true;
    return portableConfig;
  };
  try {
    if (layout.kind === 'electron') await stopPostgres();
    const result = await core.performRollback({
      layout,
      backupDir: backup.path,
      log,
      verifyRestored: layout.kind === 'electron'
        ? verifyElectronRollback
        : async () => {
          const config = await ensurePortableDb();
          psqlChecked(config, config.database, 'SELECT 1;', 'Restored database open check');
        },
      snapshotDatabase: layout.kind === 'portable' ? async (snapshotDir) => {
        const config = await ensurePortableDb();
        const pgDump = path.join(layout.postgresBinDir, 'pg_dump.exe');
        const out = path.join(snapshotDir, 'database.sql');
        let last = null;
        for (const password of config.passwordCandidates) {
          const dump = runner(pgDump, [
            '-h', '127.0.0.1', '-p', config.port, '-U', config.user, '-d', config.database,
            '-w', '-F', 'c', '-f', out,
          ], { env: pgEnv(password), timeout: 600000 });
          if (dump.status === 0) return;
          last = dump;
        }
        throw new Error(`Current database snapshot failed. ${`${last && last.stderr} ${last && last.stdout}`.trim()}`);
      } : null,
      restoreDatabase: layout.kind === 'portable' ? async (dumpFile) => {
        const config = await ensurePortableDb();
        const pgRestore = path.join(layout.postgresBinDir, 'pg_restore.exe');
        let last = null;
        for (const password of config.passwordCandidates) {
          const restore = runner(pgRestore, [
            '-h', '127.0.0.1', '-p', config.port, '-U', config.user, '-d', config.database,
            '-w', '--clean', '--if-exists', '--exit-on-error', dumpFile,
          ], { env: pgEnv(password), timeout: 600000 });
          if (restore.status === 0) return;
          last = restore;
        }
        throw new Error(`Database restore failed. ${`${last && last.stderr} ${last && last.stdout}`.trim()}`);
      } : null,
    });
    console.log(`${colors.green}[OK] Rollback completed. Active version: ${result.restoredVersion}${colors.reset}`);
    console.log(`Current-state snapshot kept at: ${result.snapshotDir}`);
    showWindowsPopup('ZSystems - Rollback Complete', `Rollback completed successfully.\n\nActive version: ${result.restoredVersion}\nCurrent-state snapshot: ${result.snapshotDir}`);
    return 0;
  } finally {
    if (layout.kind === 'portable' && postgresStatus()) {
      await stopPostgres();
      log(`rollback postgres stopped startedByZmt=${portableStarted}`);
    }
  }
}

async function runForceClose() {
  const state = await classified();
  if (state.blockers.length) {
    throw new Error(`Another ZMT/updater process is active (PID ${state.blockers.map((p) => p.pid).join(', ')}); wait for it to finish`);
  }
  console.log('');
  console.log(`${colors.yellow}Force close this install only:${colors.reset}`);
  console.log(`  Install: ${layout.installRoot}`);
  console.log(`  Running: ${state.targets.length ? state.targets.map((p) => `${p.name}:${p.pid}`).join(', ') : 'no ZSystems window/backend process found'}`);
  console.log(`  Database: ${state.database.length ? `PostgreSQL PID ${state.database.map((p) => p.pid).join(', ')} will be stopped safely` : 'PostgreSQL is not running for this install'}`);
  console.log(`${colors.red}WARNING: Any unsaved screen or invoice will be lost.${colors.reset}`);
  console.log('Saved data will not be deleted. If an operation was in progress, check whether it was saved before entering it again.');
  const answer = await question(`${colors.yellow}>> Force-close ZSystems now? [y/N]: ${colors.reset}`);
  if (!core.confirmationDecision('yes-no', answer)) {
    console.log(`${colors.gray}Force close cancelled.${colors.reset}`);
    return 0;
  }
  const result = await core.executeForceClose({
    layout,
    selfPid: process.pid,
    listProcesses,
    killPid,
    stopPostgres,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log,
  });
  console.log(`${colors.green}[OK] ZSystems is fully closed for this install. PostgreSQL was stopped safely.${colors.reset}`);
  const restart = await question(`${colors.yellow}>> Start ZSystems POS again now? [y/N]: ${colors.reset}`);
  if (core.confirmationDecision('yes-no', restart)) {
    if (layout.kind === 'electron' && fs.existsSync(layout.exePath)) {
      const child = spawn(layout.exePath, [], { cwd: layout.installRoot, detached: true, stdio: 'ignore' });
      child.unref();
      log(`force-close restart requested exe=${layout.exePath}`);
      console.log(`${colors.green}[OK] ZSystems POS start requested.${colors.reset}`);
    } else {
      const startBat = path.join(layout.installRoot, 'tools', 'launcher', 'Start-ZS.bat');
      if (!fs.existsSync(startBat)) throw new Error(`Start file was not found: ${startBat}`);
      const child = spawn('cmd.exe', ['/c', 'start', '', startBat], {
        cwd: layout.installRoot, detached: true, stdio: 'ignore', windowsHide: true,
      });
      child.unref();
      log(`force-close restart requested start=${startBat}`);
      console.log(`${colors.green}[OK] ZSystems start requested.${colors.reset}`);
    }
  }
  return result.ok ? 0 : 1;
}

async function main() {
  console.clear();
  console.log(`${colors.cyan}=====================================================================${colors.reset}`);
  console.log(`${colors.cyan}       ZSystems ERP - System Maintenance & Emergency Tool (ZMT)      ${colors.reset}`);
  console.log(`${colors.cyan}=====================================================================${colors.reset}`);
  console.log(`Install: ${layout.installRoot}`);
  for (;;) {
    const state = await classified();
    const running = state.targets.length > 0;
    console.log('');
    if (running) {
      console.log(`${colors.red}[!] ZSystems is running for this install: ${state.targets.map((p) => `${p.name}:${p.pid}`).join(', ')}${colors.reset}`);
      console.log(`${colors.yellow}Maintenance and rollback are blocked while it is running. Force Close is available.${colors.reset}`);
    }
    if (state.blockers.length) {
      console.log(`${colors.red}[!] Another ZMT/updater process is active: ${state.blockers.map((p) => `${p.name}:${p.pid}`).join(', ')}${colors.reset}`);
    }
    console.log(`${colors.white}Please select an action:${colors.reset}`);
    console.log('');
    console.log(`${colors.green}  [1] Database Maintenance (VACUUM ANALYZE + REINDEX)${running ? ' (blocked while running)' : ''}${colors.reset}`);
    console.log(`${colors.yellow}  [2] Emergency Rollback to Previous Version${running ? ' (blocked while running)' : ''}${colors.reset}`);
    console.log(`${colors.red}  [3] Force Close ZSystems${colors.reset}`);
    console.log(`${colors.gray}  [4] Exit${colors.reset}`);
    console.log('');
    console.log(`${colors.cyan}---------------------------------------------------------------------${colors.reset}`);
    const answer = await question(`${colors.yellow}>> Select option [1-4] (Enter = Exit): ${colors.reset}`);
    const decision = core.menuDecision(answer, running);
    if (decision === 'exit') {
      console.log(`${colors.gray}Exiting tool...${colors.reset}`);
      rl.close();
      return 0;
    }
    if (decision === 'invalid') {
      console.log(`${colors.red}Invalid choice. Enter 1, 2, 3, or 4.${colors.reset}`);
      continue;
    }
    if (decision === 'blocked-running') {
      console.log(`${colors.red}Close ZSystems first, or choose [3] Force Close ZSystems if it is hung.${colors.reset}`);
      continue;
    }
    try {
      if (decision === 'maintenance') return await runMaintenance();
      if (decision === 'rollback') return await runRollback();
      if (decision === 'force-close') return await runForceClose();
    } catch (error) {
      log(`action=${decision} result=failed error=${error.message}`);
      console.log(`${colors.red}[X] ${error.message}${colors.reset}`);
      showWindowsPopup('ZSystems - Action Failed', error.message, true);
      return 1;
    }
  }
}

if (require.main === module) {
  main()
    .then((code) => waitAndExit(code))
    .catch(async (error) => {
      log(`fatal error=${error.message}`);
      console.log(`${colors.red}[X] ${error.message}${colors.reset}`);
      showWindowsPopup('ZSystems - Action Failed', error.message, true);
      await waitAndExit(1);
    });
}
