import { sql, type Kysely, type RawBuilder } from 'kysely';
import { BLOCKED_SETTING_WRITE_KEYS } from './protected-setting-keys';

// Platform/server-owned or ephemeral security tables that carry tenant_id:
// never exported, never overwritten by a tenant-controlled import.
export const PLATFORM_TENANT_TABLES = new Set<string>([
  'tenant_subscriptions',
  'tenant_subscription_payments',
  'trial_signups',
  'sessions',
  'backup_snapshots',
  'tenant_offline_id_blocks',
  'tenant_feature_overrides',
  'password_reset_tokens',
  // Server-side billing record the payment webhook trusts for plan, duration and amount.
  'subscription_payment_orders',
]);

// Ephemeral tables skipped in ID-remap mode (old idempotency/webhook caches hold stale IDs or global dedup keys).
export const REMAP_SKIP_TABLES = new Set<string>([
  'operation_executions',
  'marketplace_webhook_events',
  'owner_alert_outbox',
]);

// Security tables encrypted with environment-local keys (MFA_ENCRYPTION_KEY vs desktop install-secret):
// never usable across different deployments without re-enrolment; cleared on cross-env import with warning.
export const CROSS_ENV_CLEAR_TABLES = new Set<string>(['user_mfa']);

// Settings keys bound to a specific desktop machine (license, local backup folder/schedule, transfer origin).
// Preserved on the target desktop during SaaS -> Electron import, and stripped when importing Electron -> Cloud.
export const DESKTOP_LOCAL_SETTING_KEYS = new Set<string>([
  'activation.license',
  'activation.monotonicLastSeenAt',
  'activation.legacyOrigin',
  'activation.legacyGraceStartedAt',
  'backupFolderPath',
  'backupAutomation',
  'autoBackup',
  'tenant_package_origin',
]);

/**
 * Settings keys a package may never carry into a target, for any
 * role: desktop-local keys plus the platform-owned archive/license
 * lock (tenantArchiveRetention & friends, activation.license).
 */
export const IMPORT_BLOCKED_SETTING_KEYS: ReadonlySet<string> = new Set([
  ...DESKTOP_LOCAL_SETTING_KEYS,
  ...BLOCKED_SETTING_WRITE_KEYS,
]);

// Numeric account_id columns that store a numeric tenant scope (`Number(accountId) || 0`) rather than
// a chart-of-accounts reference (`accounting_accounts.id`). Verified in van-sales-driver-field.ts.
export const NUMERIC_TENANT_SCOPE_ACCOUNT_ID_TABLES = new Set<string>([
  'van_store_visits',
  'van_trade_marketing_surveys',
  'van_rep_live_breadcrumbs',
]);

// Tables with integer/bigint `account_id` pointing to `accounting_accounts.id` without a formal DB FK.
export const SOFT_COA_ACCOUNT_ID_TABLES = new Set<string>([
  'bank_statements',
  'accounting_cheques',
  'forex_revaluation_lines',
]);

export interface ColumnSpec {
  name: string;
  dataType: string;
  isNullable: boolean;
  hasDefault: boolean;
  identityAlways: boolean;
  sequenceName: string | null;
  isNumeric: boolean;
}

export interface ParentLink {
  parentTable: string;
  fkColumn: string;
  parentColumn: string;
}

export interface SerialColumnSpec {
  name: string;
  sequenceName: string;
  dataType: string;
  identityAlways: boolean;
}

export type AccountIdKind = 'none' | 'tenant_text' | 'tenant_numeric' | 'fk_or_coa';

export interface TableSpec {
  name: string;
  kind: 'tenant' | 'child';
  // Immediate parent link (for backwards-compatible introspection on 1-hop child tables)
  parent?: string;
  fkColumn?: string;
  parentColumn?: string;
  // Full chain from this child table up to a `kind === 'tenant'` root (supports grandchildren)
  parentChain: ParentLink[];
  columns: ColumnSpec[];
  hasId: boolean;
  idSequence: string | null;
  serialColumns: SerialColumnSpec[];
  accountIdIsForeignKey: boolean;
  accountIdKind: AccountIdKind;
}

export interface ForeignKeyRow {
  conname?: string;
  table_name: string;
  foreign_table: string;
  cols: string[];
  fcols: string[];
}

export interface GlobalUniqueIndexRow {
  table_name: string;
  index_name: string;
  is_primary: boolean;
  columns: string[];
  index_def: string;
}

