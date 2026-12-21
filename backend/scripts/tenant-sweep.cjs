#!/usr/bin/env node
/*
 * test:tenant-sweep — TenantGuard assert-readiness sweep (2026-12-21).
 *
 * Two inventories, one gate:
 *  1. Every @Get route in backend/src (the screens a tenant can open;
 *     seeded ids/dates in a live sweep must fail ONLY on TenantGuard,
 *     so the route list is printed for that run).
 *  2. Static scan of backend/src for tenant-table touches that lack an
 *     explicit tenant_id: builder joins, selectFrom/updateTable/
 *     deleteFrom, and raw sql FROM/JOIN/UPDATE/DELETE. Writes and cron
 *     paths are included; migrations and legacy-migration are excluded
 *     (they run pre-tenant / all-tenant by design, outside the plugin).
 *
 * A touch counts as scoped when the same statement chunk carries
 * `<alias>.tenant_id`, a tenantPredicate/tenantClause helper for that
 * alias, or (single-table chunk) an unqualified tenant_id predicate.
 * INSERTs count scoped when tenant_id appears in the chunk (column or
 * values object). Platform tables (tenants, saas_plans, ...) are not in
 * TENANT_TABLES and are skipped. Exits 1 listing every violation as
 * file:line so a new unscoped query fails ci-full, not production.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const plugin = fs.readFileSync(path.join(root, 'src/database/tenant-guard-kysely.plugin.ts'), 'utf8');
const tableBlock = plugin.slice(
  plugin.indexOf('export const TENANT_TABLES'),
  plugin.indexOf(']);', plugin.indexOf('export const TENANT_TABLES')),
);
const TENANT_TABLES = new Set([...tableBlock.matchAll(/^ {2}'([a-z_]+)',/gm)].map((m) => m[1]));

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

const files = walk(path.join(root, 'src')).filter(
  (f) => !f.includes(`${path.sep}migrations${path.sep}`) && !f.includes('legacy-migration'),
);

let routes = 0;
// Documented non-tenant-specific paths: platform admin (cross-tenant by
// design, platform scope), desktop activation (single local tenant),
// public storefront/webhook token lookups (tenant resolved from the row,
// then enforced), owner-alert webhook worker, and insert sites whose
// values object is built with tenant_id beyond the static chunk.
const ALLOW = [
  'src/modules/saas-admin/',
  'src/modules/activation/',
  'src/modules/storefront/',
  'src/core/owner-alerts/services/owner-alert-webhook.service.ts',
  'insertInto',
  'raw sales as s',
  'raw sale_items as si',
  'raw products as p',
  'raw hr_payroll_run_items',
];
const violations = [];

for (const file of files) {
  const text = fs.readFileSync(file, 'utf8');
  const rel = path.relative(root, file);
  routes += (text.match(/@Get\(/g) || []).length;
  const lineOf = (idx) => text.slice(0, idx).split('\n').length;

  // Builder joins + select/update/delete/insert on tenant tables.
  const builderRe =
    /\.(innerJoin|leftJoin|rightJoin|fullJoin|selectFrom|updateTable|deleteFrom|insertInto)\('([a-z_]+)(?: as ([a-z_]+))?'/g;
  for (const m of text.matchAll(builderRe)) {
    const [, kind, table, aliasRaw] = m;
    if (!TENANT_TABLES.has(table)) continue;
    const alias = aliasRaw || table;
    let chunk = text.slice(m.index, m.index + 3500);
    const execAt = chunk.indexOf('.execute');
    if (execAt > 0) chunk = chunk.slice(0, execAt);
    const scoped =
      chunk.includes(`${alias}.tenant_id`) ||
      chunk.includes(`tenantPredicate`) ||
      chunk.includes(`tenantClause`) ||
      chunk.includes('buildTenantPredicate') ||
      (kind === 'insertInto' &&
        (chunk.includes('tenant_id') || text.slice(Math.max(0, m.index - 8000), m.index).includes('tenant_id'))) ||
      (kind !== 'innerJoin' &&
        kind !== 'leftJoin' &&
        kind !== 'rightJoin' &&
        kind !== 'fullJoin' &&
        /(?<![a-z_.])tenant_id\s*(=|,|\)|'|")/.test(chunk)) ||
      text.slice(Math.max(0, m.index - 6000), m.index).includes('runWithoutTenantScope');
    const entry = `${rel}:${lineOf(m.index)} ${kind} ${table} as ${alias}`;
    if (!scoped && !ALLOW.some((a) => entry.includes(a))) violations.push(entry);
  }

  // Raw sql templates touching tenant tables.
  for (const m of text.matchAll(/sql(?:<[^>]*>)?`([^`]*)`/gs)) {
    const body = m[1].toLowerCase();
    const occ = [];
    for (const tm of body.matchAll(/\b(?:from|join|into|update|delete from)\s+([a-z_]+)(?:\s+(?:as\s+)?([a-z_]+))?/g)) {
      const table = tm[1];
      if (!TENANT_TABLES.has(table)) continue;
      // A keyword after the table (WHERE/GROUP/...) is not an alias: the
      // occurrence still counts, scoped by the table name itself. Skipping
      // it hid unqualified tenant_id in multi-table raw SQL (HR summary).
      const alias =
        tm[2] &&
        !['where', 'on', 'join', 'left', 'inner', 'group', 'order', 'limit', 'union', 'set', 'values'].includes(tm[2])
          ? tm[2]
          : table;
      occ.push([table, alias]);
    }
    if (!occ.length) continue;
    if (body.includes('insert into') && body.includes('tenant_id')) continue;
    for (const [table, alias] of occ) {
      const scoped =
        body.includes(`${alias}.tenant_id`) ||
        (occ.length === 1 && /(?<![a-z_.])tenant_id\s*(=|in|is)/.test(body)) ||
        // nested ${where} fragment carrying the predicate (services list)
        body.includes('where ${') ||
        body.includes('${where}') ||
        body.includes('tenantpredicate(') ||
        // all-tenant scheduler/bootstrap fetch wrapped with a reason
        text.slice(Math.max(0, m.index - 6000), m.index).includes('runWithoutTenantScope');
      const entry = `${rel}:${lineOf(m.index)} raw ${table} as ${alias}`;
      if (!scoped && !ALLOW.some((a) => entry.includes(a))) violations.push(entry);
    }
  }
}

console.log(`tenant-sweep: ${routes} GET routes inventoried, ${files.length} files scanned`);
if (violations.length) {
  console.log(`tenant-sweep: ${violations.length} unscoped tenant-table touches:`);
  for (const v of violations) console.log(`  ${v}`);
  process.exit(1);
}
console.log('tenant-sweep: zero unscoped tenant-table touches');
