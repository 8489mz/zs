/* DEPLOY-14 rollback workflow review 2: stale active-deploy check,
job concurrency structure, pre-existing write-block ownership, docs.
ZS_RBR_ONLY=<n> runs one section (fail-before evidence). */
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
const only = process.env.ZS_RBR_ONLY || '';
const run = (n: string) => !only || only === n;
const SHA = 'a'.repeat(40);

type World = { dir: string; target: string; log: string; ghCount: string };
function makeWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), 'zs-rbr-'));
  const target = join(dir, 'app');
  const log = join(dir, 'calls.log');
  const ghCount = join(dir, 'gh-count');
  write(join(target, 'frontend/dist/index.html'), 'index');
  write(join(target, 'frontend/dist.prev/index.html'), 'prev');
  write(join(target, 'backend/dist/main.js'), 'main');
  write(
    join(dir, '.release-state'),
    `current_sha=${SHA}\nprevious_sha=${'b'.repeat(40)}\nlast_path=frontend-only\nrolled_back=false\n`,
  );
  write(join(dir, 'scripts/rollback.sh'), `#!/usr/bin/env bash\necho "rollback.sh $*" >> ${log}\nexit 0\n`, true);
  write(join(dir, 'scripts/deploy-common.sh'), read('scripts/deploy/deploy-common.sh'));
  write(join(dir, 'bin/ssh'), '#!/usr/bin/env bash\nfor a in "$@"; do cmd="$a"; done\nexec bash -c "$cmd"\n', true);
  // Fake gh: FAKE_GH_MODE drives the deploy-runs listing. The old
  // runner asked for total_count with a status filter; the fake
  // answers that shape with a stale 1 while every listed run is
  // completed - the exact live false refusal (run 52159085544).
  write(
    join(dir, 'bin/gh'),
    `#!/usr/bin/env bash
n=$(cat ${ghCount} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${ghCount}
case "$FAKE_GH_MODE" in
  api-fail) exit 1 ;;
  queued) echo "777 queued https://github.com/8489mz/zs/actions/runs/777" ;;
  transient) [ "$n" -lt 2 ] && echo "777 queued https://github.com/8489mz/zs/actions/runs/777" || echo "776 completed https://github.com/8489mz/zs/actions/runs/776" ;;
  *) echo "776 completed https://github.com/8489mz/zs/actions/runs/776" ;;
esac
`,
    true,
  );
  return { dir, target, log, ghCount };
}
function runRunner(w: World, mode: string) {
  return sh(`bash ${ROOT}/scripts/deploy/rollback-workflow-run.sh`, ROOT, {
    PATH: `${w.dir}/bin:${process.env.PATH}`,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: '8489mz/zs',
    GH_TOKEN: 'fake',
    FAKE_GH_MODE: mode,
    ZS_RB_ACTION: 'rollback',
    ZS_RB_EXPECTED_LAST_PATH: 'frontend-only',
    ZS_RB_EXPECTED_CURRENT_SHA: SHA,
    ZS_RB_REASON: 'review-2 trial',
    ZS_RB_RUN_ID: '4243',
    ZS_RB_REMOTE_TMP: w.dir,
    ZS_RB_POLL_SECONDS: '1',
    ZS_RB_ACTIVE_RETRY_SECONDS: '0',
    ZS_TARGET_DIR: w.target,
    ZS_RELEASE_STATE_FILE: join(w.dir, '.release-state'),
    ZS_DEPLOY_LOCK_FILE: join(w.dir, '.deploy.lock'),
    ZS_RB_SCRIPT_DIR: join(w.dir, 'scripts'),
    ORACLE_HOST: 'server.invalid',
    ORACLE_USER: 'ubuntu',
    ORACLE_PORT: '22',
  });
}
const ghCalls = (w: World) => Number(existsSync(w.ghCount) ? readFileSync(w.ghCount, 'utf8').trim() : '0');
const calls = (w: World) => (existsSync(w.log) ? readFileSync(w.log, 'utf8') : '');

