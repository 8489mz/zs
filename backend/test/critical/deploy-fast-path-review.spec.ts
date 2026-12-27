/* DEPLOY-14 review fixes: nginx 206/304 cache, rollback interruption,
lockfile flag across attempts, per-dir swap state, retain before block.
ZS_REVIEW_ONLY=<n> runs one section (fail-before evidence). */
import { strict as assert } from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const sh = (cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync('bash', ['-c', cmd], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 90000 });
function write(path: string, body: string, exec = false): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  if (exec) chmodSync(path, 0o755);
}
const only = process.env.ZS_REVIEW_ONLY || '';
const run = (n: string) => !only || only === n;
async function nginxSection(): Promise<void> {
  const conf = read('deploy/nginx/zsystemai-subdomains.conf');
  const map = conf.match(/map \$status \$zs_asset_cache_control \{[^}]+\}/)?.[0] || '';
  for (const code of ['200', '206', '304'])
    assert.ok(new RegExp(`^\\s*${code}\\s+"public, immutable";`, 'm').test(map), `map ${code} immutable: ${map}`);
  assert.ok(/default\s+"no-store";/.test(map), 'map default no-store');
  if (spawnSync('nginx', ['-v']).error) return; // static contract above still binds
  const dir = mkdtempSync(join(tmpdir(), 'zs-nginx-'));
  const port = 18100 + (process.pid % 400);
  write(join(dir, 'root/assets/app.js'), 'x'.repeat(500));
  const loc = (conf.match(/location \/assets\/ \{[^}]+\}/)?.[0] || '').replace(
    '/etc/nginx/snippets/zs-security-headers.conf',
    join(ROOT, 'deploy/nginx/security-headers.conf'),
  );
  assert.ok(loc.includes('add_header Cache-Control $zs_asset_cache_control always;'), 'assets location extracted');
  write(
    join(dir, 'nginx.conf'),
    `user root; pid ${dir}/nginx.pid; error_log ${dir}/err.log; events {}\nhttp { access_log off; client_body_temp_path ${dir}/bt; proxy_temp_path ${dir}/pt; fastcgi_temp_path ${dir}/ft; uwsgi_temp_path ${dir}/ut; scgi_temp_path ${dir}/st;\n${map}\nserver { listen 127.0.0.1:${port}; root ${dir}/root; include ${join(ROOT, 'deploy/nginx/security-headers.conf')};\n${loc} } }\n`,
  );
  const proc = spawn('nginx', ['-c', join(dir, 'nginx.conf'), '-p', dir, '-g', 'daemon off;']);
  try {
    await new Promise((r) => setTimeout(r, 700));
    const curl = (args: string) =>
      sh(`curl -s -D - -o /dev/null ${args} http://127.0.0.1:${port}/assets/app.js`, dir).stdout;
    const head200 = curl('');
    const etag = head200.match(/ETag: (\S+)/i)?.[1] || '';
    const cases: [string, string, string][] = [
      ['200', head200, 'public, immutable'],
      ['206', curl('-H "Range: bytes=0-9"'), 'public, immutable'],
      ['304', curl(`-H 'If-None-Match: ${etag}'`), 'public, immutable'],
      ['404', sh(`curl -s -D - -o /dev/null http://127.0.0.1:${port}/assets/gone.js`, dir).stdout, 'no-store'],
    ];
    for (const [code, head, cc] of cases) {
      assert.ok(head.startsWith(`HTTP/1.1 ${code}`), `nginx ${code}: ${head.split('\n')[0]}`);
      assert.ok(head.includes(`Cache-Control: ${cc}`), `nginx ${code} cache-control ${cc}: ${head}`);
      for (const h of [
        'Strict-Transport-Security',
        'Content-Security-Policy',
        'X-Frame-Options',
        'X-Content-Type-Options',
        'Referrer-Policy',
        'Permissions-Policy',
      ])
        assert.ok(head.includes(`${h}:`), `nginx ${code} keeps ${h}`);
    }
  } finally {
    proc.kill('SIGTERM');
  }
}
type World = { dir: string; target: string; stage: string; log: string; prevSha: string; newSha: string };
function makeWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), 'zs-review-'));
  const target = join(dir, 'app');
  const stage = join(dir, 'stage');
  const log = join(dir, 'calls.log');
  for (const [base, rel, body] of [
    [target, 'backend/dist/main.js', 'live-backend'],
    [target, 'backend/dist.prev/main.js', 'prev-backend'],
    [stage, 'backend/dist/main.js', 'new-backend'],
    [target, 'frontend/dist/index.html', 'old-index'],
    [target, 'frontend/dist/assets/old.js', 'old-asset'],
    [target, 'frontend/dist.prev/index.html', 'prev-index'],
    [target, 'frontend/dist.prev/assets/prev.js', 'prev-asset'],
    [stage, 'frontend/dist/index.html', 'new-index'],
    [stage, 'frontend/dist/assets/new.js', 'new-asset'],
    [target, 'backend/.env', 'DATABASE_USER=zs_app\n'],
    [dir, 'downloads/zsystems-van-rep.apk', 'apk'],
  ] as const)
    write(join(base, rel), body);
  write(
    join(dir, 'bin/pm2'),
    `#!/usr/bin/env bash\necho "pm2 $*" >> "${log}"\n[ -n "\${KILL_ON_PM2:-}" ] && kill -TERM $PPID\nexit 0\n`,
    true,
  );
  write(join(dir, 'bin/curl'), '#!/usr/bin/env bash\necho 200\n', true);
  write(
    join(dir, 'bin/mv'),
    `#!/usr/bin/env bash\n/bin/mv "$@"\nrc=$?\nn=$(cat ${dir}/mv-count 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${dir}/mv-count\n[ "\${KILL_AFTER_MV:-}" = "$n" ] && kill -TERM $PPID\nexit $rc\n`,
    true,
  );
  write(
    join(dir, 'bin/fake-psql'),
    '#!/usr/bin/env bash\nif [[ "$*" == *clock_timestamp* ]]; then echo "2026-12-27 17:00:00+02"; else echo 0; fi\n',
    true,
  );
  const git = (cmd: string) => sh(`git -C ${target} ${cmd}`, dir);
  sh(`git init -q ${target}`, dir);
  git('config user.email t@t.t');
  git('config user.name t');
  write(join(target, 'backend/package-lock.json'), '{"v":1}');
  git('add -A');
  git('commit -qm prev');
  const prevSha = git('rev-parse HEAD').stdout.trim();
  write(join(target, 'backend/package-lock.json'), '{"v":2}');
  git('add -A');
  git('commit -qm new');
  const newSha = git('rev-parse HEAD').stdout.trim();
  return { dir, target, stage, log, prevSha, newSha };
}
function state(w: World, lastPath: string, backendSha: string): void {
  write(
    join(w.dir, '.release-state'),
    `current_sha=${w.newSha}\nprevious_sha=${w.prevSha}\nlast_path=${lastPath}\nbackend_sha=${backendSha}\nbackend_had_migration=0\nbackend_lockfile_changed=0\nfrontend_prev_valid=true\nbackend_prev_valid=true\nrolled_back=false\n`,
  );
}
function rollbackWorld(lastPath: string): { w: World; runRb: (env: NodeJS.ProcessEnv) => ReturnType<typeof sh> } {
  const w = makeWorld();
  state(w, lastPath, w.prevSha);
  const d = join(w.dir, 'scripts');
  for (const f of ['rollback.sh', 'deploy-common.sh', 'retain-assets.sh'])
    write(join(d, f), read(`scripts/deploy/${f}`), true);
  write(
    join(d, 'write-block.sh'),
    `WRITE_BLOCK_TOKEN=""\nwrite_block_current_token() { cat ${w.dir}/block-flag 2>/dev/null; }\nwrite_block_on() { echo block-on >> ${w.log}; WRITE_BLOCK_TOKEN="ours-$$"; printf '%s' "$WRITE_BLOCK_TOKEN" > ${w.dir}/block-flag; }\nwrite_block_off() { echo block-off >> ${w.log}; rm -f ${w.dir}/block-flag; WRITE_BLOCK_TOKEN=""; }\nwrite_block_start_renewer() { echo renewer-on >> ${w.log}; }\nwrite_block_stop_renewer() { echo renewer-off >> ${w.log}; }\n`,
  );
  const runRb = (env: NodeJS.ProcessEnv) =>
    sh(`bash ${d}/rollback.sh`, w.dir, {
      ZS_TARGET_DIR: w.target,
      ZS_RELEASE_STATE_FILE: join(w.dir, '.release-state'),
      ZS_DEPLOY_LOCK_FILE: join(w.dir, '.deploy.lock'),
      ZS_DRAIN_PSQL_CMD: join(w.dir, 'bin/fake-psql'),
      ZS_DRAIN_INITIAL_SLEEP: '0.1',
      PATH: `${w.dir}/bin:${process.env.PATH}`,
      ...env,
    });
  return { w, runRb };
}
const fileText = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '<missing>');
function rollbackSection(): void {
  // mv #1 = retain manifest; backend exchange mv 2-4, frontend 5-7.
  for (const [name, lastPath, env] of [
    ['after-first-swap', 'restart', { KILL_AFTER_MV: '4' }],
    ['after-both-swaps', 'restart', { KILL_AFTER_MV: '7' }],
    ['during-reload', 'restart', { KILL_ON_PM2: '1' }],
    ['frontend-only', 'frontend-only', { KILL_AFTER_MV: '4' }],
  ] as const) {
    const { w, runRb } = rollbackWorld(lastPath);
    const r = runRb(env);
    assert.notEqual(r.status, 0, `${name}: interrupted rollback exits non-zero`);
    assert.equal(fileText(join(w.target, 'backend/dist/main.js')), 'live-backend', `${name}: backend restored`);
    assert.equal(fileText(join(w.target, 'frontend/dist/index.html')), 'old-index', `${name}: frontend restored`);
    const log = existsSync(w.log) ? readFileSync(w.log, 'utf8') : '';
    if (lastPath !== 'frontend-only') {
      assert.ok(log.includes('block-off'), `${name}: write-block lifted by trap: ${log}`);
      assert.ok(
        log.indexOf('renewer-off') > -1 && log.indexOf('renewer-off') < log.indexOf('block-off'),
        `${name}: renewer stopped before lift`,
      );
      assert.ok((log.match(/pm2 reload/g) || []).length >= 1, `${name}: backend restarted by trap: ${log}`);
    } else {
      assert.ok(!log.includes('pm2'), 'frontend-only interruption never touches pm2');
      assert.ok(!log.includes('block-on'), 'frontend-only interruption never blocks writes');
    }
  }
}
function lockfileSection(): void {
  const cases: [string, string, string, string][] = [
    // name, backend_sha, ZS_LOCKFILE_CHANGED (npm ci ran), expected
    ['lockfile differs, npm ci skipped (retry)', 'PREV', '0', '1'],
    ['lockfile same, npm ci skipped', 'NEW', '0', '0'],
    ['lockfile same, npm ci ran', 'NEW', '1', '1'],
    ['backend_sha missing', '', '0', '1'],
    ['backend_sha unknown to git', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '0', '1'],
  ];
  for (const [name, shaKind, npmCi, expected] of cases) {
    const w = makeWorld();
    state(w, 'restart', shaKind === 'PREV' ? w.prevSha : shaKind === 'NEW' ? w.newSha : shaKind);
    const r = sh(
      `. ${ROOT}/scripts/deploy/deploy-common.sh; TARGET_DIR=${w.target}; DEPLOY_SHA=${w.newSha}; ZS_LOCKFILE_CHANGED=${npmCi}; zs_lockfile_changed_since_backend_sha`,
      w.dir,
      { ZS_RELEASE_STATE_FILE: join(w.dir, '.release-state') },
    );
    assert.equal(r.stdout.trim(), expected, `${name}: got "${r.stdout.trim()}" ${r.stderr}`);
  }
  const oracle = read('scripts/deploy/oracle-remote.sh');
  const fast = read('scripts/deploy/fast-path.sh');
  assert.ok(oracle.includes('zs_lockfile_changed_since_backend_sha'), 'maintenance records computed lockfile flag');
  assert.ok(fast.includes('zs_lockfile_changed_since_backend_sha'), 'restart records computed lockfile flag');
}
function swapSection(): void {
  const w = makeWorld();
  const harness = (body: string) => `
set -uo pipefail
TARGET_DIR=${w.target}; STAGE_DIR=${w.stage}; DEPLOY_SHA=${w.newSha}
MAINTENANCE_ACTIVE=0; WRITE_BLOCK_ACTIVE=0; DEPLOY_SWAPPED=0; DEPLOY_HEALTH_OK=0
DEPLOY_ROLLBACK_DONE=0; MIGRATIONS_STARTED=0; DB_HANDLED=0; FRONTEND_ONLY_SWAPPED=0
ZS_BACKEND_SWAP_STATE=0; ZS_FRONTEND_SWAP_STATE=0; DEPLOY_STAGE=test; PREFLIGHT_PID=""
export PATH=${w.dir}/bin:$PATH
export ZS_RELEASE_STATE_FILE=${w.dir}/.release-state
stop_preflight() { return 0; }
stop_backend_verified() { return 0; }
maintenance_restart_previous() { echo restarted >> ${w.log}; }
check_health() { return 0; }
write_block_is_on() { return 1; }
write_block_off() { echo block-off >> ${w.log}; }
write_block_stop_renewer() { :; }
. ${ROOT}/scripts/deploy/deploy-common.sh
. ${ROOT}/scripts/deploy/retain-assets.sh
${body}`;
  const oracle = read('scripts/deploy/oracle-remote.sh');
  const trapBlock = oracle.slice(
    oracle.indexOf('write_block_off_and_stop_renewer() {'),
    oracle.indexOf("trap 'exit 129' HUP") + "trap 'exit 129' HUP".length,
  );
  // frontend-only swap killed after mv #1 (live -> .prev)
  let r = sh(harness(`${trapBlock}\nzs_swap_in "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist"`), w.dir, {
    KILL_AFTER_MV: '1',
  });
  assert.equal(r.status, 143, `mid-swap TERM: ${r.stdout} ${r.stderr}`);
  assert.equal(fileText(join(w.target, 'frontend/dist/index.html')), 'old-index', 'mid-swap frontend restored by trap');
  // stale .prev (state 0) is never restored
  const w2 = makeWorld();
  const h2 = harness('').replaceAll(w.dir, w2.dir).replaceAll(w.target, w2.target).replaceAll(w.stage, w2.stage);
  r = sh(`${h2}\n${trapBlock}\nMAINTENANCE_ACTIVE=1; exit 1`, w2.dir);
  assert.equal(fileText(join(w2.target, 'backend/dist/main.js')), 'live-backend', 'stale backend .prev not restored');
  assert.equal(fileText(join(w2.target, 'frontend/dist/index.html')), 'old-index', 'stale frontend .prev not restored');
  assert.equal(fileText(join(w2.target, 'backend/dist.prev/main.js')), 'prev-backend', 'stale .prev left in place');
}
function orderingSection(): void {
  const oracle = read('scripts/deploy/oracle-remote.sh');
  const retainAt = oracle.indexOf('zs_retain_assets "$TARGET_DIR/frontend/dist" "$STAGE_DIR/frontend/dist"');
  const blockAt = oracle.indexOf('if ! write_block_on; then');
  assert.ok(retainAt > -1 && blockAt > -1 && retainAt < blockAt, 'maintenance retains assets before write-block');
  const w = makeWorld();
  state(w, 'restart', w.prevSha);
  const script = `
set -uo pipefail
TARGET_DIR=${w.target}; STAGE_DIR=${w.stage}; DEPLOY_SHA=${w.newSha}
RELEASE_TGZ=${w.dir}/release.tgz; PREFLIGHT_PORT=3100; PREFLIGHT_PID=""
BACKEND_PM2_NAME=zsystems-backend
MAINTENANCE_ACTIVE=0; WRITE_BLOCK_ACTIVE=0; DEPLOY_SWAPPED=0; DEPLOY_HEALTH_OK=0
DEPLOY_ROLLBACK_DONE=0; MIGRATIONS_STARTED=0; DB_HANDLED=0; FRONTEND_ONLY_SWAPPED=0
ZS_BACKEND_SWAP_STATE=0; ZS_FRONTEND_SWAP_STATE=0; ZS_LOCKFILE_CHANGED=0; DEPLOY_STAGE=test
export PATH=${w.dir}/bin:$PATH
export ZS_RELEASE_STATE_FILE=${w.dir}/.release-state
export ZS_DOWNLOADS_DIR=${w.dir}/downloads
export ZS_DRAIN_PSQL_CMD=${w.dir}/bin/fake-psql
export ZS_DRAIN_INITIAL_SLEEP=0.1
exec >> ${w.log} 2>&1
write_block_on() { echo block-on; }
write_block_off() { echo block-off; }
write_block_start_renewer() { echo renewer; }
write_block_stop_renewer() { :; }
write_block_off_and_stop_renewer() { write_block_off; }
check_health() { return 0; }
clear_stale_preflight_port() { return 0; }
wait_preflight_port_free() { return 0; }
stop_preflight() { PREFLIGHT_PID=""; rm -f "$STAGE_DIR/backend/node_modules"; return 0; }
. ${ROOT}/scripts/deploy/deploy-common.sh
. ${ROOT}/scripts/deploy/retain-assets.sh
. ${ROOT}/scripts/deploy/fast-path.sh
zs_preflight_new_build() { echo preflight; }
zs_run_restart; echo "RC=$?"`;
  const r = sh(script, w.dir);
  const log = existsSync(w.log) ? readFileSync(w.log, 'utf8') : '';
  assert.ok(log.includes('RC=0'), `restart ordering run: ${log} ${r.stderr}`);
  const retainIdx = log.search(/retain/i);
  const apkIdx = log.indexOf('Van rep APK restored');
  const blockIdx = log.indexOf('block-on');
  assert.ok(retainIdx > -1 && retainIdx < blockIdx, `retain before block-on: ${log}`);
  assert.ok(apkIdx > -1 && apkIdx < blockIdx, `APK copy before block-on: ${log}`);
}
function retainEmptySection(): void {
  const dir = mkdtempSync(join(tmpdir(), 'zs-retain-'));
  write(join(dir, 'src/assets/old.js'), 'old-asset');
  mkdirSync(join(dir, 'dst/assets'), { recursive: true }); // empty target assets/
  const r = sh(`. ${ROOT}/scripts/deploy/retain-assets.sh; zs_retain_assets ${dir}/src ${dir}/dst 1000`, dir);
  assert.equal(r.status, 0, `empty target assets: ${r.stdout} ${r.stderr}`);
  assert.equal(fileText(join(dir, 'dst/assets/old.js')), 'old-asset', 'retained into empty assets dir');
}
async function main(): Promise<void> {
  if (run('1')) await nginxSection();
  [rollbackSection, lockfileSection, swapSection, orderingSection, retainEmptySection].forEach((f, i) => {
    if (run(String(i + 2))) f();
  });
  console.log('deploy-fast-path review spec passed');
}
void main();
