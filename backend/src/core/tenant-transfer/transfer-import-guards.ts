import { sql, type Kysely } from 'kysely';
import type { OfflineIdBlock, PackageChunk } from './transfer-package-codec';
import type { TableSpec } from './transfer-schema';

/**
 * Import guards split from tenant-package (Prompt 2): serial-id
 * sequence-poisoning scan and preserved-credential branch reconcile.
 */

export const RESERVED_OFFLINE_ID_BASE = 1_000_000_000;
export const OFFLINE_ID_BLOCK_SIZE = 1_000_000;
const INT4_MAX = 2_147_483_647;

/**
 * Largest serial id a package may keep verbatim. Cloud ids must stay
 * below the reserved offline block; desktop ids must leave a million
 * ids of sequence headroom below the int4 ceiling.
 */
export function serialIdPoisonBound(mode: 'desktop' | 'cloud'): number {
  return mode === 'cloud' ? RESERVED_OFFLINE_ID_BASE : INT4_MAX - OFFLINE_ID_BLOCK_SIZE;
}

export function scanSerialPoison(
  chunks: ReadonlyArray<PackageChunk>,
  specs: Map<string, TableSpec>,
  mode: 'desktop' | 'cloud',
  offlineIdBlock?: OfflineIdBlock | null,
): string | null {
  const bound = serialIdPoisonBound(mode);
  for (const chunk of chunks) {
    const spec = specs.get(chunk.table);
    if (!spec || !spec.serialColumns.length) continue;
    let rows: Array<Record<string, unknown>>;
    try {
      rows = JSON.parse(chunk.json) as Array<Record<string, unknown>>;
    } catch {
      continue;
    }
    for (const row of rows) {
      for (const serial of spec.serialColumns) {
        const raw = row[serial.name];
        if (raw == null) continue;
        const value = Number(raw);
        // Ids inside the manifest's allocated offline block are the
        // legitimate return-leg preserve path, not poisoning.
        const inOfflineBlock = offlineIdBlock != null && value >= offlineIdBlock.start && value <= offlineIdBlock.end;
        if (!Number.isSafeInteger(value) || value <= 0 || (value >= bound && !inOfflineBlock)) {
          return `${chunk.table}.${serial.name}=${String(raw)}`;
        }
      }
    }
  }
  return null;
}

/**
 * Preserved credential rows (below platform authority) still point at
 * pre-remap branch ids after a remap import; follow the branch remap
 * for exactly those preserved users.
 */
export async function reconcilePreservedCredentialBranches(
  trx: Kysely<any>,
  tenantId: string,
  existingUserIds: ReadonlySet<string>,
  branchIdMap: Map<string, string> | undefined,
): Promise<void> {
  if (!branchIdMap || !existingUserIds.size) return;
  const userIds = sql.join([...existingUserIds].map((id) => sql`${id}`));
  for (const [oldBranchId, newBranchId] of branchIdMap) {
    if (oldBranchId === newBranchId) continue;
    await sql`
      update users set default_branch_id = ${newBranchId}
      where tenant_id = ${tenantId}
        and id in (${userIds})
        and default_branch_id::text = ${oldBranchId}
    `.execute(trx);
    await sql`
      update user_branches set branch_id = ${newBranchId}
      where tenant_id = ${tenantId}
        and user_id in (${userIds})
        and branch_id::text = ${oldBranchId}
    `.execute(trx);
  }
}

/**
 * Preserve imports replace branches with package ids; preserved users
 * may still point at a branch id the package does not carry. Move
 * exactly those preserved credential refs to an imported branch (or
 * clear them when the tenant ends with no branch).
 */
export async function reconcilePreservedCredentialBranchesToExisting(
  trx: Kysely<any>,
  tenantId: string,
  existingUserIds: ReadonlySet<string>,
): Promise<void> {
  if (!existingUserIds.size) return;
  const userIds = sql.join([...existingUserIds].map((id) => sql`${id}`));
  const first = await sql<{ id: number }>`
    select id from branches where tenant_id = ${tenantId} order by id limit 1
  `.execute(trx);
  const fallback = first.rows[0]?.id ?? null;
  await sql`
    update users set default_branch_id = ${fallback}
    where tenant_id = ${tenantId}
      and id in (${userIds})
      and default_branch_id is not null
      and not exists (
        select 1 from branches b
        where b.tenant_id = ${tenantId} and b.id = users.default_branch_id
      )
  `.execute(trx);
  if (fallback == null) {
    await sql`
      delete from user_branches
      where tenant_id = ${tenantId}
        and user_id in (${userIds})
        and not exists (
          select 1 from branches b
          where b.tenant_id = ${tenantId} and b.id = user_branches.branch_id
        )
    `.execute(trx);
    return;
  }
  await sql`
    delete from user_branches ub
    where ub.tenant_id = ${tenantId}
      and ub.user_id in (${userIds})
      and not exists (
        select 1 from branches b
        where b.tenant_id = ${tenantId} and b.id = ub.branch_id
      )
      and exists (
        select 1 from user_branches keep
        where keep.tenant_id = ${tenantId}
          and keep.user_id = ub.user_id
          and keep.branch_id = ${fallback}
      )
  `.execute(trx);
  await sql`
    update user_branches set branch_id = ${fallback}
    where tenant_id = ${tenantId}
      and user_id in (${userIds})
      and not exists (
        select 1 from branches b
        where b.tenant_id = ${tenantId} and b.id = user_branches.branch_id
      )
  `.execute(trx);
}
