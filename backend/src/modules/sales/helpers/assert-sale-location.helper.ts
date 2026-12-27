import { type Kysely, type Transaction } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { Database } from '../../../database/database.types';

/**
 * Validate an explicitly selected sale warehouse: it must exist and be
 * active, hold sellable stock, and belong to the sale's branch. Shared by
 * sale creation (load-sale-context) and sale edit (update-sale).
 */
export async function assertSellableSaleLocation(
  trx: Kysely<Database> | Transaction<Database>,
  scope: { tenantId: string; accountId: string },
  locationId: number,
  branchId: number | null | undefined,
): Promise<void> {
  const selectedLocation = await trx
    .selectFrom('stock_locations')
    .select(['id', 'is_active', 'location_type', 'branch_id'])
    .where('id', '=', locationId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .executeTakeFirst();
  if (!selectedLocation || !selectedLocation.is_active) {
    throw new AppError('مخزن البيع غير موجود أو غير نشط', 'SALE_LOCATION_UNAVAILABLE', 409);
  }
  if (['damaged', 'in_transit', 'quarantine'].includes(selectedLocation.location_type || '')) {
    throw new AppError(
      'لا يمكن بيع المخزون التالف أو البضاعة بالطريق أو المحجوز صحياً',
      'SALE_LOCATION_NOT_SELLABLE',
      409,
    );
  }
  if (branchId && selectedLocation.branch_id != null && Number(selectedLocation.branch_id) !== Number(branchId)) {
    throw new AppError('مخزن البيع يتبع فرعاً آخر', 'SALE_LOCATION_BRANCH_MISMATCH', 409);
  }
}
