import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsInt, IsNumber, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { Kysely, Transaction, sql } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { normalizeArabicSearch } from '../../../common/utils/arabic-search.util';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import { setScopedStockQty } from '../../../common/utils/location-stock-ledger';
import { recordStockMovementRow } from '../../../common/utils/stock-movement-writer';
import { AppError } from '../../../common/errors/app-error';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { InventoryScopeService } from './inventory-scope.service';
import { assertUntrackedStockMutation } from '../helpers/inventory-tracked-stock.helper';
import {
  assertBinAndProductActive,
  assertBinLocation,
  assertCanAdjustInventory,
  validateBinCapacity,
} from '../helpers/warehouse-bins-validation.helper';
import { assertQuickAuditVarianceApproval } from '../helpers/quick-audit-approval.helper';

// INV-DTO-PILOT-PURCHASES-INVENTORY (D2 pilot): the four bin DTOs were
// interfaces — the global validation pipe does nothing for an interface,
// so a caller could send any extra field (or a wrong-typed field) and it
// reached the service untouched. They are now classes, every field
// decorated, so the pipe validates and whitelists them.
export class CreateBinDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  locationId!: number;

  @IsString()
  code!: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsString()
  aisle?: string;

  @IsOptional()
  @IsString()
  rack?: string;

  @IsOptional()
  @IsString()
  shelf?: string;

  @IsOptional()
  @IsString()
  bin?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  capacity?: number;

  @IsOptional()
  @IsString()
  notes?: string;
}

