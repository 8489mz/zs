import { Inject, Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Kysely, sql } from 'kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { canManagePriceLists } from '../../../core/auth/utils/commerce-operation-guards';
import { assertActorIsNotLinkedRep } from '../../../common/utils/rep-linked-user.util';
import { KYSELY_DB } from '../../../database/database.constants';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, type MoneyDigits } from '../../accounting/engines/money-minor-units.engine';
import { resolveListEffectivePrice, resolvePriceListContext } from '../engines/price-list-resolution.engine';
import {
  evaluatePriceListDiscount,
  resolvePriceListDiscountCap,
  type PriceListCapProduct,
} from '../engines/price-list-discount-cap.engine';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';

/*
 * D5 sales — UpsertPriceListDto converted from an interface to
 * a class (Rule 5, in place), plus the nested item class and a
 * separate all-optional UpdatePriceListDto (the D3 promotion
 * precedent — the update service falls back to the stored row
 * for every field it does not receive).
 *
 * code is OPTIONAL in the DTO even though the interface declared
 * it required: the service falls back to the list name on
 * create (dto.code || dto.name) and to the stored code on
 * update (dto.code || existing.code). The caller sends it, but
 * a missing code is a legitimate service capability.
 */
export class PriceListItemDto {
  @IsOptional()
  @IsNumber()
  product_id?: number | null;

  @IsOptional()
  @IsString()
  product_name?: string | null;

  @IsOptional()
  @IsNumber()
  category_id?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0.001)
  @Max(1000000)
  min_quantity?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100000000)
  fixed_price?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  discount_percent?: number | null;
}

export class UpsertPriceListDto {
  @IsString()
  @IsNotEmpty()
  name!: string;

  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsIn(['percentage', 'fixed_override', 'markup_cost'])
  type?: 'percentage' | 'fixed_override' | 'markup_cost';

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  default_discount_percent?: number;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => PriceListItemDto)
  items?: PriceListItemDto[];

  /** S2 closure: server manager PIN when the effective discount exceeds the settings cap or the selling floor. */
  @IsOptional()
  @IsString()
  managerPin?: string;
}

export class UpdatePriceListDto {
  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  code?: string;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @IsIn(['percentage', 'fixed_override', 'markup_cost'])
  type?: 'percentage' | 'fixed_override' | 'markup_cost';

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1000)
  default_discount_percent?: number;

  @IsOptional()
  @IsBoolean()
  is_default?: boolean;

  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5000)
  @ValidateNested({ each: true })
  @Type(() => PriceListItemDto)
  items?: PriceListItemDto[];

  /** S2 closure: server manager PIN when the effective discount exceeds the settings cap or the selling floor. */
  @IsOptional()
  @IsString()
  managerPin?: string;
}

@Injectable()
export class PriceListsService {
  private readonly logger = new Logger(PriceListsService.name);

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async listPriceLists(auth: AuthContext) {
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    const lists = await this.db
      .selectFrom('price_lists')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('is_default', 'desc')
      .orderBy('name', 'asc')
      .execute();

    // Get item counts
    const counts = await this.db
      .selectFrom('price_list_items')
      .select(['price_list_id', sql<number>`count(*)::int`.as('item_count')])
      .where('tenant_id', '=', tenantId)
      .groupBy('price_list_id')
      .execute();

    const countMap = new Map<number, number>();
    for (const c of counts) {
      countMap.set(Number(c.price_list_id), Number(c.item_count));
    }

    return lists.map((l) => ({
      ...l,
      id: Number(l.id),
      default_discount_percent: Number(l.default_discount_percent || 0),
      items_count: countMap.get(Number(l.id)) || 0,
    }));
  }

