import * as crypto from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { runWithoutTenantScope } from '../tenant/tenant-scope.storage';
import { TenantPackageError, type PackageChunk } from './transfer-package-codec';
import { IMPORT_BLOCKED_SETTING_KEYS, type ForeignKeyRow, type TableSpec } from './transfer-schema';
import {
  resolveJournalPartnerTable,
  resolveJournalSourceTarget,
  resolvePolymorphicReferenceTarget,
  rewriteJournalDedupKey,
  rewriteTreasuryRequestKey,
  SETTINGS_KEY_ID_MAP,
} from './transfer-soft-refs.registry';
import { JSONB_COLUMN_CATALOG, SOFT_COLUMN_CATALOG, USER_ACTOR_COLUMN_NAMES } from './transfer-soft-fk-catalog';

const RESERVED_OFFLINE_ID_BASE = 1_000_000_000;

export interface RemapContext {
  /** `tableName -> Map<oldIdStr, newIdStr>` for primary `id` column */
  idMaps: Map<string, Map<string, string>>;
  /** `tableName -> Map<oldSerialIdStr, newSerialIdStr>` for `serial_id` columns */
  serialIdMaps: Map<string, Map<string, string>>;
  /** `oldJournalEntryId -> source_type` needed for `journal_entry_lines.partner_type = 'employee'` */
  journalSourceTypes: Map<string, string>;
  /** Existing global tokens owned by OTHER tenants that must be regenerated if collided */
  takenPortalTokens: Set<string>;
  takenQuoteTokens: Set<string>;
  /** Formal FK lookup per table: `tableName -> Map<columnName, foreignTableName>` */
  fkByTable: Map<string, Map<string, string>>;
  /** Source tenant ID from manifest (for audit_logs.target_tenant_id rewriting) */
  sourceTenantId: string;
  targetTenantId: string;
  targetAccountId: string;
  mode: 'desktop' | 'cloud';
  /** False below platform super-admin: imported users are scrubbed. */
  allowCredentialImport: boolean;
  /** Usernames already present in the target tenant (preserved). */
  existingUsernames: Set<string>;
}

function isNumericValue(v: unknown): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return /^-?\d+$/.test(v.trim());
  return false;
}

function coerceIdOutput(original: unknown, mapped: string): number | string {
  if (typeof original === 'number') {
    const n = Number(mapped);
    return Number.isSafeInteger(n) ? n : mapped;
  }
  return mapped;
}

async function advanceSequencePastExisting(
  trx: Kysely<any>,
  tableName: string,
  colName: string,
  seqName: string,
  mode: 'desktop' | 'cloud',
): Promise<void> {
  if (mode === 'cloud') {
    await sql`
      select setval(${seqName}::regclass, greatest(
        coalesce((select max(${sql.ref(colName)}) from ${sql.table(tableName)} where ${sql.ref(colName)} < ${RESERVED_OFFLINE_ID_BASE}), 0),
        coalesce(pg_sequence_last_value(${seqName}::regclass), 0),
        1
      ), true)
    `.execute(trx);
  } else {
    await sql`
      select setval(${seqName}::regclass, greatest(
        coalesce((select max(${sql.ref(colName)}) from ${sql.table(tableName)}), 0),
        coalesce(pg_sequence_last_value(${seqName}::regclass), 0),
        1
      ), true)
    `.execute(trx);
  }
}

/**
 * Pre-allocates fresh, collision-free IDs via PostgreSQL `nextval(seq)` inside `trx`
 * for EVERY serial/identity `id` and `serial_id` column in the incoming package BEFORE
 * inserting a single row. This resolves all circular FKs, self-referencing FKs, and
 * forward polymorphic references in one deterministic pass.
 */
