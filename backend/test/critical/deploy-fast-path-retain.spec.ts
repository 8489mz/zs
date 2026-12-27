/* DEPLOY-14 retain-assets speed + manifest history + rollback
write-block interruption. ZS_RETAIN_ONLY=<n> runs one section
(fail-before evidence). */
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const sh = (cmd: string, cwd: string, env: NodeJS.ProcessEnv = {}) =>
  spawnSync('bash', ['-c', cmd], { cwd, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 120000 });
function write(path: string, body: string, exec = false): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
  if (exec) chmodSync(path, 0o755);
}
const only = process.env.ZS_RETAIN_ONLY || '';
const run = (n: string) => !only || only === n;
const fileText = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '<missing>');
const retain = (dir: string, now: number) =>
  sh(`. ${ROOT}/scripts/deploy/retain-assets.sh; zs_retain_assets ${dir}/src ${dir}/dst ${now}`, dir);

function speedSection(): void {
  const dir = mkdtempSync(join(tmpdir(), 'zs-retain-speed-'));
  const n = 3000;
  mkdirSync(join(dir, 'src/assets/sub'), { recursive: true });
  mkdirSync(join(dir, 'dst/assets'), { recursive: true });
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `src/assets/f${i}.js`), 'x'.repeat(100));
  write(join(dir, 'src/assets/sub/deep.js'), 'deep');
  write(join(dir, 'src/assets/new.js'), 'old-content');
  write(join(dir, 'dst/assets/new.js'), 'fresh-content');
  const t0 = Date.now();
  const r = retain(dir, 1000000);
  const elapsed = Date.now() - t0;
  assert.equal(r.status, 0, `speed retain: ${r.stdout} ${r.stderr}`);
  assert.ok(elapsed < 3000, `retain ${n + 1} files took ${elapsed}ms, target <3000ms (20k files <3s live)`);
  assert.ok(
    r.stdout.includes(`retained ${n + 1} file(s), ${n * 100 + 4} byte(s), expired 0`),
    `count/size: ${r.stdout}`,
  );
  assert.equal(fileText(join(dir, 'dst/assets/new.js')), 'fresh-content', 'fresh file never overwritten');
  assert.equal(fileText(join(dir, 'dst/assets/sub/deep.js')), 'deep', 'nested asset retained');
  assert.equal(
    statSync(join(dir, 'dst/assets/f0.js')).ino,
    statSync(join(dir, 'src/assets/f0.js')).ino,
    'retained file is a hard link, not a copy',
  );
  const manifest = fileText(join(dir, 'dst/.retained-assets'));
  assert.equal(manifest.trim().split('\n').length, n + 1, 'manifest lists every retained file');
  assert.ok(manifest.includes('assets/f0.js 1000000'), 'first exit epoch recorded');
}

function manifestSection(): void {
  const now = 1000000;
  const oldEpoch = now - 2 * 86400;
  // Rollback direction: dst is dist.prev, already holding a
  // retained file with history in ITS manifest. The live src
  // also has the file but no manifest entry for it.
  let dir = mkdtempSync(join(tmpdir(), 'zs-retain-manifest-'));
  write(join(dir, 'src/assets/kept.js'), 'kept');
  write(join(dir, 'dst/assets/kept.js'), 'kept');
  write(join(dir, 'dst/assets/build.js'), 'build');
  write(join(dir, 'dst/.retained-assets'), `assets/kept.js ${oldEpoch}\n`);
  let r = retain(dir, now);
  assert.equal(r.status, 0, `manifest keep: ${r.stdout} ${r.stderr}`);
  assert.ok(
    fileText(join(dir, 'dst/.retained-assets')).includes(`assets/kept.js ${oldEpoch}`),
    `target manifest epoch kept, not renewed: ${fileText(join(dir, 'dst/.retained-assets'))}`,
  );
  // Same, but the file is gone from the live src entirely: its
  // history in the target manifest must still survive.
  dir = mkdtempSync(join(tmpdir(), 'zs-retain-manifest-'));
  write(join(dir, 'src/assets/other.js'), 'other');
  write(join(dir, 'dst/assets/kept.js'), 'kept');
  write(join(dir, 'dst/.retained-assets'), `assets/kept.js ${oldEpoch}\n`);
  r = retain(dir, now);
  assert.equal(r.status, 0, `manifest carry: ${r.stdout} ${r.stderr}`);
  assert.ok(
    fileText(join(dir, 'dst/.retained-assets')).includes(`assets/kept.js ${oldEpoch}`),
    `carried manifest epoch kept: ${fileText(join(dir, 'dst/.retained-assets'))}`,
  );
  assert.equal(fileText(join(dir, 'dst/assets/kept.js')), 'kept', 'carried retained file stays');
  // Expiry runs on the ORIGINAL schedule: 3 days after oldEpoch
  // the file and its entry are gone, not renewed by rollback.
  r = retain(dir, oldEpoch + 3 * 86400 + 1);
  assert.equal(r.status, 0, `manifest expiry: ${r.stdout} ${r.stderr}`);
  assert.ok(!fileText(join(dir, 'dst/.retained-assets')).includes('kept.js'), 'expired entry dropped on schedule');
  assert.ok(!existsSync(join(dir, 'dst/assets/kept.js')), 'expired retained file removed on schedule');
}

