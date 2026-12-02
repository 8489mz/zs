import type { Kysely, Transaction } from '../../database/kysely';
import type { Database } from '../../database/database.types';

/**
 * Shared port for ensuring a tenant's standard chart of accounts
 * and accounting_settings mapping exist without coupling provisioning
 * modules directly to AccountingModule (follows ExchangeReturnPort /
 * WhatsAppAlertPort pattern).
 */
export abstract class TenantAccountingFoundationPort {
  abstract ensureForScope(
    queryable: Kysely<Database> | Transaction<Database>,
    target: { tenantId: string; accountId: string },
  ): Promise<void>;
}