export async function buildRemapContext(
  trx: Kysely<any>,
  chunks: ReadonlyArray<PackageChunk>,
  specs: Map<string, TableSpec>,
  fks: ReadonlyArray<ForeignKeyRow>,
  params: {
    sourceTenantId: string;
    targetTenantId: string;
    targetAccountId: string;
    mode: 'desktop' | 'cloud';
    skipTables: Set<string>;
    allowCredentialImport?: boolean;
    existingUsernames?: Set<string>;
  },
): Promise<RemapContext> {
  const idMaps = new Map<string, Map<string, string>>();
  const serialIdMaps = new Map<string, Map<string, string>>();
  const journalSourceTypes = new Map<string, string>();
  const oldIdsByTable = new Map<string, string[]>();
  const oldSerialsByTable = new Map<string, string[]>();
  const incomingPortalTokens = new Set<string>();
  const incomingQuoteTokens = new Set<string>();

  for (const chunk of chunks) {
    if (params.skipTables.has(chunk.table)) continue;
    const spec = specs.get(chunk.table);
    if (!spec) continue;
    const rows = JSON.parse(chunk.json) as Record<string, unknown>[];

    const idSeq = spec.idSequence && spec.name !== 'accounting_settings';
    const serialSpec = spec.serialColumns.find((s) => s.name === 'serial_id');

    for (const row of rows) {
      if (idSeq && row.id != null) {
        let list = oldIdsByTable.get(spec.name);
        if (!list) {
          list = [];
          oldIdsByTable.set(spec.name, list);
        }
        list.push(String(row.id));
      }
      if (serialSpec && row.serial_id != null) {
        let list = oldSerialsByTable.get(spec.name);
        if (!list) {
          list = [];
          oldSerialsByTable.set(spec.name, list);
        }
        list.push(String(row.serial_id));
      }
      if (spec.name === 'journal_entries' && row.id != null && typeof row.source_type === 'string') {
        journalSourceTypes.set(String(row.id), row.source_type);
      }
      if (spec.name === 'customers' && typeof row.portal_token === 'string' && row.portal_token) {
        incomingPortalTokens.add(row.portal_token);
      }
      if (spec.name === 'maritime_rfqs' && typeof row.public_quote_token === 'string' && row.public_quote_token) {
        incomingQuoteTokens.add(row.public_quote_token);
      }
    }
  }

  // Pre-allocate `id` values
  for (const [tableName, oldIds] of oldIdsByTable) {
    const spec = specs.get(tableName)!;
    const uniqueOld = [...new Set(oldIds)];
    if (!uniqueOld.length || !spec.idSequence) continue;
    await advanceSequencePastExisting(trx, tableName, 'id', spec.idSequence, params.mode);
    const alloc = await sql<{ v: string }>`
      select nextval(${spec.idSequence}::regclass)::text as v
      from generate_series(1, ${uniqueOld.length})
    `.execute(trx);
    const map = new Map<string, string>();
    for (let i = 0; i < uniqueOld.length; i += 1) {
      const nextVal = alloc.rows[i]?.v;
      if (!nextVal) {
        throw new TenantPackageError('REMAP_ALLOCATION_FAILED', `Failed to allocate id for ${tableName}`);
      }
      if (params.mode === 'cloud' && Number(nextVal) >= RESERVED_OFFLINE_ID_BASE) {
        throw new TenantPackageError(
          'CLOUD_SEQUENCE_OVERFLOW',
          `Sequence ${spec.idSequence} reached reserved offline id range (${nextVal})`,
        );
      }
      map.set(uniqueOld[i], nextVal);
    }
    idMaps.set(tableName, map);
  }

  // Pre-allocate `serial_id` values (8 import_* tables)
  for (const [tableName, oldSerials] of oldSerialsByTable) {
    const spec = specs.get(tableName)!;
    const serialSpec = spec.serialColumns.find((s) => s.name === 'serial_id');
    const uniqueOld = [...new Set(oldSerials)];
    if (!uniqueOld.length || !serialSpec) continue;
    await advanceSequencePastExisting(trx, tableName, 'serial_id', serialSpec.sequenceName, params.mode);
    const alloc = await sql<{ v: string }>`
      select nextval(${serialSpec.sequenceName}::regclass)::text as v
      from generate_series(1, ${uniqueOld.length})
    `.execute(trx);
    const map = new Map<string, string>();
    for (let i = 0; i < uniqueOld.length; i += 1) {
      map.set(uniqueOld[i], alloc.rows[i].v);
    }
    serialIdMaps.set(tableName, map);
  }

  // Check regenerable global tokens against other tenants
  const takenPortalTokens = new Set<string>();
  if (incomingPortalTokens.size > 0 && specs.has('customers')) {
    // Global-token collision check across other tenants (transfer import).
    const res = await runWithoutTenantScope('tenant-transfer:global-token-collision-check', () =>
      sql<{ token: string }>`
      select portal_token as token from customers
      where portal_token = any(${[...incomingPortalTokens]}::text[])
        and customers.tenant_id <> ${params.targetTenantId}
    `.execute(trx),
    );
    for (const r of res.rows) takenPortalTokens.add(r.token);
  }
  const takenQuoteTokens = new Set<string>();
  if (incomingQuoteTokens.size > 0 && specs.has('maritime_rfqs')) {
    const res = await runWithoutTenantScope('tenant-transfer:global-token-collision-check', () =>
      sql<{ token: string }>`
      select public_quote_token as token from maritime_rfqs
      where public_quote_token = any(${[...incomingQuoteTokens]}::text[])
        and maritime_rfqs.tenant_id <> ${params.targetTenantId}
    `.execute(trx),
    );
    for (const r of res.rows) takenQuoteTokens.add(r.token);
  }

  // Build formal FK lookup per table (handles single-column FKs and composite `(tenant_id, col)` FKs)
  const fkByTable = new Map<string, Map<string, string>>();
  for (const fk of fks) {
    if (fk.foreign_table === 'tenants') continue;
    let targetCol: string | null = null;
    if (fk.cols.length === 1) {
      targetCol = fk.cols[0];
    } else if (fk.cols.length === 2 && fk.cols.includes('tenant_id')) {
      targetCol = fk.cols.find((c) => c !== 'tenant_id') ?? null;
    }
    if (!targetCol || targetCol === 'tenant_id') continue;
    let map = fkByTable.get(fk.table_name);
    if (!map) {
      map = new Map<string, string>();
      fkByTable.set(fk.table_name, map);
    }
    map.set(targetCol, fk.foreign_table);
  }

  return {
    idMaps,
    serialIdMaps,
    journalSourceTypes,
    takenPortalTokens,
    takenQuoteTokens,
    fkByTable,
    sourceTenantId: params.sourceTenantId,
    targetTenantId: params.targetTenantId,
    targetAccountId: params.targetAccountId,
    mode: params.mode,
    allowCredentialImport: params.allowCredentialImport === true,
    existingUsernames: params.existingUsernames ?? new Set<string>(),
  };
}

