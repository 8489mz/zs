import { sql, type Kysely } from 'kysely';
import { TenantPackageError, type PackageChunk, type PackageManifest } from './transfer-package-codec';
import {
  latestMigration,
  listAppliedMigrations,
  ownedRows,
  PLATFORM_TENANT_TABLES,
  REMAP_SKIP_TABLES,
  type TableSpec,
} from './transfer-schema';

/**
 * Sensitive global-unique hardware/tax identifiers that MUST NOT be silently regenerated on
 * collision (Safeguard #4). Any conflict against another tenant fails explicitly in dry-run & import.
 */
export const SENSITIVE_GLOBAL_UNIQUE_COLUMNS: ReadonlyArray<{
  table: string;
  column: string;
  label: string;
}> = [
  { table: 'zatca_egs_units', column: 'device_uuid', label: 'ZATCA EGS Device UUID' },
  { table: 'hr_biometric_devices', column: 'serial_number', label: 'Biometric Device Serial Number' },
];

/**
 * Non-sensitive random public tokens with global unique indexes that may be safely regenerated
 * in `remap` mode if a collision with another tenant occurs.
 */
export const REGENERABLE_GLOBAL_UNIQUE_COLUMNS: ReadonlyArray<{
  table: string;
  column: string;
}> = [
  { table: 'customers', column: 'portal_token' },
  { table: 'maritime_rfqs', column: 'public_quote_token' },
];

export interface SchemaDriftResult {
  migrationMatch: 'exact' | 'package_older';
  missingTargetDefaults: Array<{ table: string; column: string }>;
  droppedPackageColumns: Array<{ table: string; column: string }>;
  warnings: string[];
}

export interface SensitiveConflict {
  table: string;
  column: string;
  label: string;
  conflictingValues: string[];
}

/**
 * Validates migration compatibility & column-level schema drift BEFORE deleting any row.
 * - Rejects empty/missing `manifest.migration.latest` (`PACKAGE_INVALID_MIGRATION`).
 * - Rejects packages from a newer schema (`PACKAGE_NEWER_THAN_APP`).
 * - Verifies full `appliedMigrations` set when present (`ZSBAK2`) to catch out-of-order drift.
 * - Checks every target `NOT NULL` column without `DEFAULT` absent from the package -> `SCHEMA_DRIFT_INCOMPATIBLE`.
 * - Surfaces dropped/renamed package columns clearly (never silently drops without reporting).
 */