function blockInterruptSection(): void {
  const dir = mkdtempSync(join(tmpdir(), 'zs-rb-block-'));
  const target = join(dir, 'app');
  const log = join(dir, 'calls.log');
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
  write(join(dir, 'bin/pm2'), `#!/usr/bin/env bash\necho "pm2 $*" >> ${log}\nexit 0\n`, true);
  write(join(dir, 'bin/curl'), '#!/usr/bin/env bash\necho 200\n', true);
  write(
    join(dir, 'bin/fake-psql'),
    '#!/usr/bin/env bash\nif [[ "$*" == *clock_timestamp* ]]; then echo "2026-12-27 17:00:00+02"; else echo 0; fi\n',
    true,
  );
  write(
    join(dir, '.release-state'),
    'current_sha=new\nprevious_sha=prev\nlast_path=restart\nbackend_sha=prev\nbackend_had_migration=0\nbackend_lockfile_changed=0\nfrontend_prev_valid=true\nbackend_prev_valid=true\nrolled_back=false\n',
  );
  const d = join(dir, 'scripts');
  for (const f of ['rollback.sh', 'deploy-common.sh', 'retain-assets.sh'])
    write(join(d, f), read(`scripts/deploy/${f}`), true);
  // write_block_on installs the flag, then the process is killed
  // during the probe - before it can return and set RB_BLOCK_ON.
  write(
    join(d, 'write-block.sh'),
    `WRITE_BLOCK_TOKEN=""\nwrite_block_current_token() { cat ${dir}/block-flag 2>/dev/null; }\n` +
      `write_block_on() { echo block-on >> ${log}; WRITE_BLOCK_TOKEN="ours-$$"; printf '%s' "$WRITE_BLOCK_TOKEN" > ${dir}/block-flag; kill -TERM $$; echo probe-never-finishes >> ${log}; }\n` +
      `write_block_is_on() { [ -f ${dir}/block-flag ]; }\n` +
      `write_block_off() { echo block-off >> ${log}; rm -f ${dir}/block-flag; WRITE_BLOCK_TOKEN=""; }\n` +
      `write_block_start_renewer() { echo renewer-on >> ${log}; }\n` +
      `write_block_stop_renewer() { echo renewer-off >> ${log}; }\n`,
  );
  const r = sh(`bash ${d}/rollback.sh`, dir, {
    ZS_TARGET_DIR: target,
    ZS_RELEASE_STATE_FILE: join(dir, '.release-state'),
    ZS_DEPLOY_LOCK_FILE: join(dir, '.deploy.lock'),
    ZS_DRAIN_PSQL_CMD: join(dir, 'bin/fake-psql'),
    ZS_DRAIN_INITIAL_SLEEP: '0.1',
    PATH: `${dir}/bin:${process.env.PATH}`,
  });
  const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
  assert.notEqual(r.status, 0, 'interrupted rollback exits non-zero');
  assert.ok(calls.includes('block-off'), `trap lifts block installed before kill: ${calls} ${r.stderr}`);
  assert.ok(!existsSync(join(dir, 'block-flag')), 'block flag actually cleared');
  assert.equal(fileText(join(target, 'backend/dist/main.js')), 'live-backend', 'backend untouched');
  assert.equal(fileText(join(target, 'frontend/dist/index.html')), 'old-index', 'frontend untouched');
}

if (run('1')) speedSection();
if (run('2')) manifestSection();
if (run('3')) blockInterruptSection();
console.log('deploy-fast-path retain spec passed');