function lookupId(
  ctx: RemapContext,
  targetTable: string,
  oldVal: unknown,
  lookup: 'id' | 'serial_id' | 'service_composite' = 'id',
): string | undefined {
  if (oldVal == null || oldVal === '') return undefined;
  const oldStr = String(oldVal);
  if (lookup === 'serial_id') {
    return ctx.serialIdMaps.get(targetTable)?.get(oldStr);
  }
  if (lookup === 'service_composite') {
    const idx = oldStr.indexOf('000');
    if (idx > 0) {
      const oldServiceId = oldStr.slice(0, idx);
      const rev = oldStr.slice(idx + 3);
      const newServiceId = ctx.idMaps.get('services')?.get(oldServiceId);
      if (newServiceId) return `${newServiceId}000${rev}`;
    }
    return ctx.idMaps.get('services')?.get(oldStr);
  }
  return ctx.idMaps.get(targetTable)?.get(oldStr);
}

function remapIntArrayJson(value: unknown, targetTable: string, ctx: RemapContext): unknown {
  if (value == null) return value;
  const isStr = typeof value === 'string';
  let parsed: unknown = value;
  if (isStr) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (!Array.isArray(parsed)) return value;
  const mapped = parsed.map((el) => {
    if (el == null) return el;
    const next = lookupId(ctx, targetTable, el);
    return next !== undefined ? coerceIdOutput(el, next) : el;
  });
  return isStr ? JSON.stringify(mapped) : mapped;
}

