import * as crypto from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import {
  resolveTenantPurchaseFile,
  writeTenantPurchaseFile,
} from '../uploads/tenant-purchase-files';
import { sql, type Kysely } from 'kysely';
import { isProtectedTenantDataTarget } from './protected-tenant-target';
import {
  CROSS_ENV_CLEAR_TABLES,
  DESKTOP_LOCAL_SETTING_KEYS,
  IMPORT_BLOCKED_SETTING_KEYS,
  latestMigration,
  listAppliedMigrations,
  listTenantTables,
  orderTablesTopologically,
  ownedRows,
  PLATFORM_TENANT_TABLES,
  REMAP_SKIP_TABLES,
  tableExists,
  type ColumnSpec,
  type TableSpec,
} from './transfer-schema';
import {
  encryptPackageGcm,
  gzipLines,
  PURCHASE_FILES_CHUNK_TABLE,
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_V2,
  readPackage,
  streamPackage,
  TenantPackageError,
  type OfflineIdBlock,
  type PackageChunk,
  type PackageManifest,
} from './transfer-package-codec';
import {
  assertNoOmittedLiveTables,
  detectIdCollisionsWithOtherTenants,
  detectSensitiveUniqueConflicts,
  validateSchemaCompatibility,
  type SensitiveConflict,
} from './transfer-preflight';
import { buildRemapContext, remapRow } from './transfer-id-remapper';
import { rebuildTamperAuditHashChain } from './transfer-tamper-chain';
import {
  findOrphanedReferences,
  reconcilePlatformBillingActorRefs,
  runPostImportIntegrityGate,
  type AccountingIntegrityRunner,
  type PostImportIntegrityResult,
} from './transfer-integrity-gate';
import { findForeignSoftReferences } from './transfer-soft-ref-gate';
import {
  OFFLINE_ID_BLOCK_SIZE,
  RESERVED_OFFLINE_ID_BASE,
  reconcilePreservedCredentialBranches,
  reconcilePreservedCredentialBranchesToExisting,
  scanSerialPoison,
  serialIdPoisonBound,
} from './transfer-import-guards';

export { OFFLINE_ID_BLOCK_SIZE, RESERVED_OFFLINE_ID_BASE, serialIdPoisonBound };
export { TableChunkPacker, packTableJsonRows } from './transfer-chunk-packer';
import { TableChunkPacker } from './transfer-chunk-packer';

// Bidirectional tenant package engine (.zsbak v1 & v2):
// Dual strategy (TRANSFER-2 v2):
//   1. `preserve` (fast path): keeps 100% original IDs when no other tenant owns them (Cloud -> Desktop,
//      Desktop with offlineIdBlock -> same Cloud tenant, or same-tenant restore). Rows stream as
//      Postgres-generated JSON text directly into `jsonb_populate_recordset` (TRANSFER-1).
//   2. `remap` (Electron-born -> Cloud SaaS or any ID collision): pre-allocates fresh IDs via
//      PostgreSQL `nextval()` inside the single import transaction for every serial `id` and `serial_id`,
//      then deterministically rewrites all FKs, self-references, cycles, polymorphic soft references,
//      `dedup_key`, `request_key`, `settings` IDs, JSONB IDs, and rebuilds the `tamper_audit_logs`
//      SHA-256 chain before verifying 0 orphans AND 0 accounting drifts (`AccountingIntegrityService`).

export {
  PACKAGE_FORMAT,
  PACKAGE_FORMAT_V2,
  PLATFORM_TENANT_TABLES,
  REMAP_SKIP_TABLES,
  CROSS_ENV_CLEAR_TABLES,
  DESKTOP_LOCAL_SETTING_KEYS,
  IMPORT_BLOCKED_SETTING_KEYS,
  TenantPackageError,
  listTenantTables,
  readPackage,
  streamPackage,
  findOrphanedReferences,
  type ColumnSpec,
  type TableSpec,
  type OfflineIdBlock,
  type PackageManifest,
  type PackageChunk,
  type AccountingIntegrityRunner,
  type PostImportIntegrityResult,
  type SensitiveConflict,
};

export const MAX_OFFLINE_ID_BLOCKS = Math.floor((2_147_483_647 - RESERVED_OFFLINE_ID_BASE + 1) / OFFLINE_ID_BLOCK_SIZE);
export const EXPORT_BATCH_ROWS = 200;
export const EXPORT_MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const ORIGIN_SETTING_KEY = 'tenant_package_origin';

export type TransferStrategy = 'auto' | 'preserve' | 'remap';

export interface ImportTarget {
  tenantId: string;
  accountId: string;
  mode: 'desktop' | 'cloud';
  /** Cloud imports refuse a package belonging to another tenant unless explicitly permitted (e.g. SuperAdmin). */
  allowTenantMismatch?: boolean;
  /** Strategy selection: `auto` picks `preserve` when 0 ID collisions exist, otherwise `remap`. */
  strategy?: TransferStrategy;
  /** Optional decryption passphrase for AES-256-GCM encrypted `.zsbak` packages. */
  passphrase?: string;
  /**
   * Security boundary (Safeguard #1): applying `planId`, `extraFeatures`, and `countryCode`
   * onto `tenants` is ONLY permitted with explicit SuperAdmin/activation
   * onboarding (`allowTenantPlanUpdate === true`), on desktop and cloud
   * alike. A tenant self-import (desktop included) must never let the
   * package manifest grant itself a plan or extra features.
   */
  allowTenantPlanUpdate?: boolean;
  /**
   * Credential boundary (Prompt 2): only a platform super-admin
   * import (SaaS-admin transfer, licensed first-run desktop import,
   * operator CLI) may replace users/roles/password_hash. A tenant
   * self-import preserves existing users; imported users land only
   * as new rows with capped role and an unusable password hash.
   */
  allowCredentialImport?: boolean;
  /** Optional in-transaction accounting integrity runner (`inspectAccountingIntegrity`). */
  accountingIntegrity?: AccountingIntegrityRunner;
  /** Strict check: abort if package contains columns absent on target instead of warning. */
  strictDroppedColumns?: boolean;
  /**
   * Optional hook invoked inside the single import transaction after schema validation and before
   * tenant existence check (e.g. SuperAdmin atomic tenant + subscription provisioning).
   */
  beforeImport?: (trx: Kysely<any>, manifest: PackageManifest) => Promise<void>;
  /**
   * When `allowTenantPlanUpdate === true`, explicitly apply `planId`/`extraFeatures`/`countryCode`
   * from the package manifest onto `tenants` (only valid when `allowTenantPlanUpdate === true`).
   */
  applyManifestPlan?: boolean;
}

