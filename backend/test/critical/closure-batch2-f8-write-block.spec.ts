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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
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
  // Deploy 51205853823: the include must sit at server level,
  // immediately after server_name (the only always-server-level
  // anchor), never after a security-headers include that may be
  // location-level in the live file.
  assert.equal(
    (siteConf.match(/server_name [^;]*;\n {4}include \/etc\/nginx\/snippets\/zs-write-block\.conf;/g) || []).length,
    3,
    'snippet include immediately after every server_name',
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

  // Deploy 51212544461: normalizing only the named
  // zsystemai-subdomains files still left the probe at the
  // backend 404, so the installer must discover every site
  // file naming the probe host or proxying /api, and a probe
  // failure must dump the nginx -T structural context.
  const helper = read('scripts/deploy/write-block.sh');
  assert.ok(helper.includes('ZS_NGINX_SITES_ENABLED_DIR'), 'installer discovers sites-enabled files');
  assert.ok(helper.includes('ZS_NGINX_SITES_AVAILABLE_DIR'), 'installer discovers sites-available files');
  assert.ok(helper.includes('write_block_file_qualifies'), 'discovery qualifies by probe host or /api proxy');
  assert.ok(helper.includes('nginx -T'), 'probe failure dumps nginx -T context');
  assert.ok(
    !helper.includes('"$target.zs-write-block-prev" "$target"'),
    'backups never restored from beside the site file',
  );
  // Deploy 51220706959: include present at server level,
  // snippet installed, reload ok, yet the single probe POST
  // right after the graceful reload got the backend 404 from
  // a draining old worker. The probe must poll (~30s, every
  // 2s) before judging, in both directions.
  assert.ok(helper.includes('51220706959'), 'probe poll pinned to the draining-worker deploy');
  assert.ok(helper.includes('ZS_WRITE_BLOCK_PROBE_ATTEMPTS:-16'), 'probe polls 16 attempts by default (~30s span)');
  assert.ok(helper.includes('ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS:-2'), 'probe polls every 2s by default');

  // Drive the real toggle helper with stubs.
  const dir = mkdtempSync(join(tmpdir(), 'zs-write-block-'));
  const enabledDir = join(dir, 'sites-enabled');
  const availableDir = join(dir, 'sites-available');
  mkdirSync(enabledDir);
  mkdirSync(availableDir);
  const log = join(dir, 'calls.log');
  const stub = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  stub('sudo', 'exec "$@"');
  stub(
    'nginx',
    [
      `echo "nginx $*" >> "${log}"`,
      'if [ "$1" = "-T" ]; then',
      '  echo "# configuration file /etc/nginx/sites-enabled/zsystems-app:"',
      '  echo "    listen 443 ssl;"',
      '  echo "    server_name app.example.com;"',
      '  echo "    include /etc/nginx/snippets/zs-write-block.conf;"',
      '  echo "    ssl_certificate_key /etc/ssl/private/secret.key;"',
      '  exit 0',
      'fi',
      `[ -f "${join(dir, 'nginx-fails')}" ] && exit 1`,
      'exit 0',
    ].join('\n'),
  );
  stub('systemctl', `echo "systemctl $*" >> "${log}"; exit 0`);
  // curl stub: writes are blocked only when the snippet is on
  // AND the differently-named served file includes it at
  // server level in the app block. Keying on the snippet alone
  // could not reproduce Deploys 51205853823 / 51212544461,
  // where the include sat inside a location or in a file
  // nginx does not serve the app from, nginx -t passed, and
  // the probe reached the backend (404).
  const appFile = join(enabledDir, 'zsystems-app');
  // Stale-worker simulation (Deploy 51220706959): while the
  // stale-probes control file holds N, the first N write
  // probes answer with the PRE-reload state (404 while the
  // block is on, 503 + Retry-After once it is off), as a
  // draining old nginx worker would; probe N+1 sees the
  // current config. Health probes never consume the budget:
  // the health exemption is only checked after the write
  // probe proves the block.
  stub(
    'curl',
    [
      `echo "curl $*" >> "${log}"`,
      `snippet="${join(dir, 'snippet.conf')}"`,
      `enabled="${appFile}"`,
      `stale_file="${join(dir, 'stale-probes')}"`,
      `counter_file="${join(dir, 'probe-count')}"`,
      'url="${@: -1}"',
      'blocked_state=0',
      'if grep -q "return 503" "$snippet" 2>/dev/null && grep -A1 "server_name app.example.com;" "$enabled" 2>/dev/null | grep -q "zs-write-block.conf"; then blocked_state=1; fi',
      'case "$url" in *health*) ;; *)',
      '  stale=0; [ -f "$stale_file" ] && stale=$(cat "$stale_file")',
      '  count=0; [ -f "$counter_file" ] && count=$(cat "$counter_file")',
      '  count=$((count + 1)); echo "$count" > "$counter_file"',
      '  if [ "$count" -le "$stale" ]; then',
      '    if [ "$blocked_state" = "1" ]; then printf "HTTP/2 404\\r\\n\\r\\n"; echo 404;',
      '    else printf "HTTP/2 503\\r\\nRetry-After: 120\\r\\n\\r\\n"; echo 503; fi',
      '    exit 0',
      '  fi;;',
      'esac',
      'if [ "$blocked_state" = "1" ]; then',
      '  case "$url" in *health*) printf "HTTP/2 502\\r\\n\\r\\n"; echo 502;;',
      '  *) printf "HTTP/2 503\\r\\nRetry-After: 120\\r\\n\\r\\n"; echo 503;; esac',
      'else',
      '  printf "HTTP/2 404\\r\\n\\r\\n"; echo 404',
      'fi',
    ].join('\n'),
  );
  // Live-file shape from the failed deploys: the named
  // zsystemai-subdomains files hold only www/store, while the
  // app block lives in a differently-named sites-enabled file
  // beside a nameless default block proxying /api, with the
  // write-block include the old installer left INSIDE a
  // location. A stale *.zs-write-block-prev duplicate of that
  // file (and an orphan one) sit in sites-enabled, where
  // nginx loads them as duplicate sites. An available-only
  // file proxies /api; an unrelated enabled site does not
  // name the app host and does not proxy /api.
  const namedSite = [
    'server {',
    '    listen 443 ssl;',
    '    server_name www.example.com;',
    '    location / { try_files $uri /index.html; }',
    '}',
    'server {',
    '    listen 443 ssl;',
    '    server_name store.example.com;',
    '    location / { try_files $uri /index.html; }',
    '}',
    '',
  ].join('\n');
  const appSite = [
    'server {',
    '    listen 443 ssl default_server;',
    '    location /api/ {',
    '        proxy_pass http://127.0.0.1:3000;',
    '    }',
    '}',
    'server {',
    '    listen 443 ssl;',
    '    server_name app.example.com;',
    '    location /api/ {',
    '    include /etc/nginx/snippets/zs-security-headers.conf;',
    '    include /etc/nginx/snippets/zs-write-block.conf;',
    '        proxy_pass http://127.0.0.1:3000;',
    '    }',
    '}',
    '',
  ].join('\n');
  const apiSite = [
    'server {',
    '    listen 443 ssl;',
    '    server_name api.example.com;',
    '    location /api/ { proxy_pass http://127.0.0.1:3000; }',
    '}',
    '',
  ].join('\n');
  const otherSite = [
    'server {',
    '    listen 443 ssl;',
    '    server_name other.example.com;',
    '    location / { proxy_pass http://127.0.0.1:4000; }',
    '}',
    '',
  ].join('\n');
  writeFileSync(join(availableDir, 'zsystemai-subdomains'), namedSite);
  writeFileSync(join(enabledDir, 'zsystemai-subdomains'), namedSite);
  writeFileSync(appFile, appSite);
  writeFileSync(`${appFile}.zs-write-block-prev`, appSite);
  writeFileSync(join(enabledDir, 'orphan.zs-write-block-prev'), appSite);
  writeFileSync(join(availableDir, 'legacy-api'), apiSite);
  writeFileSync(join(enabledDir, 'other-project'), otherSite);
  writeFileSync(
    join(enabledDir, 'wildcard-stores'),
    [
      'server {',
      '    listen 443 ssl;',
      '    server_name *.example.com;',
      '    location / { proxy_pass http://127.0.0.1:3000; }',
      '}',
      '',
    ].join('\n'),
  );
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    ZS_WRITE_BLOCK_SNIPPET: join(dir, 'snippet.conf'),
    ZS_NGINX_SITE_CONF: join(availableDir, 'zsystemai-subdomains'),
    ZS_NGINX_SITE_ENABLED_CONF: join(enabledDir, 'zsystemai-subdomains'),
    ZS_NGINX_SITES_ENABLED_DIR: enabledDir,
    ZS_NGINX_SITES_AVAILABLE_DIR: availableDir,
    ZS_WRITE_BLOCK_PROBE_HOST: 'app.example.com',
    // Shrink the production ~30s poll so stale/persistent
    // probe phases run instantly; defaults pinned above.
    ZS_WRITE_BLOCK_PROBE_ATTEMPTS: '6',
    ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS: '0',
    ZS_WRITE_BLOCK_SOURCE: join(ROOT, 'deploy/nginx/write-block.conf'),
    ZS_SUDO: 'sudo',
  };
  const run = (script: string) =>
    spawnSync('bash', ['-c', `. "${join(ROOT, 'scripts/deploy/write-block.sh')}"; ${script}`], {
      env,
      encoding: 'utf8',
    });
  const includeCount = (path: string) =>
    readFileSync(path, 'utf8').split('include /etc/nginx/snippets/zs-write-block.conf;').length - 1;
  const setStaleProbes = (n: number) => {
    writeFileSync(join(dir, 'stale-probes'), String(n));
    writeFileSync(join(dir, 'probe-count'), '0');
  };
  const writeProbeCount = () => readFileSync(log, 'utf8').split('__zs_write_block_probe__').length - 1;

  // Success sequence: on (include discovered + installed in
  // the differently-named app file, probe-proven) then off.
  let result = run('write_block_on && write_block_off');
  assert.equal(result.status, 0, `on/off sequence: ${result.stdout} ${result.stderr}`);
  assert.equal(includeCount(appFile), 2, 'app file: exactly one include per server block');
  const appAfter = readFileSync(appFile, 'utf8');
  assert.ok(
    appAfter.includes('server_name app.example.com;\n    include /etc/nginx/snippets/zs-write-block.conf;'),
    'app block: include immediately after server_name, at server level',
  );
  assert.ok(
    appAfter.includes(
      'server {\n    include /etc/nginx/snippets/zs-write-block.conf;\n    listen 443 ssl default_server;',
    ),
    'nameless default block: include immediately after server {',
  );
  assert.equal(includeCount(join(availableDir, 'legacy-api')), 1, 'available-only /api proxy file normalized');
  for (const name of [join(availableDir, 'zsystemai-subdomains'), join(enabledDir, 'zsystemai-subdomains')]) {
    assert.equal(includeCount(name), 2, `${name}: exactly one include per server block`);
    assert.equal(
      (
        readFileSync(name, 'utf8').match(
          /server_name [^;]*;\n {4}include \/etc\/nginx\/snippets\/zs-write-block\.conf;/g,
        ) || []
      ).length,
      2,
      `${name}: include immediately after every server_name, at server level`,
    );
  }
  assert.equal(readFileSync(join(enabledDir, 'other-project'), 'utf8'), otherSite, 'unrelated site untouched');
  assert.equal(includeCount(join(enabledDir, 'wildcard-stores')), 1, 'wildcard server_name file normalized');
  assert.ok(!existsSync(`${appFile}.zs-write-block-prev`), 'stale duplicate backup removed from sites-enabled');
  assert.ok(!existsSync(join(enabledDir, 'orphan.zs-write-block-prev')), 'orphan stale backup removed');
  assert.ok(!readFileSync(join(dir, 'snippet.conf'), 'utf8').includes('return 503'), 'snippet inert after off');
  const calls = readFileSync(log, 'utf8');
  assert.ok(calls.indexOf('nginx -t') < calls.indexOf('systemctl reload'), 'nginx -t gates reload');

  // Probe failure dumps the nginx -T structural context (and
  // only structural lines) so the serving file/block is named
  // in the same run; the toggle still fails closed.
  result = run('write_block_probe blocked');
  assert.notEqual(result.status, 0, 'unblocked probe fails closed');
  assert.ok(result.stderr.includes('nginx -T structural lines'), 'probe failure dumps nginx -T context');
  assert.ok(result.stderr.includes('server_name app.example.com;'), 'dump names the serving server_name');
  assert.ok(result.stderr.includes('sites-enabled/zsystems-app'), 'dump names the serving file');
  assert.ok(!result.stderr.includes('ssl_certificate_key'), 'dump prints structural lines only');

  // Draining-worker sequence (Deploy 51220706959): the first
  // write probes after each reload answer with the pre-reload
  // state, then the current config takes over. The blocked
  // probe must poll past stale 404s until 503 + Retry-After
  // (health exemption checked after), and the open probe must
  // poll past stale 503s until writes are open.
  setStaleProbes(3);
  let probesBefore = writeProbeCount();
  result = run('write_block_on');
  assert.equal(result.status, 0, `stale-then-blocked on: ${result.stdout} ${result.stderr}`);
  assert.equal(writeProbeCount() - probesBefore, 4, 'blocked probe polls past 3 stale-worker 404s');
  assert.ok(readFileSync(join(dir, 'snippet.conf'), 'utf8').includes('return 503'), 'block on after stale probes');
  setStaleProbes(2);
  probesBefore = writeProbeCount();
  result = run('write_block_off');
  assert.equal(result.status, 0, `stale-then-open off: ${result.stdout} ${result.stderr}`);
  assert.equal(writeProbeCount() - probesBefore, 3, 'open probe polls past 2 stale-worker 503s');
  assert.ok(!readFileSync(join(dir, 'snippet.conf'), 'utf8').includes('return 503'), 'block off after stale probes');

  // Persistent 404 (block never actually served) still fails
  // closed after the bounded poll budget, with the diagnosis
  // dump, and the unproven block is lifted again.
  setStaleProbes(999);
  probesBefore = writeProbeCount();
  result = run('write_block_on');
  assert.notEqual(result.status, 0, 'persistent 404 fails closed after polling');
  assert.equal(writeProbeCount() - probesBefore, 6, 'persistent 404 exhausts exactly the poll budget');
  assert.ok(result.stderr.includes('after 6 attempts'), 'persistent failure names the exhausted budget');
  assert.ok(result.stderr.includes('nginx -T structural lines'), 'persistent failure dumps nginx -T context');
  assert.ok(
    !readFileSync(join(dir, 'snippet.conf'), 'utf8').includes('return 503'),
    'unproven block lifted after persistent 404',
  );
  setStaleProbes(0);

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
