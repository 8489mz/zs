import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const main = read('frontend/electron/main.cjs');
const pg = read('frontend/electron/postgres-manager.cjs');

// Watchdog: 3 restarts / 5 min with backoff + banner.
assert.ok(main.includes('backendRestartTimes') && main.includes('backend-watchdog'), 'backend watchdog must exist');
assert.ok(main.includes('5 * 60 * 1000'), 'watchdog window must be 5 minutes');
// Clean shutdown before relaunch on every mode switch.
for (const handler of ['switch-to-standalone', 'switch-to-lan-server', 'switch-to-lan-client']) {
  const idx = main.indexOf(handler);
  assert.ok(
    idx >= 0 && main.slice(idx, idx + 300).includes('await cleanShutdown()'),
    `${handler} must cleanShutdown before relaunch`,
  );
}
// Postgres: 60s wait, stale pid, free port from 5444, RAM tuning, no shell.
assert.ok(pg.includes('timeoutMs = 60000'), 'postgres wait must be 60s');
assert.ok(pg.includes('clearStalePostmasterPid'), 'stale pid safe check must exist');
assert.ok(pg.includes('different PostgreSQL cluster'), 'free-port scan must detect unrelated cluster');
assert.ok(pg.includes('lowRam') && pg.includes('os.totalmem()'), 'PG tuning must be RAM-aware');
assert.ok(!/execSync\(/.test(pg), 'postgres manager must not use shell execSync');
// Heap + pool bounds for desktop.
assert.ok(main.includes('--max-old-space-size=512'), 'backend heap must be 512MB on desktop');
const dbModule = read('backend/src/database/database.module.ts');
assert.ok(dbModule.includes('? 8 : 25'), 'desktop pool must default to 8');
console.log('electron-lifecycle-cleanup.spec: ok');