export interface ImportReport {
  purchaseFilesRestored?: number;
  tenantId: string;
  sourceTenant: PackageManifest['tenant'];
  strategyUsed: 'preserve' | 'remap';
  tables: number;
  rows: number;
  warnings: string[];
  integrity: PostImportIntegrityResult;
}

export interface PreviewReport {
  format: string;
  createdAt: string;
  source: string;
  sourceTenant: PackageManifest['tenant'];
  targetTenantId: string;
  mode: 'desktop' | 'cloud';
  recommendedStrategy: 'preserve' | 'remap';
  collidingTables: string[];
  sensitiveConflicts: SensitiveConflict[];
  migration: {
    packageLatest: string;
    packageCount: number;
    targetLatest: string;
    targetCount: number;
    status: 'exact' | 'package_older';
  };
  tables: number;
  rows: number;
  warnings: string[];
  canImport: boolean;
}

export function offlineBlockRange(index: number): OfflineIdBlock {
  const start = RESERVED_OFFLINE_ID_BASE + index * OFFLINE_ID_BLOCK_SIZE;
  return { index, start, end: start + OFFLINE_ID_BLOCK_SIZE - 1 };
}

export async function allocateOfflineIdBlock(db: Kysely<any>, tenantId: string): Promise<OfflineIdBlock | null> {
  if (!(await tableExists(db, 'tenant_offline_id_blocks'))) return null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await sql`
        insert into tenant_offline_id_blocks (tenant_id, block_index)
        select ${tenantId}, coalesce(max(block_index) + 1, 0) from tenant_offline_id_blocks
        on conflict (tenant_id) do nothing
      `.execute(db);
      break;
    } catch (error: any) {
      if (error?.code !== '23505' || attempt === 4) throw error;
    }
  }
  const row = await sql<{ block_index: number }>`
    select block_index from tenant_offline_id_blocks where tenant_id = ${tenantId}
  `.execute(db);
  const index = row.rows[0]?.block_index;
  if (index == null) return null;
  if (index >= MAX_OFFLINE_ID_BLOCKS) {
    throw new TenantPackageError(
      'OFFLINE_BLOCKS_EXHAUSTED',
      `No offline id block left for tenant ${tenantId} (index ${index})`,
    );
  }
  return offlineBlockRange(index);
}

