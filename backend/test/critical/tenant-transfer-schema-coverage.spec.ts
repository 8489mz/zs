import { strict as assert } from 'node:assert';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, Migrator, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { FileMigrationProvider } from '../../src/database/migration-provider';
import {
  listTenantTables,
  loadForeignKeys,
  PLATFORM_TENANT_TABLES,
} from '../../src/core/tenant-transfer/transfer-schema';
import {
  JSONB_COLUMN_CATALOG,
  SOFT_COLUMN_CATALOG,
  USER_ACTOR_COLUMN_NAMES,
} from '../../src/core/tenant-transfer/transfer-soft-fk-catalog';
import {
  GENERIC_REFERENCE_TYPE_MAP,
  JOURNAL_SOURCE_TYPE_MAP,
  resolveJournalPartnerTable,
  resolveJournalSourceTarget,
  resolvePolymorphicReferenceTarget,
} from '../../src/core/tenant-transfer/transfer-soft-refs.registry';
import { TenantPackageError } from '../../src/core/tenant-transfer/transfer-package-codec';

/**
 * Safeguard #3 Automated Guard: Full Live Schema Coverage & Fail-Closed Registry Verification.
 *
 * Boots ALL real PostgreSQL migrations in PGlite and verifies:
 * 1. Every public base table is explicitly classified (discovered tenant table, PLATFORM_TENANT_TABLES,
 *    or KNOWN_SYSTEM_GLOBAL_TABLES).
 * 2. Every non-FK reference-like column (*_id, *_ids, *_by, source_id, reference_id, partner_id,
 *    record_id, document_id, dedup_key, request_key, parent_id, entity_id) across every tenant table
 *    is explicitly classified in SOFT_COLUMN_CATALOG or USER_ACTOR_COLUMN_NAMES (with real target tables
 *    for remap rules and non-empty reasons for exemptions).
 * 3. Every JSON/JSONB/*_json column across every tenant table is explicitly classified in JSONB_COLUMN_CATALOG.
 * 4. Every source_type & reference_type mapped in transfer-soft-refs.registry.ts points to a real PostgreSQL
 *    table, and unregistered polymorphic types FAIL CLOSED with UNREGISTERED_POLYMORPHIC_TYPE.
 */

const KNOWN_SYSTEM_GLOBAL_TABLES = new Set([
  '_phase1_bootstrap',
  'ai_knowledge_base',
  'app_state',
  'auth_rate_limits',
  'country_fiscal_rules',
  'features',
  'import_exchange_rate_history',
  'import_hs_codes',
  'import_tariff_schedules',
  'import_trade_agreements',
  'industry_products',
  'kysely_migration',
  'kysely_migration_lock',
  'offline_releases',
  'plan_features',
  'plans',
  'saas_client_diagnostics',
  'saas_plans',
  'system_error_issues',
  'system_error_receipts',
  'tenants',
]);

const SUSPICIOUS_COLUMN_RE =
  /(^id$|_id$|_ids$|_by$|^source_id$|^reference_id$|^partner_id$|^record_id$|^document_id$|^dedup_key$|^request_key$|^parent_id$|^entity_id$|^target_id$|^related_id$)/i;

async function bootFullMigratedPGlite(): Promise<{ pg: PGlite; db: Kysely<any> }> {
  // Dynamic import resolves PGlite ESM/CJS contrib subpath exports cleanly across Node & ts-node
  const [{ pg_trgm }, { btree_gist }, { pgcrypto }, { uuid_ossp }] = await Promise.all([
    import('@electric-sql/pglite/contrib/pg_trgm' as string),
    import('@electric-sql/pglite/contrib/btree_gist' as string),
    import('@electric-sql/pglite/contrib/pgcrypto' as string),
    import('@electric-sql/pglite/contrib/uuid_ossp' as string),
  ]);

  const pg = await freshPGlite({
    extensions: { pg_trgm, btree_gist, pgcrypto, uuid_ossp },
  });
  // Allow multi-statement raw SQL migrations in PGlite (matches Postgres query execution).
  const origQuery = pg.query.bind(pg);
  (pg as any).query = async (query: string, params?: any[], options?: any) => {
    if (!params || params.length === 0) {
      const results = await pg.exec(query, options);
      return results[results.length - 1] ?? { rows: [], fields: [], affectedRows: 0 };
    }
    return origQuery(query, params, options);
  };

  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const migrationsFolder = path.resolve(__dirname, '../../src/database/migrations');
  const migrator = new Migrator({
    db,
    provider: new FileMigrationProvider(migrationsFolder),
  });
  const { error, results } = await migrator.migrateToLatest();
  if (error) {
    throw new Error(
      `Migration failed while booting schema coverage guard: ${String((error as any)?.message ?? error)}`,
    );
  }
  assert.ok((results?.length ?? 0) > 400, `Expected 400+ migrations to run, got ${results?.length ?? 0}`);
  return { pg, db };
}

