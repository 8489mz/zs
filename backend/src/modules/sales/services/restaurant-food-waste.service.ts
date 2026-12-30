import { Inject, Injectable, Logger, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, Min } from 'class-validator';
import { Kysely, sql } from 'kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AuditService } from '../../../core/audit/audit.service';
import { AppError } from '../../../common/errors/app-error';
import { assertWriteOffApproval, writeOffUnitValue } from '../../../common/utils/anti-theft-settings.util';
import { recordStockMovement } from '../../../common/utils/stock-movement-writer';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';

/*
 * D5 sales — CreateFoodWasteLogDto converted from an interface
 * to a class (Rule 5, in place). The caller
 * (restaurant-food-waste.api.ts logWaste) sends { branchId,
 * productId, quantity, reason, notes? } — reason is one of the
 * five enum values (the modal defaults 'spoilage'); quantity
 * must be positive (the service throws on a non-positive
 * quantity).
 */
export class CreateFoodWasteLogDto {
  @IsInt()
  @Min(1)
  branchId!: number;

  @IsInt()
  @Min(1)
  productId!: number;

  @IsNumber()
  @IsPositive()
  quantity!: number;

  @IsIn(['spoilage', 'prep_error', 'expired', 'customer_complaint', 'other'])
  reason!: 'spoilage' | 'prep_error' | 'expired' | 'customer_complaint' | 'other';

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  allowPending?: boolean;

  /** Manager password approving waste above the anti-theft threshold. */
  @IsOptional()
  @IsString()
  managerPin?: string;
}

export class ReconcileFoodWasteDto {
  /** Manager password approving the pending-waste deduction above the threshold. */
  @IsOptional()
  @IsString()
  managerPin?: string;
}

