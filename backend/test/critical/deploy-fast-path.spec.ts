/*
DEPLOY-14: deploy downtime phase 1. Drives the REAL deploy
scripts (deploy-common/retain-assets/fast-path/rollback,
migrate-entry) with fake pm2/curl/npm/psql commands and a
real git repo, plus static contracts for oracle-remote.sh,
the workflow, nginx and the boot gates. Breaking any one
protection (classification doubt, drain filter, asset
retention epoch, rollback refusal, preflight gates) must
fail this spec.
*/
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPreflightBoot, schedulersDisabled } from '../../src/common/utils/schedulers-disabled.util';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const sh = (cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync('bash', ['-c', cmd], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 60000 });
function write(path: string, body: string, exec = false): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  if (exec) chmodSync(path, 0o755);
}

interface World {
  dir: string;
  target: string;
  stage: string;
  prevSha: string;
  newSha: string;
  log: string;
}
function makeWorld(opts: { backendDiff?: boolean; releasesChange?: boolean } = {}): World {
  const dir = mkdtempSync(join(tmpdir(), 'zs-fastpath-'));
  const target = join(dir, 'app');
  const stage = join(dir, 'stage');
  const log = join(dir, 'calls.log');
  write(join(target, 'backend/dist/main.js'), 'live-backend');
  write(join(stage, 'backend/dist/main.js'), opts.backendDiff ? 'new-backend' : 'live-backend');
  write(join(target, 'frontend/dist/index.html'), 'old-index');
  write(join(target, 'frontend/dist/assets/old.js'), 'old-asset');
  write(join(stage, 'frontend/dist/index.html'), 'new-index');
  write(join(stage, 'frontend/dist/assets/new.js'), 'new-asset');
  write(join(target, 'backend/.env'), 'DATABASE_USER=zs_app\nDATABASE_HOST=127.0.0.1\nDATABASE_NAME=zsystems_db\n');
  write(join(dir, 'migrator.env'), 'MIGRATION_DATABASE_USER=zs_migrator\nMIGRATION_DATABASE_PASSWORD=secret-pass\n');
  write(join(dir, 'require-db-roles'), 'verified 2026-12-27\n');
  write(
    join(target, 'backend/node_modules/dotenv/index.js'),
    'exports.parse=(b)=>{const o={};for(const l of b.toString().split(/\\n/)){const m=l.match(/^([^=]+)=(.*)$/);if(m)o[m[1].trim()]=m[2].trim();}return o;};',
  );
  write(
    join(target, 'backend/node_modules/pg/index.js'),
    'class Client{async connect(){}async end(){}async query(){return{rows:[{n:Number(process.env.ZS_FAKE_KYSELY_COUNT||2)}]};}}exports.Client=Client;',
  );
  write(join(dir, 'bin/npm'), `#!/usr/bin/env bash\necho "npm $*" >> "${log}"\ncat "$FAKE_LIST_FILE"\n`, true);
  write(
    join(dir, 'bin/pm2'),
    `#!/usr/bin/env bash\necho "pm2 $* block=$(cat ${dir}/block 2>/dev/null || echo off) preflight=\${ZS_PREFLIGHT:-} sched=\${DISABLE_SCHEDULERS:-}" >> "${log}"\nexit 0\n`,
    true,
  );
  write(join(dir, 'bin/curl'), '#!/usr/bin/env bash\necho 200\n', true);
  write(
    join(dir, 'bin/fake-psql'),
    `#!/usr/bin/env bash\necho "psql $*" >> "${log}"\nif [[ "$*" == *clock_timestamp* ]]; then echo "2026-12-27 17:00:00+02"; else echo 0; fi\n`,
    true,
  );
  write(join(dir, 'list.txt'), 'a: applied\nb: applied\n');
  const git = (cmd: string) => sh(`git -C ${target} ${cmd}`, dir);
  sh(`git init -q ${target}`, dir);
  git('config user.email t@t.t');
  git('config user.name t');
  write(join(target, 'releases/v1.txt'), 'v1');
  write(join(target, 'backend/package.json'), '{}');
  git('add -A');
  git('commit -qm prev');
  const prevSha = git('rev-parse HEAD').stdout.trim();
  if (opts.releasesChange) write(join(target, 'releases/v1.txt'), 'v2');
  write(join(target, 'frontend-note.txt'), 'x');
  git('add -A');
  git('commit -qm new');
  const newSha = git('rev-parse HEAD').stdout.trim();
  return { dir, target, stage, prevSha, newSha, log };
}
function stateFile(w: World, extra = ''): string {
  const f = join(w.dir, '.release-state');
  const envHash = sh(`sha256sum ${w.target}/backend/.env | cut -d' ' -f1`, w.dir).stdout.trim();
  writeFileSync(
    f,
    `current_sha=${w.prevSha}\nlast_path=maintenance\nbackend_sha=${w.prevSha}\nbackend_had_migration=0\nbackend_lockfile_changed=0\nfrontend_prev_valid=true\nbackend_prev_valid=true\nrolled_back=false\nenv_sha256=${envHash}\n${extra}`,
  );
  return f;
}
function harness(w: World, body: string, env: NodeJS.ProcessEnv = {}): ReturnType<typeof sh> {
  const script = `
set -uo pipefail
TARGET_DIR=${w.target}; STAGE_DIR=${w.stage}; DEPLOY_SHA=${w.newSha}
RELEASE_TGZ=${w.dir}/release.tgz; PREFLIGHT_PORT=3100; PREFLIGHT_PID=""
BACKEND_PM2_NAME=zsystems-backend
MAINTENANCE_ACTIVE=0; WRITE_BLOCK_ACTIVE=0; DEPLOY_SWAPPED=0; DEPLOY_HEALTH_OK=0
DEPLOY_ROLLBACK_DONE=0; MIGRATIONS_STARTED=0; DB_HANDLED=0; FRONTEND_ONLY_SWAPPED=0
ZS_LOCKFILE_CHANGED=0; DEPLOY_STAGE=test
export PATH=${w.dir}/bin:$PATH
export ZS_RELEASE_STATE_FILE=${w.dir}/.release-state
export ZS_REQUIRE_DB_ROLES_FILE=${w.dir}/require-db-roles
export ZS_MIGRATOR_ENV_FILE=${w.dir}/migrator.env
export ZS_DRAIN_PSQL_CMD=${w.dir}/bin/fake-psql
export FAKE_LIST_FILE=${w.dir}/list.txt
export ZS_DRAIN_INITIAL_SLEEP=0.1
stage() { DEPLOY_STAGE="$1"; }
write_block_on() { echo on > ${w.dir}/block; echo "block-on" >> ${w.log}; }
write_block_off() { echo off > ${w.dir}/block; echo "block-off" >> ${w.log}; }
write_block_start_renewer() { echo "renewer" >> ${w.log}; }
write_block_stop_renewer() { :; }
write_block_off_and_stop_renewer() { write_block_stop_renewer; write_block_off; }
write_block_is_on() { [ "$(cat ${w.dir}/block 2>/dev/null)" = on ]; }
check_health() { if [ "\${1:-3000}" = 3100 ]; then sleep 1; fi; echo "health \${1:-3000} block=$(cat ${w.dir}/block 2>/dev/null || echo off)" >> ${w.log}; [ "\${FAKE_HEALTH_FAIL_PORT:-}" != "\${1:-3000}" ]; }
clear_stale_preflight_port() { return 0; }
wait_preflight_port_free() { return 0; }
stop_preflight() { if [ -n "$PREFLIGHT_PID" ]; then kill "$PREFLIGHT_PID" 2>/dev/null || true; wait "$PREFLIGHT_PID" 2>/dev/null || true; PREFLIGHT_PID=""; fi; rm -f "$STAGE_DIR/backend/node_modules"; return 0; }
. ${ROOT}/scripts/deploy/deploy-common.sh
. ${ROOT}/scripts/deploy/retain-assets.sh
. ${ROOT}/scripts/deploy/fast-path.sh
${body}`;
  return sh(script, w.dir, { ZS_DEPLOY_FAST_PATH: '1', ZS_APPLY_NGINX: '0', ...env });
}

