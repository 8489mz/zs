/*
 * C1 tenant-guard table set (closure item 1).
 *
 * The plugin used to pack TENANT_TABLES into chunked strings split
 * mid-word and re-join them with join(' '), which inserted a space
 * inside 57 real table names (sale_items -> "sale" + "_items",
 * suppliers -> "supplier" + "s", ...) and left 95 unmatchable
 * fragments in the set. In assert mode those tables were therefore
 * never guarded at all.
 *
 * This spec pins the repaired set behaviourally:
 *  1. TENANT_TABLES exactly equals the tenant_id tables derived from
 *     database.types.ts (Database entries whose table interface —
 *     directly, via extends, via a type alias, or inline — carries
 *     tenant_id) PLUS the four raw-only tenant tables with no
 *     database.types.ts entry (census 2026-12-22). No missing table,
 *     no other extra entry, zero fragments.
 *  2. Unscoped sale_items and suppliers queries throw in assert mode
 *     (the two tables the fragment bug unguarded), as do unscoped
 *     queries on each raw-only table; tenant-scoped queries and the
 *     warn default are unchanged.
 */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TENANT_TABLES,
  TenantGuardKyselyPlugin,
  findTenantGuardViolations,
  resolveTenantGuardMode,
} from '../../src/database/tenant-guard-kysely.plugin';
import { runWithTenantScope } from '../../src/core/tenant/tenant-scope.storage';

const typesSource = readFileSync(join(__dirname, '..', '..', 'src', 'database', 'database.types.ts'), 'utf8');

