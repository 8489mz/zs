import { sql, type Kysely } from 'kysely';
import { runWithoutTenantScope } from '../tenant/tenant-scope.storage';
import { getPlatformTenantIds } from '../auth/utils/tenant-boundary';
import type { AccountingIntegrityReportSummary } from '../../common/utils/accounting-integrity.port';
import { TenantPackageError } from './transfer-package-codec';
import { loadForeignKeys, ownedRows, type TableSpec } from './transfer-schema';
import { verifyTamperAuditHashChain, type TamperChainCheckSummary } from './transfer-tamper-chain';

export type AccountingIntegrityRunner = (
  trx: Kysely<any>,
  tenantId: string,
) => Promise<AccountingIntegrityReportSummary>;

export interface PostImportIntegrityResult {
  passed: boolean;
  checked: boolean;
  checksCount: number;
  drifts: number;
  failedChecks: Array<{ code: string; count: number }>;
  tamperChain: TamperChainCheckSummary;
}

/**
 * Verifies EVERY foreign key across all covered tenant tables (and optional extra platform tables)
 * inside the active transaction before commit.
 *
 * Detects:
 *  1. Missing parent rows (`orphans > 0`).
 *  2. Cross-tenant leaks (`foreign_tenant > 0`) — for BOTH `kind === 'tenant'` parents AND
 *     multi-hop `kind === 'child'` parents!
 *  3. Platform-admin exception: `tenant_subscription_payments.created_by -> users(id)` is
 *     legitimately authored by a platform super_admin (`zs`) when recording SaaS billing,
 *     so a parent user in `getPlatformTenantIds()` is permitted there (and never treated as a
 *     foreign-tenant leak).
 */
export async function findOrphanedReferences(
  db: Kysely<any>,
  specs: Map<string, TableSpec>,
  tenantId: string,
  extraChildTables: string[] = [],
): Promise<string[]> {
  const fks = await loadForeignKeys(db);
  const platformTenantIds = getPlatformTenantIds();
  const problems: string[] = [];

  for (const fk of fks) {
    const spec = specs.get(fk.table_name);
    const extra = !spec && extraChildTables.includes(fk.table_name);
    if (!spec && !extra) continue;

    const scope = spec ? ownedRows(spec, tenantId) : sql`${sql.table(fk.table_name)}.tenant_id = ${tenantId}`;
    const notNull = sql.join(
      fk.cols.map((col) => sql`${sql.table(fk.table_name)}.${sql.ref(col)} is not null`),
      sql` and `,
    );
    const matches = sql.join(
      fk.cols.map((col, i) => sql`parent.${sql.ref(fk.fcols[i])} = ${sql.table(fk.table_name)}.${sql.ref(col)}`),
      sql` and `,
    );

    const parentSpec = specs.get(fk.foreign_table);
    const isPlatformBillingActorFk =
      fk.table_name === 'tenant_subscription_payments' &&
      fk.foreign_table === 'users' &&
      fk.cols.length === 1 &&
      fk.cols[0] === 'created_by';

    let foreignExpr = sql`0`;
    if (parentSpec?.kind === 'tenant') {
      if (isPlatformBillingActorFk) {
        const allowedTenants = [tenantId, ...platformTenantIds];
        foreignExpr = sql`count(*) filter (where exists (select 1 from ${sql.table(fk.foreign_table)} as parent where ${matches} and parent.tenant_id not in (${sql.join(allowedTenants.map((t) => sql`${t}`))} )))::int`;
      } else {
        foreignExpr = sql`count(*) filter (where exists (select 1 from ${sql.table(fk.foreign_table)} as parent where ${matches} and parent.tenant_id <> ${tenantId}))::int`;
      }
    } else if (parentSpec?.kind === 'child') {
      foreignExpr = sql`count(*) filter (where exists (select 1 from ${sql.table(fk.foreign_table)} as parent where ${matches} and not (${ownedRows(parentSpec, tenantId, 'parent')})))::int`;
    }

    const result = await sql<{ orphans: number; foreign_tenant: number }>`
      select count(*) filter (where not exists (select 1 from ${sql.table(fk.foreign_table)} as parent where ${matches}))::int as orphans,
             ${foreignExpr} as foreign_tenant
      from ${sql.table(fk.table_name)}
      where ${scope} and ${notNull}
    `.execute(db);

    const orphans = result.rows[0]?.orphans ?? 0;
    const foreignTenant = result.rows[0]?.foreign_tenant ?? 0;
    if (orphans > 0) problems.push(`${fk.table_name}.${fk.cols.join('+')} -> ${fk.foreign_table}: ${orphans} missing`);
    if (foreignTenant > 0) {
      problems.push(`${fk.table_name}.${fk.cols.join('+')} -> ${fk.foreign_table}: ${foreignTenant} of another tenant`);
    }
  }

  return problems;
}