function runnerSection(): void {
  // Stale total_count, all listed runs completed -> proceed.
  let w = makeWorld();
  let r = runRunner(w, 'stale');
  assert.equal(r.status, 0, `stale count must not refuse: ${r.stdout} ${r.stderr}`);
  assert.ok(calls(w).includes('rollback.sh'), 'stale count: rollback reached the server');
  // One queued among latest -> refuse after 3 attempts, id + URL.
  w = makeWorld();
  r = runRunner(w, 'queued');
  assert.notEqual(r.status, 0, 'queued deploy refuses');
  assert.ok(`${r.stdout}${r.stderr}`.includes('777'), `refusal prints run id: ${r.stdout} ${r.stderr}`);
  assert.ok(`${r.stdout}${r.stderr}`.includes('actions/runs/777'), 'refusal prints run URL');
  assert.equal(ghCalls(w), 3, `retried 3 times before refusing, got ${ghCalls(w)}`);
  assert.equal(calls(w), '', 'queued refusal changes nothing');
  // API failure -> refuse after retries.
  w = makeWorld();
  r = runRunner(w, 'api-fail');
  assert.notEqual(r.status, 0, 'API failure refuses');
  assert.equal(ghCalls(w), 3, `API failure retried 3 times, got ${ghCalls(w)}`);
  assert.equal(calls(w), '', 'API failure changes nothing');
  // Transient active reading clears on retry -> proceed.
  w = makeWorld();
  r = runRunner(w, 'transient');
  assert.equal(r.status, 0, `transient active clears: ${r.stdout} ${r.stderr}`);
  assert.ok(calls(w).includes('rollback.sh'), 'transient: rollback reached the server');
  // Precheck-only mode: validates + active check, no server touch.
  w = makeWorld();
  r = sh(`bash ${ROOT}/scripts/deploy/rollback-workflow-run.sh`, ROOT, {
    PATH: `${w.dir}/bin:${process.env.PATH}`,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: '8489mz/zs',
    GH_TOKEN: 'fake',
    FAKE_GH_MODE: 'stale',
    ZS_RB_ACTION: 'rollback',
    ZS_RB_EXPECTED_LAST_PATH: 'frontend-only',
    ZS_RB_EXPECTED_CURRENT_SHA: SHA,
    ZS_RB_REASON: 'precheck',
    ZS_RB_RUN_ID: '4243',
    ZS_RB_PRECHECK_ONLY: '1',
    ZS_RB_ACTIVE_RETRY_SECONDS: '0',
  });
  assert.equal(r.status, 0, `precheck-only passes: ${r.stdout} ${r.stderr}`);
  assert.equal(calls(w), '', 'precheck-only never touches the server');
}

function structureSection(): void {
  const wf = read('.github/workflows/rollback-oracle.yml');
  const jobsAt = wf.indexOf('\njobs:');
  assert.ok(jobsAt > -1, 'workflow has jobs');
  const body = wf.slice(jobsAt);
  const jobBlock = (name: string) => {
    const m = body.match(new RegExp(`\\n {2}${name}:\\n([\\s\\S]*?)(?=\\n {2}[a-z][a-z-]*:\\n|$)`));
    assert.ok(m, `job ${name} exists`);
    return m[1];
  };
  const precheck = jobBlock('precheck');
  const status = jobBlock('status');
  const execute = jobBlock('execute');
  assert.ok(!precheck.includes('concurrency'), 'precheck job has no deploy concurrency group');
  assert.ok(!status.includes('concurrency'), 'status job has no deploy concurrency group');
  assert.ok(execute.includes('group: deploy-oracle-saas'), 'execute job holds the deploy group');
  assert.ok(execute.includes('cancel-in-progress: false'), 'execute never cancels a deploy');
  assert.ok(/needs:\s*precheck/.test(execute), 'execute needs precheck');
  assert.ok(precheck.includes("inputs.action != 'status'"), 'precheck only for rollback/roll-forward');
  assert.ok(status.includes("inputs.action == 'status'"), 'status job only for status');
  assert.ok(execute.includes("inputs.action != 'status'"), 'execute only for rollback/roll-forward');
  assert.ok(precheck.includes('ZS_RB_PRECHECK_ONLY'), 'precheck runs the active-deploy check only');
  const runner = read('scripts/deploy/rollback-workflow-run.sh');
  assert.ok(!runner.includes('total_count'), 'runner never trusts total_count with a status filter');
  // Docs: rollback returns the LAST deploy only.
  for (const doc of ['docs/DEPLOYMENT_PIPELINE.md', 'ARCHITECTURE_INVARIANTS.md']) {
    const text = read(doc);
    assert.ok(text.includes('الرجوع يرجع آخر نشر فقط'), `${doc}: rollback returns last deploy only`);
    assert.ok(text.includes('revert ونشر جديد'), `${doc}: older backend problem needs revert + new deploy`);
    assert.ok(text.includes('أي دمج بعد الرجوع ينشر main كاملاً'), `${doc}: merge after rollback deploys full main`);
    assert.ok(text.includes('revert للكود المعيب أولاً'), `${doc}: revert defective code first`);
  }
}