export async function validateSchemaCompatibility(
  db: Kysely<any>,
  manifest: PackageManifest,
  specs: Map<string, TableSpec>,
  options: { strictDroppedColumns?: boolean } = {},
): Promise<SchemaDriftResult> {
  const warnings: string[] = [];
  const pkgLatest = String(manifest.migration?.latest || '').trim();
  if (!pkgLatest) {
    throw new TenantPackageError(
      'PACKAGE_INVALID_MIGRATION',
      'Package manifest is missing migration version metadata; refusing unsafe import.',
    );
  }

  const applied = new Set(await listAppliedMigrations(db));
  if (!applied.has(pkgLatest)) {
    throw new TenantPackageError(
      'PACKAGE_NEWER_THAN_APP',
      `The package was made by a newer version (${pkgLatest}). Update this installation first.`,
    );
  }

  if (Array.isArray(manifest.migration.appliedMigrations) && manifest.migration.appliedMigrations.length > 0) {
    const missingInTarget = manifest.migration.appliedMigrations.filter((m) => !applied.has(m));
    if (missingInTarget.length > 0) {
      throw new TenantPackageError(
        'PACKAGE_NEWER_THAN_APP',
        `Package contains migrations not applied on this installation: ${missingInTarget.slice(0, 5).join(', ')}`,
        { missingMigrations: missingInTarget },
      );
    }
  }

  const here = await latestMigration(db);
  const migrationMatch: 'exact' | 'package_older' = here.latest === pkgLatest ? 'exact' : 'package_older';
  if (migrationMatch === 'package_older') {
    warnings.push(
      `Package schema ${pkgLatest} (${manifest.migration.count}) is older than ${here.latest} (${here.count}); new columns will use database defaults.`,
    );
  } else if (
    Number.isFinite(manifest.migration.count) &&
    manifest.migration.count > 0 &&
    manifest.migration.count !== here.count
  ) {
    warnings.push(
      `Migration count differs (package=${manifest.migration.count}, target=${here.count}) despite matching latest migration ${pkgLatest}.`,
    );
  }

  // Column-level preflight for every non-empty table in the manifest
  const missingTargetDefaults: Array<{ table: string; column: string }> = [];
  const droppedPackageColumns: Array<{ table: string; column: string }> = [];

  for (const [table, info] of Object.entries(manifest.tables)) {
    const spec = specs.get(table);
    if (!spec) {
      if (PLATFORM_TENANT_TABLES.has(table)) {
        // Older packages may carry platform-owned rows: never imported.
        if (info.rows > 0) warnings.push(`Platform-owned table ${table} in package was ignored (${info.rows} rows).`);
        continue;
      }
      if (info.rows > 0) {
        throw new TenantPackageError('TABLE_MISSING', `This installation has no table ${table}`);
      }
      continue;
    }
    if (info.rows === 0) continue;

    const pkgCols = new Set(info.columns);
    const targetCols = new Set(spec.columns.map((c) => c.name));

    for (const col of spec.columns) {
      if (!pkgCols.has(col.name) && !col.isNullable && !col.hasDefault) {
        missingTargetDefaults.push({ table, column: col.name });
      }
    }
    for (const pkgCol of info.columns) {
      if (!targetCols.has(pkgCol)) {
        droppedPackageColumns.push({ table, column: pkgCol });
      }
    }
  }

  if (missingTargetDefaults.length > 0) {
    const sample = missingTargetDefaults
      .slice(0, 8)
      .map((m) => `${m.table}.${m.column}`)
      .join(', ');
    throw new TenantPackageError(
      'SCHEMA_DRIFT_INCOMPATIBLE',
      `Target schema has required NOT NULL columns without defaults missing from package: ${sample}`,
      { missingTargetDefaults },
    );
  }

  if (droppedPackageColumns.length > 0) {
    const sample = droppedPackageColumns
      .slice(0, 8)
      .map((d) => `${d.table}.${d.column}`)
      .join(', ');
    if (options.strictDroppedColumns) {
      throw new TenantPackageError(
        'SCHEMA_DRIFT_INCOMPATIBLE',
        `Package contains columns removed or renamed on target installation: ${sample}`,
        { droppedPackageColumns },
      );
    }
    warnings.push(`Package columns absent on target (omitted): ${sample}`);
  }

  return { migrationMatch, missingTargetDefaults, droppedPackageColumns, warnings };
}

/**
 * Ensures older packages never silently erase live target tables absent from the manifest.
 */
export async function assertNoOmittedLiveTables(
  db: Kysely<any>,
  manifest: PackageManifest,
  specs: Map<string, TableSpec>,
  targetTenantId: string,
): Promise<void> {
  for (const spec of specs.values()) {
    if (Object.prototype.hasOwnProperty.call(manifest.tables, spec.name)) continue;
    const live = await sql<{ exists: boolean }>`
      select exists(select 1 from ${sql.table(spec.name)} where ${ownedRows(spec, targetTenantId)}) as exists
    `.execute(db);
    if (live.rows[0]?.exists) {
      throw new TenantPackageError('PACKAGE_INCOMPLETE', 'Package omits live tenant table ' + spec.name);
    }
  }
}

/**
 * Checks whether ANY primary-key (`id`) or `serial_id` in the incoming package collides with rows
 * belonging to OTHER tenants in the target database (ignoring `targetTenantId` whose rows are replaced).
 * Returns collided table names so `auto` strategy can choose `preserve` (0 collisions) vs `remap`.
 */
