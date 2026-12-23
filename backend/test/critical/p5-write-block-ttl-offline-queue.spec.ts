/*
P5: deploy write-block can never hang writes/login, and the POS
offline queue can never hang on a cashier switch or duplicate a
resent receipt.
1. The nginx write-block flag carries a TTL expiry (max 600s)
   rendered into the snippet; nginx checks $msec on every request
   and ignores an expired flag automatically (SIGKILL/reboot
   safe). A living deploy renews under its token; the renewer
   dies with the deploy process. The oracle exit trap (EXIT, with
   INT/TERM/HUP funnelled into it and ERR reaching it via set -e)
   lifts the flag on abnormal exit after verifying the stable
   version, on every path - including pre-maintenance aborts and
   failures after final health, which used to leave it installed.
2. The offline device token storage is bound to
   (tenantId, userId, terminalCode), a 403 stale proof re-registers
   and resends once, and the duplicate offlineDocNo probe reads
   the actual stored sales.note column so a resend under a new
   idempotency key is rejected/unified instead of duplicating.
Drives the real write-block.sh + the real oracle trap text with
stubbed sudo/nginx/systemctl/curl, and the real duplicate gate
against PGlite.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { assertOfflineSaleUniqueAndAllowed } from '../../src/modules/sales/helpers/prompt4-sale-gates.helper';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  // ---- Source contracts -------------------------------------------
  const snippetSource = read('deploy/nginx/write-block.conf');
  assert.ok(
    snippetSource.includes('if ($msec ~ "__ZS_WRITE_BLOCK_EXPIRED_REGEX__")'),
    'gate checks the TTL expiry against $msec on every request',
  );
  assert.ok(snippetSource.includes('__ZS_WRITE_BLOCK_EXPIRES_EPOCH__'), 'flag carries its expiry epoch');
  assert.ok(snippetSource.includes('__ZS_WRITE_BLOCK_TOKEN__'), 'flag carries the per-deploy token');

  const remote = read('scripts/deploy/oracle-remote.sh');
  for (const trapLine of [
    'trap deploy_exit_trap EXIT',
    "trap 'exit 130' INT",
    "trap 'exit 143' TERM",
    "trap 'exit 129' HUP",
  ]) {
    assert.ok(remote.includes(trapLine), `oracle traps ${trapLine}`);
  }
  assert.ok(
    remote.includes('trap \'rc=$?; echo "::error::deploy failed at stage=$DEPLOY_STAGE'),
    'ERR trap still names stage/line/command and reaches the EXIT trap via set -e',
  );
  assert.ok(
    remote.includes('write_block_start_renewer "$$"'),
    'renewer starts with the block, watching the deploy pid',
  );
  assert.equal(
    remote.split('\n').filter((line) => /^\s*write_block_off\s*$/.test(line)).length,
    1,
    'the only bare write_block_off call is inside the stop-renewer wrapper',
  );

  const helper = read('scripts/deploy/write-block.sh');
  assert.ok(helper.includes('write_block_ttl_seconds'), 'TTL is clamped in one place');
  assert.ok(helper.includes('kill -0 "$parent_pid"'), 'renewer dies with the deploy process');

  // Offline queue source contracts (behaviour proven in the
  // frontend spec + the PGlite gate below).
  const device = read('frontend/src/features/pos/lib/pos-offline-device.ts');
  assert.ok(
    device.includes('tenantId') && device.includes('userId') && device.includes('terminalCode'),
    'device token storage bound to tenant+user+terminal',
  );
  assert.ok(device.includes('LEGACY_STORAGE_PREFIX'), 'legacy terminal-only token dropped, never presented');
  const syncHook = read('frontend/src/features/pos/hooks/usePosOfflineSync.ts');
  assert.ok(
    syncHook.includes("err?.code === 'OFFLINE_DEVICE_PROOF_REQUIRED'") && syncHook.includes('reregisterOfflineDevice'),
    '403 stale proof re-registers and resends instead of parking failed',
  );
  assert.ok(
    syncHook.includes("err?.code === 'OFFLINE_DOC_ALREADY_SYNCED'"),
    'already-synced resend is unified with the posted sale',
  );
  const gates = read('backend/src/modules/sales/helpers/prompt4-sale-gates.helper.ts');
  assert.ok(
    gates.includes("strpos(coalesce(to_jsonb(sales)->>'note', ''), ${tag}) > 0"),
    'duplicate probe reads the stored note column',
  );
  assert.ok(!gates.includes("->> 'notes'"), 'the non-existent notes key is gone');

  // ---- Drive the real toggle + trap with stubs --------------------
  const dir = mkdtempSync(join(tmpdir(), 'zs-p5-write-block-'));
  const enabledDir = join(dir, 'sites-enabled');
  const availableDir = join(dir, 'sites-available');
  mkdirSync(enabledDir);
  mkdirSync(availableDir);
  writeFileSync(
    join(enabledDir, 'app'),
    [
      'server {',
      '    listen 443 ssl;',
      '    server_name app.example.com;',
      '    location /api/ { proxy_pass http://127.0.0.1:3000; }',
      '}',
      '',
    ].join('\n'),
  );
  const stub = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(path, 0o755);
  };
  stub('sudo', 'exec "$@"');
  stub('nginx', 'exit 0');
  stub('systemctl', 'exit 0');
  // curl stub: blocked exactly while the snippet carries the 503
  // flag (health exempt), open otherwise.
  stub(
    'curl',
    [
      `snippet="${join(dir, 'snippet.conf')}"`,
      'url="${@: -1}"',
      'if grep -q "return 503" "$snippet" 2>/dev/null; then',
      '  case "$url" in *health*) printf "HTTP/2 502\\r\\n\\r\\n"; echo 502;;',
      '  *) printf "HTTP/2 503\\r\\nRetry-After: 120\\r\\n\\r\\n"; echo 503;; esac',
      'else printf "HTTP/2 404\\r\\n\\r\\n"; echo 404; fi',
    ].join('\n'),
  );
  const baseEnv = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    ZS_WRITE_BLOCK_SNIPPET: join(dir, 'snippet.conf'),
    ZS_NGINX_SITE_CONF: join(availableDir, 'zsystemai-subdomains'),
    ZS_NGINX_SITE_ENABLED_CONF: join(enabledDir, 'zsystemai-subdomains'),
    ZS_NGINX_SITES_ENABLED_DIR: enabledDir,
    ZS_NGINX_SITES_AVAILABLE_DIR: availableDir,
    ZS_WRITE_BLOCK_PROBE_HOST: 'app.example.com',
    ZS_WRITE_BLOCK_PROBE_ATTEMPTS: '3',
    ZS_WRITE_BLOCK_PROBE_INTERVAL_SECONDS: '0',
    ZS_WRITE_BLOCK_SOURCE: join(ROOT, 'deploy/nginx/write-block.conf'),
    ZS_WRITE_BLOCK_RENEWER_LOG: join(dir, 'renewer.log'),
    ZS_SUDO: 'sudo',
  };
  const snippet = () => readFileSync(join(dir, 'snippet.conf'), 'utf8');
  const expiryOf = () => Number((snippet().match(/^# zs-write-block-expires: (\d+)$/m) || [])[1] || 0);
  const runBash = (script: string, env: Record<string, string> = {}) =>
    spawnSync('bash', ['-c', script], { env: { ...baseEnv, ...env }, encoding: 'utf8' });
  const sourceHelper = `. "${join(ROOT, 'scripts/deploy/write-block.sh')}"`;

  // TTL render: expiry = now + TTL (<= 600), no placeholder left,
  // and the rendered $msec regex is the per-request gate: it does
  // not match before the expiry and matches at/after it, which is
  // exactly when nginx stops blocking writes + login.
  let before = Math.floor(Date.now() / 1000);
  let result = runBash(`${sourceHelper}; write_block_on`);
  assert.equal(result.status, 0, `write_block_on: ${result.stdout} ${result.stderr}`);
  const expiry = expiryOf();
  assert.ok(expiry >= before + 590 && expiry <= before + 605, `default TTL expiry ~now+600, got ${expiry - before}s`);
  assert.ok(!snippet().includes('__ZS_WRITE_BLOCK_'), 'no unrendered placeholder installed');
  assert.ok(/^# zs-write-block-token: .+$/m.test(snippet()), 'per-deploy token installed');
  const gateRegex = new RegExp((snippet().match(/if \(\$msec ~ "([^"]+)"\)/) || [])[1]);
  assert.ok(!gateRegex.test(`${expiry - 1}.999`), 'flag still blocks one second before expiry');
  assert.ok(gateRegex.test(`${expiry}.000`), 'flag ignored from the expiry second on');
  assert.ok(gateRegex.test(`${expiry + 86400}.123`), 'flag ignored long after expiry (reboot leftover)');

  // TTL ceiling: an env asking for more than 10min clamps to 600.
  before = Math.floor(Date.now() / 1000);
  result = runBash(`${sourceHelper}; write_block_set on`, { ZS_WRITE_BLOCK_TTL_SECONDS: '99999' });
  assert.equal(result.status, 0, `clamped render: ${result.stdout} ${result.stderr}`);
  assert.ok(expiryOf() <= before + 605, 'TTL never exceeds 10min whatever the env says');

  // Oracle exit trap, extracted verbatim: an abnormal exit after
  // the block is on lifts it once the stable version verifies -
  // on the pre-maintenance path that used to leave it installed.
  const trapStart = remote.indexOf('write_block_off_and_stop_renewer() {');
  const trapEnd = remote.indexOf("trap 'exit 129' HUP") + "trap 'exit 129' HUP".length;
  assert.ok(trapStart > -1 && trapEnd > trapStart, 'oracle trap block extractable');
  const trapBlock = remote.slice(trapStart, trapEnd);
  const harness = (vars: string, healthRc: number, ending: string) =>
    [
      'set -uo pipefail',
      sourceHelper,
      'stop_preflight() { return 0; }',
      'stop_backend_verified() { return 0; }',
      'maintenance_restart_previous() { return 0; }',
      `check_health() { return ${healthRc}; }`,
      'DEPLOY_STAGE="spec"',
      vars,
      trapBlock,
      'write_block_on || exit 9',
      'WRITE_BLOCK_ACTIVE=1',
      ending,
    ].join('\n');
  const idleVars =
    'MAINTENANCE_ACTIVE=0; DEPLOY_HEALTH_OK=0; DEPLOY_ROLLBACK_DONE=0; DEPLOY_SWAPPED=0; MIGRATIONS_STARTED=0; DB_HANDLED=0; TARGET_DIR=/nonexistent';

  result = runBash(harness(idleVars, 0, 'exit 3'));
  assert.equal(result.status, 3, `trap preserves the failure code: ${result.stdout} ${result.stderr}`);
  assert.ok(!snippet().includes('return 503'), 'script error exit unblocks writes (pre-maintenance path)');

  result = runBash(harness(idleVars, 0, 'kill -TERM $$'));
  assert.equal(result.status, 143, `TERM funnels into the exit trap: ${result.stdout} ${result.stderr}`);
  assert.ok(!snippet().includes('return 503'), 'TERM unblocks writes');

  // Completed rollback + unhealthy stable build: the flag stays
  // for the restore's sake, but only until its TTL expiry - the
  // guarantee is the expiry, and the renewer is stopped.
  result = runBash(
    harness(
      'MAINTENANCE_ACTIVE=1; DEPLOY_HEALTH_OK=0; DEPLOY_ROLLBACK_DONE=1; DEPLOY_SWAPPED=1; MIGRATIONS_STARTED=1; DB_HANDLED=1; TARGET_DIR=/nonexistent',
      1,
      'exit 1',
    ),
  );
  assert.equal(result.status, 1, `rollback-done exit: ${result.stdout} ${result.stderr}`);
  assert.ok(snippet().includes('return 503'), 'unhealthy stable build keeps the block for now');
  assert.ok(
    expiryOf() > Math.floor(Date.now() / 1000) && expiryOf() <= Math.floor(Date.now() / 1000) + 600,
    'kept block still expires within 10min',
  );

  // Renewer: renews while the deploy lives, stops when it dies.
  result = runBash(
    `${sourceHelper}; write_block_on || exit 9; write_block_start_renewer "$$"; sleep 2.2; echo "expiry=$(write_block_current_expiry)"`,
    { ZS_WRITE_BLOCK_TTL_SECONDS: '3', ZS_WRITE_BLOCK_RENEW_INTERVAL_SECONDS: '1' },
  );
  assert.equal(result.status, 0, `renewer harness: ${result.stdout} ${result.stderr}`);
  await sleep(400);
  const renewedExpiry = expiryOf();
  assert.ok(renewedExpiry > Math.floor(Date.now() / 1000), 'living deploy renewed the flag past its first TTL');
  // Wait until the renewed expiry has actually passed (a fixed sleep
  // races the 1s renew cadence: the last renewal can land just
  // before the harness exits, pushing expiry past a fixed wait).
  await sleep(Math.max(0, (renewedExpiry + 1) * 1000 - Date.now()));
  assert.equal(expiryOf(), renewedExpiry, 'renewer stopped with the deploy process - expiry no longer advances');
  assert.ok(
    new RegExp((snippet().match(/if \(\$msec ~ "([^"]+)"\)/) || [])[1]).test(`${Math.floor(Date.now() / 1000)}.000`),
    'dead deploy flag is expired and ignored by the gate',
  );

  // ---- Duplicate offlineDocNo gate on the real stored column -----
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, note text);
      INSERT INTO sales (tenant_id, note) VALUES
        ('t1', 'cash | [إيصال أوفلاين: INV-OFF-1]'),
        ('t1', '[إيصال أوفلاين: A%B]'),
        ('t2', '[إيصال أوفلاين: INV-OFF-2]');
    `);
    // Same offlineDocNo resent (new idempotency key or not): the
    // stored note tag is found and the resend is rejected 409 -
    // unified with the posted sale, never a duplicate.
    await assert.rejects(
      () => assertOfflineSaleUniqueAndAllowed(db, 't1', 'INV-OFF-1'),
      (e: any) => e.code === 'OFFLINE_DOC_ALREADY_SYNCED' && e.statusCode === 409,
    );
    await assert.rejects(
      () => assertOfflineSaleUniqueAndAllowed(db, 't1', 'A%B'),
      (e: any) => e.code === 'OFFLINE_DOC_ALREADY_SYNCED',
      'exact tag match still rejects',
    );
    // A different receipt passes, including one a LIKE probe would
    // have false-matched through the % wildcard, and another
    // tenant's identical doc number never blocks this tenant.
    await assertOfflineSaleUniqueAndAllowed(db, 't1', 'AXB');
    await assertOfflineSaleUniqueAndAllowed(db, 't1', 'INV-OFF-2');
    await assertOfflineSaleUniqueAndAllowed(db, 't1', 'INV-OFF-3');
  } finally {
    await db.destroy();
  }

  // ---- Wiring pins --------------------------------------------------
  const invariants = read('ARCHITECTURE_INVARIANTS.md');
  assert.equal(
    invariants.split('\n').filter((line) => line.startsWith('- INV-P5-WRITE-BLOCK-TTL-OFFLINE-QUEUE ')).length,
    1,
    'invariant entry exists exactly once',
  );
  const pins = read('backend/test/pins.ts');
  assert.ok(
    pins.includes("GUARD_TAIL_INV = 'INV-JOURNAL-REVERSED-SOURCE-NEVER-SILENT-SUCCESS'"),
    pins.includes("GUARD_TAIL_INV = 'INV-VAN-REPORTS-SETTLE-REFRESH'"),
    pins.includes("GUARD_TAIL_INV = 'INV-VAN-CUSTOMER-TOTAL-DEBT-VISIBLE'"),
    pins.includes("GUARD_TAIL_INV = 'INV-PASSWORD-FIELDS-REAL-PASSWORD-INPUT'"),
    pins.includes("GUARD_TAIL_INV = 'INV-VAN-ADMIN-SETTLE-OFFLINE-SYNC-CONFIRM'"),
    'guard tail pin moved',
  );
  const specs = (JSON.parse(read('backend/scripts/critical-specs.json')) as { specs: string[] }).specs;
  assert.equal(specs[specs.length - 1], 'test/critical/prompt2-pos-offline-drawer-shift.spec.ts');
  const pkg = JSON.parse(read('backend/package.json')) as { scripts: Record<string, string> };
  const chain = pkg.scripts['test:critical:serial'].split(' && ').map((part) => part.replace(/^ts-node /, ''));
  assert.equal(chain[chain.length - 1], 'test/critical/prompt2-pos-offline-drawer-shift.spec.ts');
  assert.deepEqual(
    [...chain].sort(),
    [...specs].sort(),
    'critical-specs.json and the serial chain list the same specs',
  );

  console.log('p5-write-block-ttl-offline-queue.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