@Injectable()
export class RestaurantFoodWasteService {
  private readonly logger = new Logger(RestaurantFoodWasteService.name);

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly accountingPosting: AccountingPostingService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /**
   * Log daily/shift food waste and deduct raw ingredient from inventory
   */
  async logWaste(auth: AuthContext, dto: CreateFoodWasteLogDto) {
    const scope = requireTenantScope(auth);
    const role = String(auth.role || '').trim();
    const isAdminOrManager = role === 'admin' || role === 'super_admin' || role === 'manager';
    const perms = Array.isArray(auth.permissions) ? auth.permissions : [];
    if (!isAdminOrManager && !perms.includes('*') && !perms.includes('canAdjustInventory')) {
      throw new AppError('تسجيل الهدر يتطلب صلاحية تعديل المخزون أو الإدارة', 'INVENTORY_ADJUSTMENT_FORBIDDEN', 403);
    }
    if (!Number.isFinite(dto.quantity) || dto.quantity <= 0) {
      throw new BadRequestException('الكمية يجب أن تكون أكبر من الصفر وصالحة');
    }
    if (
      !Number.isSafeInteger(dto.branchId) ||
      dto.branchId <= 0 ||
      !Number.isSafeInteger(dto.productId) ||
      dto.productId <= 0
    ) {
      throw new BadRequestException('الفرع والصنف مطلوبان');
    }

    return this.db.transaction().execute(async (trx) => {
      if (!isAdminOrManager && !perms.includes('*')) {
        const assignedBranches = await trx
          .selectFrom('user_branches')
          .select('branch_id')
          .where('tenant_id', '=', scope.tenantId)
          .where('user_id', '=', auth.userId)
          .execute();
        if (assignedBranches.length > 0 && !assignedBranches.some((b) => Number(b.branch_id) === dto.branchId)) {
          throw new AppError('الفرع المحدد خارج نطاق فروعك المصرّح بها', 'BRANCH_SCOPE_FORBIDDEN', 403);
        }
      }
      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
      // Never record a fictitious expense without an actual warehouse deduction.
      const branch = await trx
        .selectFrom('branches')
        .select(['default_stock_location_id'])
        .where('id', '=', dto.branchId)
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      if (!branch) throw new BadRequestException('الفرع غير موجود في المنشأة');

      let locationId = branch.default_stock_location_id ? Number(branch.default_stock_location_id) : null;
      if (locationId) {
        const selectedLocation = await trx
          .selectFrom('stock_locations')
          .select('id')
          .where('id', '=', locationId)
          .where('tenant_id', '=', scope.tenantId)
          .where('branch_id', '=', dto.branchId)
          .where('is_active', '=', true)
          .executeTakeFirst();
        if (!selectedLocation) locationId = null;
      }
      if (!locationId) {
        const fallbackLocation = await trx
          .selectFrom('stock_locations')
          .select('id')
          .where('branch_id', '=', dto.branchId)
          .where('is_active', '=', true)
          .where('tenant_id', '=', scope.tenantId)
          .orderBy('id', 'asc')
          .executeTakeFirst();
        locationId = fallbackLocation ? Number(fallbackLocation.id) : null;
      }
      if (!locationId) throw new BadRequestException('لا يوجد مخزن نشط للفرع؛ لا يمكن تسجيل تالف دون خصم مخزون');

      // Lock the costed product in the same transaction as the stock and GL.
      const product = await trx
        .selectFrom('products')
        .select([
          'id',
          'name',
          'cost_price',
          // to_jsonb: minimal schemas without retail_price yield null
          // (value falls back to cost) instead of aborting the waste log.
          sql<string | null>`to_jsonb(products)->>'retail_price'`.as('retail_price'),
          'stock_qty',
        ])
        .where('id', '=', dto.productId)
        .where('tenant_id', '=', scope.tenantId)
        .where('account_id', '=', scope.accountId)
        .forUpdate()
        .executeTakeFirst();
      if (!product) throw new NotFoundException('الصنف غير موجود');
      const costPrice = Number(product.cost_price);
      if (!Number.isFinite(costPrice) || costPrice < 0) {
        throw new BadRequestException('تكلفة الصنف غير صالحة؛ لا يمكن تسجيل تالف بتكلفة وهمية');
      }
      const totalCost = roundMoney(costPrice * dto.quantity, moneyDigits);
      if (!Number.isFinite(totalCost)) throw new BadRequestException('قيمة التالف غير صالحة');

      // Food waste is a write-off: the one anti-theft gate (shield /
      // threshold / unknown value) before any log or deduction, so a
      // pending incident cannot be parked unapproved either.
      const wasteValue = writeOffUnitValue(product.cost_price, product.retail_price);
      const wasteApproval = await assertWriteOffApproval(trx, {
        tenantId: scope.tenantId,
        auth,
        lossValue: dto.quantity * wasteValue.unitValue,
        hasLoss: true,
        valueKnown: wasteValue.valueKnown,
        managerPin: dto.managerPin,
        requiredMsg: 'تسجيل الهدر أو التالف يتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
        requiredCode: 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
        passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد الهدر يتطلب كلمة مرور حساب مدير محدد',
        passwordOnlyCode: 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
      });

      // Check available stock at this location/branch
      const locationStock = await trx
        .selectFrom('product_location_stock')
        .select('qty')
        .where('tenant_id', '=', scope.tenantId)
        .where('product_id', '=', dto.productId)
        .where('location_id', '=', locationId)
        .executeTakeFirst();
      const currentQty = Number(locationStock?.qty || 0);

      if (currentQty < dto.quantity) {
        if (!dto.allowPending) {
          throw new BadRequestException(`الرصيد غير كافٍ لتسجيل الهدر؛ المتاح حالياً ${currentQty}`);
        }

        // Register pending waste incident awaiting inventory replenishment (no negative stock, no phantom GL)
        const log = await trx
          .insertInto('restaurant_food_waste_logs')
          .values({
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            branch_id: dto.branchId,
            product_id: dto.productId,
            quantity: dto.quantity,
            cost_price: costPrice,
            total_cost: totalCost,
            reason: dto.reason,
            notes: `[بانتظار تسوية المخزون] ${dto.notes || ''}`.trim(),
            logged_by: auth.userId ? Number(auth.userId) : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        return {
          id: Number(log.id),
          productName: product.name,
          quantity: dto.quantity,
          totalCost: 0,
          status: 'pending_reconciliation',
          journalEntryId: null,
          message: 'تم تسجيل واقعة الهدر بنجاح بحالة (بانتظار تسوية المخزون) دون خصم مخزني أو قيد مالي وهمي',
        };
      }

      // Stock is available: deduct stock with strict non-negative invariant and post GL.
      // The log row is written first so the writer can reference it.
      const log = await trx
        .insertInto('restaurant_food_waste_logs')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          branch_id: dto.branchId,
          product_id: dto.productId,
          quantity: dto.quantity,
          cost_price: costPrice,
          total_cost: totalCost,
          reason: dto.reason,
          notes: dto.notes || null,
          logged_by: auth.userId ? Number(auth.userId) : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      await recordStockMovement(trx, {
        productId: dto.productId,
        delta: -dto.quantity,
        branchId: dto.branchId,
        locationId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        allowNegative: false,
        movementType: 'damaged',
        referenceType: 'food_waste',
        referenceId: Number(log.id),
        reason: `food_waste_${dto.reason}`,
        note: `هدر مطبخ #${log.id}: ${dto.notes || dto.reason}`,
        createdBy: auth.userId ? Number(auth.userId) : 0,
        unitCost: costPrice,
        approvedBy: wasteApproval.approvedById,
        moneyDigits,
      });

      const journalResult = await this.accountingPosting.postFoodWaste(trx, Number(log.id), auth);
      if (this.audit && typeof this.audit.logWithExecutor === 'function') {
        await this.audit.logWithExecutor(
          trx,
          'تسجيل هدر مطبخ',
          `سجل ${String(auth.username || '')} هدر #${log.id} للصنف ${product.name} بكمية ${dto.quantity} وتكلفة ${totalCost} — السبب: ${dto.reason}`,
          auth,
        );
      }

      return {
        id: Number(log.id),
        productName: product.name,
        quantity: dto.quantity,
        totalCost,
        status: 'posted',
        journalEntryId: journalResult.journalEntryId,
      };
    });
  }

  /**
   * Reconcile a pending food waste incident once inventory has been received
   */
  async reconcilePendingWaste(auth: AuthContext, logId: number, managerPin?: string) {
    const scope = requireTenantScope(auth);
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    return this.db.transaction().execute(async (trx) => {
      const log = await trx
        .selectFrom('restaurant_food_waste_logs')
        .selectAll()
        .where('id', '=', logId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!log) throw new NotFoundException('سجل الهدر غير موجود');

      // Check if already reconciled via existing stock movement
      const existingMovement = await trx
        .selectFrom('stock_movements')
        .select('id')
        .where('reference_type', '=', 'food_waste')
        .where('reference_id', '=', logId)
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();

      if (existingMovement) {
        return { ok: true, id: logId, alreadyReconciled: true, message: 'واقعة الهدر تمت تسويتها مسبقاً' };
      }

      const branch = await trx
        .selectFrom('branches')
        .select(['default_stock_location_id'])
        .where('id', '=', Number(log.branch_id))
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      if (!branch) throw new BadRequestException('الفرع غير موجود');

      let locationId = branch.default_stock_location_id ? Number(branch.default_stock_location_id) : null;
      if (!locationId) {
        const fallback = await trx
          .selectFrom('stock_locations')
          .select('id')
          .where('branch_id', '=', Number(log.branch_id))
          .where('is_active', '=', true)
          .where('tenant_id', '=', scope.tenantId)
          .orderBy('id', 'asc')
          .executeTakeFirst();
        locationId = fallback ? Number(fallback.id) : null;
      }
      if (!locationId) throw new BadRequestException('لا يوجد مخزن نشط للفرع لإتمام التسوية');

      const product = await trx
        .selectFrom('products')
        .select([
          'id',
          'name',
          'cost_price',
          // to_jsonb: minimal schemas without retail_price yield null
          // (value falls back to cost) instead of aborting the waste log.
          sql<string | null>`to_jsonb(products)->>'retail_price'`.as('retail_price'),
          'stock_qty',
        ])
        .where('id', '=', Number(log.product_id))
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!product) throw new NotFoundException('الصنف غير موجود');

      const wasteQty = Number(log.quantity);
      const costPrice = Number(product.cost_price);
      const totalCost = roundMoney(costPrice * wasteQty, moneyDigits);

      // The pending deduction is the actual write-off: it passes the
      // same anti-theft gate as logging (it previously had none).
      const wasteValue = writeOffUnitValue(product.cost_price, product.retail_price);
      const wasteApproval = await assertWriteOffApproval(trx, {
        tenantId: scope.tenantId,
        auth,
        lossValue: wasteQty * wasteValue.unitValue,
        hasLoss: wasteQty > 0,
        valueKnown: wasteValue.valueKnown,
        managerPin,
        requiredMsg: 'تسوية هدر مطبخ معلق تتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
        requiredCode: 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
        passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد تسوية الهدر يتطلب كلمة مرور حساب مدير محدد',
        passwordOnlyCode: 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
      });

      await recordStockMovement(trx, {
        productId: Number(log.product_id),
        delta: -wasteQty,
        branchId: Number(log.branch_id),
        locationId,
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        allowNegative: false,
        movementType: 'damaged',
        referenceType: 'food_waste',
        referenceId: logId,
        reason: `food_waste_${log.reason}`,
        note: `تسوية هدر مطبخ معلق #${logId}`,
        createdBy: auth.userId ? Number(auth.userId) : 0,
        unitCost: costPrice,
        approvedBy: wasteApproval.approvedById,
        moneyDigits,
      });

      const cleanNotes = (log.notes || '').replace('[بانتظار تسوية المخزون]', '[تمت تسوية الهدر]').trim();
      await trx
        .updateTable('restaurant_food_waste_logs')
        .set({
          notes: cleanNotes,
          cost_price: costPrice,
          total_cost: totalCost,
        })
        .where('id', '=', logId)
        .where('tenant_id', '=', scope.tenantId)
        .execute();

      const journalResult = await this.accountingPosting.postFoodWaste(trx, logId, auth);

      return {
        ok: true,
        id: logId,
        productName: product.name,
        quantity: wasteQty,
        totalCost,
        status: 'reconciled',
        journalEntryId: journalResult.journalEntryId,
      };
    });
  }

  /**
   * List recent waste logs with optional branch filter
   */
  async listLogs(auth: AuthContext, filters?: { branchId?: number; limit?: number }) {
    const scope = requireTenantScope(auth);
    let query = this.db
      .selectFrom('restaurant_food_waste_logs as w')
      // INV-REST-FNB-TRUTH-2 (R-I9): left join — a log whose product
      // was later deleted must still appear in the list (the old
      // inner join dropped it silently).
      .leftJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'w.product_id').onRef('p.tenant_id', '=', 'w.tenant_id'),
      )
      .leftJoin('branches as b', (join: any) =>
        join.onRef('b.id', '=', 'w.branch_id').onRef('b.tenant_id', '=', 'w.tenant_id'),
      )
      .select([
        'w.id',
        'w.branch_id',
        'b.name as branch_name',
        'w.product_id',
        'p.name as product_name',
        'w.quantity',
        'w.cost_price',
        'w.total_cost',
        'w.reason',
        'w.notes',
        'w.created_at',
      ])
      .where('w.tenant_id', '=', scope.tenantId);