  async getPriceList(auth: AuthContext, id: number) {
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    const priceList = await this.db
      .selectFrom('price_lists')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();

    if (!priceList) {
      throw new NotFoundException('قائمة الأسعار غير موجودة');
    }

    const items = await this.db
      .selectFrom('price_list_items')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('price_list_id', '=', id)
      .orderBy('min_quantity', 'asc')
      .execute();

    return {
      ...priceList,
      id: Number(priceList.id),
      default_discount_percent: Number(priceList.default_discount_percent || 0),
      items: items.map((it) => ({
        ...it,
        id: Number(it.id),
        min_quantity: Number(it.min_quantity || 1),
        fixed_price: it.fixed_price != null ? Number(it.fixed_price) : null,
        discount_percent: it.discount_percent != null ? Number(it.discount_percent) : null,
      })),
    };
  }

  async createPriceList(auth: AuthContext, dto: UpsertPriceListDto) {
    canManagePriceLists(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    const accountId = scope.accountId;
    await assertActorIsNotLinkedRep(
      this.db,
      tenantId,
      auth,
      'REP_PRICE_LIST_EDIT_FORBIDDEN',
      'غير مصرح للمندوب بإنشاء أو تعديل قوائم الأسعار',
    );

    if (!dto.name || !dto.name.trim()) {
      throw new BadRequestException('اسم قائمة الأسعار مطلوب');
    }
    await this.assertPriceListInputAllowed(
      auth,
      tenantId,
      dto.type || 'percentage',
      dto.default_discount_percent || 0,
      dto.items || [],
      dto.managerPin,
    );

    const code = (dto.code || dto.name).trim().toUpperCase().replace(/\s+/g, '_');

    // Check duplicate code
    const existing = await this.db
      .selectFrom('price_lists')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('code', '=', code)
      .executeTakeFirst();

    if (existing) {
      throw new BadRequestException('كود قائمة الأسعار مستخدم بالفعل');
    }

    return await this.db.transaction().execute(async (trx) => {
      if (dto.is_default) {
        // Reset previous default
        await trx.updateTable('price_lists').set({ is_default: false }).where('tenant_id', '=', tenantId).execute();
      }

      const inserted = await trx
        .insertInto('price_lists')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          name: dto.name.trim(),
          code: code,
          currency: dto.currency || 'EGP',
          type: dto.type || 'percentage',
          default_discount_percent: dto.default_discount_percent || 0,
          is_default: Boolean(dto.is_default),
          is_active: dto.is_active !== undefined ? Boolean(dto.is_active) : true,
          notes: dto.notes || null,
          created_by: auth.userId ?? null,
          updated_by: auth.userId ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      if (dto.items && dto.items.length > 0) {
        for (const item of dto.items) {
          await trx
            .insertInto('price_list_items')
            .values({
              tenant_id: tenantId,
              account_id: accountId,
              price_list_id: Number(inserted.id),
              product_id: item.product_id ? Number(item.product_id) : null,
              product_name: item.product_name || null,
              category_id: item.category_id ? Number(item.category_id) : null,
              min_quantity: item.min_quantity || 1,
              fixed_price: item.fixed_price != null ? item.fixed_price : null,
              discount_percent: item.discount_percent != null ? item.discount_percent : null,
            })
            .execute();
        }
      }

      return inserted;
    });
  }

  async updatePriceList(auth: AuthContext, id: number, dto: UpdatePriceListDto) {
    canManagePriceLists(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    const accountId = scope.accountId;
    await assertActorIsNotLinkedRep(
      this.db,
      tenantId,
      auth,
      'REP_PRICE_LIST_EDIT_FORBIDDEN',
      'غير مصرح للمندوب بإنشاء أو تعديل قوائم الأسعار',
    );

    const existing = await this.db
      .selectFrom('price_lists')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .executeTakeFirst();

    if (!existing) {
      throw new NotFoundException('قائمة الأسعار غير موجودة');
    }

    const code = (dto.code || existing.code).trim().toUpperCase().replace(/\s+/g, '_');
    const effectiveItems =
      dto.items ??
      (await this.db
        .selectFrom('price_list_items')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('price_list_id', '=', id)
        .execute());
    await this.assertPriceListInputAllowed(
      auth,
      tenantId,
      dto.type || existing.type || 'percentage',
      dto.default_discount_percent !== undefined
        ? dto.default_discount_percent
        : Number(existing.default_discount_percent || 0),
      effectiveItems as PriceListItemDto[],
      dto.managerPin,
    );

    return await this.db.transaction().execute(async (trx) => {
      if (dto.is_default) {
        await trx
          .updateTable('price_lists')
          .set({ is_default: false })
          .where('tenant_id', '=', tenantId)
          .where('id', '!=', id)
          .execute();
      }

      await trx
        .updateTable('price_lists')
        .set({
          name: dto.name ? dto.name.trim() : existing.name,
          code: code,
          currency: dto.currency || existing.currency,
          type: dto.type || existing.type,
          default_discount_percent:
            dto.default_discount_percent !== undefined
              ? dto.default_discount_percent
              : existing.default_discount_percent,
          is_default: dto.is_default !== undefined ? Boolean(dto.is_default) : existing.is_default,
          is_active: dto.is_active !== undefined ? Boolean(dto.is_active) : existing.is_active,
          notes: dto.notes !== undefined ? dto.notes : existing.notes,
          updated_by: auth.userId ?? null,
          updated_at: sql`now()`,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .execute();

      if (dto.items) {
        await trx
          .deleteFrom('price_list_items')
          .where('tenant_id', '=', tenantId)
          .where('price_list_id', '=', id)
          .execute();

        for (const item of dto.items) {
          await trx
            .insertInto('price_list_items')
            .values({
              tenant_id: tenantId,
              account_id: accountId,
              price_list_id: id,
              product_id: item.product_id ? Number(item.product_id) : null,
              product_name: item.product_name || null,
              category_id: item.category_id ? Number(item.category_id) : null,
              min_quantity: item.min_quantity || 1,
              fixed_price: item.fixed_price != null ? item.fixed_price : null,
              discount_percent: item.discount_percent != null ? item.discount_percent : null,
            })
            .execute();
        }
      }

      return { success: true, id };
    });
  }

  async deletePriceList(auth: AuthContext, id: number) {
    canManagePriceLists(auth);
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    await assertActorIsNotLinkedRep(
      this.db,
      tenantId,
      auth,
      'REP_PRICE_LIST_EDIT_FORBIDDEN',
      'غير مصرح للمندوب بإنشاء أو تعديل قوائم الأسعار',
    );

    return await this.db.transaction().execute(async (trx) => {
      // Detach from customers
      await trx
        .updateTable('customers')
        .set({ price_list_id: null })
        .where('tenant_id', '=', tenantId)
        .where('price_list_id', '=', id)
        .execute();

      await trx
        .deleteFrom('price_list_items')
        .where('tenant_id', '=', tenantId)
        .where('price_list_id', '=', id)
        .execute();

      await trx.deleteFrom('price_lists').where('tenant_id', '=', tenantId).where('id', '=', id).execute();

      return { success: true };
    });
  }

  private async assertPriceListInputAllowed(
    auth: AuthContext,
    tenantId: string,
    type: string,
    defaultPercent: number,
    items: PriceListItemDto[],
    managerPin?: string,
  ): Promise<void> {
    const percentCap = type === 'markup_cost' ? 1000 : 90;
    const bad = (msg: string) => {
      throw new BadRequestException(msg);
    };
    if (!Number.isFinite(Number(defaultPercent)) || Number(defaultPercent) < 0 || Number(defaultPercent) > percentCap) {
      bad(type === 'markup_cost' ? 'نسبة الربح فوق التكلفة خارج الحد المسموح' : 'نسبة خصم قائمة الأسعار لا تتجاوز 90%');
    }
    if (items.length > 5000) bad('عدد بنود قائمة الأسعار أكبر من الحد المسموح');
    for (const item of items) {
      if (
        item.min_quantity !== undefined &&
        (!Number.isFinite(Number(item.min_quantity)) || Number(item.min_quantity) <= 0)
      )
        bad('الكمية الدنيا في قائمة الأسعار غير صالحة');
      if (item.fixed_price != null && (!Number.isFinite(Number(item.fixed_price)) || Number(item.fixed_price) < 0))
        bad('السعر الثابت في قائمة الأسعار لا يكون سالباً');
      if (
        item.discount_percent != null &&
        (!Number.isFinite(Number(item.discount_percent)) ||
          Number(item.discount_percent) < 0 ||
          Number(item.discount_percent) > percentCap)
      ) {
        bad(
          type === 'markup_cost' ? 'نسبة الربح فوق التكلفة خارج الحد المسموح' : 'نسبة خصم قائمة الأسعار لا تتجاوز 90%',
        );
      }
    }
    // S2 closure: the WHOLE effective discount is judged — default,
    // category, product, fixed-vs-tier-base, markup fallthrough and
    // min-selling floor — against the settings discount cap. Above
    // the cap or below the floor, a server manager PIN is required;
    // role/permission self-approval is gone.
    const productRows = await sql<Record<string, string | null>>`
      select id::text as id,
        to_jsonb(products)->>'category_id' as category_id,
        to_jsonb(products)->>'cost_price' as cost_price,
        to_jsonb(products)->>'min_selling_price' as min_selling_price,
        to_jsonb(products)->>'retail_price' as retail_price,
        to_jsonb(products)->>'wholesale_price' as wholesale_price,
        to_jsonb(products)->>'half_wholesale_price' as half_wholesale_price,
        to_jsonb(products)->>'credit_price' as credit_price
      from products
      where tenant_id = ${tenantId}
    `.execute(this.db);
    const products: PriceListCapProduct[] = productRows.rows.map((row) => ({
      id: Number(row.id),
      categoryId: row.category_id != null ? Number(row.category_id) : null,
      costPrice: Number(row.cost_price || 0),
      minSellingPrice: Number(row.min_selling_price || 0),
      tierBases: [row.retail_price, row.wholesale_price, row.half_wholesale_price, row.credit_price]
        .map((value) => Number(value || 0))
        .filter((value) => value > 0),
    }));
    const knownIds = new Set(products.map((product) => product.id));
    for (const item of items) {
      if (item.product_id != null && Number(item.product_id) > 0 && !knownIds.has(Number(item.product_id))) {
        throw new BadRequestException(
          'PRICE_LIST_PRODUCT_NOT_IN_TENANT: بند قائمة الأسعار يشير إلى صنف غير موجود في المنشأة',
        );
      }
    }
    const settingRows = await this.db
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', [
        'posMaxDiscountThresholdEnabled',
        'posMaxDiscountThresholdType',
        'posMaxDiscountThresholdValue',
      ])
      .execute()
      .catch(() => []);
    const settings = new Map<string, unknown>();
    for (const row of settingRows) {
      let value: unknown = row.value;
      if (typeof value === 'string') {
        try {
          value = JSON.parse(value);
        } catch {
          value = row.value;
        }
      }
      settings.set(String(row.key), value);
    }
    const cap = resolvePriceListDiscountCap(settings);
    const verdict = evaluatePriceListDiscount({
      type,
      defaultPercent: Number(defaultPercent || 0),
      items,
      products,
      capPercent: cap.capPercent,
      fixedCapAmount: cap.fixedCapAmount,
    });
    if (verdict.needsManagerPin) {
      await authorizeManagerSecret(this.db, auth, String(managerPin || '').trim());
    }
  }

  /**
   * Calculates the effective price according to active price list and quantity tiers.
   * Delegates to price-list-resolution.engine (INV-VAN-PRICE-LIST-WIRING):
   * the same computation the POS and van sale paths run per line, so the
   * preview endpoint can never drift from the real sale path. An
   * assigned list that is gone or inactive falls through to the
   * tenant's active default list (then the base price).
   */
  async calculateEffectivePrice(
    auth: AuthContext,
    customerId: number | null,
    productId: number,
    quantity: number,
    basePrice: number,
    options?: { paymentTerms?: 'cash' | 'credit' },
  ) {
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;

    // Book digits resolved once (D4): effective prices round at the
    // tenant's book digits, never a hardcoded 2dp.
    const moneyDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));
    const context = await resolvePriceListContext(this.db, tenantId, customerId);
    return resolveListEffectivePrice(this.db, tenantId, context, productId, quantity, basePrice, options, moneyDigits);
  }
}
