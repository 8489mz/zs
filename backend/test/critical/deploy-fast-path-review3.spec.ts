/* DEPLOY-14 review 3: write-block token ownership (real
write-block.sh), same-build redeploy skip, per-dir status,
emergency docs. ZS_R3_ONLY=<n> runs one section. */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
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
const only = process.env.ZS_R3_ONLY || '';
const run = (n: string) => !only || only === n;
const SHA = 'a'.repeat(40);
const PREV = 'b'.repeat(40);

/* ---- 1: token ownership with the REAL write-block.sh ---- */
type RbWorld = ReturnType<typeof rbWorld>;
function rbWorld(lastPath: string, marker: 'none' | 'expired' | 'live') {
  const dir = mkdtempSync(join(tmpdir(), 'zs-r3-'));
  const target = join(dir, 'app');
  const snippet = join(dir, 'nginx/zs-write-block.conf');
  const site = join(dir, 'nginx/sites-enabled/zsystemai-subdomains');
  for (const [rel, body] of [
    ['backend/dist/main.js', 'live-backend'],
    ['backend/dist.prev/main.js', 'prev-backend'],
    ['frontend/dist/index.html', 'old-index'],
    ['frontend/dist/assets/old.js', 'old-asset'],
    ['frontend/dist.prev/index.html', 'prev-index'],
    ['frontend/dist.prev/assets/prev.js', 'prev-asset'],
    ['backend/.env', 'DATABASE_USER=zs_app\n'],
    ['deploy/nginx/write-block.conf', read('deploy/nginx/write-block.conf')],
  ] as const)
    write(join(target, rel), body);
  write(
    join(dir, '.release-state'),
    `current_sha=${SHA}\nprevious_sha=${PREV}\nlast_path=${lastPath}\nbackend_had_migration=0\nbackend_lockfile_changed=0\nfrontend_prev_valid=true\nbackend_prev_valid=true\nrolled_back=false\n`,
  );
  // Site already carries the include (production shape), except
  // the kill-before-block case rewrites it without.
  write(site, 'server {\n  server_name app.zsystemai.com;\n  include /etc/nginx/snippets/zs-write-block.conf;\n}\n');
  const now = Math.floor(Date.now() / 1000);
  if (marker !== 'none') {
    const expires = marker === 'expired' ? now - 60 : now + 600;
    write(
      snippet,
      read('deploy/nginx/write-block.conf')
        .replaceAll('__ZS_WRITE_BLOCK_EXPIRES_EPOCH__', String(expires))
        .replaceAll('__ZS_WRITE_BLOCK_TOKEN__', 'dead-deploy-token')
        .replaceAll('__ZS_WRITE_BLOCK_EXPIRED_REGEX__', 'never-matches'),
    );
  } else write(snippet, '# zs write-block: off\n');
  const markerBefore = readFileSync(snippet, 'utf8');
  write(join(dir, 'bin/pm2'), '#!/usr/bin/env bash\nexit 0\n', true);
  write(join(dir, 'bin/nginx'), '#!/usr/bin/env bash\nexit 0\n', true);
  write(
    join(dir, 'bin/systemctl'),
    `#!/usr/bin/env bash\n[ -n "\${KILL_ON_SYSTEMCTL:-}" ] && kill -TERM $PPID\nexit 0\n`,
    true,
  );
  write(join(dir, 'bin/sleep'), '#!/usr/bin/env bash\n[ "$1" = "0.5" ] && exit 0\nexec /bin/sleep "$@"\n', true);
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
  // Fake curl modelling nginx: probe sees 503+Retry-After only
  // while an unexpired marker is installed; health is 200
  // unless HEALTH_FAIL=1.
  write(
    join(dir, 'bin/curl'),
    `#!/usr/bin/env bash
args="$*"
case "$args" in
  *__zs_write_block_probe__*)
    exp=$(sed -n 's/^# zs-write-block-expires: //p' ${snippet} | head -1)
    if grep -q 'return 503' ${snippet} && [ -n "$exp" ] && [ "$exp" -gt "$(date +%s)" ]; then
      printf 'HTTP/2 503\\r\\nRetry-After: 120\\r\\n\\r\\n'
    else printf 'HTTP/2 404\\r\\n\\r\\n'; fi ;;
  *health*) [ -n "\${HEALTH_FAIL:-}" ] && echo 500 || echo 200 ;;
  *) echo 200 ;;
esac
`,
    true,
  );
  const scripts = join(dir, 'scripts');
  for (const f of ['rollback.sh', 'deploy-common.sh', 'retain-assets.sh', 'write-block.sh'])
    write(join(scripts, f), read(`scripts/deploy/${f}`), true);
  const runRb = (env: NodeJS.ProcessEnv = {}) =>
    sh(`bash ${scripts}/rollback.sh`, dir, {
      ZS_TARGET_DIR: target,
      ZS_RELEASE_STATE_FILE: join(dir, '.release-state'),
      ZS_DEPLOY_LOCK_FILE: join(dir, '.deploy.lock'),
      ZS_DRAIN_PSQL_CMD: join(dir, 'bin/fake-psql'),
      ZS_DRAIN_INITIAL_SLEEP: '0.1',
      ZS_SUDO: '',
      ZS_WRITE_BLOCK_SNIPPET: snippet,
      ZS_NGINX_SITE_CONF: site,
      ZS_NGINX_SITE_ENABLED_CONF: site,
      ZS_NGINX_SITES_ENABLED_DIR: join(dir, 'nginx/sites-enabled'),
      ZS_NGINX_SITES_AVAILABLE_DIR: join(dir, 'nginx/sites-available'),
      ZS_WRITE_BLOCK_RENEWER_LOG: join(dir, 'renewer.log'),
      PATH: `${dir}/bin:${process.env.PATH}`,
      ...env,
    });
  const snippetNow = () => readFileSync(snippet, 'utf8');
  return { dir, target, site, snippet, markerBefore, runRb, snippetNow };
}
const lifted = (w: RbWorld) => !w.snippetNow().includes('return 503');
const untouched = (w: RbWorld) => w.snippetNow() === w.markerBefore;

