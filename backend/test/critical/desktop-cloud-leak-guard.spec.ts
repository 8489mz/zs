/*
 * No cloud dependency leaks into the offline install:
 *  1. every background timer in the backend is cloud-gated or listed with
 *     the reason it may run on a shop computer;
 *  2. the Electron shell requires only node built-ins, `electron` and its
 *     own files, and every host it names is listed;
 *  3. backend and frontend source never import the Electron shell.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { builtinModules } from 'node:module';
import * as ts from 'typescript';
import { CLOUD_ONLY_SCHEDULERS } from '../../src/config/scheduler-eligibility';

const ROOT = path.resolve(__dirname, '../../..');
const rel = (full: string) => path.relative(ROOT, full).replace(/\\/g, '/');

function walk(dir: string, match: RegExp, skip: string[] = []): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return skip.includes(entry.name) ? [] : walk(full, match, skip);
    return match.test(entry.name) ? [full] : [];
  });
}

// ─── 1. Background timers ──────────────────────────────────────────────
const LOCAL_TIMERS: Record<string, string> = {
  'common/utils/interval-guard.util.ts': 'timer helper; its callers are scanned by the call name',
  'core/auth/services/auth-cache.service.ts': 'in-memory cache sweep, no network',
  'core/health/db-maintenance.service.ts': 'local database housekeeping',
  'modules/accounting/services/accounting-integrity-scheduler.service.ts':
    'local ledger check; its platform report is skipped on desktop',
  'modules/accounting/services/accounting-recovery.service.ts': 'retries local ledger postings',
  'modules/accounting/services/fixed-assets-scheduler.service.ts': 'local depreciation postings',
  'modules/accounting/services/installment-interest-scheduler.service.ts': 'local installment interest',
  'modules/inventory/services/in-transit-aging-monitor.service.ts': 'local stock aging check',
  'modules/inventory/services/reordering-scheduler.service.ts': 'local reorder suggestions',
  'modules/settings/services/diagnostics-scheduler.service.ts':
    'intended desktop job: monthly support bundle, uploaded only when the shop has internet',
  'modules/settings/services/settings-backup.service.ts': 'desktop-only local backup',
};

const backendSrc = path.join(ROOT, 'backend/src');
const timerPattern = /\b(setInterval|startGuardedInterval)\s*\(|@(Cron|Interval)\s*\(/;
const gatePattern = new RegExp(`isCloudOnlySchedulerEligible\\('(${CLOUD_ONLY_SCHEDULERS.join('|')})'\\)`);
const timerFiles: string[] = [];
const ungated: string[] = [];
for (const full of walk(backendSrc, /\.ts$/, ['migrations'])) {
  const text = fs.readFileSync(full, 'utf8');
  if (!timerPattern.test(text)) continue;
  const name = path.relative(backendSrc, full).replace(/\\/g, '/');
  timerFiles.push(name);
  if (!gatePattern.test(text) && !LOCAL_TIMERS[name]) ungated.push(name);
}
assert.ok(timerFiles.length >= 10, 'timer scan must find the known schedulers');
assert.deepEqual(ungated, [], 'new timer: gate it with CLOUD_ONLY_SCHEDULERS or list why a shop PC may run it');
assert.deepEqual(
  Object.keys(LOCAL_TIMERS).filter((name) => !timerFiles.includes(name)),
  [],
  'stale LOCAL_TIMERS entry',
);

// ─── 2. Electron shell requires and hosts ──────────────────────────────
const ELECTRON = path.join(ROOT, 'frontend/electron');
const shellSkip = ['backend', '__tests__', 'node_modules'];
const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const EXTRA_REQUIRES: Record<string, string> = { '../package.json': 'own version number' };

const badRequires: string[] = [];
for (const full of walk(ELECTRON, /\.cjs$/, shellSkip)) {
  const file = ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const arg = node.arguments[0];
      const target = arg && ts.isStringLiteralLike(arg) ? arg.text : null;
      const own = target?.startsWith('./') && fs.existsSync(path.resolve(path.dirname(full), target));
      if (!target || !(builtins.has(target) || target === 'electron' || own || EXTRA_REQUIRES[target])) {
        badRequires.push(`${rel(full)}: ${target ?? 'computed require'}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
}
assert.deepEqual(badRequires, [], 'the Electron shell must not depend on packages');

const ALLOWED_HOSTS: Record<string, string> = {
  '127.0.0.1': 'local backend and dev server',
  localhost: 'local backend and dev server',
  'app.zsystemai.com': 'optional seasonal splash theme, short timeout, never blocks boot',
  '192.168.1.10': 'example address shown in the LAN setup inputs',
  'www.w3.org': 'SVG namespace, not a request',
};
const hosts = new Set<string>();
for (const full of walk(ELECTRON, /\.(cjs|html|ps1)$/, shellSkip)) {
  for (const match of fs.readFileSync(full, 'utf8').matchAll(/\b(?:https?|wss?):\/\/([a-z0-9][a-z0-9.-]*)/gi)) {
    hosts.add(match[1].toLowerCase());
  }
}
assert.deepEqual(
  [...hosts].filter((host) => !ALLOWED_HOSTS[host]),
  [],
  'new outbound host in the Electron shell: list it with a reason',
);

// ─── 3. Nothing imports the shell ──────────────────────────────────────
const importers = [...walk(backendSrc, /\.tsx?$/), ...walk(path.join(ROOT, 'frontend/src'), /\.tsx?$/)].filter((full) =>
  /(from\s+|require\(|import\()\s*['"][^'"]*(\.\.\/|frontend\/)electron\//.test(fs.readFileSync(full, 'utf8')),
);
assert.deepEqual(
  importers.map(rel).filter((name) => !/\.spec\.tsx?$/.test(name)),
  [],
  'application source must not import frontend/electron',
);

console.log(`desktop-cloud-leak-guard.spec: ok (${timerFiles.length} timers, ${hosts.size} hosts)`);