export function isNumericPgType(dataType: string): boolean {
  return /^(smallint|integer|bigint|int2|int4|int8|numeric|decimal)/i.test(dataType.trim());
}

export async function loadForeignKeys(db: Kysely<any>): Promise<ForeignKeyRow[]> {
  const result = await sql<ForeignKeyRow>`
    select c.conname::text as conname,
           c.conrelid::regclass::text as table_name,
           c.confrelid::regclass::text as foreign_table,
           array(select a.attname::text from unnest(c.conkey) with ordinality k(attnum, ord)
                 join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum order by k.ord) as cols,
           array(select a.attname::text from unnest(c.confkey) with ordinality k(attnum, ord)
                 join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum order by k.ord) as fcols
    from pg_constraint c
    join pg_namespace n on n.oid = c.connamespace
    where c.contype = 'f' and n.nspname = 'public'
    order by 2, 3, 1
  `.execute(db);
  return result.rows.map((r) => ({
    ...r,
    table_name: r.table_name.replace(/^public\./, ''),
    foreign_table: r.foreign_table.replace(/^public\./, ''),
  }));
}

export async function loadGlobalUniqueIndexes(db: Kysely<any>): Promise<GlobalUniqueIndexRow[]> {
  const result = await sql<{
    table_name: string;
    index_name: string;
    is_primary: boolean;
    columns: string[];
    index_def: string;
  }>`
    select t.relname::text as table_name,
           i.relname::text as index_name,
           ix.indisprimary as is_primary,
           array(
             select a.attname::text
             from unnest(ix.indkey) with ordinality k(attnum, ord)
             left join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum
             where k.attnum > 0
             order by k.ord
           ) as columns,
           pg_get_indexdef(ix.indexrelid) as index_def
    from pg_index ix
    join pg_class t on t.oid = ix.indrelid
    join pg_class i on i.oid = ix.indexrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public' and t.relkind = 'r' and (ix.indisunique or ix.indisprimary)
    order by t.relname, ix.indisprimary desc, i.relname
  `.execute(db);
  return result.rows.filter((u) => !/tenant_id/i.test(u.index_def));
}