function remapObjectIdKeys(obj: unknown, ctx: RemapContext): unknown {
  if (Array.isArray(obj)) return obj.map((el) => remapObjectIdKeys(el, ctx));
  if (!obj || typeof obj !== 'object') return obj;
  const copy: Record<string, unknown> = { ...(obj as Record<string, unknown>) };
  const keyToTable: Record<string, string> = {
    productId: 'products',
    product_id: 'products',
    categoryId: 'product_categories',
    category_id: 'product_categories',
    batchId: 'inventory_batches',
    batch_id: 'inventory_batches',
    pharmacyBatchId: 'pharmacy_batches',
    pharmacy_batch_id: 'pharmacy_batches',
    inventoryBatchId: 'inventory_batches',
    inventory_batch_id: 'inventory_batches',
    locationId: 'stock_locations',
    location_id: 'stock_locations',
    branchId: 'branches',
    branch_id: 'branches',
    customerId: 'customers',
    customer_id: 'customers',
    supplierId: 'suppliers',
    supplier_id: 'suppliers',
    saleId: 'sales',
    sale_id: 'sales',
    saleItemId: 'sale_items',
    sale_item_id: 'sale_items',
    salePaymentId: 'sale_payments',
    sale_payment_id: 'sale_payments',
    accountId: 'accounting_accounts',
    account_id: 'accounting_accounts',
  };
  for (const [k, v] of Object.entries(copy)) {
    const tbl = keyToTable[k];
    if (tbl && isNumericValue(v)) {
      const next = lookupId(ctx, tbl, v);
      if (next !== undefined) copy[k] = coerceIdOutput(v, next);
    } else if (Array.isArray(v) && (k === 'productIds' || k === 'product_ids')) {
      copy[k] = remapIntArrayJson(v, 'products', ctx);
    } else if (Array.isArray(v) && (k === 'categoryIds' || k === 'category_ids')) {
      copy[k] = remapIntArrayJson(v, 'product_categories', ctx);
    } else if (v && typeof v === 'object') {
      copy[k] = remapObjectIdKeys(v, ctx);
    }
  }
  return copy;
}

function remapJsonbColumn(
  tableName: string,
  colName: string,
  value: unknown,
  row: Record<string, unknown>,
  ctx: RemapContext,
): unknown {
  if (value == null) return value;
  const entry = JSONB_COLUMN_CATALOG[`${tableName}.${colName}`];
  if (!entry || entry.mode === 'exempt') return value;

  if (entry.handler.startsWith('int_array:')) {
    return remapIntArrayJson(value, entry.handler.slice('int_array:'.length), ctx);
  }
  if (entry.handler === 'tamper_snapshot_json') {
    const targetTable = String(row.table_name || '');
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const snap: Record<string, unknown> = { ...(value as Record<string, unknown>) };
      if ('tenant_id' in snap) snap.tenant_id = ctx.targetTenantId;
      if ('id' in snap && targetTable) {
        const mapped = lookupId(ctx, targetTable, snap.id);
        if (mapped !== undefined) snap.id = coerceIdOutput(snap.id, mapped);
      }
      return snap;
    }
    return value;
  }
  if (entry.handler === 'tamper_diff_json') {
    return value;
  }
  const isStr = typeof value === 'string';
  let parsed: unknown = value;
  if (isStr) {
    try {
      parsed = JSON.parse(value);
    } catch {
      return value;
    }
  }
  const remapped = remapObjectIdKeys(parsed, ctx);
  return isStr ? JSON.stringify(remapped) : remapped;
}

/**
 * Remaps a single row of `spec.name` in-place (returning a new object) using `ctx`.
 * Returns `null` if the row should be skipped (e.g. desktop-only setting on cloud import).
 */