async function run(): Promise<void> {
  const { db } = await bootFullMigratedPGlite();
  try {
    const allTablesRes = await sql<{ table_name: string }>`
      select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
      order by table_name
    `.execute(db);
    const allPublicTables = new Set(allTablesRes.rows.map((r) => r.table_name));
    const tenantSpecs = await listTenantTables(db);
    const fks = await loadForeignKeys(db);

    // 1. Every public table must be classified
    const unclassifiedTables: string[] = [];
    for (const table of allPublicTables) {
      if (tenantSpecs.has(table) || PLATFORM_TENANT_TABLES.has(table) || KNOWN_SYSTEM_GLOBAL_TABLES.has(table)) {
        continue;
      }
      unclassifiedTables.push(table);
    }
    assert.deepEqual(
      unclassifiedTables,
      [],
      `Unclassified public tables missing from tenant-transfer coverage: ${unclassifiedTables.join(', ')}`,
    );

    // Verify known multi-hop child tables without tenant_id ARE discovered
    assert.ok(tenantSpecs.has('manufacturing_bom_lines'), 'manufacturing_bom_lines must be discovered via FK');
    assert.ok(
      tenantSpecs.has('manufacturing_wo_consumptions'),
      'manufacturing_wo_consumptions must be discovered via FK',
    );
    assert.equal(tenantSpecs.get('van_store_visits')?.accountIdKind, 'tenant_numeric');
    assert.equal(tenantSpecs.get('van_trade_marketing_surveys')?.accountIdKind, 'tenant_numeric');
    assert.equal(tenantSpecs.get('van_rep_live_breadcrumbs')?.accountIdKind, 'tenant_numeric');
    assert.equal(tenantSpecs.get('bank_statements')?.accountIdKind, 'fk_or_coa');
    assert.equal(tenantSpecs.get('forex_revaluation_lines')?.accountIdKind, 'fk_or_coa');
    assert.equal(tenantSpecs.get('accounting_cheques')?.accountIdKind, 'fk_or_coa');

    // Build set of formal FK columns per table
    const fkColsByTable = new Map<string, Set<string>>();
    for (const fk of fks) {
      const set = fkColsByTable.get(fk.table_name) ?? new Set<string>();
      for (const col of fk.cols) set.add(col);
      fkColsByTable.set(fk.table_name, set);
    }

    // Load data types for all public columns
    const colTypesRes = await sql<{ table_name: string; column_name: string; data_type: string }>`
      select table_name, column_name, data_type
      from information_schema.columns
      where table_schema = 'public'
      order by table_name, ordinal_position
    `.execute(db);

    const colTypeMap = new Map<string, Map<string, string>>();
    for (const r of colTypesRes.rows) {
      const m = colTypeMap.get(r.table_name) ?? new Map<string, string>();
      m.set(r.column_name, r.data_type);
      colTypeMap.set(r.table_name, m);
    }

    // 2. Every suspicious non-FK column & every JSON/JSONB column must be classified
    const missingSoftCols: string[] = [];
    const invalidTargets: string[] = [];
    const missingJsonCols: string[] = [];

    for (const [tableName, spec] of tenantSpecs) {
      const fkCols = fkColsByTable.get(tableName) ?? new Set<string>();
      const serialCols = new Set(spec.serialColumns.map((s) => s.name));
      const types = colTypeMap.get(tableName) ?? new Map<string, string>();

      for (const col of spec.columns) {
        const colName = col.name;
        const key = `${tableName}.${colName}`;
        const dataType = types.get(colName) ?? '';

        // JSON/JSONB coverage check
        if (dataType === 'json' || dataType === 'jsonb' || /_json$/i.test(colName)) {
          const rule = JSONB_COLUMN_CATALOG[key];
          if (!rule) {
            missingJsonCols.push(`${key} (${dataType})`);
          } else if (rule.mode === 'exempt' && (!rule.reason || rule.reason.trim().length < 5)) {
            invalidTargets.push(`JSONB exempt reason too short: ${key}`);
          }
        }

        // Skip primary id, serial columns, tenant_id, account_id (handled by spec.accountIdKind), and formal FKs
        if (
          colName === 'id' ||
          colName === 'tenant_id' ||
          colName === 'account_id' ||
          serialCols.has(colName) ||
          fkCols.has(colName)
        ) {
          continue;
        }

        if (SUSPICIOUS_COLUMN_RE.test(colName)) {
          const rule = SOFT_COLUMN_CATALOG[key];
          if (USER_ACTOR_COLUMN_NAMES.has(colName) && !rule) {
            continue;
          }
          if (!rule) {
            missingSoftCols.push(`${key} (${dataType})`);
          } else if (rule.mode === 'remap') {
            if (!allPublicTables.has(rule.targetTable)) {
              invalidTargets.push(`Soft FK ${key} -> missing table ${rule.targetTable}`);
            }
          } else if (rule.mode === 'exempt') {
            if (!rule.reason || rule.reason.trim().length < 5) {
              invalidTargets.push(`Soft FK exempt reason too short: ${key}`);
            }
          }
        }
      }
    }

    assert.deepEqual(
      missingSoftCols,
      [],
      `Unclassified non-FK reference columns (add to SOFT_COLUMN_CATALOG with remap/polymorphic/exempt):\n  ${missingSoftCols.join('\n  ')}`,
    );
    assert.deepEqual(
      missingJsonCols,
      [],
      `Unclassified JSON/JSONB columns (add to JSONB_COLUMN_CATALOG with remap/exempt):\n  ${missingJsonCols.join('\n  ')}`,
    );
    assert.deepEqual(
      invalidTargets,
      [],
      `Invalid target tables / reasons in catalog:\n  ${invalidTargets.join('\n  ')}`,
    );

    // 3. Validate every registered polymorphic target table exists in PostgreSQL
    for (const [sourceType, target] of Object.entries(JOURNAL_SOURCE_TYPE_MAP)) {
      if (target.targetTable) {
        assert.ok(
          allPublicTables.has(target.targetTable),
          `JOURNAL_SOURCE_TYPE_MAP[${sourceType}] points to missing table ${target.targetTable}`,
        );
      }
    }
    for (const [refType, target] of Object.entries(GENERIC_REFERENCE_TYPE_MAP)) {
      if (target.targetTable) {
        assert.ok(
          allPublicTables.has(target.targetTable),
          `GENERIC_REFERENCE_TYPE_MAP[${refType}] points to missing table ${target.targetTable}`,
        );
      }
    }

    // 4. Context-aware employee partner_type mapping (Safeguard #2)
    assert.equal(resolveJournalPartnerTable('employee', 'cashier_shift_variance'), 'users');
    assert.equal(resolveJournalPartnerTable('employee', 'cashier_shift_variance_adj'), 'users');
    assert.equal(resolveJournalPartnerTable('employee', 'cashier_shift_variance_reversal'), 'users');
    assert.equal(resolveJournalPartnerTable('employee', 'hr_payroll_run'), 'hr_employees');
    assert.equal(resolveJournalPartnerTable('employee', 'hr_employee_loan'), 'hr_employees');
    assert.equal(resolveJournalPartnerTable('customer', 'sale'), 'customers');
    assert.equal(resolveJournalPartnerTable('supplier', 'purchase'), 'suppliers');
    assert.equal(resolveJournalPartnerTable('rep', 'delivery_rep_settlement'), 'delivery_representatives');

    // 5. Fail-Closed enforcement (Safeguard #3): unregistered types MUST throw UNREGISTERED_POLYMORPHIC_TYPE
    assert.throws(
      () => resolveJournalSourceTarget('unknown_future_source_type_xyz'),
      (err: unknown) => err instanceof TenantPackageError && err.code === 'UNREGISTERED_POLYMORPHIC_TYPE',
      'Unregistered journal source_type must fail closed',
    );
    assert.throws(
      () => resolveJournalPartnerTable('unknown_partner_xyz', undefined),
      (err: unknown) => err instanceof TenantPackageError && err.code === 'UNREGISTERED_POLYMORPHIC_TYPE',
      'Unregistered journal partner_type must fail closed',
    );
    assert.throws(
      () => resolvePolymorphicReferenceTarget('stock_movements', 'unknown_ref_xyz'),
      (err: unknown) => err instanceof TenantPackageError && err.code === 'UNREGISTERED_POLYMORPHIC_TYPE',
      'Unregistered reference_type must fail closed',
    );

    console.log(
      `tenant-transfer-schema-coverage.spec: 100% PASSED (${allPublicTables.size} public tables, ${tenantSpecs.size} tenant tables, 0 unclassified soft-ref/JSONB columns, fail-closed verified)`,
    );
  } finally {
    await db.destroy();
  }
}

run()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
