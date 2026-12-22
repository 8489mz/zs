/*
Closure batch 2 [F8]: oracle deploy write-block drain. Writes get
503 + Retry-After (only /health /readiness exempt) BEFORE
backup/migrations/swap, the block stays through the final health
window and lifts only after final health success; rollback keeps
the block through restore until the stable version is healthy.
Drives the real scripts/deploy/write-block.sh with stubbed
sudo/nginx/systemctl/curl, plus source-order pins on
oracle-remote.sh and the nginx snippet.
*/
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function main(): void {
  // Snippet contract: write methods blocked, health exempt, 503 +
  // Retry-After.
  const snippet = read('deploy/nginx/write-block.conf');
  assert.ok(snippet.includes('POST|PUT|PATCH|DELETE'), 'all write methods blocked');
  assert.ok(snippet.includes('health/(live|ready)'), 'health/readiness exempt');
  assert.ok(snippet.includes('return 503') && snippet.includes('Retry-After'), '503 + Retry-After');
  const siteConf = read('deploy/nginx/zsystemai-subdomains.conf');
  assert.equal(
    siteConf.split('include /etc/nginx/snippets/zs-write-block.conf;').length - 1,
    3,
    'snippet included once per server block',
  );

  // Sequence pins on the deploy script.
  const remote = read('scripts/deploy/oracle-remote.sh');
  const blockOnAt = remote.indexOf('if ! write_block_on; then');
  const backupAt = remote.indexOf('zsystems-backup.sh" hourly');
  const migrateAt = remote.indexOf('npm run migration:run');
  const swapAt = remote.indexOf('swap_in "$TARGET_DIR/backend/dist"');
  const finalHealthAt = remote.indexOf('stage "7-health-check"');
  const liftAt = remote.indexOf('write_block_off', finalHealthAt);
  assert.ok(
    blockOnAt > -1 && blockOnAt < backupAt && backupAt < migrateAt && migrateAt < swapAt,
    'write-block ON (probe-proven) before backup/migrations/swap',
  );
  assert.ok(finalHealthAt > swapAt && liftAt > finalHealthAt, 'block lifted only after final health');
  assert.ok(
    /rollback_to_previous\(\) \{[\s\S]*?restore_db_to_pre_deploy[\s\S]*?restart_backend[\s\S]*?if check_health; then[\s\S]*?write_block_off[\s\S]*?write-block stays ON/.test(
      remote,
    ),
    'rollback keeps block through restore, lifts only when stable version healthy',
  );
  assert.ok(
    /deploy_exit_trap\(\) \{[\s\S]*?maintenance_restart_previous[\s\S]*?check_health[\s\S]*?write_block_off/.test(
      remote,
    ),
    'trap rollback lifts only after previous build health',
  );

  // Drive the real toggle helper with stubs.
  const dir = mkdtempSync(join(tmpdir(), 'zs-write-block-'));
  const log = join(dir, 'calls.log');
  const stub = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  stub('sudo', 'exec "$@"');
  stub('nginx', `echo "nginx $*" >> "${log}"; [ -f "${join(dir, 'nginx-fails')}" ] && exit 1; exit 0`);
  stub('systemctl', `echo "systemctl $*" >> "${log}"; exit 0`);
  // curl stub: blocked state is "snippet contains return 503".
  stub(
    'curl',
    [
      `echo "curl $*" >> "${log}"`,
      `snippet="${join(dir, 'snippet.conf')}"`,
      'url="${@: -1}"',
      'if grep -q "return 503" "$snippet" 2>/dev/null; then',
      '  case "$url" in *health*) printf "HTTP/2 502\\r\\n\\r\\n"; echo 502;;',
      '  *) printf "HTTP/2 503\\r\\nRetry-After: 120\\r\\n\\r\\n"; echo 503;; esac',
      'else',
      '  printf "HTTP/2 404\\r\\n\\r\\n"; echo 404',
      'fi',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'site.conf'),
    'server {\n    include /etc/nginx/snippets/zs-security-headers.conf;\n    server_name app.example.com;\n}\n',
  );
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    ZS_WRITE_BLOCK_SNIPPET: join(dir, 'snippet.conf'),
    ZS_NGINX_SITE_CONF: join(dir, 'site.conf'),
    ZS_WRITE_BLOCK_SOURCE: join(ROOT, 'deploy/nginx/write-block.conf'),
    ZS_SUDO: 'sudo',
  };
  const run = (script: string) =>
    spawnSync('bash', ['-c', `. "${join(ROOT, 'scripts/deploy/write-block.sh')}"; ${script}`], {
      env,
      encoding: 'utf8',
    });

  // Success sequence: on (include installed + probe) then off.
  let result = run('write_block_on && write_block_off');
  assert.equal(result.status, 0, `on/off sequence: ${result.stdout} ${result.stderr}`);
  const siteAfter = readFileSync(join(dir, 'site.conf'), 'utf8');
  assert.ok(siteAfter.includes('zs-write-block.conf'), 'include installed in live site config');
  assert.ok(!readFileSync(join(dir, 'snippet.conf'), 'utf8').includes('return 503'), 'snippet inert after off');
  const calls = readFileSync(log, 'utf8');
  assert.ok(calls.indexOf('nginx -t') < calls.indexOf('systemctl reload'), 'nginx -t gates reload');

  // Failure sequence: nginx -t fails -> previous snippet restored,
  // toggle reports failure (deploy aborts / block state unchanged).
  writeFileSync(join(dir, 'nginx-fails'), '1');
  result = run('write_block_on');
  assert.notEqual(result.status, 0, 'nginx -t failure fails the toggle');
  assert.ok(
    !readFileSync(join(dir, 'snippet.conf'), 'utf8').includes('return 503'),
    'previous (inert) snippet restored after nginx -t failure',
  );
  console.log('closure-batch2-f8-write-block.spec: ok');
}

main();