function tokenSection(): void {
  // Expired marker + successful restart rollback: lifted.
  let w = rbWorld('restart', 'expired');
  let r = w.runRb();
  assert.equal(r.status, 0, `expired marker success rc: ${r.stdout} ${r.stderr}`);
  assert.ok(lifted(w), 'expired marker: fresh block lifted after successful rollback');
  // Live marker from a dead deploy + success: lifted.
  w = rbWorld('restart', 'live');
  r = w.runRb();
  assert.equal(r.status, 0, `live marker success rc: ${r.stdout} ${r.stderr}`);
  assert.ok(lifted(w), 'live dead-deploy marker: block lifted after successful rollback');
  // Prior live marker + interruption after backend exchange,
  // outgoing restored healthy: lifted (token is ours now).
  w = rbWorld('restart', 'live');
  r = w.runRb({ KILL_AFTER_MV: '4' });
  assert.notEqual(r.status, 0, 'interrupted rollback exits non-zero');
  assert.equal(readFileSync(join(w.target, 'backend/dist/main.js'), 'utf8'), 'live-backend', 'outgoing restored');
  assert.ok(lifted(w), 'prior marker + interruption + healthy restore: block lifted');
  // Prior marker + interruption BEFORE write_block_on (killed
  // in install-include reload, token never minted): untouched.
  w = rbWorld('restart', 'live');
  write(w.site, 'server {\n  server_name app.zsystemai.com;\n}\n');
  r = w.runRb({ KILL_ON_SYSTEMCTL: '1' });
  assert.notEqual(r.status, 0, 'kill before write_block_on exits non-zero');
  assert.ok(untouched(w), 'prior marker untouched when write_block_on never reached');
  // Frontend-only + prior marker: untouched, rollback succeeds.
  w = rbWorld('frontend-only', 'live');
  r = w.runRb();
  assert.equal(r.status, 0, `frontend-only rc: ${r.stdout} ${r.stderr}`);
  assert.ok(untouched(w), 'frontend-only never touches a prior marker');
  // Running version unhealthy (returning AND outgoing fail
  // health): our block stays until TTL expiry.
  w = rbWorld('restart', 'none');
  r = w.runRb({ HEALTH_FAIL: '1' });
  assert.notEqual(r.status, 0, 'unhealthy rollback exits non-zero');
  assert.ok(w.snippetNow().includes('return 503'), 'unhealthy running version: block remains');
}