function trapWorld(lastPath: string, preexisting: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'zs-rbr-trap-'));
  const target = join(dir, 'app');
  const log = join(dir, 'calls.log');
  const flag = join(dir, 'block.flag');
  for (const [rel, body] of [
    ['backend/dist/main.js', 'live-backend'],
    ['backend/dist.prev/main.js', 'prev-backend'],
    ['frontend/dist/index.html', 'old-index'],
    ['frontend/dist/assets/old.js', 'old-asset'],
    ['frontend/dist.prev/index.html', 'prev-index'],
    ['frontend/dist.prev/assets/prev.js', 'prev-asset'],
    ['backend/.env', 'DATABASE_USER=zs_app\n'],
  ] as const)
    write(join(target, rel), body);
  write(
    join(dir, '.release-state'),
    `current_sha=${SHA}\nprevious_sha=${'b'.repeat(40)}\nlast_path=${lastPath}\nbackend_had_migration=0\nbackend_lockfile_changed=0\nfrontend_prev_valid=true\nbackend_prev_valid=true\nrolled_back=false\n`,
  );
  write(join(dir, 'bin/pm2'), `#!/usr/bin/env bash\necho "pm2 $*" >> ${log}\nexit 0\n`, true);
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
  const d = join(dir, 'scripts');
  for (const f of ['rollback.sh', 'deploy-common.sh', 'retain-assets.sh'])
    write(join(d, f), read(`scripts/deploy/${f}`), true);
  write(
    join(d, 'write-block.sh'),
    // Token-ownership stub (review 3): on-disk flag holds the
    // token; write_block_on replaces it under this run's token.
    `WRITE_BLOCK_TOKEN=""\nwrite_block_current_token() { cat ${flag} 2>/dev/null; }\nwrite_block_is_on() { [ -f ${flag} ]; }\nwrite_block_on() { echo block-on >> ${log}; WRITE_BLOCK_TOKEN="ours-$$"; printf '%s' "$WRITE_BLOCK_TOKEN" > ${flag}; }\nwrite_block_off() { echo block-off >> ${log}; rm -f ${flag}; WRITE_BLOCK_TOKEN=""; }\nwrite_block_start_renewer() { echo renewer-on >> ${log}; }\nwrite_block_stop_renewer() { echo renewer-off >> ${log}; }\n`,
  );
  if (preexisting) write(flag, 'previous-deploy-token');
  const runRb = (env: NodeJS.ProcessEnv) =>
    sh(`bash ${d}/rollback.sh`, dir, {
      ZS_TARGET_DIR: target,
      ZS_RELEASE_STATE_FILE: join(dir, '.release-state'),
      ZS_DEPLOY_LOCK_FILE: join(dir, '.deploy.lock'),
      ZS_DRAIN_PSQL_CMD: join(dir, 'bin/fake-psql'),
      ZS_DRAIN_INITIAL_SLEEP: '0.1',
      PATH: `${dir}/bin:${process.env.PATH}`,
      ...env,
    });
  return { dir, target, log, flag, runRb };
}

function trapSection(): void {
  // mv #1 = retain manifest; backend exchange mv 2-4.
  // Prior marker + interruption after swap, outgoing restored
  // healthy: block lifted - write_block_on replaced the marker
  // under this run's token, so ownership is ours (review 3;
  // this expectation replaces the review-2 one).
  let t = trapWorld('restart', true);
  let r = t.runRb({ KILL_AFTER_MV: '4' });
  assert.notEqual(r.status, 0, 'pre-existing: interrupted rollback exits non-zero');
  assert.ok(!existsSync(t.flag), 'prior marker replaced under our token: lifted after healthy restore');
  assert.ok(
    (existsSync(t.log) ? readFileSync(t.log, 'utf8') : '').includes('block-off'),
    'trap lifts the block this run owns by token',
  );
  // Block set by this run + interruption: lifted.
  t = trapWorld('restart', false);
  r = t.runRb({ KILL_AFTER_MV: '4' });
  assert.notEqual(r.status, 0, 'own block: interrupted rollback exits non-zero');
  assert.ok(!existsSync(t.flag), 'own write-block lifted after interruption');
  assert.ok((existsSync(t.log) ? readFileSync(t.log, 'utf8') : '').includes('block-off'), 'trap lifts its own block');
  // Frontend-only + pre-existing block + interruption after swap.
  t = trapWorld('frontend-only', true);
  r = t.runRb({ KILL_AFTER_MV: '4' });
  assert.notEqual(r.status, 0, 'frontend-only: interrupted rollback exits non-zero');
  assert.ok(existsSync(t.flag), 'frontend-only: pre-existing block remains');
  assert.equal(readFileSync(join(t.target, 'frontend/dist/index.html'), 'utf8'), 'old-index', 'frontend restored');
}

if (run('1')) runnerSection();
if (run('2')) structureSection();
if (run('3')) trapSection();
console.log('deploy-fast-path rollback review spec passed');
