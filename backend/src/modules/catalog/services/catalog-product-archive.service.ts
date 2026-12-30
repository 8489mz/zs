/**
 * CatalogProductArchiveService — product archive toggle, single-product read,
 * and bulk icon update (slice P7 of catalog-product split).
 * Guards: no clock sites, toFixed2 = 0, inlineRound = 0.
 */

import { Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { invalidateCatalogStorefrontCache } from './catalog-category.service';
import { type RawBuilder } from 'kysely';
import { Database } from '../../../database/database.types';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import { assertActorIsNotLinkedRep } from '../../../common/utils/rep-linked-user.util';
import { assertWriteOffApproval, writeOffUnitValue } from '../../../common/utils/anti-theft-settings.util';
import { InventoryScopeService } from '../../inventory/services/inventory-scope.service';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { applyStockDelta, clearZeroSumLocationDrift } from '../../../common/utils/location-stock-ledger';
import { recordStockMovement, recordStockMovementRow } from '../../../common/utils/stock-movement-writer';
import { assertFashionRemovedStockSafe } from '../engines/fashion-stock-safety.engine';
import { MoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { ProductRow, ProductWriteExecutor, ProductOfferColumnCapabilities } from './catalog-product-types';
import { zeroProductBatchesAndSerials } from './catalog-archive-zero.helper';

export interface CatalogProductArchiveDeps {
  db: Kysely<Database>;
  audit: AuditService;
  inventoryScope: InventoryScopeService;
  accountingPosting?: AccountingPostingService;
  tenantPredicate: (actor: AuthContext, alias?: string) => RawBuilder<boolean>;
  hasPermission: (actor: AuthContext, permission: string) => boolean;
  tenantId: (actor: AuthContext) => string;
  tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };
  canViewCostPrice: (actor: AuthContext) => boolean;
  bookDigits: (executor: ProductWriteExecutor, actor: AuthContext) => Promise<MoneyDigits>;
  getProductOfferColumnCapabilities: () => Promise<ProductOfferColumnCapabilities>;
  resolveScopedStockByProduct: (
    productIds: number[],
    eligibleLocationIds: number[],
    products: Array<Pick<ProductRow, 'id' | 'stock_qty'>>,
    actor: AuthContext,
    isFullCatalog?: boolean,
  ) => Promise<{ stock: Map<string, number>; locations: Map<string, number[]> }>;
  fetchListProductRelations: (
    pagedIds: number[],
    hasMinQty: boolean,
    actor: AuthContext,
  ) => Promise<{
    unitsByProduct: Map<string, Record<string, unknown>[]>;
    offersByProduct: Map<string, Record<string, unknown>[]>;
    pricesByProduct: Map<string, Record<string, unknown>[]>;
  }>;
  mapListProducts: (
    pagedBaseRows: ProductRow[],
    context: {
      canViewCost: boolean;
      scopedLocationId: number | null;
      scopedStockByProduct: Map<string, number>;
      activeLocationsByProduct?: Map<string, number[]>;
      categoriesById?: Record<string, string>;
      suppliersById?: Record<string, string>;
      locationsById?: Record<string, string>;
      unitsByProduct: Map<string, Record<string, unknown>[]>;
      offersByProduct: Map<string, Record<string, unknown>[]>;
      pricesByProduct: Map<string, Record<string, unknown>[]>;
      productIdsWithMovements?: Set<number>;
    },
  ) => Record<string, unknown>[];
}
@Injectable()
export class CatalogProductArchiveService {
  private readonly db: Kysely<Database>;
  private readonly audit: AuditService;
  private readonly inventoryScope: InventoryScopeService;
  private readonly accountingPosting?: AccountingPostingService;
  private readonly tenantPredicate: (actor: AuthContext, alias?: string) => RawBuilder<boolean>;
  private readonly hasPermission: (actor: AuthContext, permission: string) => boolean;
  private readonly tenantId: (actor: AuthContext) => string;
  private readonly tenantFields: (actor: AuthContext) => { tenant_id: string; account_id: string };
  private readonly canViewCostPrice: (actor: AuthContext) => boolean;
  private readonly bookDigits: (executor: ProductWriteExecutor, actor: AuthContext) => Promise<MoneyDigits>;
  private readonly getProductOfferColumnCapabilities: () => Promise<ProductOfferColumnCapabilities>;
  private readonly resolveScopedStockByProduct: (
    productIds: number[],
    eligibleLocationIds: number[],
    products: Array<Pick<ProductRow, 'id' | 'stock_qty'>>,
    actor: AuthContext,
    isFullCatalog?: boolean,
  ) => Promise<{ stock: Map<string, number>; locations: Map<string, number[]> }>;
  private readonly fetchListProductRelations: (
    pagedIds: number[],
    hasMinQty: boolean,
    actor: AuthContext,
  ) => Promise<{
    unitsByProduct: Map<string, Record<string, unknown>[]>;
    offersByProduct: Map<string, Record<string, unknown>[]>;
    pricesByProduct: Map<string, Record<string, unknown>[]>;
  }>;
  private readonly mapListProducts: (
    pagedBaseRows: ProductRow[],
    context: {
      canViewCost: boolean;
      scopedLocationId: number | null;
      scopedStockByProduct: Map<string, number>;
      activeLocationsByProduct?: Map<string, number[]>;
      categoriesById?: Record<string, string>;
      suppliersById?: Record<string, string>;
      locationsById?: Record<string, string>;
      unitsByProduct: Map<string, Record<string, unknown>[]>;
      offersByProduct: Map<string, Record<string, unknown>[]>;
      pricesByProduct: Map<string, Record<string, unknown>[]>;
      productIdsWithMovements?: Set<number>;
    },
  ) => Record<string, unknown>[];
  constructor(deps: CatalogProductArchiveDeps) {
    this.db = deps.db;
    this.audit = deps.audit;
    this.inventoryScope = deps.inventoryScope;
    this.accountingPosting = deps.accountingPosting;
    this.tenantPredicate = deps.tenantPredicate;
    this.hasPermission = deps.hasPermission;
    this.tenantId = deps.tenantId;
    this.tenantFields = deps.tenantFields;
    this.canViewCostPrice = deps.canViewCostPrice;
    this.bookDigits = deps.bookDigits;
    this.getProductOfferColumnCapabilities = deps.getProductOfferColumnCapabilities;
    this.resolveScopedStockByProduct = deps.resolveScopedStockByProduct;
    this.fetchListProductRelations = deps.fetchListProductRelations;
    this.mapListProducts = deps.mapListProducts;
  }
  async toggleProductArchive(
    id: number,
    actor: AuthContext,
    options?: {
      zeroStock?: boolean;
      archiveEntireGroup?: boolean;
      targetActive?: boolean;
      skipStocked?: boolean;
      suppressSideEffects?: boolean;
      managerPin?: string;
    },
  ): Promise<Record<string, unknown>> {
    await assertActorIsNotLinkedRep(this.db, this.tenantId(actor), actor);
    const result = await this.db.transaction().execute(async (trx) => {
      const initialProduct = await trx
        .selectFrom('products')
        .selectAll()
        .where('id', '=', id)
        .where(this.tenantPredicate(actor))
        .executeTakeFirst();
      if (!initialProduct) throw new AppError('Product not found', 'PRODUCT_NOT_FOUND', 404);
      const nextActive =
        options?.targetActive !== undefined ? Boolean(options.targetActive) : !initialProduct.is_active;
      if (options?.targetActive !== undefined && Boolean(initialProduct.is_active) === nextActive) {
        return {
          alreadyInState: true,
          name: initialProduct.name,
          styleCode: initialProduct.style_code,
          nextActive,
          count: 0,
          isFashionGroup: false,
        };
      }

      let targetProductIds = [id];
      const isFashionGroupTarget = Boolean(
        options?.archiveEntireGroup && initialProduct.item_kind === 'fashion' && initialProduct.style_code,
      );

      if (isFashionGroupTarget) {
        const siblings = await trx
          .selectFrom('products')
          .select('id')
          .where('style_code', '=', initialProduct.style_code)
          .where('item_kind', '=', 'fashion')
          .where('is_active', '=', initialProduct.is_active)
          .where(this.tenantPredicate(actor))
          .execute();
        targetProductIds = siblings.map((s) => Number(s.id));
      }

      // Canonical lock order: sort product IDs ascending to prevent deadlocks
      targetProductIds.sort((a, b) => a - b);

      const targetProducts = await trx
        .selectFrom('products')
        .selectAll()
        .where('id', 'in', targetProductIds)
        .where(this.tenantPredicate(actor))
        .orderBy('id', 'asc')
        .forUpdate()
        .execute();

      if (!targetProducts.length) {
        throw new AppError('Product not found', 'PRODUCT_NOT_FOUND', 404);
      }

      if (!nextActive) {
        // Fetch active fallback warehouse once for the tenant
        let fallbackLocationId: number | null = null;
        const activeLoc = await trx
          .selectFrom('stock_locations')
          .select('id')
          .where('is_active', '=', true)
          .where((eb) => eb.or([eb('location_type', 'is', null), eb('location_type', '!=', 'in_transit')]))
          .where(this.tenantPredicate(actor))
          .limit(1)
          .executeTakeFirst();
        if (activeLoc?.id) fallbackLocationId = Number(activeLoc.id);

        // Archive zeroing is a write-off: the anti-theft gate sees
        // the RUNNING total across every product in this call (a
        // whole fashion group cannot slice under the threshold), and
        // one verified approval covers the rest of the call. The
        // zeroing itself is never blocked by fashion reconciliation
        // (allowMismatchForZeroing below) — only by this money gate.
        let zeroingApprovedById: number | null = null;
        let zeroingApproved = false;

        for (const product of targetProducts) {
          if (options?.skipStocked && Math.abs(Number(product.stock_qty || 0)) > 0.0001) {
            throw new AppError(
              `تم تخطي الصنف (${product.name}) لوجود رصيد مخزني (${Number(product.stock_qty || 0)})`,
              'PRODUCT_HAS_STOCK_SKIPPED',
              409,
            );
          }

          const locReservedOrNonZero = await trx
            .selectFrom('product_location_stock')
            .select(['qty', 'reserved_qty'])
            .where('product_id', '=', product.id)
            .where(this.tenantPredicate(actor))
            .execute();
          const hasLocationReservations = locReservedOrNonZero.some(
            (r) => Math.abs(Number(r.reserved_qty || 0)) > 0.0001,
          );
          if (Math.abs(Number(product.reserved_qty || 0)) > 0.0001 || hasLocationReservations) {
            throw new AppError(
              targetProducts.length > 1
                ? `لا يمكن أرشفة الصنف (${product.name}) لوجود كميات محجوزة في طلبيات معلقة. أتمم الطلبيات أولاً.`
                : 'لا يمكن أرشفة صنف عليه كميات محجوزة في طلبيات معلقة. أتمم الطلبيات أولاً.',
              'PRODUCT_HAS_RESERVATIONS',
              409,
            );
          }

          const hasAnyStockBalance =
            Math.abs(Number(product.stock_qty || 0)) > 0.0001 ||
            locReservedOrNonZero.some((r) => Math.abs(Number(r.qty || 0)) > 0.0001);
          if (!options?.zeroStock && hasAnyStockBalance) {
            throw new AppError(
              `لا يمكن أرشفة الصنف (${product.name}) لوجود رصيد مخزني غير صفري (${Number(product.stock_qty || 0)}). يرجى تصفير الرصيد عبر خيار التصفير عند الأرشفة أو تسوية مخزنية معتمدة أولاً.`,
              'PRODUCT_HAS_STOCK',
              409,
            );
          }

          if (options?.zeroStock && hasAnyStockBalance) {
            if (!this.hasPermission(actor, 'canAdjustInventory')) {
              throw new AppError(
                'Stock zeroing requires canAdjustInventory permission',
                'INVENTORY_ADJUSTMENT_FORBIDDEN',
                403,
              );
            }
            const { unitValue, valueKnown } = writeOffUnitValue(product.cost_price, product.retail_price);
            const positiveLocQty = locReservedOrNonZero.reduce((sum, r) => sum + Math.max(0, Number(r.qty || 0)), 0);
            const zeroedQty = Math.max(positiveLocQty, Math.max(0, Number(product.stock_qty || 0)));
            // Per-product slice only: the cumulative gate's prior sum
            // already includes earlier products' movements from this
            // same transaction, so a running total would double-count.
            if (!zeroingApproved) {
              const approval = await assertWriteOffApproval(trx, {
                tenantId: this.tenantId(actor),
                auth: actor,
                lossValue: zeroedQty * unitValue,
                hasLoss: zeroedQty > 0,
                valueKnown,
                managerPin: options?.managerPin,
                requiredMsg: 'تصفير رصيد الصنف عند الأرشفة يتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
                requiredCode: 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
                passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد تصفير الأرشفة يتطلب كلمة مرور حساب مدير محدد',
                passwordOnlyCode: 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
              });
              if (approval.required) {
                zeroingApproved = true;
                zeroingApprovedById = approval.approvedById;
              }
            }
            if (typeof this.accountingPosting?.assertPeriodOpen === 'function') {
              await this.accountingPosting.assertPeriodOpen(trx, this.tenantId(actor), new Date(), []);
            }
            const locStocks = await trx
              .selectFrom('product_location_stock')
              .selectAll()
              .where('product_id', '=', product.id)
              .where(sql<boolean>`abs(coalesce(qty, 0)) > 0.0001`)
              .where(this.tenantPredicate(actor))
              .execute();
            assertFashionRemovedStockSafe(product, locStocks, undefined, { allowMismatchForZeroing: true });
            for (const locStock of locStocks) {
              if (locStock.location_id != null)
                await this.inventoryScope.assertLocationScope(Number(locStock.location_id), actor, false, 'write', trx);
            }

            const unitCost = Number(product.cost_price || 0);
            const bookDigits = await this.bookDigits(trx, actor);

            if (locStocks.length > 0) {
              for (const ls of locStocks) {
                const qtyToZero = Number(ls.qty || 0);
                if (Math.abs(qtyToZero) <= 0.0001) continue;

                const rawLocId = ls.location_id != null && Number(ls.location_id) > 0 ? Number(ls.location_id) : null;
                // Phase 1 A9 (INV-PHASE1-A9-REMAINING-WRITER): deduct/add through unified row-writer.
                const movement = await recordStockMovement(trx, {
                  productId: Number(product.id),
                  locationId: rawLocId,
                  branchId: ls.branch_id ? Number(ls.branch_id) : undefined,
                  delta: -qtyToZero,
                  tenantId: this.tenantId(actor),
                  accountId: actor.accountId,
                  disableAutoDrain: true,
                  allowNegative: true,
                  movementType: qtyToZero > 0 ? 'deduct' : 'add',
                  referenceType: 'inventory_adjustment',
                  referenceId: product.id,
                  reason: 'archive_stock_zeroing',
                  note: `تسوية وتصفير رصيد الصنف (${product.name}) عند الأرشفة والتعطيل`,
                  unitCost,
                  moneyDigits: bookDigits,
                  createdBy: actor.userId,
                  approvedBy: zeroingApprovedById,
                });

                if (movement.movementId && this.accountingPosting) {
                  await this.accountingPosting.postInventoryAdjustment(trx, movement.movementId, actor);
                }
              }
            } else {
              const globalQty = Number(product.stock_qty || 0);
              const effectiveLocId = product.default_location_id
                ? Number(product.default_location_id)
                : fallbackLocationId;

              // Phase 1 A9: global-basis zeroing row (before_qty = globalQty, after_qty = 0).
              await applyStockDelta(trx, {
                productId: Number(product.id),
                locationId: effectiveLocId || null,
                delta: -globalQty,
                tenantId: this.tenantId(actor),
                accountId: actor.accountId,
                disableAutoDrain: true,
                allowNegative: true,
              });
              const movementId = await recordStockMovementRow(trx, {
                productId: Number(product.id),
                locationId: effectiveLocId || null,
                delta: -globalQty,
                beforeQty: globalQty,
                afterQty: 0,
                tenantId: this.tenantId(actor),
                accountId: this.tenantFields(actor).account_id,
                movementType: globalQty > 0 ? 'deduct' : 'add',
                referenceType: 'inventory_adjustment',
                referenceId: product.id,
                reason: 'archive_stock_zeroing',
                note: `تسوية وتصفير رصيد الصنف (${product.name}) عند الأرشفة والتعطيل`,
                unitCost,
                moneyDigits: bookDigits,
                createdBy: actor.userId,
                approvedBy: zeroingApprovedById,
              });

              if (movementId && this.accountingPosting) {
                await this.accountingPosting.postInventoryAdjustment(trx, movementId, actor);
              }
            }

            if (locStocks.length > 0) {
              const sumAdjusted = locStocks.reduce((sum, ls) => sum + Number(ls.qty || 0), 0);
              const remainingGlobal = Number(product.stock_qty || 0) - sumAdjusted;
              if (Math.abs(remainingGlobal) > 0.0001) {
                // Phase 1 A9: residual global-basis row (before_qty = remainingGlobal, after_qty = 0).
                await applyStockDelta(trx, {
                  productId: Number(product.id),
                  locationId: fallbackLocationId || null,
                  delta: -remainingGlobal,
                  tenantId: this.tenantId(actor),
                  accountId: actor.accountId,
                  disableAutoDrain: true,
                  allowNegative: true,
                });

                const movementId = await recordStockMovementRow(trx, {
                  productId: Number(product.id),
                  locationId: fallbackLocationId || null,
                  delta: -remainingGlobal,
                  beforeQty: remainingGlobal,
                  afterQty: 0,
                  tenantId: this.tenantId(actor),
                  accountId: this.tenantFields(actor).account_id,
                  movementType: remainingGlobal > 0 ? 'deduct' : 'add',
                  referenceType: 'inventory_adjustment',
                  referenceId: product.id,
                  reason: 'archive_stock_zeroing',
                  note: `تسوية وتصفير رصيد الصنف (${product.name}) عند الأرشفة والتعطيل`,
                  unitCost,
                  moneyDigits: bookDigits,
                  createdBy: actor.userId,
                  approvedBy: zeroingApprovedById,
                });

                if (movementId && this.accountingPosting) {
                  await this.accountingPosting.postInventoryAdjustment(trx, movementId, actor);
                }
              }
            }

            await trx
              .updateTable('products')
              .set({ catalog_updated_at: sql`NOW()`, updated_at: sql`NOW()` })
              .where('id', '=', product.id)
              .where(this.tenantPredicate(actor))
              .execute();

            await clearZeroSumLocationDrift(trx, {
              tenantId: this.tenantId(actor),
              accountId: actor.accountId,
              productId: Number(product.id),
            });
          }
          // Prompt 6 [I15]: batches/serials zero even if balance already 0.
          if (options?.zeroStock) await zeroProductBatchesAndSerials(trx, this.tenantId(actor), Number(product.id));
        }
      } else {
        // Re-activating: check collisions
        for (const product of targetProducts) {
          const taken = await trx
            .selectFrom('products')
            .select('id')
            .where('id', 'not in', targetProductIds)
            .where('is_active', '=', true)
            .where(this.tenantPredicate(actor))
            .where((eb) =>
              eb.or([
                sql<boolean>`LOWER(name) = ${String(product.name || '').toLowerCase()}`,
                ...(product.barcode ? [sql<boolean>`LOWER(barcode) = ${String(product.barcode).toLowerCase()}`] : []),
                ...(product.sku ? [sql<boolean>`LOWER(sku) = ${String(product.sku).toLowerCase()}`] : []),
              ]),
            )
            .executeTakeFirst();
          if (taken) {
            throw new AppError(
              `لا يمكن إعادة تنشيط الصنف (${product.name}): الاسم أو الباركود أو SKU مستخدم بالفعل`,
              'PRODUCT_IDENTITY_CONFLICT',
              409,
            );
          }

          if (product.item_kind === 'fashion' && product.style_code) {
            const duplicate = await trx
              .selectFrom('products')
              .select('id')
              .where('id', 'not in', targetProductIds)
              .where('style_code', '=', product.style_code)
              .where('item_kind', '=', 'fashion')
              .where('is_active', '=', true)
              .where(this.tenantPredicate(actor))
              .where(sql`LOWER(COALESCE(color, ''))`, '=', String(product.color || '').toLowerCase())
              .where(sql`LOWER(COALESCE(size, ''))`, '=', String(product.size || '').toLowerCase())
              .executeTakeFirst();
            if (duplicate) {
              throw new AppError(
                `اللون والمقاس للصنف (${product.name}) موجودان بالفعل في هذا الموديل النشط`,
                'VARIANT_EXISTS',
                409,
              );
            }
          }
        }
      }

      await trx
        .updateTable('products')
        .set({ is_active: nextActive, catalog_updated_at: sql`NOW()`, updated_at: sql`NOW()` })
        .where('id', 'in', targetProductIds)
        .where(this.tenantPredicate(actor))
        .execute();

      return {
        alreadyInState: false,
        name: initialProduct.name,
        styleCode: initialProduct.style_code,
        nextActive,
        count: targetProducts.length,
        isFashionGroup: isFashionGroupTarget && targetProducts.length > 1,
      };
    });

    if (!result.alreadyInState && !options?.suppressSideEffects) {
      await invalidateCatalogStorefrontCache();
      const actionLabel = result.nextActive
        ? result.isFashionGroup
          ? 'تنشيط موديل كامل'
          : 'تنشيط صنف'
        : result.isFashionGroup
          ? 'أرشفة موديل كامل'
          : 'أرشفة صنف';

      const auditLabel = result.isFashionGroup
        ? `${result.nextActive ? 'تم تنشيط' : 'تم أرشفة'} كامل موديل (${result.name} - كود ${result.styleCode}) بعدد ${result.count} متغيرات بواسطة ${actor.username}`
        : `${result.nextActive ? 'تم تنشيط' : 'تم أرشفة'} الصنف ${result.name} (#${id}) بواسطة ${actor.username}`;

      await this.audit.log(actionLabel, auditLabel, actor);
    }

    const message = result.alreadyInState
      ? result.nextActive
        ? 'الصنف نشط بالفعل'
        : 'الصنف مؤرشف بالفعل'
      : result.isFashionGroup
        ? result.nextActive
          ? `تم تنشيط الموديل بالكامل بنجاح (${result.count} صنف/متغير)`
          : `تم أرشفة وتعطيل الموديل بالكامل بنجاح (${result.count} صنف/متغير)`
        : result.nextActive
          ? 'تم تنشيط الصنف بنجاح وإعادته لدليل الأصناف النشطة'
          : 'تم أرشفة وتعطيل الصنف بنجاح';

    return {
      ok: true,
      id,
      isActive: result.nextActive,
      count: result.count,
      alreadyInState: Boolean(result.alreadyInState),
      message,
    };
  }

  async bulkArchiveProducts(
    payload: {
      productIds: number[];
      targetActive: boolean;
      zeroStock?: boolean;
      skipStocked?: boolean;
      managerPin?: string;
    },
    actor: AuthContext,
  ): Promise<Record<string, unknown>> {
    await assertActorIsNotLinkedRep(this.db, this.tenantId(actor), actor);
    const ids = Array.from(
      new Set((payload.productIds || []).map((entry) => Number(entry)).filter((n) => Number.isInteger(n) && n > 0)),
    ).sort((a, b) => a - b);

    if (!ids.length) {
      throw new AppError('يرجى تحديد صنف واحد على الأقل للتنفيذ.', 'PRODUCT_IDS_REQUIRED', 400);
    }

    const targetActive = Boolean(payload.targetActive);
    const zeroStock = !targetActive && Boolean(payload.zeroStock);
    const skipStocked = !targetActive && Boolean(payload.skipStocked) && !zeroStock;

    if (zeroStock && !this.hasPermission(actor, 'canAdjustInventory')) {
      throw new AppError(
        'تصفير أرصدة المخزون عند الأرشفة يتطلب صلاحية تسوية المخزون (canAdjustInventory).',
        'INVENTORY_ADJUSTMENT_FORBIDDEN',
        403,
      );
    }

    const existingRows = await this.db
      .selectFrom('products')
      .select(['id', 'name', 'stock_qty', 'cost_price', 'retail_price', 'is_active'])
      .where(sql<boolean>`id = ANY(${ids}::bigint[])`)
      .where(this.tenantPredicate(actor))
      .execute();

    // Bulk zeroing passes the anti-theft gate on the SUM across the
    // whole call before anything is archived, so many small products
    // cannot slice under the threshold; each toggle below re-checks
    // its own product with the same credential.
    if (zeroStock) {
      // Measure each product at max(global, positive location sum) —
      // the same quantity the single-archive gate uses — so a location
      // balance above the global one cannot slice under the threshold.
      const locationRows = await this.db
        .selectFrom('product_location_stock')
        .select(['product_id', 'qty'])
        .where(sql<boolean>`product_id = ANY(${ids}::bigint[])`)
        .where('tenant_id', '=', this.tenantId(actor))
        .execute();
      const positiveLocationQtyByProduct = new Map<number, number>();
      for (const locRow of locationRows) {
        const productId = Number(locRow.product_id);
        positiveLocationQtyByProduct.set(
          productId,
          (positiveLocationQtyByProduct.get(productId) || 0) + Math.max(0, Number(locRow.qty || 0)),
        );
      }
      let lossValue = 0;
      let valueKnown = true;
      let hasLoss = false;
      for (const row of existingRows) {
        if (!row.is_active) continue;
        const qty = Math.max(
          Math.max(0, Number(row.stock_qty || 0)),
          positiveLocationQtyByProduct.get(Number(row.id)) || 0,
        );
        if (qty <= 0) continue;
        hasLoss = true;
        const value = writeOffUnitValue(row.cost_price, row.retail_price);
        if (!value.valueKnown) valueKnown = false;
        lossValue += qty * value.unitValue;
      }
      await this.db.transaction().execute((trx) =>
        assertWriteOffApproval(trx, {
          tenantId: this.tenantId(actor),
          auth: actor,
          lossValue,
          hasLoss,
          valueKnown,
          managerPin: payload.managerPin,
          requiredMsg: 'تصفير أرصدة الأصناف عند الأرشفة الجماعية يتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
          requiredCode: 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
          passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد تصفير الأرشفة يتطلب كلمة مرور حساب مدير محدد',
          passwordOnlyCode: 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
        }),
      );
    }
    const nameById = new Map<number, string>(
      existingRows.map((row) => [Number(row.id), String(row.name || `#${row.id}`)]),
    );

    const succeededIds: number[] = [];
    const skipped: Array<{ id: number; name: string; code: string; reason: string }> = [];
    const failed: Array<{ id: number; name: string; code: string; reason: string }> = [];

    for (const productId of ids) {
      const productName = nameById.get(productId) || `#${productId}`;
      try {
        const res = await this.toggleProductArchive(productId, actor, {
          targetActive,
          zeroStock,
          skipStocked,
          archiveEntireGroup: false,
          suppressSideEffects: true,
          managerPin: payload.managerPin,
        });
        if (res.alreadyInState) {
          skipped.push({
            id: productId,
            name: productName,
            code: 'ALREADY_IN_STATE',
            reason: targetActive ? 'نشط بالفعل' : 'مؤرشف بالفعل',
          });
        } else {
          succeededIds.push(productId);
        }
      } catch (err: any) {
        const code = String(err?.code || 'ARCHIVE_FAILED');
        const reason = String(err?.message || (targetActive ? 'تعذر تنشيط الصنف' : 'تعذر أرشفة الصنف'));
        if (code === 'PRODUCT_HAS_STOCK_SKIPPED') {
          skipped.push({ id: productId, name: productName, code, reason });
        } else {
          failed.push({ id: productId, name: productName, code, reason });
        }
      }
    }

    if (succeededIds.length > 0) {
      await invalidateCatalogStorefrontCache();
      const actionLabel = targetActive ? 'تنشيط أصناف جماعي' : 'أرشفة أصناف جماعية';
      const modeNote = !targetActive && zeroStock ? ' (مع تصفير الأرصدة)' : '';
      await this.audit.log(
        actionLabel,
        `${targetActive ? 'تم تنشيط' : 'تمت أرشفة'} ${succeededIds.length} صنف${modeNote} من أصل ${ids.length} صنف محدد بواسطة ${actor.username}`,
        actor,
      );
    }

    const verb = targetActive ? 'تنشيط' : 'أرشفة';
    let message: string;
    if (succeededIds.length > 0 && failed.length === 0 && skipped.length === 0) {
      message = `تم ${verb} ${succeededIds.length} صنف بنجاح.`;
    } else if (succeededIds.length > 0) {
      const parts = [`تم ${verb} ${succeededIds.length} صنف`];
      if (skipped.length > 0) parts.push(`تم تخطي ${skipped.length}`);
      if (failed.length > 0) parts.push(`تعذر ${failed.length}`);
      message = parts.join(' · ');
    } else if (skipped.length > 0 && failed.length === 0) {
      message = `لم يتم تعديل أي صنف (تم تخطي ${skipped.length} صنف).`;
    } else {
      message = failed[0]?.reason || `تعذر ${verb} الأصناف المحددة.`;
    }

    return {
      ok: true,
      targetActive,
      processed: succeededIds.length,
      succeededIds,
      skippedCount: skipped.length,
      failedCount: failed.length,
      skipped,
      failed,
      message,
    };
  }

  async bulkAssignProducts(
    payload: {
      productIds: number[];
      categoryId?: number;
      supplierId?: number;
      clearSupplier?: boolean;
    },
    actor: AuthContext,
  ): Promise<{ ok: boolean; updated: number; message: string }> {
    await assertActorIsNotLinkedRep(this.db, this.tenantId(actor), actor);
    const ids = Array.from(
      new Set((payload.productIds || []).map((entry) => Number(entry)).filter((n) => Number.isInteger(n) && n > 0)),
    );
    if (!ids.length) {
      throw new AppError('يرجى تحديد صنف واحد على الأقل.', 'PRODUCT_IDS_REQUIRED', 400);
    }

    const hasCategory = payload.categoryId !== undefined && Number(payload.categoryId) > 0;
    const hasSupplier = !payload.clearSupplier && payload.supplierId !== undefined && Number(payload.supplierId) > 0;
    const clearSupplier = Boolean(payload.clearSupplier);

    if (!hasCategory && !hasSupplier && !clearSupplier) {
      throw new AppError('يرجى اختيار القسم أو المورد المطلوب تطبيقه على الأصناف المحددة.', 'BULK_ASSIGN_EMPTY', 400);
    }

    const categoryId = hasCategory ? Number(payload.categoryId) : undefined;
    const supplierId = hasSupplier ? Number(payload.supplierId) : undefined;

    let categoryName = '';
    if (categoryId !== undefined) {
      const cat = await this.db
        .selectFrom('product_categories')
        .select(['id', 'name'])
        .where('id', '=', categoryId)
        .where('is_active', '=', true)
        .where(this.tenantPredicate(actor))
        .executeTakeFirst();
      if (!cat) throw new AppError('القسم المختار غير موجود أو معطّل.', 'CATEGORY_NOT_FOUND', 404);
      categoryName = String(cat.name || '');
    }

    let supplierName = '';
    if (supplierId !== undefined) {
      const sup = await this.db
        .selectFrom('suppliers')
        .select(['id', 'name'])
        .where('id', '=', supplierId)
        .where('is_active', '=', true)
        .where(this.tenantPredicate(actor))
        .executeTakeFirst();
      if (!sup) throw new AppError('المورد المختار غير موجود أو معطّل.', 'SUPPLIER_NOT_FOUND', 404);
      supplierName = String(sup.name || '');
    }

    const updatedRows = await this.db.transaction().execute(async (trx) => {
      return trx
        .updateTable('products')
        .set({
          ...(categoryId !== undefined ? { category_id: categoryId } : {}),
          ...(clearSupplier ? { supplier_id: null } : supplierId !== undefined ? { supplier_id: supplierId } : {}),
          catalog_updated_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .where(sql<boolean>`id = ANY(${ids}::bigint[])`)
        .where(this.tenantPredicate(actor))
        .returning('id')
        .execute();
    });

    const updated = updatedRows.length;
    if (updated > 0) {
      await invalidateCatalogStorefrontCache();
      const details: string[] = [];
      if (categoryId !== undefined) details.push(`القسم: ${categoryName || `#${categoryId}`}`);
      if (clearSupplier) details.push('إزالة المورد');
      else if (supplierId !== undefined) details.push(`المورد: ${supplierName || `#${supplierId}`}`);
      await this.audit.log(
        'تحديث جماعي للأصناف',
        `تم تحديث ${updated} صنف (${details.join(' · ')}) بواسطة ${actor.username}`,
        actor,
      );
    }

    return {
      ok: true,
      updated,
      message: updated > 0 ? `تم تحديث ${updated} صنف بنجاح.` : 'لم يتم العثور على أصناف مطابقة للتحديث.',
    };
  }

  async bulkGenerateBarcodes(
    payload: { productIds: number[]; prefix?: string; onlyMissing?: boolean },
    actor: AuthContext,
  ): Promise<{
    ok: boolean;
    updated: number;
    skipped: number;
    generated: Array<{ id: number; name: string; barcode: string }>;
    message: string;
  }> {
    await assertActorIsNotLinkedRep(this.db, this.tenantId(actor), actor);
    const ids = Array.from(
      new Set((payload.productIds || []).map((entry) => Number(entry)).filter((n) => Number.isInteger(n) && n > 0)),
    ).sort((a, b) => a - b);

    if (!ids.length) {
      throw new AppError('يرجى تحديد صنف واحد على الأقل لتوليد الباركود.', 'PRODUCT_IDS_REQUIRED', 400);
    }

    const onlyMissing = payload.onlyMissing !== false;
    const rawPrefix = String(payload.prefix || '').trim();
    const cleanPrefix = rawPrefix.toUpperCase() === 'ZS' ? '' : rawPrefix.replace(/[^A-Za-z0-9-]/g, '').slice(0, 6);
    const isNumericPrefix = /^\d+$/.test(cleanPrefix);

    const [targetProducts, existingProductBarcodes, existingUnitBarcodes] = await Promise.all([
      this.db
        .selectFrom('products')
        .select(['id', 'name', 'barcode'])
        .where(sql<boolean>`id = ANY(${ids}::bigint[])`)
        .where(this.tenantPredicate(actor))
        .orderBy('id', 'asc')
        .execute(),
      this.db
        .selectFrom('products')
        .select('barcode')
        .where('barcode', 'is not', null)
        .where(this.tenantPredicate(actor))
        .execute(),
      this.db
        .selectFrom('product_units')
        .select('barcode')
        .where('barcode', 'is not', null)
        .where(this.tenantPredicate(actor))
        .execute(),
    ]);

    const usedBarcodes = new Set<string>();
    for (const row of existingProductBarcodes) {
      const code = String(row.barcode || '')
        .trim()
        .toLowerCase();
      if (code) usedBarcodes.add(code);
    }
    for (const row of existingUnitBarcodes) {
      const code = String(row.barcode || '')
        .trim()
        .toLowerCase();
      if (code) usedBarcodes.add(code);
    }

    const randomDigits = (length: number, noLeadingZero: boolean): string => {
      let out = '';
      for (let i = 0; i < length; i += 1) {
        const minDigit = i === 0 && noLeadingZero ? 1 : 0;
        out += String(minDigit + Math.floor(Math.random() * (10 - minDigit)));
      }
      return out;
    };

    const nextUniqueBarcode = (): string => {
      for (let attempt = 0; attempt < 500; attempt += 1) {
        let candidate = '';
        if (!cleanPrefix) {
          candidate = randomDigits(8, true);
        } else if (isNumericPrefix) {
          const needed = Math.max(4, 8 - cleanPrefix.length);
          const evenPad = (cleanPrefix.length + needed) % 2 === 0 ? needed : needed + 1;
          candidate = `${cleanPrefix}${randomDigits(evenPad, false)}`;
        } else {
          candidate = `${cleanPrefix}${randomDigits(6, false)}`;
        }
        const key = candidate.toLowerCase();
        if (!usedBarcodes.has(key)) {
          usedBarcodes.add(key);
          return candidate;
        }
      }
      let seq = Number(String(Date.now()).slice(-8));
      while (usedBarcodes.has(`${cleanPrefix}${seq}`.toLowerCase())) {
        seq += 1;
      }
      const fallback = cleanPrefix ? `${cleanPrefix}${seq}` : `2${String(seq).padStart(7, '0').slice(-7)}`;
      usedBarcodes.add(fallback.toLowerCase());
      return fallback;
    };

    const generated: Array<{ id: number; name: string; barcode: string }> = [];
    let skipped = 0;

    await this.db.transaction().execute(async (trx) => {
      for (const product of targetProducts) {
        const currentBarcode = String(product.barcode || '').trim();
        if (onlyMissing && currentBarcode) {
          skipped += 1;
          continue;
        }
        const productId = Number(product.id);
        const candidate = nextUniqueBarcode();

        await trx
          .updateTable('products')
          .set({ barcode: candidate, catalog_updated_at: sql`NOW()`, updated_at: sql`NOW()` })
          .where('id', '=', productId)
          .where(this.tenantPredicate(actor))
          .execute();

        await trx
          .updateTable('product_units')
          .set({ barcode: candidate, updated_at: sql`NOW()` })
          .where('product_id', '=', productId)
          .where('is_base_unit', '=', true)
          .where(this.tenantPredicate(actor))
          .where((eb) => eb.or([eb('barcode', 'is', null), sql<boolean>`TRIM(barcode) = ''`]))
          .execute();

        generated.push({ id: productId, name: String(product.name || `#${productId}`), barcode: candidate });
      }
    });

    if (generated.length > 0) {
      await invalidateCatalogStorefrontCache();
      await this.audit.log(
        'توليد باركود جماعي',
        `تم توليد باركود تلقائي لعدد ${generated.length} صنف${skipped > 0 ? ` (تم تخطي ${skipped} لديها باركود بالفعل)` : ''} بواسطة ${actor.username}`,
        actor,
      );
    }

    const message =
      generated.length > 0
        ? skipped > 0
          ? `تم توليد باركود لعدد ${generated.length} صنف، وتخطي ${skipped} صنف لديه باركود بالفعل.`
          : `تم توليد باركود تلقائي لعدد ${generated.length} صنف بنجاح.`
        : 'جميع الأصناف المحددة لديها باركود مسجل بالفعل.';

    return { ok: true, updated: generated.length, skipped, generated, message };
  }

  async getProduct(id: number, actor: AuthContext): Promise<Record<string, unknown>> {
    const canViewCost = this.canViewCostPrice(actor);
    const offerCapabilities = await this.getProductOfferColumnCapabilities();

    const product = await this.db
      .selectFrom('products')
      .leftJoin('manufacturing_boms as b', (join) =>
        join
          .onRef('b.product_id', '=', 'products.id')
          .onRef('b.tenant_id', '=', 'products.tenant_id')
          .on('b.is_active', '=', true),
      )
      .leftJoin('stock_locations as sl', (join) =>
        join.onRef('sl.id', '=', 'products.default_location_id').on(this.tenantPredicate(actor, 'sl')),
      )
      .select([
        'products.id',
        'products.name',
        'products.name_en',
        'products.barcode',
        'products.sku',
        'products.catalog_updated_at',
        'products.item_type',
        'products.item_kind',
        'products.style_code',
        'products.color',
        'products.size',
        'products.bin_location',
        'products.track_serials',
        'products.category_id',
        'products.supplier_id',
        'products.cost_price',
        'products.retail_price',
        'products.wholesale_price',
        'products.credit_price',
        'products.consumer_price',
        'products.min_selling_price',
        'products.stock_qty',
        'products.min_stock_qty',
        'sl.id as default_location_id',
        'products.notes',
        'products.metadata',
        'b.id as bom_id',
        'sl.name as default_location_name',
        'products.is_active',
        'products.calories',
        'products.allergens',
        'products.is_spicy',
        'products.is_vegetarian',
        'products.is_gluten_free',
      ])
      .where('products.id', '=', id)
      .where(this.tenantPredicate(actor, 'products'))
      .executeTakeFirst();

    if (!product) throw new AppError('Product not found', 'PRODUCT_NOT_FOUND', 404);

    const productIds = [Number(product.id)];
    const relations = await this.fetchListProductRelations(productIds, offerCapabilities.hasMinQty, actor);
    const scopedStockResult = await this.resolveScopedStockByProduct(productIds, [], [product], actor);

    const mapped = this.mapListProducts([product], {
      canViewCost,
      scopedLocationId: null,
      scopedStockByProduct: scopedStockResult.stock,
      activeLocationsByProduct: scopedStockResult.locations,
      unitsByProduct: relations.unitsByProduct,
      offersByProduct: relations.offersByProduct,
      pricesByProduct: relations.pricesByProduct,
    });

    return mapped[0];
  }

  async bulkUpdateIcons(
    updates: Array<{ id: number; icon: string }>,
    actor: AuthContext,
  ): Promise<{ ok: boolean; updated: number }> {
    await assertActorIsNotLinkedRep(this.db, this.tenantId(actor), actor);
    if (!updates || !updates.length) return { ok: true, updated: 0 };
    let count = 0;
    await this.db.transaction().execute(async (trx) => {
      for (const update of updates) {
        const prod = await trx
          .selectFrom('products')
          .select(['id', 'metadata'])
          .where('id', '=', Number(update.id))
          .where(this.tenantPredicate(actor))
          .executeTakeFirst();
        if (!prod) continue;

        let meta: Record<string, any> = {};
        if (typeof prod.metadata === 'string') {
          try {
            meta = JSON.parse(prod.metadata);
          } catch {}
        } else if (prod.metadata && typeof prod.metadata === 'object') {
          meta = { ...(prod.metadata as Record<string, any>) };
        }

        if (!update.icon || !String(update.icon).trim()) {
          delete meta.icon;
        } else {
          meta.icon = String(update.icon).trim();
        }

        await trx
          .updateTable('products')
          .set({ metadata: Object.keys(meta).length ? JSON.stringify(meta) : null })
          .where('id', '=', Number(update.id))
          .where(this.tenantPredicate(actor))
          .execute();
        count++;
      }
    });

    return { ok: true, updated: count };
  }
}