export function remapRow(
  spec: TableSpec,
  rawRow: Record<string, unknown>,
  ctx: RemapContext,
  usedCloudUsernames?: Set<string>,
): Record<string, unknown> | null {
  const row: Record<string, unknown> = { ...rawRow };
  const tableName = spec.name;

  // 0. Settings filtering & ID-value remapping
  if (tableName === 'settings') {
    const key = String(row.key || '');
    if (IMPORT_BLOCKED_SETTING_KEYS.has(key)) {
      return null;
    }
    const targetTbl = SETTINGS_KEY_ID_MAP[key];
    if (targetTbl && row.value != null) {
      const rawVal = String(row.value);
      let unwrapped = rawVal;
      let wasJsonQuoted = false;
      try {
        const parsed = JSON.parse(rawVal);
        if (typeof parsed === 'string' || typeof parsed === 'number') {
          unwrapped = String(parsed);
          wasJsonQuoted = rawVal.startsWith('"');
        }
      } catch {
        // plain raw value
      }
      const mapped = lookupId(ctx, targetTbl, unwrapped);
      if (mapped !== undefined) {
        row.value = wasJsonQuoted ? JSON.stringify(mapped) : mapped;
      }
    }
  }

  // 1. Primary `id` & `serial_id`
  const oldJournalEntryId = tableName === 'journal_entry_lines' ? rawRow.journal_entry_id : null;
  const oldSourceId = tableName === 'journal_entries' ? rawRow.source_id : null;

  if (spec.idSequence && tableName !== 'accounting_settings' && row.id != null) {
    const mappedId = ctx.idMaps.get(tableName)?.get(String(row.id));
    if (mappedId !== undefined) row.id = coerceIdOutput(row.id, mappedId);
  }
  if (row.serial_id != null && ctx.serialIdMaps.has(tableName)) {
    const mappedSerial = ctx.serialIdMaps.get(tableName)?.get(String(row.serial_id));
    if (mappedSerial !== undefined) row.serial_id = coerceIdOutput(row.serial_id, mappedSerial);
  }

  // 2. Tenant / Account scope rewriting — forced onto every row even
  // when the package omitted the columns (Prompt 2).
  if (spec.kind === 'tenant' && spec.columns.some((c) => c.name === 'tenant_id')) {
    row.tenant_id = ctx.targetTenantId;
  }
  if (spec.columns.some((c) => c.name === 'account_id')) {
    if (spec.accountIdKind === 'tenant_text') {
      row.account_id = ctx.targetAccountId;
    } else if (spec.accountIdKind === 'tenant_numeric') {
      const n = Number(ctx.targetAccountId);
      row.account_id = Number.isFinite(n) && Number.isSafeInteger(n) ? n : 0;
    } else if (spec.accountIdKind === 'fk_or_coa' && row.account_id != null) {
      const mappedAcc = lookupId(ctx, 'accounting_accounts', row.account_id);
      if (mappedAcc !== undefined) row.account_id = coerceIdOutput(row.account_id, mappedAcc);
    }
  }

  // 3. Formal FKs (including self-references and cyclic FKs)
  const formalFks = ctx.fkByTable.get(tableName);
  if (formalFks) {
    for (const [col, foreignTable] of formalFks) {
      if (col === 'account_id') continue; // already handled above
      if (row[col] == null) continue;
      const mapped = lookupId(ctx, foreignTable, row[col]);
      if (mapped !== undefined) row[col] = coerceIdOutput(row[col], mapped);
    }
  }

  // 4. Non-FK numeric actor columns (`*_by` -> `users.id`)
  for (const col of spec.columns) {
    if (!col.isNumeric || !USER_ACTOR_COLUMN_NAMES.has(col.name)) continue;
    if (formalFks?.has(col.name)) continue;
    if (row[col.name] != null) {
      const mapped = lookupId(ctx, 'users', row[col.name]);
      if (mapped !== undefined) row[col.name] = coerceIdOutput(row[col.name], mapped);
    }
  }

  // 5. Explicit SOFT_COLUMN_CATALOG entries (non-FK *_id, polymorphic, dedup_key, request_key)
  for (const col of spec.columns) {
    const catalogKey = `${tableName}.${col.name}`;
    const entry = SOFT_COLUMN_CATALOG[catalogKey];
    if (!entry || entry.mode === 'exempt') continue;

    if (entry.mode === 'remap') {
      if (row[col.name] == null) continue;
      if (entry.kind === 'int_array_json') {
        row[col.name] = remapIntArrayJson(row[col.name], entry.targetTable, ctx);
      } else {
        const mapped = lookupId(ctx, entry.targetTable, row[col.name], entry.targetCol ?? 'id');
        if (mapped !== undefined) {
          row[col.name] = entry.kind === 'text' ? mapped : coerceIdOutput(row[col.name], mapped);
        }
      }
      continue;
    }

    // Polymorphic handlers (Fail-Closed on unregistered types!)
    applyPolymorphicHandler(entry.handler, tableName, col.name, row, rawRow, ctx, oldJournalEntryId, oldSourceId);
  }

  // 6. Registered JSON / JSONB columns with internal IDs
  for (const col of spec.columns) {
    if (!/json/i.test(col.dataType) && !col.name.endsWith('_json')) continue;
    if (`${tableName}.${col.name}` in SOFT_COLUMN_CATALOG) continue; // int_array_json already processed
    if (row[col.name] != null) {
      row[col.name] = remapJsonbColumn(tableName, col.name, row[col.name], row, ctx);
    }
  }

  // 7. Users sanitization (P0 privilege boundary): cloud imports
  // never mint super_admin/'zs'; below platform super-admin the
  // imported password hash is destroyed and a username that already
  // exists in the target is renamed, so an import can neither
  // replace an existing login nor inject a usable one.
  if (tableName === 'users' && (ctx.mode === 'cloud' || !ctx.allowCredentialImport)) {
    if (row.role === 'super_admin') {
      row.role = 'admin';
    }
    if (!ctx.allowCredentialImport) {
      row.password_hash = '!imported-' + crypto.randomBytes(24).toString('hex');
      if (spec.columns.some((c) => c.name === 'must_change_password')) {
        row.must_change_password = true;
      }
    }
    const uname = String(row.username || '').trim();
    const taken = (name: string) =>
      ctx.existingUsernames.has(name.toLowerCase()) || (usedCloudUsernames?.has(name.toLowerCase()) ?? false);
    if (uname.toLowerCase() === 'zs' || (!ctx.allowCredentialImport && taken(uname))) {
      let candidate =
        uname.toLowerCase() === 'zs'
          ? `${ctx.targetTenantId.replace(/[^A-Za-z0-9_-]+/g, '_')}_admin`
          : `${uname}__imported`;
      let suffix = 1;
      while (taken(candidate)) {
        candidate = `${uname.toLowerCase() === 'zs' ? ctx.targetTenantId.replace(/[^A-Za-z0-9_-]+/g, '_') + '_admin' : uname + '__imported'}_${suffix}`;
        suffix += 1;
      }
      row.username = candidate;
    }
    usedCloudUsernames?.add(
      String(row.username || '')
        .trim()
        .toLowerCase(),
    );
  }

  // 8. Regenerable global unique tokens on collision
  if (
    tableName === 'customers' &&
    typeof row.portal_token === 'string' &&
    ctx.takenPortalTokens.has(row.portal_token)
  ) {
    row.portal_token = crypto.randomBytes(24).toString('hex');
  }
  if (
    tableName === 'maritime_rfqs' &&
    typeof row.public_quote_token === 'string' &&
    ctx.takenQuoteTokens.has(row.public_quote_token)
  ) {
    row.public_quote_token = crypto.randomBytes(24).toString('hex');
  }

  return row;
}

