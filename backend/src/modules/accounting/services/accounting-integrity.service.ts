import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AccountingIntegrityPort } from '../../../common/utils/accounting-integrity.port';
import { inspectAccountingIntegrity, type AccountingIntegrityReport } from '../accounting-integrity';

const INTEGRITY_CHECK_STATEMENT_TIMEOUT_MS = '15000';

/**
 * Guarded production runner for self-reconciliation accounting health checks.
 *
 * Production safety invariants:
 * - Strictly restricted to tenant administrators (`admin` / `super_admin`) and
 *   scoped exclusively to `requireTenantScope(auth).tenantId`.
 * - Runs inside a single `REPEATABLE READ` + `READ ONLY` transaction with
 *   `SET LOCAL statement_timeout = '15000'` so no heavy audit scan can stall
 *   PostgreSQL connections or outlive its request.
 * - Per-tenant single-flight coalescing (`inFlightByTenant`): concurrent refreshes
 *   for the same tenant share the single in-flight database scan instead of
 *   spawning parallel full-ledger scans.
 */
@Injectable()
export class AccountingIntegrityService extends AccountingIntegrityPort {
  private readonly inFlightByTenant = new Map<string, Promise<AccountingIntegrityReport>>();

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {
    super();
  }

  async inspectInTransaction(trx: Kysely<any>, tenantId: string): Promise<AccountingIntegrityReport> {
    return inspectAccountingIntegrity(trx as Kysely<Database>, tenantId);
  }

  async runForAdmin(auth: AuthContext): Promise<AccountingIntegrityReport> {
    const role = String(auth?.role || '').trim();
    if (role !== 'admin' && role !== 'super_admin') {
      throw new ForbiddenException('Accounting integrity check is restricted to administrators');
    }
    const scope = requireTenantScope(auth);
    return this.runForTenant(scope.tenantId);
  }

  runForTenant(tenantId: string, dbHandle?: Kysely<Database>): Promise<AccountingIntegrityReport> {
    const cleanTenantId = String(tenantId || '').trim();
    if (!cleanTenantId) {
      throw new Error('An explicit tenant is required for accounting reconciliation');
    }
    const existing = this.inFlightByTenant.get(cleanTenantId);
    if (existing) {
      return existing;
    }

    const pending = this.executeReadOnlySnapshot(cleanTenantId, dbHandle).finally(() => {
      if (this.inFlightByTenant.get(cleanTenantId) === pending) {
        this.inFlightByTenant.delete(cleanTenantId);
      }
    });
    this.inFlightByTenant.set(cleanTenantId, pending);
    return pending;
  }

  protected async executeReadOnlySnapshot(
    tenantId: string,
    dbHandle?: Kysely<Database>,
  ): Promise<AccountingIntegrityReport> {
    const targetDb = dbHandle ?? this.db;
    return targetDb
      .transaction()
      .setIsolationLevel('repeatable read')
      .execute(async (trx) => {
        await sql`SET TRANSACTION READ ONLY`.execute(trx);
        await sql.raw(`SET LOCAL statement_timeout = '${INTEGRITY_CHECK_STATEMENT_TIMEOUT_MS}'`).execute(trx);
        return inspectAccountingIntegrity(trx, tenantId);
      });
  }
}