export async function listTenantTables(db: Kysely<any>): Promise<Map<string, TableSpec>> {
  const columns = await sql<{
    table_name: string;
    column_name: string;
    data_type: string;
    is_nullable: boolean;
    has_default: boolean;
    identity_always: boolean;
    seq_name: string | null;
  }>`
    select c.relname::text as table_name,
           a.attname::text as column_name,
           format_type(a.atttypid, a.atttypmod) as data_type,
           (not a.attnotnull) as is_nullable,
           (a.atthasdef or a.attidentity <> '') as has_default,
           (a.attidentity = 'a') as identity_always,
           pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname) as seq_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where n.nspname = 'public' and c.relkind = 'r'
    order by c.relname, a.attnum
  `.execute(db);

  const byTable = new Map<string, ColumnSpec[]>();
  for (const row of columns.rows) {
    const list = byTable.get(row.table_name) ?? [];
    list.push({
      name: row.column_name,
      dataType: row.data_type,
      isNullable: Boolean(row.is_nullable),
      hasDefault: Boolean(row.has_default),
      identityAlways: Boolean(row.identity_always),
      sequenceName: row.seq_name ?? null,
      isNumeric: isNumericPgType(row.data_type),
    });
    byTable.set(row.table_name, list);
  }

  const fks = await loadForeignKeys(db);
  const specs = new Map<string, TableSpec>();

  const buildBase = (name: string, cols: ColumnSpec[]) => {
    const accountCol = cols.find((c) => c.name === 'account_id');
    const accountIdHasFk = fks.some(
      (fk) =>
        fk.table_name === name &&
        fk.cols.includes('account_id') &&
        (fk.cols.length === 1 || (fk.cols.length === 2 && fk.cols.includes('tenant_id'))),
    );
    let accountIdKind: AccountIdKind = 'none';
    if (accountCol) {
      if (accountIdHasFk || SOFT_COA_ACCOUNT_ID_TABLES.has(name)) {
        accountIdKind = 'fk_or_coa';
      } else if (NUMERIC_TENANT_SCOPE_ACCOUNT_ID_TABLES.has(name) || accountCol.isNumeric) {
        accountIdKind = 'tenant_numeric';
      } else {
        accountIdKind = 'tenant_text';
      }
    }
    const serialColumns: SerialColumnSpec[] = cols
      .filter((c) => c.sequenceName !== null)
      .map((c) => ({
        name: c.name,
        sequenceName: c.sequenceName!,
        dataType: c.dataType,
        identityAlways: c.identityAlways,
      }));
    const idCol = cols.find((c) => c.name === 'id');
    return {
      name,
      columns: cols,
      hasId: Boolean(idCol),
      idSequence: idCol?.sequenceName ?? null,
      serialColumns,
      accountIdIsForeignKey: accountIdKind === 'fk_or_coa',
      accountIdKind,
    };
  };

  // Pass 1: all tables with a direct `tenant_id` column (excluding `tenants` and `PLATFORM_TENANT_TABLES`).
  for (const [name, cols] of byTable) {
    if (name === 'tenants' || PLATFORM_TENANT_TABLES.has(name)) continue;
    if (cols.some((c) => c.name === 'tenant_id')) {
      specs.set(name, { ...buildBase(name, cols), kind: 'tenant', parentChain: [] });
    }
  }

  // Pass 2+: iterative multi-hop BFS discovery for child & grandchild tables without `tenant_id`.
  let discovered = true;
  while (discovered) {
    discovered = false;
    for (const [name, cols] of byTable) {
      if (specs.has(name) || name === 'tenants' || PLATFORM_TENANT_TABLES.has(name)) continue;
      if (cols.some((c) => c.name === 'tenant_id')) continue;
      const link = fks.find(
        (fk) =>
          fk.table_name === name && fk.foreign_table !== name && fk.cols.length === 1 && specs.has(fk.foreign_table),
      );
      if (!link) continue;
      const parentSpec = specs.get(link.foreign_table)!;
      const hop: ParentLink = {
        parentTable: link.foreign_table,
        fkColumn: link.cols[0],
        parentColumn: link.fcols[0],
      };
      specs.set(name, {
        ...buildBase(name, cols),
        kind: 'child',
        parent: hop.parentTable,
        fkColumn: hop.fkColumn,
        parentColumn: hop.parentColumn,
        parentChain: [hop, ...parentSpec.parentChain],
      });
      discovered = true;
    }
  }

  return specs;
}

/**
 * Generates a tenant-ownership predicate for either a direct tenant table or an
 * arbitrarily deep FK-owned child/grandchild table.
 */
export function ownedRows(spec: TableSpec, tenantId: string, alias?: string): RawBuilder<unknown> {
  const tableRef = alias ? sql.ref(alias) : sql.table(spec.name);
  if (spec.kind === 'tenant') {
    return sql`${tableRef}.tenant_id = ${tenantId}`;
  }
  const chain = spec.parentChain;
  if (!chain.length) {
    throw new Error(`Child table ${spec.name} has empty parentChain`);
  }
  const buildSubquery = (index: number): RawBuilder<unknown> => {
    const hop = chain[index];
    const subAlias = `p_${index}`;
    if (index === chain.length - 1) {
      return sql`select ${sql.ref(subAlias)}.${sql.ref(hop.parentColumn)} from ${sql.table(hop.parentTable)} as ${sql.ref(subAlias)} where ${sql.ref(subAlias)}.tenant_id = ${tenantId}`;
    }
    const nextHop = chain[index + 1];
    return sql`select ${sql.ref(subAlias)}.${sql.ref(hop.parentColumn)} from ${sql.table(hop.parentTable)} as ${sql.ref(subAlias)} where ${sql.ref(subAlias)}.${sql.ref(nextHop.fkColumn)} in (${buildSubquery(index + 1)})`;
  };
  return sql`${tableRef}.${sql.ref(chain[0].fkColumn)} in (${buildSubquery(0)})`;
}

/**
 * Kahn topological sort over all covered tables.
 * - `insertOrder`: parents strictly before children (cycles broken deterministically).
 * - `deleteOrder`: children/grandchildren strictly before parents (exact reverse).
 */