export async function detectIdCollisionsWithOtherTenants(
  db: Kysely<any>,
  chunks: ReadonlyArray<PackageChunk>,
  specs: Map<string, TableSpec>,
  targetTenantId: string,
): Promise<{ hasCollisions: boolean; collidingTables: string[] }> {
  const idsByTableCol = new Map<string, { table: string; col: string; spec: TableSpec; values: Set<string> }>();

  for (const chunk of chunks) {
    const spec = specs.get(chunk.table);
    if (!spec || spec.serialColumns.length === 0) continue;
    let parsed: Record<string, unknown>[];
    try {
      parsed = JSON.parse(chunk.json) as Record<string, unknown>[];
    } catch {
      continue;
    }
    for (const sc of spec.serialColumns) {
      // accounting_settings.id is always 1 with composite PK (tenant_id, id) — never collides across tenants
      if (spec.name === 'accounting_settings' && sc.name === 'id') continue;
      const key = `${spec.name}.${sc.name}`;
      let bucket = idsByTableCol.get(key);
      if (!bucket) {
        bucket = { table: spec.name, col: sc.name, spec, values: new Set<string>() };
        idsByTableCol.set(key, bucket);
      }
      for (const row of parsed) {
        const val = row?.[sc.name];
        if (val != null && val !== '') bucket.values.add(String(val));
      }
    }
  }

  const collidingTables = new Set<string>();
  for (const { table, col, spec, values } of idsByTableCol.values()) {
    if (values.size === 0) continue;
    const valList = [...values];
    // Batch check against rows NOT owned by targetTenantId
    for (let i = 0; i < valList.length; i += 2000) {
      const slice = valList.slice(i, i + 2000);
      const res = await sql<{ taken: boolean }>`
        select exists (
          select 1 from ${sql.table(table)}
          where ${sql.ref(col)}::text = any(${slice}::text[])
            and not (${ownedRows(spec, targetTenantId)})
        ) as taken
      `.execute(db);
      if (res.rows[0]?.taken) {
        collidingTables.add(table);
        break;
      }
    }
  }

  return {
    hasCollisions: collidingTables.size > 0,
    collidingTables: [...collidingTables].sort(),
  };
}

/**
 * Checks sensitive global-unique columns (`zatca_egs_units.device_uuid`,
 * `hr_biometric_devices.serial_number`) against rows belonging to OTHER tenants (Safeguard #4).
 * Never mutates them silently — reports explicit conflicts.
 */
export async function detectSensitiveUniqueConflicts(
  db: Kysely<any>,
  chunks: ReadonlyArray<PackageChunk>,
  specs: Map<string, TableSpec>,
  targetTenantId: string,
): Promise<SensitiveConflict[]> {
  const conflicts: SensitiveConflict[] = [];

  for (const item of SENSITIVE_GLOBAL_UNIQUE_COLUMNS) {
    const spec = specs.get(item.table);
    if (!spec || REMAP_SKIP_TABLES.has(item.table)) continue;
    if (!spec.columns.some((c) => c.name === item.column)) continue;

    const values = new Set<string>();
    for (const chunk of chunks) {
      if (chunk.table !== item.table) continue;
      let parsed: Record<string, unknown>[];
      try {
        parsed = JSON.parse(chunk.json) as Record<string, unknown>[];
      } catch {
        continue;
      }
      for (const row of parsed) {
        const val = row?.[item.column];
        if (typeof val === 'string' && val.trim()) values.add(val.trim());
      }
    }
    if (values.size === 0) continue;

    const valList = [...values];
    const taken = await sql<{ val: string }>`
      select distinct ${sql.ref(item.column)}::text as val
      from ${sql.table(item.table)}
      where ${sql.ref(item.column)}::text = any(${valList}::text[])
        and not (${ownedRows(spec, targetTenantId)})
    `.execute(db);

    if (taken.rows.length > 0) {
      conflicts.push({
        table: item.table,
        column: item.column,
        label: item.label,
        conflictingValues: taken.rows.map((r) => r.val),
      });
    }
  }

  return conflicts;
}