/**
 * Updates `tenant_subscription_payments.created_by` if it previously referenced a remapped
 * tenant user (preserving platform super_admin references untouched).
 */
export async function reconcilePlatformBillingActorRefs(
  trx: Kysely<any>,
  tenantId: string,
  userIdMap: Map<string, string> | undefined,
): Promise<void> {
  if (!userIdMap || userIdMap.size === 0) return;
  const exists = await sql<{ ok: boolean }>`
    select to_regclass('public.tenant_subscription_payments') is not null as ok
  `.execute(trx);
  if (!exists.rows[0]?.ok) return;

  const platformTenantIds = new Set(getPlatformTenantIds());
  // Platform billing actors live in the platform tenant, so resolving
  // created_by ownership is legitimately cross-tenant (transfer import).
  const rows = await runWithoutTenantScope('tenant-transfer:platform-billing-actor-resolve', () =>
    sql<{
      id: number;
      created_by: number | null;
      owner_tenant: string | null;
    }>`
    select p.id, p.created_by, u.tenant_id as owner_tenant
    from tenant_subscription_payments p
    left join users u on u.id = p.created_by
    where p.tenant_id = ${tenantId} and p.created_by is not null
  `.execute(trx),
  );

  for (const row of rows.rows) {
    if (row.owner_tenant && platformTenantIds.has(row.owner_tenant.toLowerCase())) continue;
    const mapped = userIdMap.get(String(row.created_by));
    if (mapped) {
      await sql`
        update tenant_subscription_payments set created_by = ${Number(mapped)}
        where id = ${row.id} and tenant_id = ${tenantId}
      `.execute(trx);
    } else if (!row.owner_tenant) {
      // Original tenant user was removed in package; clear nullable actor reference instead of dangling FK
      await sql`
        update tenant_subscription_payments set created_by = null
        where id = ${row.id} and tenant_id = ${tenantId}
      `.execute(trx);
    }
  }
}

/**
 * Executes the mandatory post-import verification gate inside the same transaction BEFORE commit:
 *  1. Forensic `tamper_audit_logs` hash chain verification.
 *  2. Full `AccountingIntegrityService` / `inspectAccountingIntegrity` (0 drifts required).
 */
export async function runPostImportIntegrityGate(
  trx: Kysely<any>,
  tenantId: string,
  integrityRunner?: AccountingIntegrityRunner,
): Promise<PostImportIntegrityResult> {
  const tamperChain = await verifyTamperAuditHashChain(trx, tenantId);
  if (!tamperChain.isValid) {
    throw new TenantPackageError(
      'TAMPER_CHAIN_INVALID',
      `Tamper audit chain verification failed after import: ${tamperChain.violationReason}`,
      { tamperChain },
    );
  }

  if (!integrityRunner) {
    return {
      passed: true,
      checked: false,
      checksCount: 0,
      drifts: 0,
      failedChecks: [],
      tamperChain,
    };
  }

  const report = await integrityRunner(trx, tenantId);
  const failedChecks = report.checks.filter((c) => c.count > 0).map((c) => ({ code: c.code, count: c.count }));
  const totalDrifts = failedChecks.reduce((sum, c) => sum + c.count, 0);

  if (!report.passed || totalDrifts > 0) {
    const summary = failedChecks.map((c) => `${c.code}=${c.count}`).join(', ');
    throw new TenantPackageError(
      'INTEGRITY_CHECK_FAILED',
      `Accounting integrity check failed after import (${totalDrifts} drifts: ${summary}). Transaction rolled back.`,
      { failedChecks, drifts: totalDrifts, checksCount: report.checks.length },
    );
  }

  return {
    passed: true,
    checked: true,
    checksCount: report.checks.length,
    drifts: 0,
    failedChecks: [],
    tamperChain,
  };
}
