/*
DEPLOY-14 (part 2): rollback, drain, retain-assets, migrate-entry. Drives the REAL deploy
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
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  let w = makeWorld();
  stateFile(w);
  write(join(w.target, 'backend/dist.prev/main.js'), 'prev-backend');
  write(join(w.target, 'frontend/dist.prev/index.html'), 'prev-index');
  const backendPrevInode = statSync(join(w.target, 'backend/dist.prev/main.js')).ino;
  let r = harness(w, 'zs_deploy_dispatch; echo "RC=$?"');
  assert.ok(
    r.stdout.includes('frontend-only') && r.stdout.includes('RC=0'),
    `frontend dispatch: ${r.stdout} ${r.stderr}`,
  );
  assert.equal(readFileSync(join(w.target, 'frontend/dist/index.html'), 'utf8'), 'new-index');
  assert.ok(existsSync(join(w.target, 'frontend/dist/assets/old.js')), 'old asset retained');
  assert.ok(!existsSync(w.log) || !readFileSync(w.log, 'utf8').includes('pm2'), 'frontend-only never calls pm2');
  const rbEnv = {
    ZS_TARGET_DIR: w.target,
    ZS_RELEASE_STATE_FILE: join(w.dir, '.release-state'),
    ZS_DEPLOY_LOCK_FILE: join(w.dir, '.deploy.lock'),
    PATH: `${w.dir}/bin:${process.env.PATH}`,
  };
  // rollback.sh sources helpers beside itself; point it at repo scripts via a copy dir
  const rbDir = join(w.dir, 'scripts');
  mkdirSync(rbDir, { recursive: true });
  for (const f of ['rollback.sh', 'deploy-common.sh', 'retain-assets.sh', 'write-block.sh']) {
    write(join(rbDir, f), read(`scripts/deploy/${f}`), true);
  }
  r = sh(`bash ${rbDir}/rollback.sh`, w.dir, rbEnv);
  assert.equal(r.status, 0, `frontend rollback: ${r.stdout} ${r.stderr}`);
  assert.equal(readFileSync(join(w.target, 'frontend/dist/index.html'), 'utf8'), 'old-index');
  assert.equal(
    statSync(join(w.target, 'backend/dist.prev/main.js')).ino,
    backendPrevInode,
    'backend dist.prev untouched',
  );
  assert.equal(readFileSync(join(w.target, 'backend/dist/main.js'), 'utf8'), 'live-backend', 'backend untouched');
  r = sh(`bash ${rbDir}/rollback.sh`, w.dir, rbEnv);
  assert.notEqual(r.status, 0, 'repeat rollback refused');
  assert.ok((r.stdout + r.stderr).includes('already rolled back'), 'repeat refusal named');

  for (const [extra, needle] of [
    ['backend_had_migration=1\n', 'migration'],
    ['backend_lockfile_changed=1\n', 'lockfile'],
  ] as const) {
    const w2 = makeWorld();
    stateFile(w2);
    const st =
      readFileSync(join(w2.dir, '.release-state'), 'utf8').replace('last_path=maintenance', 'last_path=restart') +
      extra;
    // last value wins in zs_state_get (tail), so appended refusal flags apply
    writeFileSync(join(w2.dir, '.release-state'), st);
    write(join(w2.target, 'backend/dist.prev/main.js'), 'p');
    write(join(w2.target, 'frontend/dist.prev/index.html'), 'p');
    const d2 = join(w2.dir, 'scripts');
    mkdirSync(d2, { recursive: true });
    for (const f of ['rollback.sh', 'deploy-common.sh', 'retain-assets.sh', 'write-block.sh'])
      write(join(d2, f), read(`scripts/deploy/${f}`), true);
    const rr = sh(`bash ${d2}/rollback.sh`, w2.dir, {
      ZS_TARGET_DIR: w2.target,
      ZS_RELEASE_STATE_FILE: join(w2.dir, '.release-state'),
      ZS_DEPLOY_LOCK_FILE: join(w2.dir, '.deploy.lock'),
      PATH: `${w2.dir}/bin:${process.env.PATH}`,
    });
    assert.notEqual(rr.status, 0, `rollback refused with ${needle}`);
    assert.ok((rr.stdout + rr.stderr).toLowerCase().includes(needle), `refusal names ${needle}`);
  }

  // ---- drain --------------------------------------------------------
  w = makeWorld();
  r = harness(w, 'zs_drain_writers 5; echo "RC=$?"');
  assert.ok(r.stdout.includes('RC=0'), 'drain succeeds on zero readings');
  const drainSql = readFileSync(w.log, 'utf8');
  for (const needle of [
    "datname = 'zsystems_db'",
    "application_name = 'backend-new'",
    'xact_start IS NOT NULL',
    'backend_xid IS NOT NULL',
    "state LIKE 'idle in transaction%'",
  ]) {
    assert.ok(drainSql.includes(needle), `drain filter carries ${needle}`);
  }
  write(
    join(w.dir, 'bin/fake-psql'),
    '#!/usr/bin/env bash\nif [[ "$*" == *clock_timestamp* ]]; then echo "2026-12-27 17:00:00+02"; else echo 1; fi\n',
    true,
  );
  r = harness(w, 'zs_drain_writers 2; echo "RC=$?"');
  assert.ok(r.stdout.includes('RC=1'), 'blocking writer times the drain out');

  // ---- retain-assets epochs -----------------------------------------
  const adir = mkdtempSync(join(tmpdir(), 'zs-assets-'));
  const src = join(adir, 'src');
  const dst = join(adir, 'dst');
  write(join(src, 'assets/old.js'), 'old');
  write(join(dst, 'assets/new.js'), 'new');
  const tenDaysAgo = new Date(Date.now() - 10 * 86400_000);
  utimesSync(join(src, 'assets/old.js'), tenDaysAgo, tenDaysAgo);
  const t0 = 1_800_000_000;
  const retain = (s: string, d: string, now: number) =>
    sh(`. ${ROOT}/scripts/deploy/retain-assets.sh; zs_retain_assets ${s} ${d} ${now}`, adir);
  r = retain(src, dst, t0);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(dst, 'assets/old.js')), '10-day-old file exiting today is retained');
  assert.equal(readFileSync(join(dst, '.retained-assets'), 'utf8').trim(), `assets/old.js ${t0}`);
  // three successive deploys never renew the epoch
  let cur = dst;
  for (let i = 1; i <= 3; i++) {
    const next = join(adir, `dst${i}`);
    write(join(next, 'assets/new.js'), 'new');
    retain(cur, next, t0 + i * 3600);
    assert.equal(
      readFileSync(join(next, '.retained-assets'), 'utf8').trim(),
      `assets/old.js ${t0}`,
      'epoch never renewed',
    );
    cur = next;
  }
  const late = join(adir, 'late');
  write(join(late, 'assets/new.js'), 'new');
  retain(cur, late, t0 + 3 * 86400 + 1);
  assert.ok(!existsSync(join(late, 'assets/old.js')), 'retained asset expires after 3 days');
  // back in the build: manifest entry dropped, fresh file never overwritten
  const back = join(adir, 'back');
  write(join(back, 'assets/old.js'), 'fresh-old');
  retain(src, back, t0);
  assert.equal(readFileSync(join(back, 'assets/old.js'), 'utf8'), 'fresh-old', 'fresh file never overwritten');
  assert.equal(readFileSync(join(back, '.retained-assets'), 'utf8').trim(), '', 'returned asset leaves manifest');

  // ---- migrate-entry -------------------------------------------------
  const mdir = mkdtempSync(join(tmpdir(), 'zs-migrate-'));
  write(join(mdir, 'backend/scripts/migrate-entry.cjs'), read('backend/scripts/migrate-entry.cjs'));
  write(join(mdir, 'backend/node_modules/.bin/ts-node'), '#!/usr/bin/env bash\necho "ts-node $*"\n', true);
  write(
    join(mdir, 'dist/database/migrate.js'),
    'console.log("x: applied");console.error("nodepath="+process.env.NODE_PATH);',
  );
  let mr = sh(`node ${mdir}/backend/scripts/migrate-entry.cjs list`, mdir, {
    ZS_MIGRATE_FROM_JS: '0',
    ZS_MIGRATE_DIST: join(mdir, 'dist'),
  });
  assert.ok(mr.stdout.includes('ts-node src/database/migrate.ts list'), 'ZS_MIGRATE_FROM_JS=0 uses ts-node');
  assert.ok(mr.stderr.includes('engine=ts-node'), 'engine printed on stderr only');
  mr = sh(`node ${mdir}/backend/scripts/migrate-entry.cjs list`, mdir, {
    ZS_MIGRATE_FROM_JS: '1',
    ZS_MIGRATE_DIST: join(mdir, 'dist'),
  });
  assert.ok(mr.stdout.includes('x: applied'), 'built JS stdout passes through');
  assert.ok(mr.stderr.includes('engine=built-js') && mr.stderr.includes('node_modules'), 'built JS with NODE_PATH');
  mr = sh(`node ${mdir}/backend/scripts/migrate-entry.cjs down`, mdir, {
    ZS_MIGRATE_FROM_JS: '1',
    ZS_MIGRATE_DIST: join(mdir, 'gone'),
  });
  assert.ok(mr.stdout.includes('ts-node src/database/migrate.ts down'), 'missing dist falls back for revert');

  console.log('deploy-fast-path rollback spec passed');
}
main();
