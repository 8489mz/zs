import { sql, type Kysely } from 'kysely';
import { tableExists } from './transfer-schema';

export const TAMPER_GENESIS_PREV_HASH = '0000000000000000000000000000000000000000000000000000000000000000';

/**
 * Rebuilds `prev_hash` and `row_hash` on `tamper_audit_logs` for `tenantId` inside an active
 * `session_replication_role = 'replica'` transaction (so `trg_tamper_audit_immutable` is bypassed).
 *
 * Uses the EXACT formula from migration 2040000000208 (`fn_tamper_evident_audit_trigger`) and
 * `TamperAuditService.verifyChainIntegrity` partitioned by `(tenant_id, table_name)` ordered by `id ASC`,
 * executing SHA-256 directly inside PostgreSQL over stored `jsonb::text` columns so serialization
 * matches 100% byte-for-byte.
 */
export async function rebuildTamperAuditHashChain(db: Kysely<any>, tenantId: string): Promise<number> {
  if (!(await tableExists(db, 'tamper_audit_logs'))) return 0;

  const rows = await sql<{
    id: string;
    table_name: string;
    record_id: string;
    operation: string;
    changed_text: string;
    new_text: string;
  }>`
    select id::text as id,
           table_name,
           record_id,
           operation,
           coalesce(changed_fields::text, '') as changed_text,
           coalesce(new_values::text, '') as new_text
    from tamper_audit_logs
    where tenant_id = ${tenantId}
    order by tamper_audit_logs.id asc
  `.execute(db);

  if (rows.rows.length === 0) return 0;

  // Compute chains per table_name partition in exact chronological id order using PostgreSQL's own sha256(convert_to(..., 'UTF8'))
  const lastHashByTable = new Map<string, string>();
  for (const row of rows.rows) {
    const prevHash = lastHashByTable.get(row.table_name) ?? TAMPER_GENESIS_PREV_HASH;
    const computed = await sql<{ next_hash: string }>`
      update tamper_audit_logs
      set prev_hash = ${prevHash},
          row_hash = encode(
            sha256(
              convert_to(
                ${prevHash} || '|' || tenant_id || '|' || table_name || '|' || record_id || '|' || operation || '|' || coalesce(changed_fields::text, '') || '|' || coalesce(new_values::text, ''),
                'UTF8'
              )
            ),
            'hex'
          )
      where id = ${row.id}::bigint and tenant_id = ${tenantId}
      returning row_hash as next_hash
    `.execute(db);
    const nextHash = computed.rows[0]?.next_hash;
    if (nextHash) {
      lastHashByTable.set(row.table_name, nextHash);
    }
  }
  return rows.rows.length;
}

export interface TamperChainCheckSummary {
  isValid: boolean;
  totalRecords: number;
  violationReason: string | null;
}

/**
 * Verifies the tamper-evident hash chain using the identical SQL formula as `TamperAuditService`.
 */
export async function verifyTamperAuditHashChain(db: Kysely<any>, tenantId: string): Promise<TamperChainCheckSummary> {
  if (!(await tableExists(db, 'tamper_audit_logs'))) {
    return { isValid: true, totalRecords: 0, violationReason: null };
  }

  const res = await sql<{
    id: string;
    table_name: string;
    prev_hash: string | null;
    row_hash: string;
    computed_utf8: string;
    computed_bytea: string;
  }>`
    select id::text as id,
           table_name,
           prev_hash,
           row_hash,
           encode(sha256(convert_to(prev_hash || '|' || tenant_id || '|' || table_name || '|' || record_id || '|' || operation || '|' || coalesce(changed_fields::text, '') || '|' || coalesce(new_values::text, ''), 'UTF8')), 'hex') as computed_utf8,
           encode(sha256((prev_hash || '|' || tenant_id || '|' || table_name || '|' || record_id || '|' || operation || '|' || coalesce(changed_fields::text, '') || '|' || coalesce(new_values::text, ''))::bytea), 'hex') as computed_bytea
    from tamper_audit_logs
    where tenant_id = ${tenantId}
    order by tamper_audit_logs.id asc
  `.execute(db);

  const partitions = new Map<string, typeof res.rows>();
  for (const row of res.rows) {
    const list = partitions.get(row.table_name) ?? [];
    list.push(row);
    partitions.set(row.table_name, list);
  }

  for (const [tableName, list] of partitions) {
    for (let i = 0; i < list.length; i += 1) {
      const cur = list[i];
      if (i === 0) {
        if (cur.prev_hash !== TAMPER_GENESIS_PREV_HASH) {
          return {
            isValid: false,
            totalRecords: res.rows.length,
            violationReason: `tamper_audit_logs[${tableName}] #${cur.id}: invalid genesis prev_hash`,
          };
        }
      } else if (cur.prev_hash !== list[i - 1].row_hash) {
        return {
          isValid: false,
          totalRecords: res.rows.length,
          violationReason: `tamper_audit_logs[${tableName}] #${cur.id}: chain break after #${list[i - 1].id}`,
        };
      }
      if (cur.row_hash !== cur.computed_utf8 && cur.row_hash !== cur.computed_bytea) {
        return {
          isValid: false,
          totalRecords: res.rows.length,
          violationReason: `tamper_audit_logs[${tableName}] #${cur.id}: row_hash digest mismatch`,
        };
      }
    }
  }

  return { isValid: true, totalRecords: res.rows.length, violationReason: null };
}