function main(): void {
  const oracle = read('scripts/deploy/oracle-remote.sh');
  const fast = read('scripts/deploy/fast-path.sh');
  const workflow = read('.github/workflows/deploy-oracle.yml');
  const nginx = read('deploy/nginx/zsystemai-subdomains.conf');
  assert.ok(
    oracle.includes('export ZS_MIGRATE_DIST="$STAGE_DIR/backend/dist"'),
    'staged dist exported for built migrations',
  );
  assert.ok(
    oracle.indexOf('zs_deploy_dispatch') < oracle.indexOf('stage "3b-maintenance-window"'),
    'classification before maintenance',
  );
  assert.ok(oracle.includes('ZS_PREFLIGHT=1 DISABLE_SCHEDULERS=true'), 'preflight gates inline');
  assert.ok(!/export (ZS_PREFLIGHT|DISABLE_SCHEDULERS)/.test(oracle + fast), 'preflight gates never exported');
  assert.ok(oracle.includes('FRONTEND_ONLY_SWAPPED'), 'frontend-only trap branch exists');
  assert.ok(workflow.includes("ZS_DEPLOY_FAST_PATH: ${{ vars.ZS_DEPLOY_FAST_PATH || '0' }}"), 'fast-path default off');
  assert.ok(
    workflow.includes("ZS_MIGRATE_FROM_JS: ${{ vars.ZS_MIGRATE_FROM_JS || '1' }}"),
    'built migrations default on',
  );
  assert.ok(workflow.includes('case "$ZS_DEPLOY_FAST_PATH" in 0|1)'), 'gate values validated 0/1');
  assert.equal(
    (nginx.match(/add_header Cache-Control \$zs_asset_cache_control always;/g) || []).length,
    2,
    'assets cache map in both blocks',
  );
  assert.ok(nginx.includes('map $status $zs_asset_cache_control'), 'status map exists');
  assert.ok(!/location \/assets\/ \{[^}]*error_page/.test(nginx), 'no error_page inside assets location');
  const rollback = read('scripts/deploy/rollback.sh');
  assert.ok(!/revert|restore|drop|rename/i.test(rollback), 'rollback never touches the database');
  assert.ok(
    !/^\s*\.\s+.*ensure-db-roles|docker exec/m.test(fast),
    'fast paths never provision roles or write via docker',
  );
  const schedulers = [
    'src/core/health/db-maintenance.service.ts',
    'src/modules/accounting/services/accounting-recovery.service.ts',
    'src/modules/accounting/services/fixed-assets-scheduler.service.ts',
    'src/modules/accounting/services/installment-interest-scheduler.service.ts',
    'src/modules/inventory/services/in-transit-aging-monitor.service.ts',
    'src/modules/maritime-freight/maritime-automation-scheduler.service.ts',
    'src/modules/settings/services/diagnostics-scheduler.service.ts',
    'src/modules/storefront/services/marketplace-sync-repricing.service.ts',
    'src/modules/storefront/services/storefront-reservation-scheduler.service.ts',
    'src/modules/settings/services/settings-backup.service.ts',
  ];
  for (const f of schedulers) {
    const src = read(`backend/${f}`);
    assert.ok(
      /on(ModuleInit|ApplicationBootstrap)\([^)]*\)[^{]*\{\n\s+if \(schedulersDisabled\(\)\) return;/.test(src),
      `${f} gated first in hook`,
    );
  }
  for (const f of [
    'src/core/auth/services/bootstrap-admin.service.ts',
    'src/modules/settings/services/offline-releases/offline-releases-init-sync.ts',
  ]) {
    const src = read(`backend/${f}`);
    assert.ok(
      /on(ModuleInit|ApplicationBootstrap)\([^)]*\)[^{]*\{\n\s+if \(isPreflightBoot\(\)\) return;/.test(src),
      `${f} preflight-gated first in hook`,
    );
    assert.ok(!src.includes('schedulersDisabled'), `${f} not on the general scheduler switch`);
  }
  process.env.DISABLE_SCHEDULERS = 'true';
  assert.equal(schedulersDisabled(), true);
  process.env.DISABLE_SCHEDULERS = '1';
  assert.equal(schedulersDisabled(), false);
  process.env.ZS_PREFLIGHT = '1';
  assert.equal(isPreflightBoot(), true);
  process.env.ZS_PREFLIGHT = 'true';
  assert.equal(isPreflightBoot(), false);
  delete process.env.DISABLE_SCHEDULERS;
  delete process.env.ZS_PREFLIGHT;

  let w = makeWorld();
  stateFile(w);
  let r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"');
  assert.ok(r.stdout.includes('PATH=frontend-only'), `frontend-only classified: ${r.stdout} ${r.stderr}`);
  w = makeWorld({ backendDiff: true });
  stateFile(w);
  r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"');
  assert.ok(
    r.stdout.includes('PATH=restart') && r.stdout.includes('main.js'),
    'backend diff = restart with files printed',
  );
  w = makeWorld({ releasesChange: true });
  stateFile(w);
  r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"');
  assert.ok(r.stdout.includes('PATH=restart'), 'releases/ change alone = restart');
  w = makeWorld();
  stateFile(w);
  write(join(w.dir, 'list.txt'), 'a: applied\nb: applied\nc: pending\n');
  r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"', { ZS_FAKE_KYSELY_COUNT: '2' });
  assert.ok(r.stdout.includes('PATH=maintenance'), 'pending migration = maintenance');
  w = makeWorld();
  stateFile(w);
  r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"', { ZS_FAKE_KYSELY_COUNT: '3' });
  assert.ok(r.stdout.includes('PATH=maintenance'), 'db newer than build = maintenance');
  w = makeWorld();
  stateFile(w);
  r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"', { ZS_DEPLOY_FAST_PATH: '0' });
  assert.ok(r.stdout.includes('PATH=maintenance'), 'fast-path off = maintenance');
  w = makeWorld(); // no release-state
  r = harness(w, 'zs_classify_deploy; echo "PATH=$ZS_DEPLOY_PATH"');
  assert.ok(r.stdout.includes('PATH=restart'), 'missing release-state = restart');

  w = makeWorld({ backendDiff: true });
  stateFile(w);
  write(
    join(w.stage, 'backend/dist/main.js'),
    `require('fs').writeFileSync('${w.dir}/preflight-env', JSON.stringify({p:process.env.ZS_PREFLIGHT,s:process.env.DISABLE_SCHEDULERS}));setInterval(()=>{},1000);`,
  );
  r = harness(w, 'zs_deploy_dispatch; echo "RC=$?"');
  assert.ok(r.stdout.includes('RC=0'), `restart dispatch: ${r.stdout} ${r.stderr}`);
  const calls = readFileSync(w.log, 'utf8');
  assert.ok(calls.indexOf('block-on') < calls.indexOf('pm2 reload'), 'block on before reload');
  assert.ok(/pm2 reload .*block=on/.test(calls), 'block still on during reload');
  assert.ok(/health 3000 block=on/.test(calls), 'block still on during health');
  assert.ok(calls.indexOf('block-off') > calls.indexOf('health 3000'), 'block lifted after health');
  assert.ok(/pm2 reload .*preflight= sched=/.test(calls), 'pm2 env carries neither gate');
  const preEnv = JSON.parse(readFileSync(join(w.dir, 'preflight-env'), 'utf8'));
  assert.deepEqual(preEnv, { p: '1', s: 'true' }, 'preflight got both gates inline');

  // preflight failure changes nothing
  w = makeWorld({ backendDiff: true });
  stateFile(w);
  write(join(w.stage, 'backend/dist/main.js'), 'setInterval(()=>{},1000);');
  r = harness(w, 'zs_deploy_dispatch; echo "RC=$?"', { FAKE_HEALTH_FAIL_PORT: '3100' });
  assert.ok(r.stdout.includes('RC=1'), 'preflight failure aborts');
  assert.equal(readFileSync(join(w.target, 'backend/dist/main.js'), 'utf8'), 'live-backend', 'live backend unchanged');
  assert.ok(!existsSync(join(w.dir, 'block')), 'no write-block on preflight failure');

  // health failure after swap: trap inputs guarantee code-only rollback
  w = makeWorld({ backendDiff: true });
  stateFile(w);
  write(join(w.stage, 'backend/dist/main.js'), 'setInterval(()=>{},1000);');
  r = harness(
    w,
    'zs_deploy_dispatch; echo "RC=$? MAINT=$MAINTENANCE_ACTIVE MIG=$MIGRATIONS_STARTED SWAP=$DEPLOY_SWAPPED"',
    { FAKE_HEALTH_FAIL_PORT: '3000' },
  );
  assert.ok(r.stdout.includes('RC=1 MAINT=1 MIG=0 SWAP=1'), `trap rollback armed, db untouched: ${r.stdout}`);

  console.log('deploy-fast-path spec passed');
}
main();
