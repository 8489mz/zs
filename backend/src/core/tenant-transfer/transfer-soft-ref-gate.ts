import { sql, type Kysely } from 'kysely';
import { ownedRows, type TableSpec } from './transfer-schema';
import { SOFT_COLUMN_CATALOG, USER_ACTOR_COLUMN_NAMES } from './transfer-soft-fk-catalog';

/**
 * Soft-reference tenant gate (Prompt 2): formal FKs are verified by
 * findOrphanedReferences, but non-FK `*_id` / actor columns can still
 * point at a row owned by another tenant (or the platform tenant)
 * after a restore/import — the id exists, so no FK complains, and
 * later JOINs leak the other tenant's data. Every catalogued scalar
 * soft reference (and every numeric actor column -> users) of the
 * restored tables is checked: a reference that resolves to a row
 * outside the target tenant is a hard failure. A reference that
 * resolves to nothing stays allowed (historical soft refs to deleted
 * rows are legitimate and already tolerated by the remapper).
 */
export async function findForeignSoftReferences(
  db: Kysely<any>,
  specs: Map<string, TableSpec>,
  tenantId: string,
  onlyTables?: ReadonlySet<string>,
): Promise<string[]> {
  const problems: string[] = [];

  const check = async (table: string, column: string, targetTable: string, targetColumn: string): Promise<void> => {
    const spec = specs.get(table);
    const targetSpec = specs.get(targetTable);
    if (!spec || !targetSpec) return;
    if (onlyTables && !onlyTables.has(table)) return;
    if (!spec.columns.some((c) => c.name === column)) return;
    if (!targetSpec.columns.some((c) => c.name === targetColumn)) return;
    const scope = ownedRows(spec, tenantId);
    const targetOwned =
      targetSpec.kind === 'tenant' ? sql`parent.tenant_id = ${tenantId}` : ownedRows(targetSpec, tenantId, 'parent');
    const result = await sql<{ foreign_count: number }>`
      select count(*)::int as foreign_count
      from ${sql.table(table)}
      where ${scope}
        and ${sql.table(table)}.${sql.ref(column)} is not null
        and exists (
          select 1 from ${sql.table(targetTable)} as parent
          where parent.${sql.ref(targetColumn)}::text = ${sql.table(table)}.${sql.ref(column)}::text
            and not (${targetOwned})
        )
    `.execute(db);
    const count = result.rows[0]?.foreign_count ?? 0;
    if (count > 0) {
      problems.push(`${table}.${column} -> ${targetTable}: ${count} of another tenant`);
    }
  };

  for (const [key, entry] of Object.entries(SOFT_COLUMN_CATALOG)) {
    if (entry.mode !== 'remap' || entry.kind === 'int_array_json') continue;
    const dot = key.lastIndexOf('.');
    await check(key.slice(0, dot), key.slice(dot + 1), entry.targetTable, entry.targetCol ?? 'id');
  }

  // Numeric actor columns default to users.id (catalog convention).
  for (const spec of specs.values()) {
    if (onlyTables && !onlyTables.has(spec.name)) continue;
    for (const column of spec.columns) {
      if (!column.isNumeric || !USER_ACTOR_COLUMN_NAMES.has(column.name)) continue;
      if (`${spec.name}.${column.name}` in SOFT_COLUMN_CATALOG) continue;
      await check(spec.name, column.name, 'users', 'id');
    }
  }

  return problems;
}
