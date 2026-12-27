/* DEPLOY-14 manual rollback workflow: static contract, server-side
validation under the shared flock, detached execution.
ZS_RBW_ONLY=<n> runs one section (fail-before evidence). */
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
const only = process.env.ZS_RBW_ONLY || '';
const run = (n: string) => !only || only === n;
const SHA = 'a'.repeat(40);

function staticSection(): void {
  const wf = read('.github/workflows/rollback-oracle.yml');
  assert.ok(/^on:\n {2}workflow_dispatch:/m.test(wf), 'manual dispatch only');
  assert.ok(!/^ {2}(push|pull_request|schedule):/m.test(wf), 'no automatic triggers');
  for (const input of ['action', 'expected_last_path', 'expected_current_sha', 'reason'])
    assert.ok(wf.includes(`${input}:`), `input ${input} declared`);
  assert.ok(/action:[\s\S]*?default: status/.test(wf), 'action defaults to status');
  for (const choice of ['status', 'rollback', 'roll-forward'])
    assert.ok(wf.includes(`- ${choice}`), `action choice ${choice}`);
  assert.ok(wf.includes('group: deploy-oracle-saas'), 'same concurrency group as deploy');
  assert.ok(wf.includes('cancel-in-progress: false'), 'never cancels a running deploy');
  assert.ok(/permissions:\n {2}contents: read\n {2}actions: read/.test(wf), 'minimal permissions');
  assert.ok(wf.includes('secrets.ORACLE_SSH_KEY'), 'same SSH key secret as deploy');
  assert.ok(wf.includes('secrets.ORACLE_SSH_KNOWN_HOSTS'), 'same known-hosts secret as deploy');
  for (const block of wf.split(/run: \|/).slice(1))
    assert.ok(!block.split(/\n {6}- name:/)[0].includes('${{'), 'no expressions inside run scripts');
  const runner = read('scripts/deploy/rollback-workflow-run.sh');
  assert.ok(runner.includes('StrictHostKeyChecking=yes'), 'strict host key checking');
  assert.ok(runner.includes('refs/heads/main'), 'refuses non-main refs');
  assert.ok(runner.includes('deploy-oracle.yml/runs'), 'checks for a running deploy');
  assert.ok(runner.includes('setsid') && runner.includes('nohup'), 'detached server execution');
  const server = read('scripts/deploy/rollback-workflow.sh');
  assert.ok(server.includes("grep -v '^env_sha256='"), 'status excludes the env fingerprint');
}

type World = { dir: string; target: string; log: string };
function makeWorld(rolledBack: string): World {
  const dir = mkdtempSync(join(tmpdir(), 'zs-rbw-'));
  const target = join(dir, 'app');
  const log = join(dir, 'calls.log');
  write(join(target, 'frontend/dist/index.html'), 'index');
  write(join(target, 'frontend/dist/assets/a.js'), 'a');
  write(join(target, 'frontend/dist.prev/index.html'), 'prev');
  write(join(target, 'backend/dist/main.js'), 'main');
  write(join(target, 'frontend/dist/.retained-assets'), 'assets/old.js 1000\nassets/older.js 900\n');
  write(
    join(dir, '.release-state'),
    `current_sha=${SHA}\nprevious_sha=${'b'.repeat(40)}\nlast_path=frontend-only\nrolled_back=${rolledBack}\nenv_sha256=deadbeefsecret\n`,
  );
  write(join(dir, 'scripts/rollback.sh'), `#!/usr/bin/env bash\necho "rollback.sh $*" >> ${log}\nexit 0\n`, true);
  write(join(dir, 'scripts/deploy-common.sh'), read('scripts/deploy/deploy-common.sh'));
  return { dir, target, log };
}
function runServer(w: World, env: NodeJS.ProcessEnv) {
  return sh(`bash ${ROOT}/scripts/deploy/rollback-workflow.sh`, w.dir, {
    ZS_TARGET_DIR: w.target,
    ZS_RELEASE_STATE_FILE: join(w.dir, '.release-state'),
    ZS_DEPLOY_LOCK_FILE: join(w.dir, '.deploy.lock'),
    ZS_RB_SCRIPT_DIR: join(w.dir, 'scripts'),
    ...env,
  });
}
const calls = (w: World) => (existsSync(w.log) ? readFileSync(w.log, 'utf8') : '');
const okEnv = {
  ZS_RB_EXPECTED_LAST_PATH: 'frontend-only',
  ZS_RB_EXPECTED_CURRENT_SHA: SHA,
  ZS_RB_REASON: 'trial rollback after frontend-only deploy',
};