export class UpdateBinDto {
  @IsOptional()
  @IsString()
  code?: string;
  @IsOptional()
  @IsString()
  barcode?: string;
  @IsOptional()
  @IsString()
  aisle?: string;
  @IsOptional()
  @IsString()
  rack?: string;
  @IsOptional()
  @IsString()
  shelf?: string;
  @IsOptional()
  @IsString()
  bin?: string;
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  capacity?: number;
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  isActive?: boolean;
  @IsOptional()
  @IsString()
  notes?: string;
}
export class QuickReassignDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  binId!: number;
  @Type(() => Number)
  @IsInt()
  @Min(1)
  productId!: number;
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  quantity!: number;
  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  isPrimary?: boolean;
}
export class QuickAuditUpdateDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  binId!: number;
  @Type(() => Number)
  @IsInt()
  @Min(1)
  productId!: number;
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  countedQty!: number;
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;
  @IsOptional() @IsString() @MaxLength(200) managerPin?: string;
}
@Injectable()
export class WarehouseBinsService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly accountingPosting: AccountingPostingService,
    @Optional() private readonly scopeService?: InventoryScopeService,
  ) {}

  private assertInventoryAccess(auth: AuthContext): void {
    if (auth.role === 'super_admin' || auth.role === 'admin' || auth.permissions.includes('inventory')) {
      return;
    }
    throw new ForbiddenException('Missing required inventory permissions');
  }

  private scope(): InventoryScopeService {
    return this.scopeService ?? new InventoryScopeService(this.db);
  }

  /**
   * INV-BIN-LEDGER-JOURNAL: a bin allocation is a slice of the location
   * stock, never a second stock of its own. Every bin write runs in one
   * transaction, locks products before product_location_stock before the
   * allocation row (canonical lock order), and records a stock_movements
   * row so a bin total can never diverge from location stock without a
   * trace. Quantities are 3dp throughout; only money rounds, at book digits.
   */
  private round3(value: number | string | null | undefined): number {
    return Number((Number(value || 0) + Number.EPSILON).toFixed(3));
  }

  private validateBinQty(value: unknown, label: string): number {
    const qty = Number(value);
    if (!Number.isFinite(qty) || qty < 0) {
      throw new BadRequestException(`${label} must be zero or greater (received ${String(value)})`);
    }
    if (Math.abs(qty * 1000 - Math.round(qty * 1000)) > 0.000001) {
      throw new BadRequestException(`${label} must have at most three decimal places (received ${String(value)})`);
    }
    return this.round3(qty);
  }

  /**
   * Phase 1 A5 (INV-PHASE1-A5-WRITER-MODES): this helper is folded into the
   * unified writer — it now only delegates to recordStockMovementRow (the
   * row-only writer mode), resolving moneyDigits with the exact expression
   * it used to resolve itself. The two callers (quickReassignProduct,
   * quickAuditUpdate) are UNTOUCHED in A5 and migrate to the writer
   * directly in A6–A9, when this method is deleted.
   */
  private async recordBinMovement(
    trx: Transaction<Database>,
    args: {
      scope: { tenantId: string; accountId: string };
      productId: number;
      movementType: string;
      delta: number;
      beforeQty: number;
      afterQty: number;
      referenceType: string;
      binId: number;
      branchId: number | null;
      locationId: number | null;
      unitCost: number;
      createdBy: number | null;
      approvedBy?: number | null;
      note?: string;
    },
  ): Promise<number> {
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, args.scope.tenantId));
    return recordStockMovementRow(trx, {
      productId: args.productId,
      branchId: args.branchId,
      locationId: args.locationId,
      tenantId: args.scope.tenantId,
      accountId: args.scope.accountId,
      movementType: args.movementType,
      delta: args.delta,
      beforeQty: args.beforeQty,
      afterQty: args.afterQty,
      referenceType: args.referenceType,
      referenceId: args.binId,
      reason: args.referenceType,
      note: args.note || '',
      unitCost: args.unitCost,
      createdBy: args.createdBy,
      approvedBy: args.approvedBy ?? null,
      moneyDigits,
    });
  }

  private async upsertAllocation(
    trx: Transaction<Database>,
    args: {
      scope: { tenantId: string; accountId: string };
      binId: number;
      productId: number;
      quantity: number;
      isPrimary: boolean;
      existingId: number | null;
    },
  ): Promise<void> {
    if (args.existingId) {
      await trx
        .updateTable('product_bin_allocations')
        .set({
          quantity: args.quantity,
          is_primary: args.isPrimary,
          updated_at: sql`NOW()`,
        })
        .where('id', '=', args.existingId)
        .where('tenant_id', '=', args.scope.tenantId)
        .execute();
    } else {
      await trx
        .insertInto('product_bin_allocations')
        .values({
          tenant_id: args.scope.tenantId,
          account_id: args.scope.accountId,
          bin_id: args.binId,
          product_id: args.productId,
          quantity: args.quantity,
          is_primary: args.isPrimary,
        })
        .execute();
    }
  }

  async listBins(query: { locationId?: number; search?: string }, auth: AuthContext): Promise<any[]> {
    this.assertInventoryAccess(auth);
    const scope = requireTenantScope(auth);

    let dbQuery = this.db
      .selectFrom('warehouse_bins as wb')
      .leftJoin('stock_locations as sl', (join) =>
        join.onRef('sl.id', '=', 'wb.location_id').on('sl.tenant_id', '=', scope.tenantId),
      )
      .leftJoin('product_bin_allocations as pba', (join) =>
        join.onRef('pba.bin_id', '=', 'wb.id').on('pba.tenant_id', '=', scope.tenantId),
      )
      .select([
        'wb.id',
        'wb.location_id as locationId',
        'sl.name as locationName',
        'wb.code',
        'wb.barcode',
        'wb.aisle',
        'wb.rack',
        'wb.shelf',
        'wb.bin',
        'wb.capacity',
        'wb.is_active as isActive',
        'wb.notes',
        'wb.created_at as createdAt',
        sql<number>`COUNT(DISTINCT pba.product_id)`.as('productsCount'),
        sql<number>`COALESCE(SUM(pba.quantity), 0)`.as('totalQuantityStored'),
      ])
      .where('wb.tenant_id', '=', scope.tenantId)
      .groupBy([
        'wb.id',
        'wb.location_id',
        'sl.name',
        'wb.code',
        'wb.barcode',
        'wb.aisle',
        'wb.rack',
        'wb.shelf',
        'wb.bin',
        'wb.capacity',
        'wb.is_active',
        'wb.notes',
        'wb.created_at',
      ]);

    if (query.locationId) {
      dbQuery = dbQuery.where('wb.location_id', '=', query.locationId);
    }
    // P1-23 + Van Package 4 slice B (P1-43): the shared branch
    // predicate — own branches, central (NULL) only with
    // canManageBranchStock, zero branches = no bins.
    if (!this.scope().isUnrestrictedBranchScope(auth)) {
      const branchIds = await this.scope().branchScope(auth);
      if (!branchIds.length) return [];
      dbQuery = dbQuery.where(this.scope().branchPredicate(auth, branchIds, 'sl.branch_id'));
    }

    if (query.search && query.search.trim()) {
      const pattern = `%${query.search.trim()}%`;
      dbQuery = dbQuery.where((eb) =>
        eb.or([
          eb('wb.code', 'ilike', pattern),
          eb('wb.barcode', 'ilike', pattern),
          eb('wb.aisle', 'ilike', pattern),
          eb('wb.rack', 'ilike', pattern),
        ]),
      );
    }

    const rows = await dbQuery.orderBy('wb.id', 'desc').execute();

    return rows.map((r) => ({
      id: Number(r.id),
      locationId: Number(r.locationId),
      locationName: r.locationName || '',
      code: r.code,
      barcode: r.barcode,
      aisle: r.aisle || '',
      rack: r.rack || '',
      shelf: r.shelf || '',
      bin: r.bin || '',
      capacity: r.capacity ? Number(r.capacity) : null,
      isActive: Boolean(r.isActive),
      notes: r.notes || '',
      productsCount: Number(r.productsCount || 0),
      totalQuantityStored: Number(r.totalQuantityStored || 0),
      createdAt: r.createdAt,
    }));
  }

  async createBin(dto: CreateBinDto, auth: AuthContext): Promise<any> {
    this.assertInventoryAccess(auth);
    const scope = requireTenantScope(auth);

    const cleanCode = String(dto.code || '')
      .trim()
      .toUpperCase();
    if (!cleanCode) throw new BadRequestException('رمز مكان التخزين (Code) مطلوب');
    if (!Number.isSafeInteger(Number(dto.locationId)) || Number(dto.locationId) <= 0) {
      throw new BadRequestException('معرف المخزن يجب أن يكون رقما صحيحا موجبا');
    }
    const capacity = validateBinCapacity(dto.capacity);
    // P1-23: tenant / branch scope / generic type / active location.
    await assertBinLocation(this.db, this.scope(), Number(dto.locationId), auth, true);

    const barcode = dto.barcode?.trim() || `BIN-${dto.locationId}-${cleanCode}`;

    // Verify unique code per location
    const existing = await this.db
      .selectFrom('warehouse_bins')
      .select(['id'])
      .where('tenant_id', '=', scope.tenantId)
      .where('location_id', '=', dto.locationId)
      .where('code', '=', cleanCode)
      .executeTakeFirst();

    if (existing) {
      throw new BadRequestException(`مكان التخزين بالرمز ${cleanCode} موجود بالفعل في هذا المستودع`);
    }

    const inserted = await this.db
      .insertInto('warehouse_bins')
      .values({
        tenant_id: scope.tenantId,
        account_id: scope.accountId,
        location_id: dto.locationId,
        code: cleanCode,
        barcode,
        aisle: dto.aisle?.trim() || null,
        rack: dto.rack?.trim() || null,
        shelf: dto.shelf?.trim() || null,
        bin: dto.bin?.trim() || null,
        capacity,
        is_active: true,
        notes: dto.notes?.trim() || null,
      })
      .returning(['id', 'code', 'barcode'])
      .executeTakeFirstOrThrow();

    return inserted;
  }

  async updateBin(id: number, dto: UpdateBinDto, auth: AuthContext): Promise<any> {
    this.assertInventoryAccess(auth);
    const scope = requireTenantScope(auth);

    const bin = await this.db
      .selectFrom('warehouse_bins')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();

    if (!bin) throw new NotFoundException('مكان التخزين غير موجود');
    await assertBinLocation(this.db, this.scope(), Number(bin.location_id), auth, false, false);
    if (dto.capacity !== undefined) validateBinCapacity(dto.capacity);
    if (dto.code !== undefined && !dto.code.trim()) {
      throw new BadRequestException('رمز مكان التخزين (Code) مطلوب');
    }
    if (dto.code !== undefined) {
      const duplicate = await this.db
        .selectFrom('warehouse_bins')
        .select(['id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('location_id', '=', bin.location_id)
        .where('code', '=', dto.code.trim().toUpperCase())
        .where('id', '!=', id)
        .executeTakeFirst();
      if (duplicate) throw new BadRequestException('مكان التخزين بهذا الرمز موجود بالفعل في هذا المستودع');
    }

    const updates: any = { updated_at: sql`NOW()` };
    if (dto.code !== undefined) updates.code = dto.code.trim().toUpperCase();
    if (dto.barcode !== undefined) updates.barcode = dto.barcode.trim();
    if (dto.aisle !== undefined) updates.aisle = dto.aisle.trim();
    if (dto.rack !== undefined) updates.rack = dto.rack.trim();
    if (dto.shelf !== undefined) updates.shelf = dto.shelf.trim();
    if (dto.bin !== undefined) updates.bin = dto.bin.trim();
    if (dto.capacity !== undefined) updates.capacity = validateBinCapacity(dto.capacity);
    if (dto.isActive !== undefined) updates.is_active = dto.isActive;
    if (dto.notes !== undefined) updates.notes = dto.notes.trim();

    await this.db
      .updateTable('warehouse_bins')
      .set(updates)
      .where('id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .execute();

    return { success: true };
  }

  async deleteBin(id: number, auth: AuthContext): Promise<any> {
    this.assertInventoryAccess(auth);
    const scope = requireTenantScope(auth);
    const bin = await this.db
      .selectFrom('warehouse_bins')
      .select(['location_id'])
      .where('id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (bin) await assertBinLocation(this.db, this.scope(), Number(bin.location_id), auth, false, false);

    // Check allocations
    const count = await this.db
      .selectFrom('product_bin_allocations')
      .select(sql<number>`COUNT(*)`.as('count'))
      .where('bin_id', '=', id)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();

    if (Number(count?.count || 0) > 0) {
      throw new BadRequestException('لا يمكن حذف مكان التخزين لوجود أصناف مخزنة به حالياً');
    }

    await this.db.deleteFrom('warehouse_bins').where('id', '=', id).where('tenant_id', '=', scope.tenantId).execute();

    return { success: true };
  }

  async scanAuditBin(barcodeOrCode: string, auth: AuthContext): Promise<any> {
    this.assertInventoryAccess(auth);
    const scope = requireTenantScope(auth);
    const query = String(barcodeOrCode || '').trim();

    if (!query) throw new BadRequestException('الباركود مطلوب');

    // 1. Try finding bin by barcode or code
    const bin = await this.db
      .selectFrom('warehouse_bins as wb')
      .leftJoin('stock_locations as sl', (join) =>
        join.onRef('sl.id', '=', 'wb.location_id').on('sl.tenant_id', '=', scope.tenantId),
      )
      .select([
        'wb.id',
        'wb.location_id as locationId',
        'sl.name as locationName',
        'wb.code',
        'wb.barcode',
        'wb.aisle',
        'wb.rack',
        'wb.shelf',
        'wb.bin',
        'wb.capacity',
        'wb.is_active as isActive',
        'wb.notes',
        'sl.branch_id as locationBranchId',
      ])
      .where('wb.tenant_id', '=', scope.tenantId)
      .where((eb) => eb.or([eb('wb.barcode', '=', query), eb('wb.code', '=', query.toUpperCase())]))
      .executeTakeFirst();

    if (bin) {
      // P1-23 branch scope: scanning a bin outside the caller's
      // branches reads as not found, never as another branch's stock.
      if (!this.scope().isUnrestrictedBranchScope(auth)) {
        const branchIds = await this.scope().branchScope(auth);
        if (!this.scope().branchVisible(auth, branchIds, bin.locationBranchId)) {
          throw new NotFoundException(`لم يتم العثور على رف أو صنف يطابق الباركود: ${query}`);
        }
      }
      // Fetch all products stored in this bin
      const items = await this.db
        .selectFrom('product_bin_allocations as pba')
        .innerJoin('products as p', (join) =>
          join.onRef('p.id', '=', 'pba.product_id').on('p.tenant_id', '=', scope.tenantId),
        )
        .select([
          'pba.id as allocationId',
          'pba.product_id as productId',
          'p.name as productName',
          'p.barcode as productBarcode',
          'p.cost_price as costPrice',
          'p.retail_price as retailPrice',
          'pba.quantity',
          'pba.is_primary as isPrimary',
          'pba.updated_at as lastAuditedAt',
        ])
        .where('pba.bin_id', '=', bin.id)
        .where('pba.tenant_id', '=', scope.tenantId)
        .orderBy('pba.id', 'desc')
        .execute();

      return {
        type: 'bin',
        bin: {
          id: Number(bin.id),
          locationId: Number(bin.locationId),
          locationName: bin.locationName || '',
          code: bin.code,
          barcode: bin.barcode,
          aisle: bin.aisle || '',
          rack: bin.rack || '',
          shelf: bin.shelf || '',
          bin: bin.bin || '',
          capacity: bin.capacity ? Number(bin.capacity) : null,
          notes: bin.notes || '',
        },
        items: items.map((i) => ({
          allocationId: Number(i.allocationId),
          productId: Number(i.productId),
          productName: i.productName,
          productBarcode: i.productBarcode || '',
          costPrice: Number(i.costPrice || 0),
          retailPrice: Number(i.retailPrice || 0),
          quantity: Number(i.quantity || 0),
          isPrimary: Boolean(i.isPrimary),
          lastAuditedAt: i.lastAuditedAt,
        })),
      };
    }

    // 2. If not a bin barcode, try finding product by barcode
    const product = await this.db
      .selectFrom('products as p')
      .selectAll()
      .where('p.tenant_id', '=', scope.tenantId)
      .where((eb) => {
        const term = `%${normalizeArabicSearch(query)}%`;
        return eb.or([
          eb('p.barcode', '=', query),
          sql<boolean>`TRANSLATE(LOWER(COALESCE(p.name, '')), 'أإآٱٲٳؤئىة', 'ااااااويهه') LIKE ${term}`,
        ]);
      })
      .executeTakeFirst();

    if (product) {
      // Find all bins where this product is stored
      const bins = await this.db
        .selectFrom('product_bin_allocations as pba')
        .innerJoin('warehouse_bins as wb', (join) =>
          join.onRef('wb.id', '=', 'pba.bin_id').on('wb.tenant_id', '=', scope.tenantId),
        )
        .leftJoin('stock_locations as sl', (join) =>
          join.onRef('sl.id', '=', 'wb.location_id').on('sl.tenant_id', '=', scope.tenantId),
        )
        .select([
          'wb.id as binId',
          'wb.code as binCode',
          'wb.barcode as binBarcode',
          'sl.name as locationName',
          'wb.aisle',
          'wb.rack',
          'wb.shelf',
          'wb.bin',
          'pba.quantity',
          'pba.is_primary as isPrimary',
        ])
        .where('pba.product_id', '=', Number(product.id))
        .where('pba.tenant_id', '=', scope.tenantId)
        // Prompt 6 [I9]: product-barcode path is branch-scoped too.
        .where(this.scope().branchPredicate(auth, await this.scope().branchScope(auth), 'sl.branch_id'))
        .execute();

      const scopedStockQty = this.scope().isUnrestrictedBranchScope(auth)
        ? Number(product.stock_qty || 0)
        : bins.reduce((sum, b) => sum + Number(b.quantity || 0), 0);
      return {
        type: 'product',
        product: {
          id: Number(product.id),
          name: product.name,
          barcode: product.barcode || '',
          stockQty: scopedStockQty,
          binLocation: product.bin_location || '',
          primaryBinId: product.primary_bin_id ? Number(product.primary_bin_id) : null,
        },
        allocatedBins: bins.map((b) => ({
          binId: Number(b.binId),
          binCode: b.binCode,
          binBarcode: b.binBarcode,
          locationName: b.locationName || '',
          aisle: b.aisle || '',
          rack: b.rack || '',
          shelf: b.shelf || '',
          bin: b.bin || '',
          quantity: Number(b.quantity || 0),
          isPrimary: Boolean(b.isPrimary),
        })),
      };
    }

    throw new NotFoundException(`لم يتم العثور على رف أو صنف يطابق الباركود: ${query}`);
  }

  /**
   * PURE REALLOCATION: quickReassignProduct only re-slices an unchanged
   * location quantity between bins, so it moves NO location stock and
   * posts NO journal. The bin slice is capped at the location stock
   * minus what other bins in the same location already hold, so the
   * bin total can never exceed the location stock. The slice delta is
   * still recorded as a stock_movements row (bin_reassign) so the
   * audit trail exists. A bin-to-bin move is two calls: shrink the
   * source bin first, then grow the target bin.
   */
  async quickReassignProduct(dto: QuickReassignDto, auth: AuthContext): Promise<any> {
    this.assertInventoryAccess(auth);
    const scope = requireTenantScope(auth);
    const quantity = this.validateBinQty(dto.quantity, 'Bin quantity');

    return this.tx.runInTransaction(this.db, async (trx) => {
      const bin = await trx
        .selectFrom('warehouse_bins')
        .selectAll()
        .where('id', '=', dto.binId)
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();

      if (!bin) throw new NotFoundException('مكان التخزين غير موجود');

      const locationId = Number(bin.location_id);
      const location = await assertBinLocation(trx, this.scope(), locationId, auth, true);
      const branchId = location.branchId;

      // Canonical lock order: products before product_location_stock before allocations.
      const product = await trx
        .selectFrom('products')
        .selectAll()
        .where('id', '=', dto.productId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!product) throw new NotFoundException('الصنف غير موجود');
      assertBinAndProductActive(bin, product);

      const locationStock = await trx
        .selectFrom('product_location_stock')
        .select(['qty'])
        .where('product_id', '=', dto.productId)
        .where('location_id', '=', locationId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();
      const locationQty = this.round3(locationStock?.qty ?? 0);

      const other = await trx
        .selectFrom('product_bin_allocations as pba')
        .innerJoin('warehouse_bins as wb', (join) =>
          join.onRef('wb.id', '=', 'pba.bin_id').on('wb.tenant_id', '=', scope.tenantId),
        )
        .select(sql<number>`COALESCE(SUM(pba.quantity), 0)`.as('total'))
        .where('pba.product_id', '=', dto.productId)
        .where('pba.tenant_id', '=', scope.tenantId)
        .where('wb.location_id', '=', locationId)
        .where('pba.bin_id', '!=', dto.binId)
        .executeTakeFirst();
      const otherBinsQty = this.round3(other?.total ?? 0);
      const maxQty = this.round3(locationQty - otherBinsQty);
      if (quantity > maxQty) {
        throw new BadRequestException(
          `Bin quantity ${quantity} exceeds available location stock ${locationQty} for this product ` +
            `(${otherBinsQty} already allocated to other bins in the same location; at most ${maxQty} can sit in this bin)`,
        );
      }

      const existing = await trx
        .selectFrom('product_bin_allocations')
        .selectAll()
        .where('bin_id', '=', dto.binId)
        .where('product_id', '=', dto.productId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();
      const prevQty = this.round3(existing?.quantity ?? 0);
      const delta = this.round3(quantity - prevQty);

      // P1-23 single primary: exactly one allocation per product may
      // be primary, and products.primary_bin_id must agree with it.
      // Setting a new primary clears the old one; emptying the
      // primary bin (or explicitly unsetting it) clears the pointer
      // instead of leaving it aimed at an empty/non-primary bin.
      const isPrimary =
        quantity > 0 && (dto.isPrimary === undefined ? Boolean(existing?.is_primary) : Boolean(dto.isPrimary));
      await this.upsertAllocation(trx, {
        scope,
        binId: dto.binId,
        productId: dto.productId,
        quantity,
        isPrimary,
        existingId: existing ? Number(existing.id) : null,
      });

      if (isPrimary) {
        await trx
          .updateTable('product_bin_allocations')
          .set({ is_primary: false, updated_at: sql`NOW()` })
          .where('tenant_id', '=', scope.tenantId)
          .where('product_id', '=', dto.productId)
          .where('bin_id', '!=', dto.binId)
          .execute();
        await trx
          .updateTable('products')
          .set({
            primary_bin_id: dto.binId,
            bin_location: bin.code,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', dto.productId)
          .where('tenant_id', '=', scope.tenantId)
          .execute();
      } else if (Number(product.primary_bin_id || 0) === dto.binId && (quantity === 0 || dto.isPrimary === false)) {
        await trx
          .updateTable('products')
          .set({ primary_bin_id: null, bin_location: null, updated_at: sql`NOW()` })
          .where('id', '=', dto.productId)
          .where('tenant_id', '=', scope.tenantId)
          .execute();
      }

      // Reallocation only: a movement row for the trail, no journal —
      // the location stock (and therefore the books) did not move.
      let movementId: number | null = null;
      if (delta !== 0) {
        movementId = await this.recordBinMovement(trx, {
          scope,
          productId: dto.productId,
          movementType: 'bin_reassign',
          delta,
          beforeQty: prevQty,
          afterQty: quantity,
          referenceType: 'bin_reassign',
          binId: dto.binId,
          branchId,
          locationId,
          unitCost: Number(product.cost_price || 0),
          createdBy: auth.userId ?? null,
        });
      }

      return { success: true, previousQty: prevQty, quantity, delta, movementId };
    });
  }

  /**
   * PHYSICAL COUNT: quickAuditUpdate takes the counted bin slice as
   * truth and moves the location stock by exactly the bin delta, in
   * the same transaction as the allocation write, the movement row
   * and the journal. Mirrors the stock-count path: setScopedStockQty
   * (disableAutoDrain) for the location write, the ACTUAL scoped
   * delta for the movement, and the existing adjustment posting
   * (postInventoryAdjustment) for the journal leg — Dr 1140 / Cr 7100
   * on a gain, Dr 5200 / Cr 1140 on a loss, at the movement total.
   * A count that would drive the location stock below zero fails
   * closed: pre-existing shadow stock is corrected with an inventory
   * adjustment first, never by minting negative stock.
   */
  async quickAuditUpdate(dto: QuickAuditUpdateDto, auth: AuthContext): Promise<any> {
    assertCanAdjustInventory(auth);
    const scope = requireTenantScope(auth);
    const countedQty = this.validateBinQty(dto.countedQty, 'Counted quantity');
    const auditNote = String(dto.notes || '').trim();
    if (auditNote.length > 1000) throw new BadRequestException('ملاحظة الجرد طويلة جدا');

    return this.tx.runInTransaction(this.db, async (trx) => {
      const bin = await trx
        .selectFrom('warehouse_bins')
        .selectAll()
        .where('id', '=', dto.binId)
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();

      if (!bin) throw new NotFoundException('مكان التخزين غير موجود');

      const locationId = Number(bin.location_id);
      const location = await assertBinLocation(trx, this.scope(), locationId, auth, true);
      const branchId = location.branchId;

      // Canonical lock order: products before product_location_stock before allocations.
      const product = await trx
        .selectFrom('products')
        .selectAll()
        .where('id', '=', dto.productId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!product) throw new NotFoundException('الصنف غير موجود');
      assertBinAndProductActive(bin, product);

      const allocation = await trx
        .selectFrom('product_bin_allocations')
        .selectAll()
        .where('bin_id', '=', dto.binId)
        .where('product_id', '=', dto.productId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      const prevQty = this.round3(allocation?.quantity ?? 0);
      const variance = this.round3(countedQty - prevQty);
      const approval = await assertQuickAuditVarianceApproval(trx, {
        tenantId: scope.tenantId,
        auth,
        variance,
        unitCost: Number(product.cost_price || 0),
        managerPin: dto.managerPin,
        productId: dto.productId,
        locationId,
      });

      const locationStock = await trx
        .selectFrom('product_location_stock')
        .select(['qty'])
        .where('product_id', '=', dto.productId)
        .where('location_id', '=', locationId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();
      const locationBefore = this.round3(locationStock?.qty ?? 0);
      let locationAfter = locationBefore;
      let movementId: number | null = null;
      let journalEntryId: number | null = null;

      if (variance !== 0) {
        await assertUntrackedStockMutation(trx, scope, dto.productId);
        const targetQty = this.round3(locationBefore + variance);
        if (targetQty < 0) {
          throw new BadRequestException(
            `Bin audit cannot reduce location stock below zero: bin held ${prevQty}, counted ${countedQty}, ` +
              `location holds ${locationBefore} — correct the location stock with an inventory adjustment first`,
          );
        }
        const stockChange = await setScopedStockQty(trx, {
          productId: dto.productId,
          branchId,
          locationId,
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          nextQty: targetQty,
          disableAutoDrain: true,
          errorCode: 'INSUFFICIENT_STOCK',
          errorMessage: 'Bin audit cannot drive location stock below zero',
        });
        // INV-STOCK-COUNT-ACTUAL-DELTA: the movement, its cost and the
        // journal all follow the ACTUAL scoped delta, not the requested one.
        const actualDelta = this.round3(stockChange.scopeAfter - stockChange.scopeBefore);
        locationAfter = stockChange.scopeAfter;

        await this.upsertAllocation(trx, {
          scope,
          binId: dto.binId,
          productId: dto.productId,
          quantity: countedQty,
          isPrimary: Boolean(allocation?.is_primary ?? false),
          existingId: allocation ? Number(allocation.id) : null,
        });

        if (actualDelta !== 0) {
          movementId = await this.recordBinMovement(trx, {
            scope,
            productId: dto.productId,
            movementType: 'adjust',
            delta: actualDelta,
            beforeQty: stockChange.scopeBefore,
            afterQty: stockChange.scopeAfter,
            referenceType: 'bin_audit',
            binId: dto.binId,
            branchId,
            locationId,
            unitCost: Number(product.cost_price || 0),
            createdBy: auth.userId ?? null,
            approvedBy: approval.approvedById,
            note: auditNote,
          });
          const posting = await this.accountingPosting.postInventoryAdjustment(trx, movementId, auth);
          if (posting.hasFinancialImpact && !posting.journalEntryId) {
            throw new AppError(`Bin audit movement ${movementId} has no journal entry`, 'LEDGER_POSTING_MISSING', 500);
          }
          journalEntryId = posting.journalEntryId;
        }
      } else {
        await this.upsertAllocation(trx, {
          scope,
          binId: dto.binId,
          productId: dto.productId,
          quantity: countedQty,
          isPrimary: Boolean(allocation?.is_primary ?? false),
          existingId: allocation ? Number(allocation.id) : null,
        });
        // P1-23: a zero-variance audit note is still an audit record;
        // persist it on a 0-qty movement row (no journal -- nothing
        // moved) instead of dropping it on the floor.
        if (auditNote) {
          movementId = await this.recordBinMovement(trx, {
            scope,
            productId: dto.productId,
            movementType: 'adjust',
            delta: 0,
            beforeQty: locationBefore,
            afterQty: locationAfter,
            referenceType: 'bin_audit',
            binId: dto.binId,
            branchId,
            locationId,
            unitCost: Number(product.cost_price || 0),
            createdBy: auth.userId ?? null,
            note: auditNote,
          });
        }
      }

      return {
        success: true,
        previousQty: prevQty,
        countedQty,
        variance,
        locationBefore,
        locationAfter,
        movementId,
        journalEntryId,
        approvedById: approval.approvedById,
        notes: auditNote,
        message:
          variance === 0
            ? 'الكمية مطابقة تماماً للمسجل في النظام'
            : `تم تسجيل فروق جرد في الرف بمقدار (${variance > 0 ? '+' : ''}${variance})`,
      };
    });
  }
}
