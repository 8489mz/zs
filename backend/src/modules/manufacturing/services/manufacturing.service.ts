import { valueStockReceipt } from '../../accounting/inventory-valuation';
import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql, Transaction } from '../../../database/kysely';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';
import { AppError } from '../../../common/errors/app-error';
import { lockStockProducts } from '../../../common/utils/location-stock-ledger';
import { recordStockMovement } from '../../../common/utils/stock-movement-writer';
import { KYSELY_DB } from '../../../database/database.constants';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import { Database } from '../../../database/database.types';
import {
  CreateBomDto,
  CreateWorkOrderDto,
  CompleteWorkOrderDto,
  UpsertWorkCenterDto,
  CreateWoOperationDto,
  CreateUnbuildOrderDto,
  CreateMtoWorkOrderDto,
} from '../dto/manufacturing.dto';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';
import { scaledBomOverhead } from '../../../common/utils/manufacturing-overhead.engine';
import { formatDailyDocumentNumber } from '../../../common/utils/document-number.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import { consumeTrackedStock, produceTrackedStock } from './manufacturing-tracked.helper';
import { assertManufacturingLocations, validateMtoBinding } from './manufacturing-binding.helper';
import {
  deleteWorkCenter,
  getWorkOrderOperations,
  listWorkCenters,
  upsertWorkCenter,
} from './manufacturing-work-centers.helper';
import { roundBaseQty } from '../../../common/utils/unit-base-qty.util';
import { resolveDocumentUnits, type DocumentUnitClaim } from '../../../common/utils/document-unit-multiplier.engine';