export function orderTablesTopologically(
  specs: Map<string, TableSpec>,
  fks: ReadonlyArray<ForeignKeyRow>,
): { insertOrder: string[]; deleteOrder: string[] } {
  const names = [...specs.keys()].sort((a, b) => a.localeCompare(b));
  const nameSet = new Set(names);
  const childrenOf = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (const name of names) {
    childrenOf.set(name, new Set());
    inDegree.set(name, 0);
  }

  // Edge: parent -> child (parent must be inserted before child)
  for (const fk of fks) {
    const child = fk.table_name;
    const parent = fk.foreign_table;
    if (child === parent || !nameSet.has(child) || !nameSet.has(parent)) continue;
    const children = childrenOf.get(parent)!;
    if (!children.has(child)) {
      children.add(child);
      inDegree.set(child, (inDegree.get(child) ?? 0) + 1);
    }
  }

  const queue = names.filter((n) => (inDegree.get(n) ?? 0) === 0).sort((a, b) => a.localeCompare(b));
  const insertOrder: string[] = [];
  const visited = new Set<string>();

  const drainQueue = () => {
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      insertOrder.push(current);
      const newlyReady: string[] = [];
      for (const child of childrenOf.get(current) ?? []) {
        if (visited.has(child)) continue;
        const nextDeg = Math.max(0, (inDegree.get(child) ?? 0) - 1);
        inDegree.set(child, nextDeg);
        if (nextDeg === 0) newlyReady.push(child);
      }
      if (newlyReady.length > 0) {
        queue.push(...newlyReady);
        queue.sort((a, b) => a.localeCompare(b));
      }
    }
  };

  drainQueue();

  // Iteratively break FK cycles (branches <-> stock_locations, maritime cycle, contracting_documents cycle)
  // so every non-cyclic descendant still lands strictly AFTER its parent
  // in insertOrder and BEFORE its parent in deleteOrder!
  // Axis 5 note: manufacturing_bom_lines / manufacturing_wo_consumptions
  // gained their own tenant_id (migration 0366), so introspection now
  // classifies them kind='tenant' (ownedRows filters tenant_id directly)
  // instead of FK-child via manufacturing_boms / manufacturing_work_orders.
  // FK ordering above still inserts parents first, so transfer order is
  // unchanged; only the ownership predicate source moved.
  while (visited.size < names.length) {
    const remaining = names.filter((n) => !visited.has(n));
    remaining.sort((a, b) => {
      const specA = specs.get(a)!;
      const specB = specs.get(b)!;
      // Direct tenant tables before FK-only child tables, then shallowest parentChain, then lowest inDegree
      if (specA.kind !== specB.kind) return specA.kind === 'tenant' ? -1 : 1;
      if (specA.parentChain.length !== specB.parentChain.length) {
        return specA.parentChain.length - specB.parentChain.length;
      }
      const degDiff = (inDegree.get(a) ?? 0) - (inDegree.get(b) ?? 0);
      if (degDiff !== 0) return degDiff;
      return a.localeCompare(b);
    });
    queue.push(remaining[0]);
    drainQueue();
  }

  // Delete order: ALWAYS delete FK-only child tables first (deepest parentChain descending) so
  // ownedRows() subqueries always resolve against live parent rows before any tenant table is cleared.
  const childTables = insertOrder
    .filter((n) => specs.get(n)?.kind === 'child')
    .sort((a, b) => {
      const lenDiff = (specs.get(b)?.parentChain.length ?? 0) - (specs.get(a)?.parentChain.length ?? 0);
      if (lenDiff !== 0) return lenDiff;
      return insertOrder.indexOf(b) - insertOrder.indexOf(a);
    });
  const tenantTables = insertOrder.filter((n) => specs.get(n)?.kind !== 'child').reverse();

  return {
    insertOrder,
    deleteOrder: [...childTables, ...tenantTables],
  };
}

export async function latestMigration(db: Kysely<any>): Promise<{ latest: string; count: number }> {
  const result = await sql<{ latest: string | null; count: number }>`
    select max(name) as latest, count(*)::int as count from kysely_migration
  `.execute(db);
  return { latest: result.rows[0]?.latest ?? '', count: result.rows[0]?.count ?? 0 };
}

export async function listAppliedMigrations(db: Kysely<any>): Promise<string[]> {
  const result = await sql<{ name: string }>`
    select name::text as name from kysely_migration order by name asc
  `.execute(db);
  return result.rows.map((r) => r.name);
}

export async function tableExists(db: Kysely<any>, name: string): Promise<boolean> {
  const result = await sql<{ ok: boolean }>`select to_regclass(${'public.' + name}) is not null as ok`.execute(db);
  return Boolean(result.rows[0]?.ok);
}