function applyPolymorphicHandler(
  handler: string,
  tableName: string,
  colName: string,
  row: Record<string, unknown>,
  rawRow: Record<string, unknown>,
  ctx: RemapContext,
  oldJournalEntryId: unknown,
  oldSourceId: unknown,
): void {
  switch (handler) {
    case 'journal_source_type': {
      const val = row[colName];
      if (val == null || Number(val) === 0) return;
      const spec = resolveJournalSourceTarget(String(rawRow.source_type || ''));
      if (!spec.targetTable || spec.lookup === 'none') return;
      const mapped = lookupId(ctx, spec.targetTable, val, spec.lookup ?? 'id');
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'journal_dedup_key': {
      if (typeof row.dedup_key === 'string') {
        const oldVal = typeof oldSourceId === 'string' || typeof oldSourceId === 'number' ? oldSourceId : null;
        const newVal = typeof row.source_id === 'string' || typeof row.source_id === 'number' ? row.source_id : null;
        row.dedup_key = rewriteJournalDedupKey(row.dedup_key, String(rawRow.source_type || ''), oldVal, newVal);
      }
      return;
    }
    case 'journal_partner_type': {
      const val = row[colName];
      if (val == null) return;
      const parentSourceType =
        oldJournalEntryId != null ? ctx.journalSourceTypes.get(String(oldJournalEntryId)) : undefined;
      const targetTable = resolveJournalPartnerTable(String(rawRow.partner_type || 'none'), parentSourceType);
      if (!targetTable) return;
      const mapped = lookupId(ctx, targetTable, val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'partner_type_customer_supplier': {
      const val = row[colName];
      if (val == null) return;
      const pType = String(rawRow.partner_type || '')
        .trim()
        .toLowerCase();
      if (!pType || pType === 'none') return;
      const targetTable = pType === 'customer' ? 'customers' : pType === 'supplier' ? 'suppliers' : null;
      if (!targetTable) {
        throw new TenantPackageError(
          'UNREGISTERED_POLYMORPHIC_TYPE',
          `Unregistered ${tableName}.partner_type "${rawRow.partner_type}" cannot be safely remapped`,
        );
      }
      const mapped = lookupId(ctx, targetTable, val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'van_location_observation_visit': {
      const val = row[colName];
      if (val == null) return;
      const source = String(rawRow.source || '')
        .trim()
        .toLowerCase();
      const targetTable =
        source === 'field_visit' ? 'van_field_visits' : source === 'store_visit' ? 'van_store_visits' : null;
      if (!targetTable) {
        throw new TenantPackageError(
          'UNREGISTERED_POLYMORPHIC_TYPE',
          `Unregistered van_customer_location_observations.source "${rawRow.source}" cannot be safely remapped`,
        );
      }
      const mapped = lookupId(ctx, targetTable, val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'payment_allocation_payment': {
      const val = row[colName];
      if (val == null) return;
      const pType = String(rawRow.partner_type || '')
        .trim()
        .toLowerCase();
      const targetTable =
        pType === 'customer' ? 'customer_payments' : pType === 'supplier' ? 'supplier_payments' : null;
      if (!targetTable) {
        throw new TenantPackageError(
          'UNREGISTERED_POLYMORPHIC_TYPE',
          `Unregistered payment_allocations.partner_type "${rawRow.partner_type}"`,
        );
      }
      const mapped = lookupId(ctx, targetTable, val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'payment_allocation_invoice': {
      const val = row[colName];
      if (val == null) return;
      const pType = String(rawRow.partner_type || '')
        .trim()
        .toLowerCase();
      if (pType === 'customer') {
        const mapped = lookupId(ctx, 'sales', val);
        if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      } else if (pType === 'supplier') {
        const mapped = lookupId(ctx, 'purchases', val) ?? lookupId(ctx, 'supplier_bills', val);
        if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      } else {
        throw new TenantPackageError(
          'UNREGISTERED_POLYMORPHIC_TYPE',
          `Unregistered payment_allocations.partner_type "${rawRow.partner_type}"`,
        );
      }
      return;
    }
    case 'generic_reference_type':
    case 'generic_reference_type_text': {
      const val = row[colName];
      if (val == null || val === '' || Number(val) === 0) return;
      const typeCol = 'reference_type' in rawRow ? rawRow.reference_type : rawRow.source_type;
      const spec = resolvePolymorphicReferenceTarget(tableName, String(typeCol || ''));
      if (!spec.targetTable || spec.lookup === 'none') return;
      let mapped = lookupId(ctx, spec.targetTable, val, spec.lookup ?? 'id');
      // Edge cases verified from production writers:
      if (mapped === undefined && tableName === 'stock_movements') {
        const rt = String(typeCol || '').toLowerCase();
        if (rt === 'damaged_stock' && String(val) === String(rawRow.product_id)) {
          mapped = lookupId(ctx, 'products', val);
        } else if (rt === 'purchase_return' || rt === 'sale_return') {
          mapped =
            lookupId(ctx, 'return_documents', val) ?? lookupId(ctx, rt === 'sale_return' ? 'sales' : 'purchases', val);
        }
      }
      if (mapped !== undefined) {
        row[colName] = handler === 'generic_reference_type_text' ? mapped : coerceIdOutput(val, mapped);
      }
      return;
    }
    case 'treasury_request_key': {
      if (typeof row.request_key === 'string') {
        row.request_key = rewriteTreasuryRequestKey(row.request_key, ctx.idMaps.get('treasury_transactions'));
      }
      return;
    }
    case 'return_document_invoice_id': {
      const val = row[colName];
      if (val == null) return;
      const rt = String(rawRow.return_type || 'sale').toLowerCase();
      const targetTable = rt === 'purchase' ? 'purchases' : 'sales';
      const mapped = lookupId(ctx, targetTable, val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'tamper_audit_record_id': {
      const val = row[colName];
      if (val == null || val === '') return;
      const targetTable = String(rawRow.table_name || '');
      if (targetTable) {
        const mapped = lookupId(ctx, targetTable, val);
        if (mapped !== undefined) row[colName] = mapped;
      }
      return;
    }
    case 'audit_target_tenant': {
      if (row.target_tenant_id && String(row.target_tenant_id) === ctx.sourceTenantId) {
        row.target_tenant_id = ctx.targetTenantId;
      }
      return;
    }
    case 'audit_impersonated_by': {
      if (row.impersonated_by != null) {
        const mapped = lookupId(ctx, 'users', row.impersonated_by);
        row.impersonated_by = mapped !== undefined ? coerceIdOutput(row.impersonated_by, mapped) : null;
      }
      return;
    }
    case 'approval_entity_type': {
      const val = row[colName];
      if (val == null) return;
      const entityType = String(rawRow.entity_type || rawRow.module_name || '')
        .trim()
        .toLowerCase();
      if (!entityType) return;
      const spec = resolvePolymorphicReferenceTarget('approval_requests', entityType);
      if (spec.targetTable && spec.lookup !== 'none') {
        const mapped = lookupId(ctx, spec.targetTable, val, spec.lookup ?? 'id');
        if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      }
      return;
    }
    case 'contracting_ipc_source': {
      const val = row[colName];
      if (val == null) return;
      const srcTbl = String(rawRow.source_table || '')
        .trim()
        .toLowerCase();
      if (!srcTbl) return;
      const mapped = lookupId(ctx, srcTbl, val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'contracting_retention_party': {
      const val = row[colName];
      if (val == null) return;
      const kind = String(rawRow.retention_type || rawRow.party_type || '').toLowerCase();
      const target = kind.includes('subcontract') ? 'contracting_subcontractors' : 'customers';
      const mapped = lookupId(ctx, target, val) ?? lookupId(ctx, 'suppliers', val);
      if (mapped !== undefined) row[colName] = coerceIdOutput(val, mapped);
      return;
    }
    case 'quality_reference_doc': {
      const val = row[colName];
      if (val == null || val === '') return;
      const docType = String(rawRow.reference_doc_type || '')
        .trim()
        .toLowerCase();
      if (!docType) return;
      const spec = resolvePolymorphicReferenceTarget('quality_inspections', docType);
      if (spec.targetTable && spec.lookup !== 'none') {
        const mapped = lookupId(ctx, spec.targetTable, val, spec.lookup ?? 'id');
        if (mapped !== undefined) row[colName] = mapped;
      }
      return;
    }
  }
}