async function readOrigin(
  db: Kysely<any>,
  tenantId: string,
): Promise<{ tenantId: string; slug: string; offlineIdBlock: OfflineIdBlock | null } | null> {
  const result = await sql<{ value: string }>`
    select value from settings where tenant_id = ${tenantId} and key = ${ORIGIN_SETTING_KEY}
  `
    .execute(db)
    .catch(() => ({ rows: [] as { value: string }[] }));
  if (!result.rows[0]) return null;
  try {
    const parsed = JSON.parse(result.rows[0].value);
    return parsed && typeof parsed.tenantId === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function parseExtraFeatures(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export async function exportTenantPackage(
  db: Kysely<any>,
  tenantId: string,
  options: {
    source: string;
    allocateOfflineBlock: boolean;
    maxChunkBytes?: number;
    batchRows?: number;
    passphrase?: string;
  },
): Promise<{ buffer: Buffer; manifest: PackageManifest }> {
  const offlineIdBlockFromCloud = options.allocateOfflineBlock ? await allocateOfflineIdBlock(db, tenantId) : null;
  const batchRows = Math.max(1, Math.floor(options.batchRows ?? EXPORT_BATCH_ROWS));
  const maxChunkBytes = options.maxChunkBytes ?? EXPORT_MAX_CHUNK_BYTES;

  return db
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (trx) => {
      await sql`set transaction read only`.execute(trx);
      const specs = await listTenantTables(trx);
      const tenantColsRes = await sql<{ column_name: string }>`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'tenants'
      `.execute(trx);
      const tenantColSet = new Set(tenantColsRes.rows.map((r) => r.column_name));
      const selectCols = ['id', 'slug', 'business_name', 'owner_name', 'owner_phone', 'owner_email', 'activity_type'];
      if (tenantColSet.has('plan_id')) selectCols.push('plan_id');
      if (tenantColSet.has('extra_features')) selectCols.push('extra_features');
      if (tenantColSet.has('country_code')) selectCols.push('country_code');

      const tenantRow = await sql<any>`
        select ${sql.join(selectCols.map((c) => sql.ref(c)))} from tenants where id = ${tenantId}
      `.execute(trx);
      const t = tenantRow.rows[0] ?? {};
      const origin = await readOrigin(trx, tenantId);
      const migSummary = await latestMigration(trx);
      const appliedMigrations = await listAppliedMigrations(trx);

      const manifest: PackageManifest = {
        format: PACKAGE_FORMAT_V2,
        createdAt: new Date().toISOString(),
        source: options.source,
        tenant: {
          id: tenantId,
          slug: String(t.slug ?? tenantId),
          businessName: String(t.business_name ?? ''),
          ownerName: String(t.owner_name ?? ''),
          ownerPhone: String(t.owner_phone ?? ''),
          ownerEmail: String(t.owner_email ?? ''),
          activityType: t.activity_type ?? null,
          planId: t.plan_id ?? null,
          extraFeatures: parseExtraFeatures(t.extra_features),
          countryCode: t.country_code ?? null,
        },
        origin: origin ? { tenantId: origin.tenantId, slug: origin.slug } : null,
        migration: { ...migSummary, appliedMigrations },
        offlineIdBlock: offlineIdBlockFromCloud ?? origin?.offlineIdBlock ?? null,
        tables: {},
      };

      const lines: string[] = [];
      const packageHasher = crypto.createHash('sha256');

      for (const spec of [...specs.values()].sort((a, b) => a.name.localeCompare(b.name))) {
        const order = spec.hasId
          ? sql`order by ${sql.table(spec.name)}.id`
          : sql`order by ${sql.table(spec.name)}.ctid`;
        const tableHasher = crypto.createHash('sha256');
        const packer = new TableChunkPacker(spec.name, maxChunkBytes, (line) => {
          lines.push(line);
          const tabAt = line.indexOf('\t');
          const jsonPart = line.slice(tabAt + 1);
          tableHasher.update(jsonPart, 'utf8');
          tableHasher.update('\n');
          packageHasher.update(line, 'utf8');
          packageHasher.update('\n');
        });

        let offset = 0;
        let total = 0;
        for (;;) {
          const extraFilter =
            spec.name === 'settings'
              ? sql`and ${sql.table(spec.name)}.key not in (${sql.join([...IMPORT_BLOCKED_SETTING_KEYS].map((k) => sql`${k}`))})`
              : sql``;
          const batch = await sql<{ j: string }>`
            select to_jsonb(x)::text as j
            from (
              select ${sql.table(spec.name)}.* from ${sql.table(spec.name)}
              where ${ownedRows(spec, tenantId)} ${extraFilter}
              ${order}
              limit ${batchRows} offset ${offset}
            ) x
          `.execute(trx);
          for (const row of batch.rows) packer.push(row.j);
          const n = batch.rows.length;
          total += n;
          offset += n;
          if (n < batchRows) break;
        }
        packer.flush();
        manifest.tables[spec.name] = {
          rows: total,
          columns: spec.columns.map((c) => c.name),
          sha256: tableHasher.digest('hex'),
        };
      }

      // SA3 closure: referenced purchase attachment files ride in the
      // package (tenant folder first, legacy shared read-compat), so a
      // transfer never silently drops them. Symlinks refuse.
      manifest.purchaseFiles = [];
      if (specs.has('purchase_attachments')) {
        const attachmentRows = await sql<{ file_url: string | null }>`
          select distinct file_url from purchase_attachments where tenant_id = ${tenantId}
        `.execute(trx);
        const names = [
          ...new Set(
            attachmentRows.rows
              .map((row) => String(row.file_url || '').trim())
              .filter((name) => name && !name.includes('/') && !name.includes('\\')),
          ),
        ].sort();
        for (const name of names) {
          const resolved = await resolveTenantPurchaseFile(tenantId, name);
          if (!resolved) continue;
          const data = await fsPromises.readFile(resolved.filePath);
          manifest.purchaseFiles.push({
            name,
            bytes: data.length,
            sha256: crypto.createHash('sha256').update(data).digest('hex'),
          });
          const line = `${PURCHASE_FILES_CHUNK_TABLE}\t${JSON.stringify({ name, dataBase64: data.toString('base64') })}`;
          lines.push(line);
          packageHasher.update(line, 'utf8');
          packageHasher.update('\n');
        }
      }

      manifest.packageSha256 = packageHasher.digest('hex');
      const gzBuffer = await gzipLines([`${PACKAGE_FORMAT_V2}\t${JSON.stringify(manifest)}`, ...lines]);
      const buffer = options.passphrase ? encryptPackageGcm(gzBuffer, options.passphrase) : gzBuffer;
      return { buffer, manifest };
    });
}

/**
 * Read-only Dry-Run preview of a `.zsbak` package against the target database.
 * Streams and verifies checksums, checks schema drift, ID collisions, and sensitive unique conflicts
 * without mutating a single row.
 */
export async function previewTenantPackage(
  db: Kysely<any>,
  buffer: Buffer,
  target: Pick<ImportTarget, 'tenantId' | 'mode' | 'allowTenantMismatch' | 'passphrase' | 'strategy'>,
): Promise<PreviewReport> {
  const chunks: PackageChunk[] = [];
  const { manifest } = await streamPackage(buffer, {
    passphrase: target.passphrase,
    onChunk: (c) => {
      if (c.table !== PURCHASE_FILES_CHUNK_TABLE) chunks.push(c);
    },
  });

  if (isProtectedTenantDataTarget(target.tenantId)) {
    throw new TenantPackageError('TENANT_MISMATCH', 'Cannot import tenant package into platform root tenant');
  }

  const specs = await listTenantTables(db);
  const drift = await validateSchemaCompatibility(db, manifest, specs);
  const here = await latestMigration(db);
  const warnings = [...drift.warnings];

  if (target.mode === 'cloud') {
    const belongs = manifest.tenant.id === target.tenantId || manifest.origin?.tenantId === target.tenantId;
    if (!belongs && !target.allowTenantMismatch) {
      throw new TenantPackageError(
        'TENANT_MISMATCH',
        `Package belongs to ${manifest.origin?.tenantId ?? manifest.tenant.id}, not ${target.tenantId}`,
      );
    }
  }

  const collisions = await detectIdCollisionsWithOtherTenants(db, chunks, specs, target.tenantId);
  const sensitiveConflicts = await detectSensitiveUniqueConflicts(db, chunks, specs, target.tenantId);
  const requested = target.strategy ?? 'auto';
  const recommendedStrategy: 'preserve' | 'remap' =
    requested === 'preserve'
      ? 'preserve'
      : requested === 'remap'
        ? 'remap'
        : collisions.hasCollisions
          ? 'remap'
          : 'preserve';

  const isCrossEnv =
    manifest.tenant.id !== target.tenantId ||
    (manifest.source || '').startsWith(target.mode === 'cloud' ? 'desktop:' : 'cloud:');
  if (isCrossEnv && (manifest.tables.user_mfa?.rows ?? 0) > 0) {
    warnings.push(
      'حسابات المصادقة الثنائية (2FA) ستُعاد تهيئتها بعد النقل لاختلاف مفاتيح التشفير بين السحابة والديسكتوب.',
    );
  }
  if (recommendedStrategy === 'remap' && (manifest.tables.operation_executions?.rows ?? 0) > 0) {
    warnings.push('سيتم تصفير كاش الطلبات المؤقت (operation_executions) تلقائياً في وضع إعادة الترقيم.');
  }

  const totalRows = Object.values(manifest.tables).reduce((s, t) => s + t.rows, 0);
  const nonEmptyTables = Object.values(manifest.tables).filter((t) => t.rows > 0).length;

  return {
    format: manifest.format,
    createdAt: manifest.createdAt,
    source: manifest.source,
    sourceTenant: manifest.tenant,
    targetTenantId: target.tenantId,
    mode: target.mode,
    recommendedStrategy,
    collidingTables: collisions.collidingTables,
    sensitiveConflicts,
    migration: {
      packageLatest: manifest.migration.latest,
      packageCount: manifest.migration.count,
      targetLatest: here.latest,
      targetCount: here.count,
      status: drift.migrationMatch,
    },
    tables: nonEmptyTables,
    rows: totalRows,
    warnings,
    canImport: sensitiveConflicts.length === 0 && !(requested === 'preserve' && collisions.hasCollisions),
  };
}

export async function importTenantPackage(
  db: Kysely<any>,
  buffer: Buffer,
  target: ImportTarget,
): Promise<ImportReport> {
  if (isProtectedTenantDataTarget(target.tenantId)) {
    throw new TenantPackageError('TENANT_MISMATCH', 'Cannot import tenant package into platform root tenant');
  }

  const chunks: PackageChunk[] = [];
  const purchaseFileChunks: PackageChunk[] = [];
  const { manifest } = await streamPackage(buffer, {
    passphrase: target.passphrase,
    onChunk: (c) => {
      if (c.table === PURCHASE_FILES_CHUNK_TABLE) purchaseFileChunks.push(c);
      else chunks.push(c);
    },
  });

  // SA3 closure: package purchase files are validated whole, before
  // the import transaction — inventory match, referenced by the
  // package's own purchase_attachments rows, bytes + sha256 exact.
  // An unreferenced, duplicate, missing or corrupt file rejects the
  // import; nothing is silently dropped.
  const referencedPurchaseFiles = new Set<string>();
  for (const chunk of chunks) {
    if (chunk.table !== 'purchase_attachments') continue;
    const rows = JSON.parse(chunk.json) as Array<Record<string, unknown>>;
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      const name = String(row?.file_url || '').trim();
      if (name && !name.includes('/') && !name.includes('\\')) referencedPurchaseFiles.add(name);
    }
  }
  const purchaseFilesToRestore: { name: string; data: Buffer }[] = [];
  {
    const inventory = new Map((manifest.purchaseFiles ?? []).map((file) => [file.name, file]));
    const seen = new Set<string>();
    for (const chunk of purchaseFileChunks) {
      const parsed = JSON.parse(chunk.json) as { name?: unknown; dataBase64?: unknown };
      const name = String(parsed?.name || '');
      const meta = inventory.get(name);
      if (!meta || seen.has(name) || !referencedPurchaseFiles.has(name)) {
        throw new TenantPackageError(
          'PACKAGE_INVALID',
          `Package purchase file is undeclared, duplicate or unreferenced: ${name || '(empty)'}`,
        );
      }
      seen.add(name);
      const data = Buffer.from(String(parsed.dataBase64 || ''), 'base64');
      if (
        data.length !== meta.bytes ||
        crypto.createHash('sha256').update(data).digest('hex') !== meta.sha256
      ) {
        throw new TenantPackageError('PACKAGE_CORRUPT', `Package purchase file is corrupt: ${name}`);
      }
      purchaseFilesToRestore.push({ name, data });
    }
    if (seen.size !== inventory.size) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Package is missing declared purchase files');
    }
  }

  const report = await db.transaction().execute(async (trx) => {
    const specs = await listTenantTables(trx);
    const drift = await validateSchemaCompatibility(trx, manifest, specs, {
      strictDroppedColumns: target.strictDroppedColumns,
    });
    const warnings = [...drift.warnings];

    if (target.beforeImport) {
      await target.beforeImport(trx, manifest);
    }

    if (target.mode === 'cloud') {
      const exists = await sql<{ ok: boolean }>`
        select exists (select 1 from tenants where id = ${target.tenantId}) as ok
      `.execute(trx);
      if (!exists.rows[0]?.ok) {
        throw new TenantPackageError('TARGET_TENANT_MISSING', `Tenant ${target.tenantId} does not exist`);
      }
      const belongs = manifest.tenant.id === target.tenantId || manifest.origin?.tenantId === target.tenantId;
      if (!belongs && !target.allowTenantMismatch) {
        throw new TenantPackageError(
          'TENANT_MISMATCH',
          `Package belongs to ${manifest.origin?.tenantId ?? manifest.tenant.id}, not ${target.tenantId}`,
        );
      }
    }

    await assertNoOmittedLiveTables(trx, manifest, specs, target.tenantId);

    // Check sensitive global unique conflicts BEFORE mutating anything (Safeguard #4)
    const sensitiveConflicts = await detectSensitiveUniqueConflicts(trx, chunks, specs, target.tenantId);
    if (sensitiveConflicts.length > 0) {
      const summary = sensitiveConflicts
        .map((c) => `${c.table}.${c.column} (${c.conflictingValues.slice(0, 3).join(', ')})`)
        .join('; ');
      throw new TenantPackageError(
        'SENSITIVE_UNIQUE_CONFLICT',
        `Sensitive device/tax identifier conflict with another tenant: ${summary}`,
        { sensitiveConflicts },
      );
    }

    // Decide preserve vs remap strategy. Sequence-poisoning guard: a
    // fabricated huge serial id kept verbatim would drag the global
    // sequence to the int4 ceiling and brick every future insert, so
    // such packages are remapped (auto) or refused (explicit preserve).
    const serialPoison = scanSerialPoison(chunks, specs, target.mode, manifest.offlineIdBlock);
    const requestedStrategy: TransferStrategy = target.strategy ?? 'auto';
    if (serialPoison && requestedStrategy === 'preserve') {
      throw new TenantPackageError(
        'SEQUENCE_POISON',
        `Package carries fabricated serial ids (${serialPoison}); preserve would poison global sequences`,
      );
    }
    const collisions = await detectIdCollisionsWithOtherTenants(trx, chunks, specs, target.tenantId);
    let strategyUsed: 'preserve' | 'remap';
    if (requestedStrategy === 'preserve') {
      if (collisions.hasCollisions) {
        throw new TenantPackageError(
          'ID_CONFLICT',
          `Requested preserve strategy failed: ids already taken in tables ${collisions.collidingTables.join(', ')}`,
          { collidingTables: collisions.collidingTables },
        );
      }
      strategyUsed = 'preserve';
    } else if (requestedStrategy === 'remap') {
      strategyUsed = 'remap';
    } else {
      strategyUsed = collisions.hasCollisions || serialPoison ? 'remap' : 'preserve';
    }
    if (serialPoison && strategyUsed === 'remap') {
      warnings.push(`Serial ids remapped instead of preserved (${serialPoison}).`);
    }

    const isCrossEnv =
      manifest.tenant.id !== target.tenantId ||
      (target.mode === 'desktop' && (manifest.source || '').startsWith('cloud:')) ||
      (target.mode === 'cloud' && (manifest.source || '').startsWith('desktop:'));

    const skipTables = new Set<string>();
    if (strategyUsed === 'remap') {
      for (const t of REMAP_SKIP_TABLES) skipTables.add(t);
    }
    if (isCrossEnv || strategyUsed === 'remap') {
      for (const t of CROSS_ENV_CLEAR_TABLES) {
        if ((manifest.tables[t]?.rows ?? 0) > 0) {
          warnings.push(`Cleared ${t} during cross-environment transfer; users must re-enrol 2FA.`);
        }
        skipTables.add(t);
      }
    }

    const allowCredentials = target.allowCredentialImport === true;
    const preservedCredentialTables = new Set(allowCredentials ? [] : ['users', 'user_branches', 'user_mfa']);
    const existingUsernames = new Set<string>();
    const existingUserIds = new Set<string>();
    if (!allowCredentials && specs.has('users')) {
      const existing = await sql<{ id: number; username: string }>`
        select id, username from users where tenant_id = ${target.tenantId}
      `.execute(trx);
      for (const row of existing.rows) {
        existingUsernames.add(String(row.username).trim().toLowerCase());
        existingUserIds.add(String(row.id));
      }
    }

    await sql`set local session_replication_role = 'replica'`.execute(trx);
    await sql`set local statement_timeout = 0`.execute(trx);

    // Preserve local desktop settings (`activation.license`, backup folder/schedule) before clearing `settings`
    const preservedDesktopSettings: Array<{ key: string; value: string | null }> = [];
    if (target.mode === 'desktop' && specs.has('settings')) {
      const saved = await sql<{ key: string; value: string | null }>`
        select key, value from settings
        where tenant_id = ${target.tenantId}
          and key in (${sql.join([...DESKTOP_LOCAL_SETTING_KEYS].map((k) => sql`${k}`))})
      `.execute(trx);
      preservedDesktopSettings.push(...saved.rows);
    }

    // Topological clear: leaves/children strictly before parents
    const fks = await (await import('./transfer-schema')).loadForeignKeys(trx);
    const { insertOrder, deleteOrder } = orderTablesTopologically(specs, fks);
    for (const tableName of deleteOrder) {
      if (preservedCredentialTables.has(tableName)) continue;
      const spec = specs.get(tableName)!;
      await sql`delete from ${sql.table(spec.name)} where ${ownedRows(spec, target.tenantId)}`.execute(trx);
    }
    // Always revoke live sessions & ephemeral password reset tokens inside the same transaction
    await sql`delete from sessions where tenant_id = ${target.tenantId}`.execute(trx);
    if (await tableExists(trx, 'password_reset_tokens')) {
      await sql`delete from password_reset_tokens where tenant_id = ${target.tenantId}`.execute(trx);
    }

    // Group chunks in topological insert order
    const chunksByTable = new Map<string, PackageChunk[]>();
    for (const chunk of chunks) {
      const list = chunksByTable.get(chunk.table) ?? [];
      list.push(chunk);
      chunksByTable.set(chunk.table, list);
    }

    let rows = 0;
    const insertedRowsByTable = new Map<string, number>();
    let remappedUserIdMap: Map<string, string> | undefined;
    let remappedBranchIdMap: Map<string, string> | undefined;

    if (strategyUsed === 'preserve') {
      // FAST PATH (TRANSFER-1 / TRANSFER-2): verbatim Postgres JSON -> jsonb_populate_recordset
      for (const tableName of insertOrder) {
        if (skipTables.has(tableName)) continue;
        const tableChunks = chunksByTable.get(tableName);
        if (!tableChunks?.length) continue;
        const spec = specs.get(tableName)!;
        const packageColumns = new Set(manifest.tables[tableName]?.columns ?? []);
        // tenant_id/account_id are forced onto every imported row even
        // when the manifest omits them (Prompt 2): a row must never
        // land tenant-less or under a foreign tenant by omission.
        const cols = spec.columns.filter(
          (c) =>
            packageColumns.has(c.name) ||
            (spec.kind === 'tenant' && (c.name === 'tenant_id' || c.name === 'account_id')),
        );
        const exprs = cols.map((c) => {
          if (c.name === 'tenant_id' && spec.kind === 'tenant') return sql`${target.tenantId}`;
          if (c.name === 'account_id' && spec.kind === 'tenant') {
            if (spec.accountIdKind === 'tenant_text') return sql`${target.accountId}`;
            if (spec.accountIdKind === 'tenant_numeric') {
              const n = Number(target.accountId);
              return sql`${Number.isFinite(n) && Number.isSafeInteger(n) ? n : 0}`;
            }
          }
          // Privilege sanitization: cloud imports never mint a
          // super_admin or a 'zs' user; below platform super-admin,
          // imported users additionally lose their password hash and
          // must reset (existing users are preserved untouched via
          // ON CONFLICT DO NOTHING below).
          if (tableName === 'users' && c.name === 'role' && (target.mode === 'cloud' || !allowCredentials)) {
            return sql`case when p.role = 'super_admin' then 'admin' else p.role end`;
          }
          if (tableName === 'users' && c.name === 'username' && (target.mode === 'cloud' || !allowCredentials)) {
            return sql`case when lower(trim(p.username)) = 'zs' then ${target.tenantId + '_admin'} else p.username end`;
          }
          if (tableName === 'users' && !allowCredentials && c.name === 'password_hash') {
            return sql`${'!imported-' + crypto.randomBytes(24).toString('hex')}`;
          }
          if (tableName === 'users' && !allowCredentials && c.name === 'must_change_password') {
            return sql`true`;
          }
          return sql`p.${sql.ref(c.name)}`;
        });
        const overriding = cols.some((c) => c.identityAlways) ? sql`overriding system value` : sql``;
        const settingsFilter =
          tableName === 'settings'
            ? sql`where p.key not in (${sql.join([...IMPORT_BLOCKED_SETTING_KEYS].map((k) => sql`${k}`))})`
            : sql``;
        const conflictClause =
          !allowCredentials && (tableName === 'users' || tableName === 'user_branches' || tableName === 'user_mfa')
            ? sql`on conflict do nothing`
            : sql``;

        for (const chunk of tableChunks) {
          try {
            const inserted = await sql`
              insert into ${sql.table(spec.name)} (${sql.join(cols.map((c) => sql.ref(c.name)))}) ${overriding}
              select ${sql.join(exprs)} from jsonb_populate_recordset(null::${sql.table(spec.name)}, ${chunk.json}::jsonb) as p
              ${settingsFilter}
              ${conflictClause}
            `.execute(trx);
            const insertedRows = Number(inserted.numAffectedRows ?? 0);
            rows += insertedRows;
            insertedRowsByTable.set(tableName, (insertedRowsByTable.get(tableName) ?? 0) + insertedRows);
          } catch (error: any) {
            if (error?.code === '23505') {
              throw new TenantPackageError(
                'ID_CONFLICT',
                `${spec.name}: rows in the package use ids already taken here by other data (${error.detail ?? error.message})`,
              );
            }
            throw error;
          }
        }
      }
    } else {
      // REMAP PATH: pre-allocate all IDs & serial_ids inside the same transaction, transform deterministically
      const remapCtx = await buildRemapContext(trx, chunks, specs, fks, {
        sourceTenantId: manifest.tenant.id,
        targetTenantId: target.tenantId,
        targetAccountId: target.accountId,
        mode: target.mode,
        skipTables,
        allowCredentialImport: allowCredentials,
        existingUsernames,
      });
      remappedUserIdMap = remapCtx.idMaps.get('users');
      remappedBranchIdMap = remapCtx.idMaps.get('branches');

      for (const tableName of insertOrder) {
        if (skipTables.has(tableName)) continue;
        const tableChunks = chunksByTable.get(tableName);
        if (!tableChunks?.length) continue;
        const spec = specs.get(tableName)!;
        const packageColumns = new Set(manifest.tables[tableName]?.columns ?? []);
        const cols = spec.columns.filter(
          (c) =>
            packageColumns.has(c.name) ||
            (spec.kind === 'tenant' && (c.name === 'tenant_id' || c.name === 'account_id')),
        );
        const overriding = cols.some((c) => c.identityAlways) ? sql`overriding system value` : sql``;
        const usedCloudUsernames =
          tableName === 'users' && (target.mode === 'cloud' || !allowCredentials)
            ? new Set<string>(existingUsernames)
            : undefined;

        for (const chunk of tableChunks) {
          const parsedRows = JSON.parse(chunk.json) as Record<string, unknown>[];
          const transformed: Record<string, unknown>[] = [];
          for (const rawRow of parsedRows) {
            const next = remapRow(spec, rawRow, remapCtx, usedCloudUsernames);
            if (next) transformed.push(next);
          }
          if (!transformed.length) continue;
          const payloadJson = JSON.stringify(transformed);
          try {
            const inserted = await sql`
              insert into ${sql.table(spec.name)} (${sql.join(cols.map((c) => sql.ref(c.name)))}) ${overriding}
              select ${sql.join(cols.map((c) => sql`p.${sql.ref(c.name)}`))}
              from jsonb_populate_recordset(null::${sql.table(spec.name)}, ${payloadJson}::jsonb) as p
            `.execute(trx);
            const insertedRows = Number(inserted.numAffectedRows ?? 0);
            rows += insertedRows;
            insertedRowsByTable.set(tableName, (insertedRowsByTable.get(tableName) ?? 0) + insertedRows);
          } catch (error: any) {
            if (error?.code === '23505') {
              throw new TenantPackageError(
                'ID_CONFLICT',
                `${spec.name}: unique constraint violation during remap (${error.detail ?? error.message})`,
              );
            }
            throw error;
          }
        }
      }
    }

    // Verify row counts against manifest for every non-skipped table (allowing filtered desktop-local keys in settings)
    for (const [table, info] of Object.entries(manifest.tables)) {
      if (!specs.has(table) || skipTables.has(table)) continue;
      const actual = insertedRowsByTable.get(table) ?? 0;
      if (table === 'settings') {
        if (actual > info.rows) {
          throw new TenantPackageError('PACKAGE_INCOMPLETE', 'Imported row count exceeds manifest for settings');
        }
        continue;
      }
      if (!allowCredentials && preservedCredentialTables.has(table)) {
        if (actual > info.rows) {
          throw new TenantPackageError('PACKAGE_INCOMPLETE', 'Imported row count exceeds manifest for ' + table);
        }
        continue;
      }
      if (actual !== info.rows) {
        throw new TenantPackageError('PACKAGE_INCOMPLETE', 'Imported row count differs from manifest for ' + table);
      }
    }

    // Restore preserved desktop-local settings (activation.license, backupFolderPath, backupAutomation, autoBackup)
    if (target.mode === 'desktop' && preservedDesktopSettings.length > 0) {
      for (const s of preservedDesktopSettings) {
        if (s.key === ORIGIN_SETTING_KEY) continue;
        await sql`
          insert into settings (key, value, tenant_id, account_id)
          values (${s.key}, ${s.value}, ${target.tenantId}, ${target.accountId})
          on conflict (tenant_id, key) do update set value = excluded.value, account_id = excluded.account_id
        `.execute(trx);
      }
    }

    // Update ALL sequences (`id` + all 8 `serial_id` columns!) with OFFLINE_BLOCK_OVERFLOW protection
    const block = manifest.offlineIdBlock;
    for (const spec of specs.values()) {
      for (const sc of spec.serialColumns) {
        if (spec.name === 'accounting_settings' && sc.name === 'id') continue;
        if (target.mode === 'desktop' && block) {
          const maxInBlock = await sql<{ max_val: string | null }>`
            select max(${sql.ref(sc.name)})::text as max_val
            from ${sql.table(spec.name)}
            where ${sql.ref(sc.name)} between ${block.start} and ${block.end}
          `.execute(trx);
          const currentMax = maxInBlock.rows[0]?.max_val != null ? Number(maxInBlock.rows[0].max_val) : block.start - 1;
          if (currentMax >= block.end) {
            throw new TenantPackageError(
              'OFFLINE_BLOCK_OVERFLOW',
              `Offline ID block exhausted for ${spec.name}.${sc.name} (reached ${currentMax} >= ${block.end})`,
            );
          }
          await sql`
            select setval(${sc.sequenceName}::regclass, greatest(
              coalesce((select max(${sql.ref(sc.name)}) from ${sql.table(spec.name)} where ${sql.ref(sc.name)} between ${block.start} and ${block.end}), ${block.start - 1}),
              ${block.start - 1}
            ) + 1, false)
          `.execute(trx);
        } else if (target.mode === 'desktop') {
          await sql`
            select setval(${sc.sequenceName}::regclass, least(
              coalesce((select max(${sql.ref(sc.name)}) from ${sql.table(spec.name)}), 0) + 1,
              ${serialIdPoisonBound('desktop')}
            ), false)
          `.execute(trx);
        } else {
          await sql`
            select setval(${sc.sequenceName}::regclass, greatest(
              coalesce((select max(${sql.ref(sc.name)}) from ${sql.table(spec.name)} where ${sql.ref(sc.name)} < ${RESERVED_OFFLINE_ID_BASE}), 0),
              1
            ), true)
          `.execute(trx);
        }
      }
    }
    if (target.mode === 'desktop' && !block) {
      warnings.push(
        'Package has no offline id block: rows created here will require ID remapping when uploaded to the cloud.',
      );
    }

    // Tenant metadata sync (Safeguard #1: NEVER touch plan_id/extra_features/status on Cloud self-import!)
    if (target.mode === 'desktop') {
      const tenantColsRes = await sql<{ column_name: string }>`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'tenants'
      `.execute(trx);
      const tCols = new Set(tenantColsRes.rows.map((r) => r.column_name));
      // INV-CORE4-TRANSFER-PLAN-GATE: manifest plan/extras apply only
      // on explicit activation/super-admin onboarding. A desktop
      // self-import preserves the existing tenant's plan/extras; a
      // brand-new desktop tenant row pins plan_ultimate with no extras
      // (desktop-local has no SaaS plan, and fail-closed feature
      // checks must not close its screens).
      const applyManifestPlan = target.allowTenantPlanUpdate === true;
      const extraFeaturesJson = JSON.stringify(applyManifestPlan ? (manifest.tenant.extraFeatures ?? []) : []);
      const manifestPlanId = applyManifestPlan ? (manifest.tenant.planId ?? 'plan_ultimate') : 'plan_ultimate';

      if (tCols.has('plan_id') && tCols.has('extra_features') && tCols.has('country_code')) {
        await sql`
          insert into tenants (id, slug, business_name, owner_name, owner_phone, owner_email, activity_type,
                               plan_id, extra_features, country_code, status,
                               trial_starts_at, trial_ends_at, activated_at, created_at, updated_at)
          values (${target.tenantId}, ${target.tenantId}, ${manifest.tenant.businessName}, ${manifest.tenant.ownerName},
                  ${manifest.tenant.ownerPhone}, ${manifest.tenant.ownerEmail}, ${manifest.tenant.activityType},
                  ${manifestPlanId}, ${extraFeaturesJson}::jsonb, ${manifest.tenant.countryCode ?? 'EG'}, 'active',
                  now(), now() + interval '10 years', now(), now(), now())
          on conflict (id) do update set
            business_name = excluded.business_name, owner_name = excluded.owner_name, owner_phone = excluded.owner_phone,
            owner_email = excluded.owner_email, activity_type = excluded.activity_type,
            plan_id = CASE WHEN ${applyManifestPlan} THEN coalesce(excluded.plan_id, tenants.plan_id) ELSE coalesce(tenants.plan_id, excluded.plan_id) END,
            extra_features = CASE WHEN ${applyManifestPlan} THEN excluded.extra_features ELSE tenants.extra_features END,
            country_code = coalesce(excluded.country_code, tenants.country_code),
            updated_at = now()
        `.execute(trx);
      } else {
        await sql`
          insert into tenants (id, slug, business_name, owner_name, owner_phone, owner_email, activity_type, status,
                               trial_starts_at, trial_ends_at, activated_at, created_at, updated_at)
          values (${target.tenantId}, ${target.tenantId}, ${manifest.tenant.businessName}, ${manifest.tenant.ownerName},
                  ${manifest.tenant.ownerPhone}, ${manifest.tenant.ownerEmail}, ${manifest.tenant.activityType}, 'active',
                  now(), now() + interval '10 years', now(), now(), now())
          on conflict (id) do update set
            business_name = excluded.business_name, owner_name = excluded.owner_name, owner_phone = excluded.owner_phone,
            owner_email = excluded.owner_email, activity_type = excluded.activity_type, updated_at = now()
        `.execute(trx);
      }
      const origin = manifest.origin ?? { tenantId: manifest.tenant.id, slug: manifest.tenant.slug };
      await sql`
        insert into settings (key, value, tenant_id, account_id)
        values (${ORIGIN_SETTING_KEY}, ${JSON.stringify({ ...origin, offlineIdBlock: block, importedAt: new Date().toISOString() })},
                ${target.tenantId}, ${target.accountId})
        on conflict (tenant_id, key) do update set value = excluded.value
      `.execute(trx);
    } else if (target.allowTenantPlanUpdate === true) {
      // SuperAdmin-only Cloud onboarding may apply activity/country/plan metadata explicitly
      const tenantColsRes = await sql<{ column_name: string }>`
        select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'tenants'
      `.execute(trx);
      const tCols = new Set(tenantColsRes.rows.map((r) => r.column_name));
      if (tCols.has('activity_type') && manifest.tenant.activityType) {
        await sql`
          update tenants set activity_type = ${manifest.tenant.activityType}, updated_at = now()
          where id = ${target.tenantId}
        `.execute(trx);
      }
      if (target.applyManifestPlan === true) {
        if (tCols.has('plan_id') && manifest.tenant.planId) {
          await sql`
            update tenants set plan_id = ${manifest.tenant.planId}, updated_at = now()
            where id = ${target.tenantId}
          `.execute(trx);
        }
        if (tCols.has('extra_features') && Array.isArray(manifest.tenant.extraFeatures)) {
          const extraFeaturesJson = JSON.stringify(manifest.tenant.extraFeatures);
          await sql`
            update tenants set extra_features = ${extraFeaturesJson}::jsonb, updated_at = now()
            where id = ${target.tenantId}
          `.execute(trx);
        }
        if (tCols.has('country_code') && manifest.tenant.countryCode) {
          await sql`
            update tenants set country_code = ${manifest.tenant.countryCode}, updated_at = now()
            where id = ${target.tenantId}
          `.execute(trx);
        }
      }
    }

    // Reconcile tamper_audit_logs SHA-256 hash chain whenever tenant_id or record_ids changed
    if (strategyUsed === 'remap' || manifest.tenant.id !== target.tenantId) {
      await rebuildTamperAuditHashChain(trx, target.tenantId);
    }

    // Reconcile tenant_subscription_payments.created_by if users were remapped
    if (strategyUsed === 'remap') {
      await reconcilePlatformBillingActorRefs(trx, target.tenantId, remappedUserIdMap);
      if (!allowCredentials) {
        await reconcilePreservedCredentialBranches(trx, target.tenantId, existingUserIds, remappedBranchIdMap);
      }
    }
    if (!allowCredentials) {
      await reconcilePreservedCredentialBranchesToExisting(trx, target.tenantId, existingUserIds);
    }

    // Gate 1 (RESTORE-3 / TRANSFER-4): verify EVERY FK (missing parent OR foreign-tenant leak) before commit
    const problems = await findOrphanedReferences(
      trx,
      specs,
      target.tenantId,
      [...PLATFORM_TENANT_TABLES].filter((t) => t !== 'sessions' && t !== 'password_reset_tokens'),
    );
    if (problems.length) {
      throw new TenantPackageError('ORPHANED_REFERENCES', `Import cancelled, nothing changed: ${problems.join(' | ')}`);
    }
    const softProblems = await findForeignSoftReferences(trx, specs, target.tenantId);
    if (softProblems.length) {
      throw new TenantPackageError(
        'ORPHANED_REFERENCES',
        `Import cancelled, nothing changed: soft references point at another tenant (${softProblems.join(' | ')})`,
      );
    }

    // Gate 2: verify tamper_audit_logs hash chain + full AccountingIntegrityService (0 drifts!) before commit
    const integrity = await runPostImportIntegrityGate(trx, target.tenantId, target.accountingIntegrity);

    return {
      tenantId: target.tenantId,
      sourceTenant: manifest.tenant,
      strategyUsed,
      tables: Object.values(manifest.tables).filter((t) => t.rows > 0).length,
      rows,
      warnings,
      integrity,
    };
  });

  // SA3 closure: files land in the target tenant purchases folder
  // only; a write failure fails the import response, never swallowed.
  for (const file of purchaseFilesToRestore) {
    await writeTenantPurchaseFile(target.tenantId, file.name, file.data);
  }
  return { ...report, purchaseFilesRestored: purchaseFilesToRestore.length };
}