/** Brace-aware extraction of `export interface Name ... { body }` blocks. */
function interfaceBlocks(source: string): Array<{ name: string; extendsClause: string; body: string }> {
  const blocks: Array<{ name: string; extendsClause: string; body: string }> = [];
  const header = /export interface (\w+)(?: extends ([^{]+))? \{/g;
  let match: RegExpExecArray | null;
  while ((match = header.exec(source)) !== null) {
    let depth = 1;
    let i = header.lastIndex;
    while (depth > 0 && i < source.length) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push({ name: match[1], extendsClause: match[2] ?? '', body: source.slice(header.lastIndex, i - 1) });
    header.lastIndex = i;
  }
  return blocks;
}

function tenantTablesFromTypes(source: string): Set<string> {
  const blocks = interfaceBlocks(source);
  const interfaces = new Map<string, { extendsClause: string; hasTenantId: boolean }>();
  for (const block of blocks) {
    if (block.name === 'Database') continue;
    interfaces.set(block.name, {
      extendsClause: block.extendsClause,
      hasTenantId: /^\s*tenant_id[?:]/m.test(block.body),
    });
  }
  const aliases = new Map<string, string>();
  for (const alias of source.matchAll(/export type (\w+) = (\w+);/g)) {
    aliases.set(alias[1], alias[2]);
  }
  const carriesTenantId = (name: string, seen = new Set<string>()): boolean => {
    if (seen.has(name)) return false;
    seen.add(name);
    const aliasTarget = aliases.get(name);
    if (aliasTarget) return carriesTenantId(aliasTarget, seen);
    const iface = interfaces.get(name);
    if (!iface) return false;
    if (iface.hasTenantId) return true;
    return iface.extendsClause
      .split(',')
      .map((part) => part.trim().split('<')[0].trim())
      .filter(Boolean)
      .some((parent) => carriesTenantId(parent, seen));
  };

  const tenantTables = new Set<string>();
  for (const block of blocks) {
    if (block.name !== 'Database') continue;
    // Top-level entries only: `table: SomeTable;` or `table: { ... };`.
    // Stray scalar fields merged into Database (updated_by, ...) are not
    // tables and are excluded by requiring a *Table type or inline body.
    let depth = 0;
    let inlineTable: string | null = null;
    let inlineBody: string[] = [];
    for (const line of block.body.split('\n')) {
      if (depth === 0) {
        const entry = line.match(/^\s*(\w+):\s*(.*)$/);
        if (entry) {
          const [, table, rest] = entry;
          if (rest.trim().endsWith(';') && !rest.includes('{')) {
            const typeName = rest.trim().slice(0, -1);
            if (typeName.endsWith('Table') && carriesTenantId(typeName)) tenantTables.add(table);
          } else if (rest.includes('{')) {
            inlineTable = table;
            inlineBody = [];
          }
        }
      } else if (inlineTable) {
        inlineBody.push(line);
      }
      depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
      if (depth === 0 && inlineTable) {
        if (inlineBody.some((bodyLine) => /^\s*tenant_id[?:]/.test(bodyLine))) tenantTables.add(inlineTable);
        inlineTable = null;
        inlineBody = [];
      }
    }
  }
  return tenantTables;
}

const expected = tenantTablesFromTypes(typesSource);
assert.ok(expected.size > 250, `parser sanity: expected 250+ tenant tables, got ${expected.size}`);
assert.ok(expected.has('sale_items') && expected.has('suppliers'), 'parser must find sale_items and suppliers');

// Raw-only tenant tables: real tenant_id columns, no database.types.ts
// entry, touched only via raw SQL / anyDb. Exact list — a fifth
// raw-only table must be added here deliberately, with its query
// sites proven scoped.
const RAW_ONLY_TENANT_TABLES = [
  'accounting_installment_interest',
  'accounting_supplier_links',
  'fleet_vehicle_drivers',
  'van_rep_commission_claims',
];
for (const table of RAW_ONLY_TENANT_TABLES) {
  assert.ok(!expected.has(table), `${table} gained a database.types.ts entry; drop it from the raw-only list`);
}

// 1. Exact match, both directions: zero missing, zero fragments/extras.
const missing = [...expected].filter((table) => !TENANT_TABLES.has(table)).sort();
const extra = [...TENANT_TABLES].filter((table) => !expected.has(table)).sort();
assert.deepEqual(missing, [], `TENANT_TABLES is missing tenant tables from database.types.ts: ${missing.join(', ')}`);
assert.deepEqual(
  extra,
  [...RAW_ONLY_TENANT_TABLES].sort(),
  `TENANT_TABLES extras must be exactly the raw-only tenant tables: ${extra.join(', ')}`,
);
assert.equal(
  TENANT_TABLES.size,
  expected.size + RAW_ONLY_TENANT_TABLES.length,
  'TENANT_TABLES size must equal the database.types.ts tenant set plus the raw-only tables',
);
for (const table of TENANT_TABLES) {
  assert.match(table, /^[a-z][a-z0-9_]*$/, `fragment-shaped entry in TENANT_TABLES: "${table}"`);
}
// No duplicate literals hiding behind the Set: source literal count == set size.
const pluginSource = readFileSync(
  join(__dirname, '..', '..', 'src', 'database', 'tenant-guard-kysely.plugin.ts'),
  'utf8',
);
const arrayBody = pluginSource.split('export const TENANT_TABLES')[1].split(']);')[0];
const literals = [...arrayBody.matchAll(/'([a-z0-9_]+)',/g)].map((m) => m[1]);
assert.equal(
  literals.length,
  TENANT_TABLES.size,
  'TENANT_TABLES source must hold one literal per table, no duplicates',
);
assert.ok(!arrayBody.includes('.join('), 'TENANT_TABLES must stay a clean literal array, never re-packed with join()');

// 2. Behaviour: assert mode refuses unscoped sale_items / suppliers.
function selectNode(table: string, withPredicate: boolean): never {
  return {
    kind: 'SelectQueryNode',
    from: {
      kind: 'FromNode',
      froms: [
        {
          kind: 'TableNode',
          table: { kind: 'TableIdentifierNode', identifier: { kind: 'IdentifierNode', name: table } },
        },
      ],
    },
    ...(withPredicate
      ? {
          where: {
            kind: 'WhereNode',
            where: {
              kind: 'BinaryOperationNode',
              operator: { kind: 'OperatorNode', operator: '=' },
              leftOperand: { kind: 'IdentifierNode', name: 'tenant_id' },
              rightOperand: { kind: 'ValueNode', value: 't1' },
            },
          },
        }
      : {}),
  } as never;
}

assert.equal(resolveTenantGuardMode(''), 'warn', 'warn stays the default mode (blank env, assert-gate safe)');
const assertPlugin = new TenantGuardKyselyPlugin('assert');
for (const table of ['sale_items', 'suppliers', ...RAW_ONLY_TENANT_TABLES]) {
  assert.deepEqual(
    findTenantGuardViolations(selectNode(table, false)),
    [{ kind: 'SelectQueryNode', table }],
    `unscoped ${table} must be a tenant-guard violation`,
  );
  assert.throws(
    () =>
      runWithTenantScope({ tenantId: 't1' }, () =>
        assertPlugin.transformQuery({ node: selectNode(table, false) } as never),
      ),
    new RegExp(`tenant table "${table}" without a tenant_id predicate`),
    `assert mode must throw on unscoped ${table}`,
  );
  runWithTenantScope({ tenantId: 't1' }, () => assertPlugin.transformQuery({ node: selectNode(table, true) } as never));
}

console.log(
  `tenant-guard-tables.spec.ts OK (${TENANT_TABLES.size} tenant tables, database.types.ts + 4 raw-only exact match)`,
);
