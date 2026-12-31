import type { Kysely } from '../../database/kysely';
import type { Database } from '../../database/database.types';
import type { TransactionHelper } from '../../database/helpers/transaction.helper';
import type { AuditService } from '../../core/audit/audit.service';
import type { CashDrawerBalancePort } from '../../common/utils/cash-drawer-balance.port';
import type { OwnerAlertPort } from '../../common/utils/owner-alert.port';

export interface TreasuryPostingBridge {
  ensureTenantFoundationForScope(queryable: any, scope: { tenantId: string; accountId: string }): Promise<void>;
  resolveSystemAccountByCode(queryable: any, tenantId: string, code: string): Promise<number>;
  postDomainJournal(
    queryable: any,
    params: {
      sourceType: string;
      sourceId: number;
      tenantId: string;
      accountId: string | null;
      entryDate: Date;
      description: string;
      branchId?: number | null;
      locationId?: number | null;
      createdBy: number | null;
      postedBy?: number | null;
      cashFlowCategory?: 'operating' | 'investing' | 'financing' | null;
      lines: Array<{
        accountId: number;
        description: string;
        debit: number;
        credit: number;
        partnerType: 'none' | 'customer' | 'supplier' | 'employee' | 'rep';
        partnerId: number | null;
        branchId?: number | null;
        locationId?: number | null;
        costCenterId?: number | null;
      }>;
    },
  ): Promise<number>;
}

export interface TreasurySliceDeps {
  db: Kysely<Database>;
  tx: TransactionHelper;
  audit: AuditService;
  accountingPosting: TreasuryPostingBridge;
  cashDrawerService?: CashDrawerBalancePort;
  ownerAlerts?: OwnerAlertPort;
  lockAccountingPeriod: (trx: Kysely<Database>, tenantId: string) => Promise<void>;
  tenantBaseCurrency: (queryable: Kysely<Database>, tenantId: string) => Promise<string>;
  currencyMoneyDigits: (currency: string) => 2 | 3;
  roundMoney: (value: number, digits: 2 | 3) => number;
  toMinorUnits: (value: number, digits: 2 | 3) => number;
  fromMinorUnits: (value: number, digits: 2 | 3) => number;
}
