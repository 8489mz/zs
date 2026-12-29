import { sql, type Kysely } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { resolveImportProductNames } from '../settings-import.utils';
import { tenantBaseCurrency } from '../../../accounting/accounting-currency';
import { currencyMoneyDigits } from '../../../accounting/engines/money-minor-units.engine';
import { recordStockMovement } from '../../../../common/utils/stock-movement-writer';
import { unitSizeRank } from '../../../../common/utils/product-unit-size.util';
import { isWeightUnitName } from '../../../../common/utils/packaging-units.util';
import {
  MAX_IMPORT_ROWS_PER_REQUEST,
  cleanString,
  normalizeBarcodeText,
  parseImportNumber,
  toNumber,
  normalizeNumberText,
  type DbExecutor,
  type TenantScope,
} from './settings-import-shared';
import { buildImportUpdatePatch, lockImportedProduct } from './settings-import-products-update';
import type { Database } from '../../../../database/database.types';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import type { AuditService } from '../../../../core/audit/audit.service';

export class SettingsImportProducts {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly bound: {
      scope: (actor: AuthContext) => TenantScope;
      buildRowLookup: (row: Record<string, unknown>) => Record<string, string>;
      pickCell: (lookup: Record<string, string>, aliases: string[]) => string;
      ensureCategory: (db: DbExecutor, name: string, actor: AuthContext) => Promise<number | null>;
      ensureSupplier: (db: DbExecutor, name: string, actor: AuthContext) => Promise<number | null>;
      ensureLocation: (
        db: DbExecutor,
        name: string,
        actor: AuthContext,
        cache?: Map<string, { locationId: number; branchId: number | null }>,
      ) => Promise<{ locationId: number; branchId: number | null } | null>;
      tenantFields: (actor: AuthContext) => Record<string, string>;
      postImportedOpeningStock: (
        trx: DbExecutor,
        opts: {
          productId: number;
          signedQty: number;
          unitCost: number;
          locationId: number | null;
          branchId: number | null;
          sourceType: string;
          sourceId: number;
          actor: AuthContext;
        },
      ) => Promise<void>;
    },
  ) {}

  private scope(actor: AuthContext): TenantScope {
    return this.bound.scope(actor);
  }
  private buildRowLookup(row: Record<string, unknown>): Record<string, string> {
    return this.bound.buildRowLookup(row);
  }
  private pickCell(lookup: Record<string, string>, aliases: string[]): string {
    return this.bound.pickCell(lookup, aliases);
  }
  private async ensureCategory(db: DbExecutor, name: string, actor: AuthContext): Promise<number | null> {
    return this.bound.ensureCategory(db, name, actor);
  }
  private async ensureSupplier(db: DbExecutor, name: string, actor: AuthContext): Promise<number | null> {
    return this.bound.ensureSupplier(db, name, actor);
  }
  private async ensureLocation(
    db: DbExecutor,
    name: string,
    actor: AuthContext,
    cache?: Map<string, { locationId: number; branchId: number | null }>,
  ): Promise<{ locationId: number; branchId: number | null } | null> {
    return this.bound.ensureLocation(db, name, actor, cache);
  }
  private tenantFields(actor: AuthContext): Record<string, string> {
    return this.bound.tenantFields(actor);
  }
  private async postImportedOpeningStock(
    trx: DbExecutor,
    opts: {
      productId: number;
      signedQty: number;
      unitCost: number;
      locationId: number | null;
      branchId: number | null;
      sourceType: string;
      sourceId: number;
      actor: AuthContext;
    },
  ): Promise<void> {
    return this.bound.postImportedOpeningStock(trx, opts);
  }

  async importProducts(rows: unknown[], actor: AuthContext): Promise<Record<string, unknown>> {
    if (!Array.isArray(rows)) throw new AppError('rows must be an array', 'IMPORT_ROWS_INVALID', 400);
    if (rows.length > MAX_IMPORT_ROWS_PER_REQUEST)
      throw new AppError('rows exceed the 1000-row per-request limit', 'IMPORT_ROWS_TOO_MANY', 400);
    const scope = this.scope(actor);
    const result = await this.db.transaction().execute(async (trx) => {
      let inserted = 0;
      let updated = 0;
      let skipped = 0;
      let stockQtyIgnoredOnUpdate = 0;
      const unitWarnings: string[] = [];
      const updateWarnings: string[] = [];
      const locationsCache = new Map<string, { locationId: number; branchId: number | null }>();

      for (const rawRow of rows) {
        const row = rawRow as Record<string, unknown>;
        const lookup = this.buildRowLookup(row);

        const arabicName =
          cleanString(row.name) ||
          this.pickCell(lookup, ['اسم الصنف (إجباري)', 'اسم الصنف', 'name', 'اسم الخدمة', 'اسم البند']);
        const englishName =
          cleanString(row.nameEn) ||
          this.pickCell(lookup, ['اسم الصنف (إنجليزي)', 'الاسم الإنجليزي', 'English name', 'nameEn', 'name_en']);
        const resolvedNames = resolveImportProductNames(arabicName, englishName);
        if (!resolvedNames) {
          skipped += 1;
          continue;
        }
        const name = resolvedNames.name;

        const categoryName =
          cleanString(row.categoryName || row.category || '') ||
          this.pickCell(lookup, ['القسم', 'التصنيف', 'category', 'categoryName']);
        const categoryId = await this.ensureCategory(trx, categoryName, actor);

        const supplierName =
          cleanString(row.supplierName || row.supplier || '') ||
          this.pickCell(lookup, ['المورد', 'اسم المورد', 'supplier', 'supplierName']);
        const supplierId = await this.ensureSupplier(trx, supplierName, actor);

        const warehouseName =
          cleanString(row.warehouseName || row.warehouse || row.store || '') ||
          this.pickCell(lookup, ['المخزن', 'warehouse', 'store', 'الميناء', 'موقع التشوين']);
        const locInfo = await this.ensureLocation(trx, warehouseName, actor, locationsCache);
        const locationId = locInfo?.locationId ?? null;
        const locationBranchId = locInfo?.branchId ?? null;

        const barcode =
          normalizeBarcodeText(row.barcode) ||
          normalizeBarcodeText(this.pickCell(lookup, ['الباركود', 'باركود', 'barcode', 'كود', 'code'])) ||
          null;

        const rawType = cleanString(
          row.itemType ||
            row.type ||
            row['النوع'] ||
            this.pickCell(lookup, ['النوع', 'تصنيف', 'type', 'itemType', 'item_type']),
        ).toLowerCase();
        const itemType = (
          rawType.includes('خام') || rawType === 'raw_material'
            ? 'raw_material'
            : rawType.includes('خدم') || rawType === 'service'
              ? 'service'
              : 'product'
        ) as 'raw_material' | 'service' | 'product';

        const costPrice = parseImportNumber(
          (row.costPrice ??
            row.cost ??
            this.pickCell(lookup, ['سعر التكلفة', 'التكلفة', 'cost', 'costPrice', 'cost_price'])) ||
            0,
        );
        const retailPrice = parseImportNumber(
          (row.retailPrice ??
            row.price ??
            this.pickCell(lookup, ['سعر البيع', 'السعر', 'retailPrice', 'price', 'retail_price', 'تعريفة'])) ||
            0,
        );
        const rawWholesale =
          row.wholesalePrice ?? this.pickCell(lookup, ['سعر الجملة', 'الجملة', 'wholesalePrice', 'wholesale_price']);
        const wholesalePrice =
          rawWholesale != null && String(rawWholesale).trim() !== ''
            ? parseImportNumber(rawWholesale)
            : retailPrice || 0;
        const minStockQty = parseImportNumber(
          (row.minStockQty ??
            row.minQty ??
            this.pickCell(lookup, ['الحد الأدنى', 'حد الطلب', 'minStockQty', 'minQty', 'min_stock'])) ||
            0,
        );
        const notes = cleanString(row.notes ?? this.pickCell(lookup, ['ملاحظات', 'الوصف', 'notes', 'description']));
        const rawImageUrl = cleanString(
          row.imageUrl ??
            row.image ??
            this.pickCell(lookup, ['رابط الصورة', 'الصورة', 'image', 'imageUrl', 'image_url']),
        );

        const existing = barcode
          ? await trx
              .selectFrom('products')
              .select([
                'id',
                'metadata',
                'barcode',
                'category_id',
                'supplier_id',
                'cost_price',
                'retail_price',
                'wholesale_price',
                'min_stock_qty',
                'notes',
              ])
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .where('barcode', '=', barcode)
              .where('is_active', '=', true)
              .executeTakeFirst()
          : await trx
              .selectFrom('products')
              .select([
                'id',
                'metadata',
                'barcode',
                'category_id',
                'supplier_id',
                'cost_price',
                'retail_price',
                'wholesale_price',
                'min_stock_qty',
                'notes',
              ])
              .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
              .where(sql`LOWER(name)`, '=', name.toLowerCase())
              .where('is_active', '=', true)
              .executeTakeFirst();

        const payload = {
          name,
          name_en: resolvedNames.nameEn,
          barcode,
          category_id: categoryId,
          supplier_id: supplierId,
          item_type: itemType,
          cost_price: costPrice,
          retail_price: retailPrice,
          wholesale_price: wholesalePrice,
          min_stock_qty: minStockQty,
          notes,
        };

        let productId: number;
        let unitBarcode = barcode;
        if (existing) {
          productId = Number(existing.id);
          const rawStock = row.stockQty ?? this.pickCell(lookup, ['الكمية', 'stock', 'stockQty', 'qty']);
          const requestedStockQty = parseImportNumber(rawStock);
          if (Math.abs(requestedStockQty) > 0.0001) stockQtyIgnoredOnUpdate += 1;

          const locked = await lockImportedProduct(trx, scope, productId);
          unitBarcode = barcode || locked.barcode || null;

          let metaObj: Record<string, any> = {};
          if (typeof locked.metadata === 'string') {
            try {
              metaObj = JSON.parse(locked.metadata);
            } catch {}
          } else if (locked.metadata && typeof locked.metadata === 'object') {
            metaObj = { ...(locked.metadata as Record<string, any>) };
          }
          if (rawImageUrl) {
            metaObj.imageUrl = rawImageUrl;
          }
          const metaPayload = rawImageUrl ? { metadata: JSON.stringify(metaObj) } : {};
          const { patch, warnings } = buildImportUpdatePatch({
            row,
            lookup,
            pickCell: (cells, aliases) => this.pickCell(cells, aliases),
            productName: name,
            arabicName,
            englishName,
            nameEn: resolvedNames.nameEn,
            barcode,
            categoryId,
            supplierId,
            rawType,
            itemType,
            current: locked,
          });
          updateWarnings.push(...warnings);

          // Empty cell never wipes stored price/barcode/category/
          // supplier on re-import (same rule as customers).
          const preservedPayload = {
            ...payload,
            barcode: payload.barcode || existing.barcode || null,
            category_id: payload.category_id ?? existing.category_id ?? null,
            supplier_id: payload.supplier_id ?? existing.supplier_id ?? null,
            cost_price: costPrice > 0 ? costPrice : Number(existing.cost_price || 0),
            retail_price: retailPrice > 0 ? retailPrice : Number(existing.retail_price || 0),
            wholesale_price:
              rawWholesale != null && String(rawWholesale).trim() !== ''
                ? wholesalePrice
                : Number(existing.wholesale_price || 0) || wholesalePrice,
            min_stock_qty: minStockQty > 0 ? minStockQty : Number(existing.min_stock_qty || 0),
            notes: payload.notes || existing.notes || '',
          };
          // Branch present-only patch wins over the preserved payload;
          // a stocked item's cost is never re-priced by re-import.
          const updateSet: Record<string, unknown> = { ...preservedPayload, ...patch, ...metaPayload };
          if (!('cost_price' in patch)) updateSet.cost_price = existing.cost_price;
          await trx
            .updateTable('products')
            .set({ ...updateSet, updated_at: sql`NOW()` })
            .where('id', '=', productId)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .execute();
          updated += 1;
        } else {
          const rawStock = row.stockQty ?? this.pickCell(lookup, ['الكمية', 'stock', 'stockQty', 'qty']);
          const initialStockQty = parseImportNumber(rawStock);
          const metaInsert = rawImageUrl ? JSON.stringify({ imageUrl: rawImageUrl }) : null;
          const insertedProduct = await trx
            .insertInto('products')
            .values({
              ...payload,
              metadata: metaInsert,
              // Phase 1 A4: seeded 0 — the opening-balance writer below sets
              // the global through the ledger (a preset would double it).
              stock_qty: 0,
              is_active: true,
              ...this.tenantFields(actor),
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          productId = Number(insertedProduct.id);
          if (initialStockQty < 0) {
            unitWarnings.push(
              `الصنف "${name}": كمية افتتاحية سالبة (${initialStockQty}) — تم إنشاء الصنف بدون مخزون افتتاحي.`,
            );
          }
          if (initialStockQty > 0) {
            // Opening stock must appear in the perpetual ledger, otherwise
            // the stock value and the GL inventory balance diverge from the
            // first imported row (INV-GL-INVENTORY-VALUE). Same movement +
            // journal as the single-product create path.
            // Phase 1 A4 (INV-PHASE1-A4-OPENING-BALANCES-LEDGER): the balance
            // and the row go through the row-writer — the ledger sets the
            // location balance (or the unassigned pool when no location
            // resolved, where previously no balance existed at all) AND the
            // reconciled global, and writes the one row from the returned
            // scopeBefore/scopeAfter. The GL posting below stays unchanged.
            const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, scope.tenantId));
            await recordStockMovement(trx, {
              productId,
              locationId,
              branchId: locationBranchId ?? undefined,
              delta: initialStockQty,
              tenantId: scope.tenantId,
              accountId: scope.accountId,
              movementType: 'opening_balance',
              referenceType: 'product',
              referenceId: productId,
              reason: 'opening_balance',
              note: 'رصيد افتتاحي عند استيراد الصنف',
              unitCost: Number(costPrice || 0),
              moneyDigits: bookDigits,
              createdBy: actor.userId,
            });
            await this.postImportedOpeningStock(trx, {
              productId,
              signedQty: initialStockQty,
              unitCost: costPrice,
              locationId,
              branchId: locationBranchId,
              sourceType: 'catalog_opening_stock',
              sourceId: productId,
              actor,
            });
          }
          inserted += 1;
        }

        unitWarnings.push(
          ...(await this.syncProductUnitsFromImport(
            trx,
            productId,
            row,
            lookup,
            unitBarcode,
            Boolean(existing),
            actor,
            name,
          )),
        );
      }

      return { inserted, updated, skipped, stockQtyIgnoredOnUpdate, unitWarnings, updateWarnings };
    });

    await this.audit.log(
      'استيراد أصناف',
      `تم استيراد/تحديث ${result.inserted + result.updated} صنف على يد ${actor.username}`,
      actor,
    );
    return {
      ok: true,
      inserted: result.inserted,
      updated: result.updated,
      skipped: result.skipped,
      warnings: [
        ...(result.stockQtyIgnoredOnUpdate > 0
          ? [
              `تم تجاهل كمية المخزون لعدد ${result.stockQtyIgnoredOnUpdate} من الأصناف المسجلة مسبقاً. يرجى استخدام شاشة الرصيد الافتتاحي أو تسوية المخزون لتعديل الكميات.`,
            ]
          : []),
        ...result.updateWarnings,
        ...result.unitWarnings,
      ],
    };
  }

  normalizeImportUnitName(name: unknown): string {
    const text = String(name || '').trim();
    if (!text) return '';
    const lower = text.toLowerCase();
    if (
      ['piece', 'pieces', 'pcs', 'pc', 'item', 'items', 'unit', 'units', 'قطعه', 'حبة', 'حبه', 'قطعة'].includes(lower)
    )
      return 'قطعة';
    if (lower === 'kg' || lower === 'كجم' || lower === 'كيلو' || lower === 'كيلوجرام') return 'kg';
    if (lower === 'g' || lower === 'gm' || lower === 'gram' || lower === 'جرام') return 'g';
    // R10-P0-13(b): box -> صندوق, carton -> كرتونة (distinct pack
    // levels; can/cans stay علبة). Collapsing both to كرتونة made
    // the dedupe below drop one level of a 3-level product.
    if (['box', 'boxes', 'صندوق'].includes(lower)) return 'صندوق';
    if (['carton', 'cartons', 'كرتونه', 'كرتونة'].includes(lower)) return 'كرتونة';
    if (['packet', 'pack', 'packs', 'باكت'].includes(lower)) return 'باكت';
    if (['bottle', 'bottles', 'زجاجه', 'زجاجة'].includes(lower)) return 'زجاجة';
    if (['can', 'cans', 'علبه', 'علبة'].includes(lower)) return 'علبة';
    if (['liter', 'liters', 'ltr', 'l', 'لتر'].includes(lower)) return 'لتر';
    if (['meter', 'meters', 'm', 'متر'].includes(lower)) return 'متر';
    if (['service', 'services', 'خدمه', 'خدمة'].includes(lower)) return 'خدمة';
    return text;
  }

  parseMultiplier(value: unknown): number | null {
    if (value == null) return null;
    const str = normalizeNumberText(value).replace(/[^\d.]/g, '');
    if (!str) return null;
    const num = Number(str);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  async syncProductUnitsFromImport(
    trx: DbExecutor,
    productId: number,
    row: Record<string, unknown>,
    lookup: Record<string, string>,
    productBarcode: string | null,
    isExisting: boolean,
    actor: AuthContext,
    productName: string,
  ): Promise<string[]> {
    const scope = this.scope(actor);

    const rawBaseUnit = cleanString(
      row.unitName ||
        this.pickCell(lookup, [
          'وحدة القياس الأساسية',
          'وحدة القياس',
          'الوحدة الأساسية',
          'الوحدة',
          'unit',
          'unitName',
          'القياس',
        ]),
    );
    const rawSaleUnit = cleanString(row.saleUnit || this.pickCell(lookup, ['وحدة البيع', 'saleUnit', 'sale_unit']));
    const rawPurchaseUnit = cleanString(
      row.purchaseUnit || this.pickCell(lookup, ['وحدة الشراء', 'purchaseUnit', 'purchase_unit']),
    );
    const rawExtraUnit = cleanString(
      row.extraUnitName ||
        row.extraUnit1Name ||
        this.pickCell(lookup, [
          'اسم وحدة إضافية',
          'اسم وحدة إضافية 1',
          'وحدة إضافية',
          'وحدة إضافية 1',
          'وحدة وسطى',
          'اسم الوحدة الوسطى',
          'الوحدة الكبرى',
          'اسم الوحدة الكبرى',
          'extraUnit',
          'extraUnitName',
          'extraUnit1',
          'extraUnit1Name',
          'extra_unit',
        ]),
    );
    const rawMultiplierStr = this.pickCell(lookup, [
      'معامل الوحدة الإضافية',
      'معامل الوحدة الإضافية 1',
      'معامل التحويل',
      'معامل الوحدة',
      'معامل الوحدة الوسطى',
      'التحويل',
      'المعامل',
      'عدد القطع في الوحدة الكبرى',
      'extraUnitMultiplier',
      'extraUnit1Multiplier',
      'multiplier',
      'factor',
    ]);
    const rawMultiplier =
      row.extraUnitMultiplier != null && String(row.extraUnitMultiplier).trim() !== ''
        ? this.parseMultiplier(row.extraUnitMultiplier)
        : row.extraUnit1Multiplier != null && String(row.extraUnit1Multiplier).trim() !== ''
          ? this.parseMultiplier(row.extraUnit1Multiplier)
          : rawMultiplierStr
            ? this.parseMultiplier(rawMultiplierStr)
            : null;
    const rawExtraBarcode =
      normalizeBarcodeText(
        row.extraUnitBarcode ||
          row.extraUnit1Barcode ||
          this.pickCell(lookup, [
            'باركود الوحدة الإضافية',
            'باركود الوحدة الإضافية 1',
            'باركود الوحدة',
            'باركود الوحدة الوسطى',
            'باركود الكرتونة',
            'extraUnitBarcode',
            'extraUnit1Barcode',
            'extra_barcode',
          ]),
      ) || null;

    const rawExtraUnit2 = cleanString(
      row.extraUnit2Name ||
        row.extraUnit2 ||
        this.pickCell(lookup, [
          'اسم وحدة إضافية 2',
          'وحدة إضافية 2',
          'الوحدة الكبرى 2',
          'اسم الوحدة الثالثة',
          'وحدة ثالثة',
          'extraUnit2',
          'extraUnit2Name',
          'extra_unit_2',
        ]),
    );
    const rawMultiplier2Str = this.pickCell(lookup, [
      'معامل الوحدة الإضافية 2',
      'معامل الوحدة 2',
      'معامل التحويل 2',
      'معامل الوحدة الثالثة',
      'extraUnit2Multiplier',
      'multiplier2',
      'factor2',
    ]);
    const rawMultiplier2 =
      row.extraUnit2Multiplier != null && String(row.extraUnit2Multiplier).trim() !== ''
        ? this.parseMultiplier(row.extraUnit2Multiplier)
        : rawMultiplier2Str
          ? this.parseMultiplier(rawMultiplier2Str)
          : null;
    const rawExtraBarcode2 =
      normalizeBarcodeText(
        row.extraUnit2Barcode ||
          this.pickCell(lookup, [
            'باركود الوحدة الإضافية 2',
            'باركود الوحدة 2',
            'باركود الوحدة الثالثة',
            'extraUnit2Barcode',
            'extra_barcode_2',
          ]),
      ) || null;

    const hasAnyUnitField = Boolean(
      rawBaseUnit ||
      rawSaleUnit ||
      rawPurchaseUnit ||
      rawExtraUnit ||
      (rawMultiplier !== null && rawMultiplier > 0) ||
      rawExtraBarcode ||
      rawExtraUnit2 ||
      (rawMultiplier2 !== null && rawMultiplier2 > 0) ||
      rawExtraBarcode2,
    );

    // If existing product and no unit columns or data provided at all in this row, preserve existing units
    if (isExisting && !hasAnyUnitField) {
      return [];
    }
    // A re-import row with only the base unit must not delete the
    // stored extra units (كرتونة) it simply did not mention.
    const hasExtraUnitField = Boolean(rawExtraUnit || rawExtraUnit2 || rawMultiplier || rawMultiplier2);
    if (isExisting && !hasExtraUnitField) {
      return [];
    }

    const baseUnitName = this.normalizeImportUnitName(rawBaseUnit) || 'قطعة';
    let extraUnitName = this.normalizeImportUnitName(rawExtraUnit);
    const extraUnit2Name = this.normalizeImportUnitName(rawExtraUnit2);
    const saleUnitName = this.normalizeImportUnitName(rawSaleUnit);
    const purchaseUnitName = this.normalizeImportUnitName(rawPurchaseUnit);

    // If extraUnitName was not set, but purchaseUnit differs from baseUnit and multiplier > 1, infer extraUnitName
    if (
      !extraUnitName &&
      purchaseUnitName &&
      purchaseUnitName.toLowerCase() !== baseUnitName.toLowerCase() &&
      rawMultiplier &&
      rawMultiplier > 1
    ) {
      extraUnitName = purchaseUnitName;
    }
    // Or if extraUnitName was not set, but saleUnit differs from baseUnit and multiplier > 1
    if (
      !extraUnitName &&
      saleUnitName &&
      saleUnitName.toLowerCase() !== baseUnitName.toLowerCase() &&
      rawMultiplier &&
      rawMultiplier > 1
    ) {
      extraUnitName = saleUnitName;
    }

    const warnings: string[] = [];
    const seenUnitNames = new Set<string>([baseUnitName.toLowerCase()]);
    const validExtraUnits: Array<{ name: string; multiplier: number; barcode: string | null }> = [];
    for (const candidate of [
      { name: extraUnitName, multiplier: rawMultiplier, barcode: rawExtraBarcode },
      { name: extraUnit2Name, multiplier: rawMultiplier2, barcode: rawExtraBarcode2 },
    ]) {
      if (candidate.name && (!candidate.multiplier || candidate.multiplier <= 0)) {
        warnings.push(
          `الصنف "${productName}": وحدة إضافية "${candidate.name}" بدون معامل تحويل — تم تجاهلها. اكتب المعامل في ملف الاستيراد.`,
        );
        continue;
      }
      if (!candidate.name && candidate.multiplier && candidate.multiplier > 1) {
        warnings.push(`الصنف "${productName}": معامل وحدة إضافية (${candidate.multiplier}) بدون اسم وحدة — تم تجاهله.`);
        continue;
      }
      if (!candidate.name || !candidate.multiplier || candidate.multiplier <= 0) continue;
      // P1-24: a non-weight product's pack multiplier must be a whole
      // count of base pieces; a fractional extra unit is dropped with
      // a named warning (same import pattern as the duplicate below),
      // never stored as an unpickable pack level.
      if (!isWeightUnitName(baseUnitName) && !Number.isInteger(candidate.multiplier)) {
        warnings.push(
          `الصنف "${productName}": تم تجاهل وحدة إضافية "${candidate.name}" لأن معاملها (${candidate.multiplier}) ليس عدداً صحيحاً والوحدة الأساسية "${baseUnitName}" ليست وحدة وزن. صحّح المعامل في ملف الاستيراد.`,
        );
        continue;
      }
      // R10 D2: never import an extra unit physically smaller than
      // the base (carton base + bottle extra inverts prices/stock);
      // skipped like the other invalid candidates in this loop.
      const baseRank = unitSizeRank(baseUnitName);
      const candidateRank = unitSizeRank(candidate.name);
      if (baseRank !== null && candidateRank !== null && candidateRank < baseRank) {
        warnings.push(
          `الصنف "${productName}": وحدة إضافية "${candidate.name}" أصغر من الوحدة الأساسية "${baseUnitName}" — تم تجاهلها، راجع ترتيب الوحدات في الشيت.`,
        );
        continue;
      }
      const key = candidate.name.toLowerCase();
      if (seenUnitNames.has(key)) {
        // R10-P0-13(b): a duplicate-named extra unit is dropped, but
        // never silently — the row warning names the product, the
        // dropped unit and its multiplier so the merchant can fix
        // the sheet instead of losing a pack level unnoticed.
        warnings.push(
          `الصنف "${productName}": تم تجاهل وحدة إضافية مكررة الاسم "${candidate.name}" (معامل ${candidate.multiplier}) لأن وحدة بنفس الاسم موجودة بالفعل في نفس الصف. غيّر اسم إحدى الوحدتين في ملف الاستيراد.`,
        );
        continue;
      }
      seenUnitNames.add(key);
      validExtraUnits.push({
        name: candidate.name,
        multiplier: candidate.multiplier,
        barcode: candidate.barcode,
      });
    }

    const matchedSaleExtra = saleUnitName
      ? validExtraUnits.find((u) => u.name.toLowerCase() === saleUnitName.toLowerCase())
      : undefined;
    const isBaseSaleDefault = !matchedSaleExtra;

    let defaultPurchaseExtra: (typeof validExtraUnits)[number] | undefined;
    if (validExtraUnits.length > 0) {
      if (purchaseUnitName) {
        defaultPurchaseExtra = validExtraUnits.find((u) => u.name.toLowerCase() === purchaseUnitName.toLowerCase());
      } else {
        defaultPurchaseExtra = validExtraUnits.reduce((largest, current) =>
          current.multiplier >= largest.multiplier ? current : largest,
        );
      }
    }
    const isBasePurchaseDefault = !defaultPurchaseExtra;

    // Prepare units to persist
    const unitsToInsert: Array<{
      name: string;
      multiplier: number;
      barcode: string | null;
      is_base_unit: boolean;
      is_sale_unit_default: boolean;
      is_purchase_unit_default: boolean;
    }> = [];

    // Base unit
    unitsToInsert.push({
      name: baseUnitName,
      multiplier: 1,
      barcode: productBarcode || null,
      is_base_unit: true,
      is_sale_unit_default: isBaseSaleDefault,
      is_purchase_unit_default: isBasePurchaseDefault,
    });

    // Extra units (supports up to 2 extra levels e.g. علبة + كرتونة)
    const usedBarcodes = new Set<string>();
    if (productBarcode) usedBarcodes.add(productBarcode.toLowerCase());
    for (const extra of validExtraUnits) {
      let extraBarcode = extra.barcode;
      if (extraBarcode && usedBarcodes.has(extraBarcode.toLowerCase())) {
        extraBarcode = null;
      } else if (extraBarcode) {
        usedBarcodes.add(extraBarcode.toLowerCase());
      }
      unitsToInsert.push({
        name: extra.name,
        multiplier: extra.multiplier,
        barcode: extraBarcode || null,
        is_base_unit: false,
        is_sale_unit_default: matchedSaleExtra?.name.toLowerCase() === extra.name.toLowerCase(),
        is_purchase_unit_default: defaultPurchaseExtra?.name.toLowerCase() === extra.name.toLowerCase(),
      });
    }

    // Delete existing units for this product
    await trx
      .deleteFrom('product_units')
      .where('product_id', '=', productId)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .execute();

    // Insert new units
    for (const unit of unitsToInsert) {
      // Barcode collision safety: if barcode is already claimed by another product in this tenant, null it out
      let safeBarcode = unit.barcode;
      if (safeBarcode) {
        const existingBarcode = await trx
          .selectFrom('product_units')
          .select(['id', 'product_id'])
          .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
          .where(sql`LOWER(barcode)`, '=', safeBarcode.toLowerCase())
          .where('product_id', '!=', productId)
          .executeTakeFirst();
        if (existingBarcode) {
          safeBarcode = null;
        }
      }

      await trx
        .insertInto('product_units')
        .values({
          product_id: productId,
          name: unit.name,
          multiplier: unit.multiplier,
          barcode: safeBarcode,
          is_base_unit: unit.is_base_unit,
          is_sale_unit_default: unit.is_sale_unit_default,
          is_purchase_unit_default: unit.is_purchase_unit_default,
          ...this.tenantFields(actor),
        })
        .execute();
    }
    return warnings;
  }
}