/* ---- 2: same-build redeploy skip ---- */
function sameBuildWorld(opts: { index?: string; sw?: string; rolledBack?: string; sha?: string }) {
  const dir = mkdtempSync(join(tmpdir(), 'zs-r3-same-'));
  const target = join(dir, 'app');
  const stage = join(dir, 'stage');
  write(join(target, 'frontend/dist/index.html'), 'live-index');
  write(join(target, 'frontend/dist/sw.js'), 'live-sw');
  write(join(target, 'frontend/dist.prev/index.html'), 'prev-index');
  write(join(target, 'backend/.env'), 'DATABASE_USER=zs_app\n');
  write(join(stage, 'frontend/dist/index.html'), opts.index ?? 'live-index');
  write(join(stage, 'frontend/dist/sw.js'), opts.sw ?? 'live-sw');
  const state = `current_sha=${SHA}\nprevious_sha=${PREV}\nlast_path=frontend-only\nfrontend_prev_valid=true\nrolled_back=${opts.rolledBack ?? 'false'}\n`;
  write(join(dir, '.release-state'), state);
  const r = sh(
    `TARGET_DIR=${target} STAGE_DIR=${stage} RELEASE_TGZ=${dir}/release.tgz DEPLOY_SHA=${opts.sha ?? SHA} ` +
      `ZS_RELEASE_STATE_FILE=${join(dir, '.release-state')} bash -c '` +
      `. ${ROOT}/scripts/deploy/deploy-common.sh; . ${ROOT}/scripts/deploy/retain-assets.sh; ` +
      `check_health() { echo health-ok; }; . ${ROOT}/scripts/deploy/fast-path.sh; zs_run_frontend_only'`,
    dir,
  );
  return { dir, target, stage, state, r };
}
function sameBuildSection(): void {
  let w = sameBuildWorld({});
  assert.equal(w.r.status, 0, `same-build rc: ${w.r.stdout} ${w.r.stderr}`);
  assert.ok(/same build/i.test(w.r.stdout), `same-build message: ${w.r.stdout}`);
  assert.ok(w.r.stdout.includes('health-ok'), 'same-build still health-checks');
  assert.equal(
    readFileSync(join(w.target, 'frontend/dist.prev/index.html'), 'utf8'),
    'prev-index',
    'dist.prev untouched',
  );
  assert.equal(readFileSync(join(w.dir, '.release-state'), 'utf8'), w.state, 'release-state untouched');
  assert.ok(!existsSync(w.stage), 'stage cleaned');
  // Differing index.html (VITE_* change): normal swap.
  w = sameBuildWorld({ index: 'new-index' });
  assert.equal(w.r.status, 0, `diff index rc: ${w.r.stdout} ${w.r.stderr}`);
  assert.equal(readFileSync(join(w.target, 'frontend/dist/index.html'), 'utf8'), 'new-index', 'diff index swaps');
  assert.equal(
    readFileSync(join(w.target, 'frontend/dist.prev/index.html'), 'utf8'),
    'live-index',
    'diff index rotates prev',
  );
  // Differing sw.js: normal swap.
  w = sameBuildWorld({ sw: 'new-sw' });
  assert.equal(readFileSync(join(w.target, 'frontend/dist/sw.js'), 'utf8'), 'new-sw', 'diff sw swaps');
  // rolled_back=true: normal swap even when identical.
  w = sameBuildWorld({ rolledBack: 'true' });
  assert.equal(
    readFileSync(join(w.target, 'frontend/dist.prev/index.html'), 'utf8'),
    'live-index',
    'rolled_back swaps',
  );
  // Different SHA: normal swap.
  w = sameBuildWorld({ sha: PREV });
  assert.equal(readFileSync(join(w.target, 'frontend/dist.prev/index.html'), 'utf8'), 'live-index', 'diff sha swaps');
}

/* ---- 3: status per-directory retained counts ---- */
function statusSection(): void {
  const dir = mkdtempSync(join(tmpdir(), 'zs-r3-status-'));
  const target = join(dir, 'app');
  write(join(target, 'frontend/dist/.retained-assets'), 'assets/a.js 1\nassets/b.js 1\nassets/c.js 1\n');
  write(join(target, 'frontend/dist.prev/.retained-assets'), 'assets/d.js 1\n');
  write(join(dir, '.release-state'), `current_sha=${SHA}\nlast_path=frontend-only\nrolled_back=false\n`);
  const r = sh(`bash ${ROOT}/scripts/deploy/rollback-workflow.sh`, dir, {
    ZS_RB_ACTION: 'status',
    ZS_TARGET_DIR: target,
    ZS_RELEASE_STATE_FILE: join(dir, '.release-state'),
    ZS_RB_SCRIPT_DIR: join(ROOT, 'scripts/deploy'),
  });
  assert.equal(r.status, 0, `status rc: ${r.stdout} ${r.stderr}`);
  assert.ok(r.stdout.includes('frontend/dist retained asset files: 3'), `dist count separate: ${r.stdout}`);
  assert.ok(r.stdout.includes('frontend/dist.prev retained asset files: 1'), `prev count separate: ${r.stdout}`);
  assert.ok(!r.stdout.includes('both manifests'), 'no summed retained line');
}

/* ---- 4: emergency docs ---- */
function docsSection(): void {
  for (const doc of ['docs/DEPLOYMENT_PIPELINE.md', 'ARCHITECTURE_INVARIANTS.md']) {
    const text = read(doc);
    assert.ok(text.includes('لو فيه deploy run شغال وقت مشكلة طارئة'), `${doc}: emergency deploy-running case`);
    assert.ok(text.includes('الـ rollback سيرفض'), `${doc}: rollback refuses while deploy active`);
    assert.ok(
      text.includes('ألغِ الـ run من رابطه فقط لو خطوة السيرفر لم تبدأ'),
      `${doc}: cancel only before server step`,
    );
    assert.ok(text.includes('ثم أعد المحاولة'), `${doc}: retry after cancel`);
  }
}

if (run('1')) tokenSection();
if (run('2')) sameBuildSection();
if (run('3')) statusSection();
if (run('4')) docsSection();
console.log('deploy-fast-path review3 spec passed');