    if (filters?.branchId) {
      query = query.where('w.branch_id', '=', filters.branchId);
    }

    return query
      .orderBy('w.created_at', 'desc')
      .limit(filters?.limit || 50)
      .execute();
  }

  /**
   * Get Food Cost Variance Summary (Theoretical consumption vs. waste)
   *
   * INV-REST-FNB-TRUTH-2 (R-I9): the branchId filter applies to the
   * whole summary (the old code took branchId and never used it), and
   * pending waste is NEVER inside totalWasteCost: a log is pending
   * iff it has NO stock_movements row with reference_type=
   * 'food_waste' + its id — the definition reconcilePendingWaste
   * already uses (there is no status column; the stored total_cost
   * of a pending log is real while its logWaste response honestly
   * reports totalCost: 0, because no stock was deducted and no
   * journal posted). Pending cost/incidents are returned as separate
   * fields so the report shows both numbers honestly instead of
   * hiding pending entirely. byReason follows the same posted-only
   * rule as totalWasteCost.
   */
  async getVarianceSummary(auth: AuthContext, branchId?: number) {
    const scope = requireTenantScope(auth);
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));

    let logsQuery = this.db
      .selectFrom('restaurant_food_waste_logs')
      .select(['id', 'reason', 'total_cost'])
      .where('tenant_id', '=', scope.tenantId)
      .where(sql<boolean>`created_at >= NOW() - INTERVAL '30 days'`);
    if (branchId) {
      logsQuery = logsQuery.where('branch_id', '=', branchId);
    }
    const logs = await logsQuery.execute();

    const logIds = logs.map((log) => Number(log.id));
    let reconciled = new Set<number>();
    if (logIds.length > 0) {
      const movements = await this.db
        .selectFrom('stock_movements')
        .select('reference_id')
        .where('tenant_id', '=', scope.tenantId)
        .where('reference_type', '=', 'food_waste')
        .where('reference_id', 'in', logIds)
        .execute();
      reconciled = new Set(movements.map((m) => Number(m.reference_id)));
    }

    let totalWasteCost = 0;
    let totalWasteIncidents = 0;
    let pendingWasteCost = 0;
    let pendingWasteIncidents = 0;
    const byReasonMap = new Map<string, { cost: number; count: number }>();
    for (const log of logs) {
      const cost = Number(log.total_cost || 0);
      if (reconciled.has(Number(log.id))) {
        totalWasteCost += cost;
        totalWasteIncidents += 1;
        const entry = byReasonMap.get(String(log.reason)) || { cost: 0, count: 0 };
        entry.cost += cost;
        entry.count += 1;
        byReasonMap.set(String(log.reason), entry);
      } else {
        pendingWasteCost += cost;
        pendingWasteIncidents += 1;
      }
    }

    return {
      period: '30_days',
      totalWasteCost: roundMoney(totalWasteCost, moneyDigits),
      totalWasteIncidents,
      pendingWasteCost: roundMoney(pendingWasteCost, moneyDigits),
      pendingWasteIncidents,
      byReason: [...byReasonMap.entries()].map(([reason, entry]) => ({
        reason,
        cost: roundMoney(entry.cost, moneyDigits),
        count: entry.count,
      })),
    };
  }
}
