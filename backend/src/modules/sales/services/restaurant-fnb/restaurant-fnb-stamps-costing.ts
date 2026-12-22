import { Database } from '../../../../database/database.types';
import { Kysely, sql } from 'kysely';
import { tenantBaseCurrency } from '../../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../../accounting/engines/money-minor-units.engine';
import { TenantScope } from './restaurant-fnb-types';

export class RestaurantFnbStampsCostingSlice {
  constructor(private readonly db: Kysely<Database>) {}

  // ==========================================
  // 5. DIGITAL STAMP LOYALTY CARDS (PUNCH CARDS)
  // ==========================================

  async getCustomerStampCard(scope: TenantScope, customerId: number) {
    let card = await this.db
      .selectFrom('restaurant_stamp_cards')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('customer_id', '=', customerId)
      .executeTakeFirst();

    if (!card) {
      // Auto-create initial card
      const [newCard] = await this.db
        .insertInto('restaurant_stamp_cards')
        .values({
          tenant_id: scope.tenantId,
          customer_id: customerId,
          program_name: 'كوبون المشروبات والقهوة',
          target_stamps: 6,
          current_stamps: 0,
          total_completed_cards: 0,
          reward_description: 'مشروب مجاني عند اكتمال الختم',
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .execute();
      card = newCard;
    }

    return card;
  }

  async addCustomerStamp(scope: TenantScope, customerId: number, countToAdd: number = 1, saleId: number = 0) {
    const perms = scope.permissions || [];
    const allowed =
      scope.role === 'admin' ||
      scope.role === 'super_admin' ||
      perms.includes('*') ||
      ['sales', 'canDiscount', 'manage_restaurant', 'pos_manager'].some((p) => perms.includes(p));
    if (!allowed) {
      throw Object.assign(new Error('إضافة ختم الولاء تحتاج صلاحية مبيعات'), {
        code: 'STAMP_PERMISSION_REQUIRED',
        status: 403,
      });
    }
    if (!Number.isInteger(countToAdd) || countToAdd < 1 || countToAdd > 10) {
      throw Object.assign(new Error('عدد الأختام غير صالح'), { code: 'STAMP_COUNT_INVALID', status: 400 });
    }
    if (!Number.isInteger(saleId) || saleId <= 0) {
      throw Object.assign(new Error('ختم الولاء يرتبط برقم فاتورة حقيقية'), {
        code: 'STAMP_SALE_REQUIRED',
        status: 400,
      });
    }
    return this.db.transaction().execute(async (trx) => {
      const sale = await trx
        .selectFrom('sales')
        .select(['id', 'customer_id', 'status', 'total'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', saleId)
        .forUpdate()
        .executeTakeFirst();
      if (!sale || sale.status !== 'posted' || Number(sale.customer_id) !== customerId || !(Number(sale.total) > 0)) {
        throw Object.assign(new Error('فاتورة الختم غير صالحة لهذا العميل'), {
          code: 'STAMP_SALE_INVALID',
          status: 422,
        });
      }
      const duplicate = await trx
        .selectFrom('customer_loyalty_logs')
        .select(['id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('customer_id', '=', customerId)
        .where('sale_id', '=', saleId)
        .where('notes', 'like', 'STAMP:%')
        .executeTakeFirst();
      if (duplicate) {
        throw Object.assign(new Error('تم ختم هذه الفاتورة من قبل'), { code: 'STAMP_ALREADY_RECORDED', status: 409 });
      }
      let card = await trx
        .selectFrom('restaurant_stamp_cards')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .where('customer_id', '=', customerId)
        .forUpdate()
        .executeTakeFirst();
      if (!card) {
        const [newCard] = await trx
          .insertInto('restaurant_stamp_cards')
          .values({
            tenant_id: scope.tenantId,
            customer_id: customerId,
            program_name: 'كوبون المشروبات والقهوة',
            target_stamps: 6,
            current_stamps: 0,
            total_completed_cards: 0,
            reward_description: 'مشروب مجاني عند اكتمال الختم',
            created_at: new Date(),
            updated_at: new Date(),
          })
          .returningAll()
          .execute();
        card = newCard;
      }
      const target = card.target_stamps || 6;
      if (countToAdd > target) {
        throw Object.assign(new Error('عدد الأختام أكبر من هدف الكرت'), { code: 'STAMP_COUNT_INVALID', status: 400 });
      }
      let newStamps = (card.current_stamps || 0) + countToAdd;
      let newCompleted = card.total_completed_cards || 0;
      let rewardUnlocked = false;
      if (newStamps >= target) {
        rewardUnlocked = true;
        newCompleted += Math.floor(newStamps / target);
        newStamps = newStamps % target;
      }
      await trx
        .updateTable('restaurant_stamp_cards')
        .set({
          current_stamps: newStamps,
          total_completed_cards: newCompleted,
          last_stamped_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', card.id)
        .where('tenant_id', '=', scope.tenantId)
        .execute();
      const customer = await trx
        .selectFrom('customers')
        .select(['loyalty_points'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', customerId)
        .executeTakeFirst();
      await trx
        .insertInto('customer_loyalty_logs')
        .values({
          tenant_id: scope.tenantId,
          account_id: String(scope.accountId || ''),
          customer_id: customerId,
          points_change: 0,
          balance_after: Number(customer?.loyalty_points || 0),
          action_type: 'manual_adjust',
          sale_id: saleId,
          notes: `STAMP: +${countToAdd} stamp(s) for sale S-${saleId}`,
        })
        .execute();
      return {
        success: true,
        currentStamps: newStamps,
        targetStamps: target,
        totalCompletedCards: newCompleted,
        rewardUnlocked,
        message: rewardUnlocked
          ? `تهانينا! اكتمل كرت الأختام وحصل العميل على [${card.reward_description || 'مكافأة مجانية'}]!`
          : `تم إضافة ${countToAdd} ختم بنجاح (المتبقي للمكافأة: ${target - newStamps})`,
      };
    });
  }

  // ==========================================
  // 6. LIVE FOOD INFLATION & PLATE COST RADAR
  // ==========================================

  async getPlateCostFluctuations(scope: TenantScope) {
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, scope.tenantId));
    // Queries products that have BOM recipes and evaluates recent purchase costs vs standard recipe costs
    const productsWithBom = await sql<any>`
      SELECT
        p.id as product_id,
        p.name as product_name,
        p.retail_price as selling_price,
        p.cost_price as standard_cost,
        COALESCE(
          (SELECT SUM(l.quantity * COALESCE(comp.cost_price, 0))
           FROM manufacturing_boms b
           JOIN manufacturing_bom_lines l ON l.bom_id = b.id AND l.tenant_id = b.tenant_id
           JOIN products comp ON comp.id = l.component_product_id AND comp.tenant_id = b.tenant_id
           WHERE b.product_id = p.id AND b.tenant_id = ${scope.tenantId} AND b.is_active = true
           LIMIT 1),
          p.cost_price
        ) as live_recipe_cost
      FROM products p
      WHERE p.tenant_id = ${scope.tenantId}
        AND p.is_active = true
        AND EXISTS (
          SELECT 1 FROM manufacturing_boms b
          WHERE b.product_id = p.id AND b.tenant_id = ${scope.tenantId}
        )
      LIMIT 50;
    `.execute(this.db);

    const rows = productsWithBom.rows || [];

    return rows.map((r: any) => {
      const sellingPrice = Number(r.selling_price || 0);
      const standardCost = Number(r.standard_cost || 0);
      const liveCost = Number(r.live_recipe_cost || standardCost);
      const costInflationPct =
        standardCost > 0 ? Number((((liveCost - standardCost) / standardCost) * 100).toFixed(1)) : 0;

      const currentMarginPct =
        sellingPrice > 0 ? Number((((sellingPrice - liveCost) / sellingPrice) * 100).toFixed(1)) : 0;

      // Desired standard margin is 65% for restaurants
      const targetMargin = 0.65;
      const suggestedPrice = roundMoney(liveCost / (1 - targetMargin), moneyDigits);

      return {
        productId: r.product_id,
        productName: r.product_name,
        sellingPrice,
        standardCost,
        liveCost,
        costInflationPct,
        currentMarginPct,
        suggestedPrice: suggestedPrice > sellingPrice ? suggestedPrice : sellingPrice,
        isAlert: costInflationPct > 5 || currentMarginPct < 50,
      };
    });
  }

  // ==========================================
  // 7. MANAGER COMPS & VIP ON-THE-HOUSE ENGINE
  // ==========================================

  async getManagerComps(scope: TenantScope) {
    return this.db
      .selectFrom('restaurant_manager_comps')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute();
  }
}
