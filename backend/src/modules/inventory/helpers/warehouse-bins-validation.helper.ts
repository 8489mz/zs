import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Kysely } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { InventoryScopeService } from '../services/inventory-scope.service';
import { CATEGORY_BULK_LOCATION_TYPES } from './category-bulk-transfer.helper';

/**
 * P1-23: bin validation rules, kept out of the bins service file.
 * A bin audit moves real location stock and posts a journal, so it
 * is an inventory adjustment: it requires canAdjustInventory
 * (admin/super_admin hold it by role); the plain 'inventory'
 * permission for layout edits no longer suffices to change stock.
 */
export function assertCanAdjustInventory(auth: AuthContext): void {
  if (auth.role === 'super_admin' || auth.role === 'admin' || auth.permissions.includes('canAdjustInventory')) {
    return;
  }
  throw new ForbiddenException('Missing required canAdjustInventory permission');
}

/** Capacity is a physical size: finite and >= 0, or absent. */
export function validateBinCapacity(capacity: number | null | undefined): number | null {
  if (capacity == null) return null;
  const value = Number(capacity);
  if (!Number.isFinite(value) || value < 0) {
    throw new BadRequestException(`Bin capacity must be zero or greater (received ${String(capacity)})`);
  }
  return value;
}

/**
 * A bin lives only on a generic stock location of this tenant,
 * inside the caller's branch scope. Van, damaged, quarantine and
 * in-transit balances belong to their custody workflows; a bin there
 * would slice stock those workflows own. requireActive=false is only
 * for layout edits (update/delete) of a bin whose location was
 * deactivated -- reactivating must stay possible -- never for
 * creating, reassigning or auditing. Layout edits also pass
 * requireGenericType=false so a legacy bin on a non-generic
 * location can still be edited or deleted (branch scope still
 * applies); it just can never be created or written there.
 */
export async function assertBinLocation(
  executor: Kysely<Database>,
  scopeService: InventoryScopeService,
  locationId: number,
  auth: AuthContext,
  requireActive: boolean,
  requireGenericType = true,
): Promise<{ id: number; branchId: number | null; locationType: string; isActive: boolean }> {
  const scope = requireTenantScope(auth);
  const location = await executor
    .selectFrom('stock_locations')
    .select(['id', 'branch_id', 'location_type', 'is_active'])
    .where('id', '=', locationId)
    .where('tenant_id', '=', scope.tenantId)
    .executeTakeFirst();
  if (!location) throw new NotFoundException('المخزن غير موجود');
  const locationType = String(location.location_type || '');
  if (requireGenericType && !CATEGORY_BULK_LOCATION_TYPES.has(locationType)) {
    throw new AppError(
      'أماكن التخزين مسموحة في المخازن العامة فقط؛ مخازن السيارة والتالف والحجر والبضاعة بالطريق لها مساراتها الخاصة',
      'BIN_LOCATION_TYPE_NOT_ALLOWED',
      409,
      { locationId: Number(location.id), locationType },
    );
  }
  if (requireActive && !location.is_active) {
    throw new AppError('المخزن غير نشط؛ لا يمكن إنشاء أو تعديل أماكن تخزين به', 'BIN_LOCATION_INACTIVE', 409);
  }
  if (!scopeService.isUnrestrictedBranchScope(auth)) {
    const branchIds = await scopeService.branchScope(auth, executor);
    if (!branchIds.length || (location.branch_id != null && !branchIds.includes(Number(location.branch_id)))) {
      throw new ForbiddenException('Location is outside assigned branches');
    }
  }
  return {
    id: Number(location.id),
    branchId: location.branch_id == null ? null : Number(location.branch_id),
    locationType,
    isActive: Boolean(location.is_active),
  };
}

export function assertBinAndProductActive(
  bin: { is_active?: boolean | null },
  product: { is_active?: boolean | null },
): void {
  if (!bin.is_active) {
    throw new AppError('مكان التخزين غير نشط', 'BIN_INACTIVE', 409);
  }
  if (!product.is_active) {
    throw new AppError('الصنف غير نشط؛ لا يمكن تخصيصه أو جرده في مكان تخزين', 'BIN_PRODUCT_INACTIVE', 409);
  }
}
