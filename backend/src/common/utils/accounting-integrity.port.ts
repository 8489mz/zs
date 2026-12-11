import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';

export interface AccountingIntegrityCheckSummary {
  code: string;
  count: number;
  samples: Array<Record<string, unknown>>;
}

export interface AccountingIntegrityReportSummary {
  tenantId: string;
  passed: boolean;
  checks: AccountingIntegrityCheckSummary[];
}

/**
 * Shared NestJS port implemented by `AccountingIntegrityService` and exported from
 * `@Global() AccountingModule`. Allows `SettingsModule` and `SaasAdminModule` to run
 * full accounting reconciliation inside transfer transactions without creating new
 * cross-module import edges (`module-boundary.spec.ts`).
 */
export abstract class AccountingIntegrityPort {
  abstract runForTenant(tenantId: string, dbHandle?: Kysely<Database>): Promise<AccountingIntegrityReportSummary>;

  abstract inspectInTransaction(trx: Kysely<any>, tenantId: string): Promise<AccountingIntegrityReportSummary>;
}
