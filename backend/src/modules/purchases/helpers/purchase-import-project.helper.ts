import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';

/** A purchase may only reference an import project of its own tenant. */
export async function assertImportProjectInTenant(
  trx: Kysely<Database>,
  tenantId: string,
  importProjectId: string | undefined,
): Promise<void> {
  if (!importProjectId) return;
  const found = await trx
    .selectFrom('import_projects')
    .select('id')
    .where('id', '=', importProjectId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!found) {
    throw new AppError('مشروع الاستيراد المحدد غير موجود أو لا ينتمي لهذه المنشأة.', 'IMPORT_PROJECT_NOT_FOUND', 400);
  }
}