function serverSection(): void {
  let w = makeWorld('false');
  let r = runServer(w, { ZS_RB_ACTION: 'status' });
  assert.equal(r.status, 0, `status: ${r.stdout} ${r.stderr}`);
  assert.ok(r.stdout.includes(`current_sha=${SHA}`), 'status prints release-state');
  assert.ok(!r.stdout.includes('deadbeefsecret') && !r.stdout.includes('env_sha256'), 'status hides env fingerprint');
  assert.ok(/free|avail/i.test(r.stdout), `status prints free disk: ${r.stdout}`);
  assert.ok(r.stdout.includes('dist.prev'), 'status prints dist.prev size');
  assert.ok(/retained[^0-9]*2/.test(r.stdout), `status prints retained count: ${r.stdout}`);
  assert.equal(calls(w), '', 'status changes nothing');

  for (const [name, env] of [
    ['sha mismatch', { ...okEnv, ZS_RB_EXPECTED_CURRENT_SHA: 'c'.repeat(40) }],
    ['last_path mismatch', { ...okEnv, ZS_RB_EXPECTED_LAST_PATH: 'restart' }],
    ['empty reason', { ...okEnv, ZS_RB_REASON: '  ' }],
    ['missing sha', { ...okEnv, ZS_RB_EXPECTED_CURRENT_SHA: '' }],
  ] as const) {
    w = makeWorld('false');
    r = runServer(w, { ZS_RB_ACTION: 'rollback', ...env });
    assert.notEqual(r.status, 0, `${name}: refused`);
    assert.equal(calls(w), '', `${name}: zero change, rollback.sh never called`);
  }
  w = makeWorld('false');
  r = runServer(w, { ZS_RB_ACTION: 'roll-forward', ...okEnv });
  assert.notEqual(r.status, 0, 'roll-forward without prior rollback refused');
  assert.equal(calls(w), '', 'roll-forward refusal changes nothing');

  w = makeWorld('false');
  r = runServer(w, { ZS_RB_ACTION: 'rollback', ...okEnv });
  assert.equal(r.status, 0, `rollback ok: ${r.stdout} ${r.stderr}`);
  assert.ok(
    calls(w).includes('rollback.sh \n') || calls(w).trim() === 'rollback.sh',
    `rollback called plain: ${calls(w)}`,
  );
  w = makeWorld('true');
  r = runServer(w, { ZS_RB_ACTION: 'roll-forward', ...okEnv });
  assert.equal(r.status, 0, `roll-forward ok: ${r.stdout} ${r.stderr}`);
  assert.ok(calls(w).includes('rollback.sh --roll-forward'), 'roll-forward flag passed');
}

async function runnerSection(): Promise<void> {
  const w = makeWorld('false');
  const bin = join(w.dir, 'bin');
  // Fake ssh: execute the remote command locally (stdin passes).
  write(join(bin, 'ssh'), '#!/usr/bin/env bash\nfor a in "$@"; do cmd="$a"; done\nexec bash -c "$cmd"\n', true);
  write(
    join(bin, 'gh'),
    '#!/usr/bin/env bash\n[ "${FAKE_DEPLOY_ACTIVE:-0}" = "1" ] && echo "777 in_progress https://github.com/8489mz/zs/actions/runs/777" || echo "776 completed https://github.com/8489mz/zs/actions/runs/776"\n',
    true,
  );
  const env: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: '8489mz/zs',
    GH_TOKEN: 'fake',
    ZS_RB_ACTION: 'rollback',
    ZS_RB_EXPECTED_LAST_PATH: 'frontend-only',
    ZS_RB_EXPECTED_CURRENT_SHA: SHA,
    ZS_RB_REASON: 'detached trial',
    ZS_RB_RUN_ID: '4242',
    ZS_RB_REMOTE_TMP: w.dir,
    ZS_RB_POLL_SECONDS: '1',
    ZS_TARGET_DIR: w.target,
    ZS_RELEASE_STATE_FILE: join(w.dir, '.release-state'),
    ZS_DEPLOY_LOCK_FILE: join(w.dir, '.deploy.lock'),
    ZS_RB_SCRIPT_DIR: join(w.dir, 'scripts'),
    ORACLE_HOST: 'server.invalid',
    ORACLE_USER: 'ubuntu',
    ORACLE_PORT: '22',
  };
  // Deploy running -> refuse before touching the server.
  let r = sh(`bash ${ROOT}/scripts/deploy/rollback-workflow-run.sh`, ROOT, { ...env, FAKE_DEPLOY_ACTIVE: '1' });
  assert.notEqual(r.status, 0, 'refuses while a deploy is running');
  assert.equal(calls(w), '', 'deploy-running refusal changes nothing');
  // Non-main ref -> refuse.
  r = sh(`bash ${ROOT}/scripts/deploy/rollback-workflow-run.sh`, ROOT, { ...env, GITHUB_REF: 'refs/heads/feat/x' });
  assert.notEqual(r.status, 0, 'refuses non-main ref');
  // Interruption: server rollback takes 3s; kill the runner
  // mid-poll; detached execution must still complete.
  write(join(w.dir, 'scripts/rollback.sh'), `#!/usr/bin/env bash\nsleep 3\necho done >> ${w.log}\nexit 0\n`, true);
  const proc = spawn('bash', [`${ROOT}/scripts/deploy/rollback-workflow-run.sh`], {
    cwd: ROOT,
    env: { ...process.env, ...env },
  });
  await new Promise((res) => setTimeout(res, 1800));
  proc.kill('SIGKILL');
  await new Promise((res) => setTimeout(res, 4000));
  assert.ok(calls(w).includes('done'), 'detached server execution completed after runner was killed');
  assert.equal(readFileSync(join(w.dir, 'zs-rollback-4242.rc'), 'utf8').trim(), '0', 'exit code file written');
}

async function main(): Promise<void> {
  if (run('1')) staticSection();
  if (run('2')) serverSection();
  if (run('3')) await runnerSection();
  console.log('deploy-fast-path rollback workflow spec passed');
}
void main();
