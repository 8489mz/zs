import type { Kysely } from 'kysely';
import type { Database } from '../../../database/database.types';

/** Partner read queries extracted from ImportProjectsPartnersService (Prompt 8 file-size baseline). */
export async function listImportPartners(db: Kysely<Database>, tenantId: string) {
  return db
    .selectFrom('import_partners')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .orderBy('name', 'asc')
    .limit(500)
    .execute();
}

export async function listImportPartnerLedger(db: Kysely<Database>, tenantId: string, partnerId: string) {
  return db
    .selectFrom('import_partner_ledger')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('partner_id', '=', partnerId)
    .orderBy('transaction_date', 'desc')
    .orderBy('created_at', 'desc')
    .limit(500)
    .execute();
}