@Injectable()
export class ManufacturingService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly audit: AuditService,
    private readonly accountingPosting: AccountingPostingService,
  ) {}

  private async assertBomProductsOwned(
    trx: Kysely<Database> | Transaction<Database>,
    payload: CreateBomDto,
    tenantId: string,
  ): Promise<void> {
    const requested = [
      ...new Set([Number(payload.productId), ...payload.lines.map((line) => Number(line.componentProductId))]),
    ];
    if (requested.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
      throw new AppError('Invalid BOM product', 'BOM_PRODUCT_NOT_FOUND', 404);
    }
    const owned = await trx
      .selectFrom('products')
      .select('id')
      .where('id', 'in', requested)
      .where('tenant_id', '=', tenantId)
      .execute();
    if (owned.length !== requested.length) {
      throw new AppError('BOM product not found in tenant', 'BOM_PRODUCT_NOT_FOUND', 404);
    }
  }

  /** Each recipe line with the multiplier the component's own units give. */
  private async verifiedBomLines(
    trx: Kysely<Database> | Transaction<Database>,
    tenantId: string,
    lines: CreateBomDto['lines'],
    kept: DocumentUnitClaim[] = [],
  ): Promise<Array<CreateBomDto['lines'][number] & { unitMultiplier: number }>> {
    const units = await resolveDocumentUnits(
      trx,
      tenantId,
      lines.map((line) => ({ ...line, productId: line.componentProductId })),
      { kept, measures: true },
    );
    return lines.map((line, index) => ({ ...line, unitMultiplier: units[index]?.multiplier ?? 1 }));
  }

  private async assertNoCircularDependency(
    trx: Kysely<Database> | Transaction<Database>,
    targetProductId: number,
    componentProductIds: number[],
    tenantId: string,
    visited: Set<number> = new Set(),
  ): Promise<void> {
    if (componentProductIds.some((id) => Number(id) === Number(targetProductId))) {
      throw new AppError('لا يمكن للمنتج أن يكون مكوناً داخلاً في تصنيع نفسه', 'BOM_SELF_REFERENCE_FORBIDDEN', 400);
    }

    const currentVisited = new Set(visited);
    currentVisited.add(targetProductId);

    for (const compId of componentProductIds) {
      if (currentVisited.has(compId)) {
        throw new AppError(
          `اكتشاف حلقة تكرار دائرية في شجرة التصنيع تشمل المنتج #${compId}`,
          'CIRCULAR_BOM_DETECTED',
          400,
        );
      }

      const subBom = await trx
        .selectFrom('manufacturing_boms as b')
        .select(['b.id'])
        .where('b.product_id', '=', compId)
        .where('b.is_active', '=', true)
        .where(sql<boolean>`b.tenant_id = ${tenantId}`)
        .executeTakeFirst();

      if (subBom) {
        const subLines = await trx
          .selectFrom('manufacturing_bom_lines')
          .select(['component_product_id'])
          .where('bom_id', 'in', (eb) =>
            eb
              .selectFrom('manufacturing_boms')
              .select('id')
              .where('id', '=', Number(subBom.id))
              .where('tenant_id', '=', tenantId),
          )
          .execute();

        const subCompIds = subLines.map((l: any) => Number(l.component_product_id)).filter(Boolean);
        if (subCompIds.length > 0) {
          const nextVisited = new Set(currentVisited);
          nextVisited.add(compId);
          await this.assertNoCircularDependency(trx, targetProductId, subCompIds, tenantId, nextVisited);
        }
      }
    }
  }

  async createBom(payload: CreateBomDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const componentIds = payload.lines.map((l) => Number(l.componentProductId));
    if (componentIds.some((id) => id === Number(payload.productId))) {
      throw new AppError('لا يمكن للمنتج أن يكون مكوناً داخلاً في تصنيع نفسه', 'BOM_SELF_REFERENCE_FORBIDDEN', 400);
    }
    let bomId = 0;

    await this.tx.runInTransaction(this.db, async (trx) => {
      await this.assertBomProductsOwned(trx, payload, scope.tenantId);
      await this.assertNoCircularDependency(trx, Number(payload.productId), componentIds, scope.tenantId);

      const overheadCost = payload.overheadCost || 0;
      const totalExpectedCost =
        payload.lines.reduce((sum, line) => sum + line.expectedCost * line.quantity, 0) + overheadCost;

      const bom = await trx
        .insertInto('manufacturing_boms')
        .values({
          product_id: payload.productId,
          quantity: payload.quantity,
          expected_cost: totalExpectedCost,
          overhead_cost: overheadCost,
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
        } as any)
        .returning('id')
        .executeTakeFirstOrThrow();

      bomId = Number(bom.id);

      const lines = (await this.verifiedBomLines(trx, scope.tenantId, payload.lines)).map((line) => ({
        tenant_id: scope.tenantId,
        bom_id: bomId,
        component_product_id: line.componentProductId,
        quantity: line.quantity,
        unit_name: line.unitName,
        unit_multiplier: line.unitMultiplier,
        expected_cost: line.expectedCost,
        waste_percentage: line.wastePercentage || 0,
      }));

      await trx.insertInto('manufacturing_bom_lines').values(lines).execute();
    });

    await this.audit.log('إنشاء قائمة مكونات', `تم إنشاء وصفة جديدة للمنتج #${payload.productId}`, auth);
    return { ok: true, bomId };
  }

  async getBoms(auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const boms = await this.db
      .selectFrom('manufacturing_boms as b')
      .innerJoin('products as p', (join) =>
        join.onRef('p.id', '=', 'b.product_id').onRef('p.tenant_id', '=', 'b.tenant_id'),
      )
      .select([
        'b.id',
        'b.product_id',
        'p.name as product_name',
        'b.quantity',
        'b.expected_cost',
        'b.overhead_cost',
        'b.is_active',
        'b.created_at',
      ])
      .where('b.is_active', '=', true)
      .where(sql<boolean>`b.tenant_id = ${scope.tenantId}`)
      .orderBy('b.id', 'desc')
      .execute();

    const bomIds = boms.map((b) => Number(b.id)).filter(Boolean);
    const allLines =
      bomIds.length > 0
        ? await this.db
            .selectFrom('manufacturing_bom_lines')
            .selectAll()
            .where('tenant_id', '=', scope.tenantId)
            .where('bom_id', 'in', bomIds)
            .where('bom_id', 'in', (eb) =>
              eb.selectFrom('manufacturing_boms').select('id').where('tenant_id', '=', scope.tenantId),
            )
            .execute()
        : [];

    const linesByBomId = new Map<number, any[]>();
    for (const line of allLines) {
      const bId = Number(line.bom_id);
      if (!linesByBomId.has(bId)) linesByBomId.set(bId, []);
      linesByBomId.get(bId)!.push({
        componentId: line.component_product_id,
        quantity: line.quantity,
        unitName: line.unit_name,
        expectedCost: line.expected_cost,
        wastePercentage: line.waste_percentage,
      });
    }

    for (const bom of boms) {
      (bom as any).lines = linesByBomId.get(Number(bom.id)) || [];
    }

    return { ok: true, boms };
  }

  async updateBom(id: number, payload: CreateBomDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const componentIds = payload.lines.map((l) => Number(l.componentProductId));
    if (componentIds.some((cid) => cid === Number(payload.productId))) {
      throw new AppError('لا يمكن للمنتج أن يكون مكوناً داخلاً في تصنيع نفسه', 'BOM_SELF_REFERENCE_FORBIDDEN', 400);
    }

    await this.tx.runInTransaction(this.db, async (trx) => {
      await this.assertBomProductsOwned(trx, payload, scope.tenantId);
      await this.assertNoCircularDependency(trx, Number(payload.productId), componentIds, scope.tenantId);

      const existingBom = await trx
        .selectFrom('manufacturing_boms')
        .select(['id'])
        .where('id', '=', id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .executeTakeFirst();
      if (!existingBom) {
        throw new AppError('قائمة المكونات غير موجودة', 'BOM_NOT_FOUND', 404);
      }

      const overheadCost = payload.overheadCost || 0;
      const totalExpectedCost =
        payload.lines.reduce((sum, line) => sum + line.expectedCost * line.quantity, 0) + overheadCost;

      await trx
        .updateTable('manufacturing_boms')
        .set({
          product_id: payload.productId,
          quantity: payload.quantity,
          expected_cost: totalExpectedCost,
          overhead_cost: overheadCost,
        })
        .where('id', '=', id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .execute();

      const storedLines = await trx
        .selectFrom('manufacturing_bom_lines')
        .select(['component_product_id', 'unit_name', 'unit_multiplier'])
        .where('tenant_id', '=', scope.tenantId)
        .where('bom_id', '=', id)
        .execute();
      const verified = await this.verifiedBomLines(
        trx,
        scope.tenantId,
        payload.lines,
        storedLines.map((line) => ({
          productId: Number(line.component_product_id),
          unitName: line.unit_name,
          unitMultiplier: line.unit_multiplier,
        })),
      );

      await trx
        .deleteFrom('manufacturing_bom_lines')
        .where('bom_id', 'in', (eb) =>
          eb.selectFrom('manufacturing_boms').select('id').where('id', '=', id).where('tenant_id', '=', scope.tenantId),
        )
        .execute();

      const lines = verified.map((line) => ({
        tenant_id: scope.tenantId,
        bom_id: id,
        component_product_id: line.componentProductId,
        quantity: line.quantity,
        unit_name: line.unitName,
        unit_multiplier: line.unitMultiplier,
        expected_cost: line.expectedCost,
        waste_percentage: line.wastePercentage || 0,
      }));

      await trx.insertInto('manufacturing_bom_lines').values(lines).execute();
    });

    await this.audit.log('تعديل قائمة مكونات', `تم تعديل تركيبة المنتج #${payload.productId}`, auth);
    return { ok: true };
  }

  async deleteBom(id: number, auth: AuthContext) {
    const scope = requireTenantScope(auth);

    await this.tx.runInTransaction(this.db, async (trx) => {
      const targetBom = await trx
        .selectFrom('manufacturing_boms')
        .select(['id'])
        .where('id', '=', id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .executeTakeFirst();
      if (!targetBom) {
        throw new AppError('قائمة المكونات غير موجودة', 'BOM_NOT_FOUND', 404);
      }

      const woCount = await trx
        .selectFrom('manufacturing_work_orders')
        .select(({ fn }) => fn.count('id').as('count'))
        .where('bom_id', '=', id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .executeTakeFirst();

      if (Number(woCount?.count || 0) > 0) {
        await trx
          .updateTable('manufacturing_boms')
          .set({ is_active: false })
          .where('id', '=', id)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .execute();
      } else {
        await trx
          .deleteFrom('manufacturing_bom_lines')
          .where('bom_id', 'in', (eb) =>
            eb
              .selectFrom('manufacturing_boms')
              .select('id')
              .where('id', '=', id)
              .where('tenant_id', '=', scope.tenantId),
          )
          .execute();

        await trx
          .deleteFrom('manufacturing_boms')
          .where('id', '=', id)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .execute();
      }
    });

    await this.audit.log('حذف قائمة مكونات', `تم حذف/إيقاف التركيبة #${id}`, auth);
    return { ok: true };
  }

  async createWorkOrder(payload: CreateWorkOrderDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    let woId = 0;

    await this.tx.runInTransaction(this.db, async (trx) => {
      const bom = await trx
        .selectFrom('manufacturing_boms')
        .select(['expected_cost', 'quantity'])
        .where('id', '=', payload.bomId)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .executeTakeFirst();

      if (!bom) throw new AppError('BOM not found', 'NOT_FOUND', 404);

      await assertTenantOwnsIds(trx, scope.tenantId, [
        { table: 'stock_locations', ids: [payload.sourceLocationId, payload.destinationLocationId] },
      ]);

      // Prompt 8 [I22]: expected_cost prices one BOM batch, so the work
      // order cost splits over the BOM batch quantity like complete does.
      const totalCost =
        (Number(bom.expected_cost) * Number(payload.quantityToProduce)) / Math.max(Number(bom.quantity || 1), 0.001);

      const wo = await trx
        .insertInto('manufacturing_work_orders')
        .values({
          bom_id: payload.bomId,
          quantity_to_produce: payload.quantityToProduce,
          status: 'draft',
          source_location_id: payload.sourceLocationId ?? null,
          destination_location_id: payload.destinationLocationId ?? null,
          total_cost: totalCost,
          note: payload.note || '',
          created_by: auth.userId,
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
        } as any)
        .returning('id')
        .executeTakeFirstOrThrow();

      woId = Number(wo.id);
    });

    await this.audit.log('إنشاء أمر إنتاج', `تم إنشاء أمر إنتاج #${woId}`, auth);
    return { ok: true, workOrderId: woId };
  }

  async getWorkOrders(auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const workOrders = await this.db
      .selectFrom('manufacturing_work_orders as wo')
      .innerJoin('manufacturing_boms as b', (join) =>
        join.onRef('b.id', '=', 'wo.bom_id').onRef('b.tenant_id', '=', 'wo.tenant_id'),
      )
      .innerJoin('products as p', (join) =>
        join.onRef('p.id', '=', 'b.product_id').onRef('p.tenant_id', '=', 'wo.tenant_id'),
      )
      .select([
        'wo.id',
        'wo.status',
        'wo.quantity_to_produce',
        'wo.produced_quantity',
        'p.name as product_name',
        'wo.created_at',
        'wo.created_by as created_by_id',
      ])
      .where(sql<boolean>`wo.tenant_id = ${scope.tenantId}`)
      .orderBy('wo.id', 'desc')
      .execute();
    return { ok: true, workOrders };
  }

  async completeWorkOrder(id: number, payload: CompleteWorkOrderDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);

    await this.tx.runInTransaction(this.db, async (trx) => {
      const wo = await trx
        .selectFrom('manufacturing_work_orders as wo')
        .innerJoin('manufacturing_boms as b', (join) =>
          join.onRef('b.id', '=', 'wo.bom_id').onRef('b.tenant_id', '=', 'wo.tenant_id'),
        )
        .select([
          'wo.id',
          'wo.status',
          'wo.quantity_to_produce',
          'wo.source_location_id',
          'wo.destination_location_id',
          'b.product_id as finished_product_id',
          'wo.bom_id',
          'b.quantity as bom_quantity',
          'b.overhead_cost',
        ])
        .where('wo.id', '=', id)
        .where(sql<boolean>`wo.tenant_id = ${scope.tenantId}`)
        .forUpdate()
        .executeTakeFirst();

      if (!wo) throw new AppError('Work order not found', 'NOT_FOUND', 404);
      if (wo.status === 'done') throw new AppError('Work order already completed', 'INVALID_STATE', 400);

      const sourceLocation = payload.sourceLocationId ?? wo.source_location_id;
      const destinationLocation = payload.destinationLocationId ?? wo.destination_location_id;
      await assertTenantOwnsIds(trx, scope.tenantId, [
        { table: 'stock_locations', ids: [sourceLocation, destinationLocation] },
        { table: 'products', ids: (payload.byProducts || []).map((bp) => bp.productId) },
      ]);
      // Prompt 8 [I20]: by-product locations are tenant/branch checked
      // and stay in the destination branch.
      await assertManufacturingLocations(
        trx,
        scope.tenantId,
        [sourceLocation, destinationLocation, ...(payload.byProducts || []).map((bp) => bp.locationId)],
        destinationLocation,
      );
      const qtyToProduce = Number(wo.quantity_to_produce);

      // Get BOM lines
      const lines = await trx
        .selectFrom('manufacturing_bom_lines as l')
        .innerJoin('products as p', (join) =>
          join.onRef('p.id', '=', 'l.component_product_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
        )
        .select([
          'l.id',
          'l.component_product_id',
          'l.quantity',
          'l.unit_name',
          'l.unit_multiplier',
          'l.expected_cost',
          'l.waste_percentage',
          'p.name as component_name',
        ])
        .where('l.tenant_id', '=', scope.tenantId)
        .where('l.bom_id', '=', wo.bom_id)
        .execute();

      await lockStockProducts(trx, {
        ...scope,
        productIds: [
          Number(wo.finished_product_id),
          ...lines.map((line) => Number(line.component_product_id)),
          ...(payload.byProducts || []).map((bp) => Number(bp.productId)),
        ],
      });

      const valuedProducts = await trx
        .selectFrom('products')
        .select(['id', 'cost_price'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', 'in', [
          Number(wo.finished_product_id),
          ...lines.map((line) => Number(line.component_product_id)),
          ...(payload.byProducts || []).map((bp) => Number(bp.productId)),
        ])
        .execute();
      const costByProduct = new Map(valuedProducts.map((product) => [Number(product.id), Number(product.cost_price)]));
      let totalCost = 0;

      const bomQuantity = Number(wo.bom_quantity || 1);

      // Book precision for every cost accumulated below. Quantity precision
      // (toFixed(3) on requiredQty) is untouched — quantities are not money.
      const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));

      // Deduct raw materials
      for (const line of [...lines].sort((a, b) => Number(a.component_product_id) - Number(b.component_product_id))) {
        const wastePct = Math.max(0, Math.min(99.9, Number(line.waste_percentage || 0)));
        const wasteFactor = 1 / (1 - wastePct / 100);
        const lineMultiplier = Number(line.unit_multiplier || 1);
        const quantityConsumedInSelectedUnit = Number(line.quantity) * wasteFactor * (qtyToProduce / bomQuantity);
        const requiredQty = roundBaseQty(quantityConsumedInSelectedUnit, lineMultiplier);
        const actualUnitCost = Number(costByProduct.get(Number(line.component_product_id)));
        if (!Number.isFinite(actualUnitCost) || actualUnitCost < 0)
          throw new AppError('Invalid material cost', 'MANUFACTURING_COST_INVALID', 409);
        const lineTotalCost = roundMoney(requiredQty * actualUnitCost, moneyDigits);
        totalCost += lineTotalCost;

        await trx
          .insertInto('manufacturing_wo_consumptions')
          .values({
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            work_order_id: wo.id,
            component_product_id: Number(line.component_product_id),
            quantity_consumed: requiredQty,
            unit_cost: actualUnitCost,
            line_total: lineTotalCost,
          })
          .execute();

        // Phase 1 A8: the consumption row goes through the single writer
        // (INV-PHASE1-A8-PURCHASES-MANUFACTURING-WRITER). The total is the
        // same expression as before — roundMoney(requiredQty * actualUnitCost)
        // — so the stored row is identical. The dead beforeQty preview
        // (assigned, never read) goes away with the hand-written row.
        await consumeTrackedStock(trx, scope, {
          productId: Number(line.component_product_id),
          qty: requiredQty,
          locationId: sourceLocation,
          note: `Consumed by work order #${wo.id}`,
        });
        await recordStockMovement(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          productId: Number(line.component_product_id),
          branchId: null,
          locationId: sourceLocation,
          delta: -requiredQty,
          errorCode: 'INSUFFICIENT_RAW_MATERIAL',
          errorMessage: `لا يوجد رصيد كافٍ من المادة الخام: ${line.component_name}`,
          movementType: 'manufacturing_consumption',
          referenceType: 'manufacturing_work_order',
          referenceId: wo.id,
          reason: 'استهلاك تصنيع',
          note: `أمر إنتاج #${wo.id}`,
          unitCost: actualUnitCost,
          createdBy: auth.userId,
          moneyDigits,
        });
      }

      // Add overhead cost (single shared formula: scaledBomOverhead).
      const totalOverheadCost = scaledBomOverhead(
        Number(wo.overhead_cost || 0),
        qtyToProduce,
        bomQuantity,
        moneyDigits,
      );
      totalCost += totalOverheadCost;

      // Add Work Center Operations & Machine Costs
      if (payload.operations && payload.operations.length > 0) {
        for (const op of payload.operations) {
          // Prompt 8 [I19]: hourly cost always comes from the work
          // center row; a client-supplied hourlyCost is kept in the DTO
          // for legacy payloads and ignored.
          const wc = await trx
            .selectFrom('manufacturing_work_centers')
            .select(['cost_per_hour'])
            .where('id', '=', op.workCenterId)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .executeTakeFirst();
          if (!wc) throw new AppError('Work center not found', 'WORK_CENTER_NOT_FOUND', 404);
          const hourlyCost = Number(wc.cost_per_hour || 0);
          const opTotalCost = roundMoney(Number(op.durationHours || 0) * Number(hourlyCost || 0), moneyDigits);
          totalCost += opTotalCost;

          await trx
            .insertInto('manufacturing_wo_operations')
            .values({
              tenant_id: scope.tenantId,
              account_id: scope.accountId,
              work_order_id: wo.id,
              work_center_id: op.workCenterId,
              operation_name: op.operationName,
              sequence: op.sequence || 1,
              duration_hours: op.durationHours,
              hourly_cost: hourlyCost,
              total_cost: opTotalCost,
              status: 'completed',
              notes: op.notes || null,
            })
            .execute();
        }
      }

      let byProductValue = 0;
      for (const bp of payload.byProducts || []) {
        if (Number(bp.productId) === Number(wo.finished_product_id))
          throw new AppError('Finished product cannot also be a by-product', 'MANUFACTURING_COST_INVALID', 400);
        const value = roundMoney(Number(bp.quantity) * Number(costByProduct.get(Number(bp.productId))), moneyDigits);
        if (!Number.isFinite(value) || value < 0)
          throw new AppError('Invalid by-product valuation', 'MANUFACTURING_COST_INVALID', 400);
        byProductValue += value;
      }
      if (byProductValue > totalCost)
        throw new AppError('By-product value exceeds production cost', 'MANUFACTURING_COST_INVALID', 400);
      totalCost = roundMoney(totalCost, moneyDigits);
      const finishedValue = roundMoney(totalCost - byProductValue, moneyDigits);

      // Add finished product — through the writer (A8). The total stays
      // exactly finishedValue: it is already at book digits, so the
      // writer's roundMoney(|delta| * finishedValue/qtyToProduce) cannot
      // cross a rounding boundary. The GL posting slice reads total_cost
      // off this row, so the spec pins total == finishedValue.
      const fgStockChange = await recordStockMovement(trx, {
        tenantId: scope.tenantId,
        accountId: scope.accountId,
        productId: Number(wo.finished_product_id),
        branchId: null,
        locationId: destinationLocation,
        delta: qtyToProduce,
        movementType: 'manufacturing_production',
        referenceType: 'manufacturing_work_order',
        referenceId: wo.id,
        reason: 'إنتاج تام',
        note: `أمر إنتاج #${wo.id}`,
        unitCost: finishedValue / qtyToProduce,
        createdBy: auth.userId,
        moneyDigits,
      });

      await produceTrackedStock(trx, scope, {
        productId: Number(wo.finished_product_id),
        qty: qtyToProduce,
        locationId: destinationLocation,
        unitCost: finishedValue / qtyToProduce,
        serialPrefix: `MFG-WO-${wo.id}`,
        serials: payload.finishedSerials,
        batchNumber: payload.finishedBatchNumber,
        batchExpiry: payload.finishedBatchExpiry,
        note: `Produced by work order #${wo.id}`,
      });

      // Add by-products if any
      if (payload.byProducts && payload.byProducts.length > 0) {
        for (const bp of [...payload.byProducts].sort((a, b) => Number(a.productId) - Number(b.productId))) {
          const bpQty = Number(bp.quantity || 0);
          if (bpQty <= 0) continue;
          const bpLoc = bp.locationId || destinationLocation;
          // Byproduct row through the writer (A8): same inputs as before,
          // roundMoney(bpQty * cost), so the stored row is identical.
          await recordStockMovement(trx, {
            tenantId: scope.tenantId,
            accountId: scope.accountId,
            productId: Number(bp.productId),
            branchId: null,
            locationId: bpLoc,
            delta: bpQty,
            movementType: 'manufacturing_byproduct',
            referenceType: 'manufacturing_work_order',
            referenceId: wo.id,
            reason: 'منتج ثانوي ناتج عن التصنيع',
            note: `أمر إنتاج #${wo.id} - منتج ثانوي`,
            unitCost: Number(costByProduct.get(Number(bp.productId))),
            createdBy: auth.userId,
            moneyDigits,
          });
          await produceTrackedStock(trx, scope, {
            productId: Number(bp.productId),
            qty: bpQty,
            locationId: bpLoc,
            unitCost: Number(costByProduct.get(Number(bp.productId))),
            serialPrefix: `MFG-WO-${wo.id}-BP${bp.productId}`,
            serials: bp.serials,
            note: `By-product of work order #${wo.id}`,
          });
        }
      }

      await trx
        .updateTable('manufacturing_work_orders')
        .set({
          status: 'done',
          completed_at: new Date(),
          produced_quantity: qtyToProduce,
          total_cost: totalCost,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', id)
        .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
        .execute();

      const fgValuation = await valueStockReceipt(
        trx,
        scope.tenantId,
        Number(wo.finished_product_id),
        fgStockChange.globalAfter,
        qtyToProduce,
        finishedValue,
      );

      await this.accountingPosting.postManufacturingWorkOrder(trx, id, auth);
      if (fgValuation.cogsVariance !== 0) {
        await this.accountingPosting.postNegativeStockCogsVariance(
          trx,
          {
            sourceType: 'manufacturing_work_order',
            sourceId: id,
            docLabel: `WO-${id}`,
            items: [
              {
                productId: Number(wo.finished_product_id),
                cogsVariance: fgValuation.cogsVariance,
                locationId: destinationLocation,
              },
            ],
            locationId: destinationLocation,
          },
          auth,
        );
      }
    });

    await this.audit.log('إنهاء أمر إنتاج', `تم إنهاء أمر إنتاج #${id}`, auth);
    return { ok: true };
  }

  async listWorkCenters(auth: AuthContext) {
    return listWorkCenters(this.db, this.audit, auth);
  }

  async upsertWorkCenter(id: number | null, dto: UpsertWorkCenterDto, auth: AuthContext) {
    return upsertWorkCenter(this.db, this.audit, id, dto, auth);
  }

  async deleteWorkCenter(id: number, auth: AuthContext) {
    return deleteWorkCenter(this.db, this.audit, id, auth);
  }

  async getWorkOrderOperations(workOrderId: number, auth: AuthContext) {
    return getWorkOrderOperations(this.db, this.audit, workOrderId, auth);
  }

  async listUnbuildOrders(auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const rows = await this.db
      .selectFrom('manufacturing_unbuild_orders as u')
      .innerJoin('products as p', (join) =>
        join.onRef('p.id', '=', 'u.product_id').onRef('p.tenant_id', '=', 'u.tenant_id'),
      )
      .select([
        'u.id',
        'u.unbuild_number',
        'u.product_id',
        'p.name as product_name',
        'u.bom_id',
        'u.quantity',
        'u.warehouse_id',
        'u.status',
        'u.total_cost',
        'u.notes',
        'u.created_at',
      ])
      .where(sql<boolean>`u.tenant_id = ${scope.tenantId}`)
      .orderBy('u.created_at', 'desc')
      .execute();

    return { ok: true, unbuildOrders: rows };
  }

  async createUnbuildOrder(payload: CreateUnbuildOrderDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    let unbuildNumber = '';
    let unbuildId = 0;

    // INV-MANUFACTURING-UNBUILD-5190-CAP-ALERT: the transaction is
    // wrapped so a variance over the one-minor-unit cap leaves a
    // review alert behind even though the transaction itself rolls
    // back. The catch is scoped to that one error code only and the
    // alert write is itself guarded: a failed alert must never mask
    // the fail-closed error. The alert goes through the pool-backed
    // audit log, so it survives the rollback.
    try {
      await this.tx.runInTransaction(this.db, async (trx) => {
        const product = await trx
          .selectFrom('products')
          .select(['id', 'name', 'cost_price', 'default_location_id'])
          .where('id', '=', payload.productId)
          .where('is_active', '=', true)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .executeTakeFirst();

        if (!product) {
          throw new AppError('المنتج المراد تفكيكه غير موجود', 'PRODUCT_NOT_FOUND', 404);
        }

        const bom = await trx
          .selectFrom('manufacturing_boms')
          .selectAll()
          .where('id', '=', payload.bomId)
          .where('is_active', '=', true)
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .executeTakeFirst();

        if (!bom) {
          throw new AppError('شجرة المكونات (BOM) غير موجودة', 'BOM_NOT_FOUND', 404);
        }

        // INV-MANUFACTURING-UNBUILD-BOM-BINDING: an unbuild may
        // only use a BOM that belongs to the product being
        // unbuilt. Any active BOM previously satisfied this
        // fetch, so a BOM written for another product silently
        // recovered the wrong components into stock.
        if (Number(bom.product_id) !== Number(payload.productId)) {
          throw new AppError('شجرة المكونات لا تخص المنتج المراد تفكيكه', 'BOM_PRODUCT_MISMATCH', 400);
        }

        const bomLines = await trx
          .selectFrom('manufacturing_bom_lines as l')
          .innerJoin('products as p', (join) =>
            join.onRef('p.id', '=', 'l.component_product_id').onRef('p.tenant_id', '=', 'l.tenant_id'),
          )
          .select([
            'l.id',
            'l.component_product_id',
            'l.quantity',
            'l.unit_multiplier',
            'l.expected_cost',
            'p.name as component_name',
            'p.default_location_id as comp_location_id',
          ])
          .where('l.tenant_id', '=', scope.tenantId)
          .where('l.bom_id', '=', payload.bomId)
          .execute();

        if (!bomLines.length) {
          throw new AppError('شجرة المكونات لا تحتوي على بنود صالحة للتفكيك', 'EMPTY_BOM', 400);
        }

        await lockStockProducts(trx, {
          ...scope,
          productIds: [Number(payload.productId), ...bomLines.map((line) => Number(line.component_product_id))],
        });

        // INV-MANUFACTURING-UNBUILD-JOURNAL: both legs are valued at the
        // LIVE weighted-average cost (products.cost_price), the same
        // source completeWorkOrder uses -- never at the BOM line's stale
        // expected_cost, which is a planning estimate frozen at BOM
        // authoring time. Money is rounded once at book digits.
        const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
        const valuedProducts = await trx
          .selectFrom('products')
          .select(['id', 'cost_price'])
          .where('tenant_id', '=', scope.tenantId)
          .where('id', 'in', [Number(payload.productId), ...bomLines.map((line) => Number(line.component_product_id))])
          .execute();
        const costByProduct = new Map(valuedProducts.map((row) => [Number(row.id), Number(row.cost_price)]));
        const liveUnitCost = (productId: number): number => {
          const cost = costByProduct.get(Number(productId));
          if (cost == null || !Number.isFinite(cost) || cost < 0)
            throw new AppError('Invalid manufacturing cost', 'MANUFACTURING_COST_INVALID', 409);
          return cost;
        };

        const locationId = payload.warehouseId || product.default_location_id || null;
        // Prompt 8 [I20]: unbuild warehouse and component recovery
        // locations are tenant/branch checked before any stock moves.
        await assertManufacturingLocations(trx, scope.tenantId, [
          locationId,
          ...bomLines.map((line) => line.comp_location_id),
        ]);
        const qtyToUnbuild = Number(payload.quantity);
        const bomQty = Number(bom.quantity || 1);
        const fgUnitCost = liveUnitCost(Number(payload.productId));

        // Insert unbuild order first with temporary number to acquire identity
        const tempUnbuildNumber = `UB-TMP-${Date.now()}`;
        const inserted = await trx
          .insertInto('manufacturing_unbuild_orders')
          .values({
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            unbuild_number: tempUnbuildNumber,
            product_id: payload.productId,
            product_name: product.name,
            bom_id: payload.bomId,
            quantity: qtyToUnbuild,
            warehouse_id: locationId || 0,
            status: 'completed',
            total_cost: 0,
            notes: payload.notes || null,
            created_by: auth.userId ? Number(auth.userId) : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();

        unbuildId = Number(inserted.id);
        unbuildNumber = formatDailyDocumentNumber(
          'UB',
          unbuildId,
          new Date(),
          4,
          await getTenantTimezone(trx, scope.tenantId),
        );

        // Unbuild row through the writer (A8): the writer computes the
        // total as roundMoney(qtyToUnbuild * fgUnitCost), the same value
        // the old row stored, so the stored row is identical, and the
        // unbuild journal keeps reading the same total off it.
        await consumeTrackedStock(trx, scope, {
          productId: Number(payload.productId),
          qty: qtyToUnbuild,
          locationId,
          note: `Unbuilt by order #${unbuildNumber}`,
        });
        await recordStockMovement(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          productId: Number(payload.productId),
          branchId: null,
          locationId,
          delta: -qtyToUnbuild,
          errorCode: 'INSUFFICIENT_FINISHED_PRODUCT',
          errorMessage: `لا يتوفر رصيد كافٍ من المنتج التام: ${product.name} للتفكيك`,
          movementType: 'manufacturing_unbuild',
          referenceType: 'manufacturing_unbuild_order',
          referenceId: unbuildId,
          reason: 'تفكيك منتج تام',
          note: `أمر تفكيك #${unbuildNumber}`,
          unitCost: fgUnitCost,
          createdBy: auth.userId,
          moneyDigits,
        });

        let totalRecoveredCost = 0;
        for (const line of [...bomLines].sort(
          (a, b) => Number(a.component_product_id) - Number(b.component_product_id),
        )) {
          const lineMultiplier = Number(line.unit_multiplier || 1);
          const returnQty = roundBaseQty(Number(line.quantity) * (qtyToUnbuild / bomQty), lineMultiplier);
          // Live WAC, not the stale BOM expected_cost; rounded once at
          // book digits like every other manufacturing money line.
          const compUnitCost = liveUnitCost(Number(line.component_product_id));
          const lineCost = roundMoney(returnQty * compUnitCost, moneyDigits);
          totalRecoveredCost += lineCost;

          const compLoc = line.comp_location_id || locationId;
          // Recovery row through the writer (A8): same inputs as before —
          // lineCost = roundMoney(returnQty * compUnitCost).
          await recordStockMovement(trx, {
            tenantId: scope.tenantId,
            accountId: scope.accountId,
            productId: Number(line.component_product_id),
            branchId: null,
            locationId: compLoc,
            delta: returnQty,
            movementType: 'manufacturing_unbuild_recovery',
            referenceType: 'manufacturing_unbuild_order',
            referenceId: unbuildId,
            reason: 'استرجاع مواد خام من تفكيك',
            note: `أمر تفكيك #${unbuildNumber} - استرجاع ${line.component_name}`,
            unitCost: compUnitCost,
            createdBy: auth.userId,
            moneyDigits,
          });
          await produceTrackedStock(trx, scope, {
            productId: Number(line.component_product_id),
            qty: returnQty,
            locationId: compLoc,
            unitCost: compUnitCost,
            serialPrefix: `MFG-UB-${unbuildId}-C${line.component_product_id}`,
            batchExpiry: payload.recoveredBatchExpiry,
            note: `Recovered by unbuild order #${unbuildNumber}`,
          });
        }

        await trx
          .updateTable('manufacturing_unbuild_orders')
          .set({
            unbuild_number: unbuildNumber,
            total_cost: roundMoney(totalRecoveredCost, moneyDigits),
            updated_at: sql`NOW()`,
          })
          .where('id', '=', unbuildId)
          .where('tenant_id', '=', scope.tenantId)
          .execute();

        // The stock move alone used to leave no general-ledger trace.
        // Post the balanced unbuild journal in the SAME transaction, so
        // a missing variance account rolls the whole unbuild back.
        await this.accountingPosting.postManufacturingUnbuildOrder(trx, unbuildId, auth);
      });
    } catch (error: any) {
      if (error instanceof AppError && error.code === 'MANUFACTURING_UNBUILD_VARIANCE_REVIEW_REQUIRED') {
        try {
          await this.audit.log(
            'مراجعة فرق تفكيك مطلوبة',
            `رفض أمر تفكيك المنتج #${payload.productId} (الكمية ${payload.quantity}): ${error.message}`,
            auth,
            { eventCode: 'MANUFACTURING_UNBUILD_VARIANCE_REVIEW_REQUIRED' },
          );
        } catch {
          // The review alert must never mask the fail-closed error.
        }
      }
      throw error;
    }

    await this.audit.log(
      'أمر تفكيك منتج',
      `تم تفكيك ${payload.quantity} من المنتج #${payload.productId} بنجاح (${unbuildNumber})`,
      auth,
    );
    return { ok: true, unbuildId, unbuildNumber, message: 'تم تفكيك المنتج واسترجاع المواد الخام للمخزن بنجاح' };
  }

  async createMtoWorkOrder(payload: CreateMtoWorkOrderDto, auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const bomId = await validateMtoBinding(this.db, scope.tenantId, payload);

    const res = await this.createWorkOrder(
      {
        bomId,
        quantityToProduce: payload.quantityToProduce,
        note: `تصنيع حسب الطلب (MTO) - أمر بيع #${payload.salesOrderId}${payload.notes ? ` - ${payload.notes}` : ''}`,
      },
      auth,
    );

    return {
      ok: true,
      workOrderId: res.workOrderId,
      message: 'تم توليد أمر الشغل للتصنيع حسب الطلب بنجاح',
    };
  }
}
