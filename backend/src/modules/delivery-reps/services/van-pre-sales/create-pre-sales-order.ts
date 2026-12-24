import { Kysely, sql } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import { findByClientTxId, requireClientTxId } from '../../../../common/utils/client-tx-idempotency.helper';
import { AppError } from '../../../../common/errors/app-error';
import { formatDailyDocumentNumber } from '../../../../common/utils/document-number.util';
import { getTenantTimezone, normalizePgDateOnly, todayTenantDate } from '../../../../common/utils/tenant-timezone.util';
import { reserveLocationStock } from '../../../../common/utils/location-stock-ledger';
import {
  assertLocationIsSellable,
  loadOperationalSellableStockMap,
} from '../../../../common/utils/operational-sellable-stock';
import { assertWarehouseInRepScope, listRepUsableWarehouseScope, sortItemsByProductId } from '../van-common.util';
import {
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
  type MoneyDigits,
} from '../../../accounting/accounting-door';
import {
  baseUnitOf,
  convertToBase,
  fetchProductUnitsByProduct,
  isWeightUnitName,
} from '../../../../common/utils/packaging-units.util';
import { resolveVerifiedSaleUnit } from '../../../../common/utils/sale-unit-multiplier.engine';
import type { CreatePreSalesOrderDto, CreatePreSalesOrderResult } from './van-pre-sales-types';
import { PRE_SALES_ORDER_SOURCE } from './pre-sales-order-source';
import { findTenantCustomerByPhoneOrName } from '../../../../common/utils/customer-credit-permissions.util';
import { loadRepPermissions } from '../../../../common/utils/rep-settings.slice';
import { assertRepRouteForSale } from '../../../../common/utils/rep-route-gate';
import { assertCustomerPhoneIsNotRepPhone } from '../../../../common/utils/rep-linked-user.util';

export class CreatePreSalesOrderSlice {
  private get anyDb(): any {
    return this.db;
  }

  constructor(
    private readonly db: Kysely<Database>,
    private readonly resolveDefaultWarehouseLocationId: (
      tenantId: string,
      preferredLocationId?: number,
      productIds?: number[],
      repId?: number,
    ) => Promise<number | null>,
  ) {}

  /**
   * Rep books a Pre-Sales order from warehouse catalog, reserving inventory atomically.
   */
  async createPreSalesOrder(
    repId: number,
    tenantId: string,
    accountId: string,
    payload: CreatePreSalesOrderDto,
  ): Promise<CreatePreSalesOrderResult> {
    const clientTxId = requireClientTxId(payload, 'طلب الحجز المسبق');
    const replay = await findByClientTxId(this.anyDb, 'sales_orders', tenantId, clientTxId);
    if (replay) {
      const items = await this.anyDb
        .selectFrom('sales_order_items')
        .select(sql<number>`count(*)::int`.as('c'))
        .where('tenant_id', '=', tenantId)
        .where('sales_order_id', '=', replay.id)
        .executeTakeFirst();
      return {
        ok: true,
        orderId: Number(replay.id),
        orderNumber: replay.order_number,
        totalAmount: Number(replay.total_amount || 0),
        itemsCount: Number(items?.c || 0),
      };
    }
    if (!payload.items || !payload.items.length) {
      throw new AppError('يجب تحديد صنف واحد على الأقل لحجز الطلبية', 'EMPTY_PRESALE_ITEMS', 400);
    }
    // Pack 4: a qty <= 0 (or non-finite / bad product) line is an
    // explicit refusal naming the line, never a silent skip — a
    // skipped line booked an order the customer never agreed to
    // while the rep believed it was included.
    for (const item of payload.items) {
      const pid = Number(item.productId);
      const qty = Number(item.qty ?? item.quantity ?? 0);
      if (!Number.isInteger(pid) || pid <= 0) {
        throw new AppError(`رقم صنف غير صالح في طلب الحجز: ${item.productId}`, 'INVALID_PRESALE_PRODUCT', 400);
      }
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new AppError(
          `كمية الصنف رقم #${pid} يجب أن تكون أكبر من صفر (المُدخلة: ${item.qty ?? item.quantity ?? 0})`,
          'INVALID_PRESALE_QTY',
          400,
        );
      }
    }

    if (payload.paymentMethod === 'credit' && !payload.customerId && !payload.customerName) {
      throw new AppError('الطلبيات الآجلة تتطلب تحديد اسم العميل', 'CREDIT_REQUIRES_CUSTOMER', 400);
    }

    // Pack 4: the booking warehouse is inside the rep's usable scope
    // (the same evidence scope the catalog read enforces). An explicit
    // warehouse outside it is refused; with none named, the rep's most
    // recent load source wins, else the smart resolver's pick must
    // still pass the scope assert. A rep with no load history yet is
    // not refused (bootstrap, same rule as the catalog).
    const scope = await listRepUsableWarehouseScope(this.anyDb, tenantId, repId);
    const productIdsForLookup = payload.items.map((it: any) => Number(it.productId)).filter((id: number) => id > 0);
    let warehouseLocId = payload.warehouseLocationId ? Number(payload.warehouseLocationId) : 0;
    if (warehouseLocId > 0) {
      assertWarehouseInRepScope(scope, warehouseLocId);
    } else if (scope.hasLoadHistory && scope.mostRecentSourceWarehouseId) {
      warehouseLocId = scope.mostRecentSourceWarehouseId;
    } else {
      const resolved = await this.resolveDefaultWarehouseLocationId(tenantId, undefined, productIdsForLookup, repId);
      if (resolved) warehouseLocId = resolved;
      if (warehouseLocId > 0) assertWarehouseInRepScope(scope, warehouseLocId);
    }

    let orderId = 0;
    let finalOrderNumber = '';
    let totalAmount = 0;
    let grossSubtotalAmount = 0;
    let totalDiscountAmount = 0;

    await this.db.transaction().execute(async (trx) => {
      const trxAny: any = trx;
      // Book digits resolved once on THIS transaction handle (D4):
      // every derived pre-sale price/total below rounds at book digits.
      const moneyDigits: MoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(trx, tenantId));

      // Pack 4: the customer resolve/auto-create runs INSIDE the order
      // transaction, so a failed booking (stock, pricing, reservation)
      // rolls the auto-created customer back with it instead of
      // leaving an orphan customer row for an order that never
      // existed. All reads/writes here use the transaction handle.
      let customerId: number | null = payload.customerId ? Number(payload.customerId) : null;
      let customerName = (payload.customerName || '').trim() || 'عميل تجزئة ميداني';
      let customerPhone = payload.customerPhone || null;
      let customerAddress = payload.customerAddress || null;
      if (customerId) {
        const byId = await trxAny
          .selectFrom('customers')
          .select(['id', 'name', 'phone', 'address'])
          .where('id', '=', customerId)
          .where('tenant_id', '=', tenantId)
          .executeTakeFirst();
        // Van Package 4 slice B (P1-08): an unknown/foreign customerId
        // refuses instead of booking against a phantom id, and a
        // customer assigned to another rep is not bookable here (no
        // PIN channel on pre-sales; assignment is a supervisor act).
        // Booking never auto-appends this rep to the assignment.
        if (!byId) {
          throw new AppError('العميل غير موجود في هذه المنشأة', 'CUSTOMER_NOT_FOUND', 404);
        }
        await assertRepRouteForSale(trxAny, tenantId, repId, customerId);
        customerName = byId.name;
        if (!customerPhone) customerPhone = byId.phone || null;
        if (!customerAddress) customerAddress = byId.address || null;
      }
      if (!customerId && payload.customerName?.trim()) {
        // Shared tenant-scoped match: phone-normalized first, then name.
        const existing = await findTenantCustomerByPhoneOrName(trxAny, tenantId, {
          phone: payload.customerPhone,
          name: payload.customerName.trim(),
        });
        if (existing) {
          await assertRepRouteForSale(trxAny, tenantId, repId, Number(existing.id));
          customerId = Number(existing.id);
          customerName = existing.name;
        } else {
          // Auto-create is customer creation: can_add_customers gates
          // it (flag + rep identity; no PIN for a new customer).
          const repFlags = await loadRepPermissions(trxAny, tenantId, repId);
          if (!repFlags.can_add_customers) {
            throw new AppError(
              'صلاحية إنشاء العملاء (can_add_customers) مغلقة لهذا المندوب، فلا يمكنه إنشاء عميل جديد',
              'REP_CANNOT_ADD_CUSTOMERS',
              403,
            );
          }
          // The rep's own phone can never become the auto-created
          // customer's phone (invented-customer shape).
          await assertCustomerPhoneIsNotRepPhone(trxAny, tenantId, repId, payload.customerPhone);
          const [created] = await trxAny
            .insertInto('customers')
            .values({
              name: payload.customerName.trim(),
              phone: payload.customerPhone || null,
              address: payload.customerAddress || null,
              customer_type: 'cash',
              credit_limit: 0,
              metadata: JSON.stringify({
                assigned_rep_id: Number(repId),
                assigned_rep_ids: [Number(repId)],
                created_by_rep_id: Number(repId),
              }),
              is_active: true,
              tenant_id: tenantId,
              account_id: accountId,
            })
            .returning(['id', 'name'])
            .execute();
          customerId = Number(created.id);
          customerName = created.name;
        }
      }
      if (warehouseLocId > 0) {
        await assertLocationIsSellable(trx, tenantId, warehouseLocId);
      }
      const sortedItems = sortItemsByProductId(payload.items);
      const productIds = sortedItems.map((it) => Number(it.productId));

      // Fetch active offers for these products — the offer day is
      // the TENANT day (P7, single-server-clock rule).
      const nowIso = todayTenantDate(await getTenantTimezone(trx, tenantId));
      const offers = await trxAny
        .selectFrom('product_offers')
        .select([
          'product_id',
          'offer_type',
          'value',
          'min_qty',
          'start_date',
          'end_date',
          'bogo_buy_qty',
          'bogo_get_qty',
          'bogo_discount_percent',
        ])
        .where('product_id', 'in', productIds)
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .execute();

      const offersByProduct = new Map<number, any[]>();
      for (const off of offers) {
        const pid = Number(off.product_id);
        const start = normalizePgDateOnly(off.start_date);
        const end = normalizePgDateOnly(off.end_date);
        if ((!start || start <= nowIso) && (!end || end >= nowIso)) {
          if (!offersByProduct.has(pid)) offersByProduct.set(pid, []);
          offersByProduct.get(pid)!.push(off);
        }
      }

      const preparedOrderItems: any[] = [];
      // P1-24: the stored product_units rows are the only unit
      // authority — a client-sent unitMultiplier is a claim matched
      // against them, never a conversion factor.
      const unitsByProduct = await fetchProductUnitsByProduct(trxAny, tenantId, productIds);

      for (const item of sortedItems) {
        const pid = Number(item.productId);
        const qty = Number(item.qty ?? item.quantity ?? 0);
        if (!Number.isFinite(qty) || qty <= 0) {
          throw new AppError(`كمية الصنف رقم #${pid} يجب أن تكون أكبر من صفر`, 'INVALID_PRESALE_QTY', 400);
        }

        // Canonical Lock: Lock product row first
        const prod = await trxAny
          .selectFrom('products')
          .select([
            'id',
            'name',
            'retail_price',
            'wholesale_price',
            'credit_price',
            'consumer_price',
            'stock_qty',
            'reserved_qty',
          ])
          .where('id', '=', pid)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        if (!prod) {
          throw new AppError(`الصنف رقم #${pid} غير موجود في الكتالوج`, 'PRODUCT_NOT_FOUND', 404);
        }

        const unitRows = unitsByProduct.get(pid) || [];
        const verifiedUnit = resolveVerifiedSaleUnit(pid, unitRows, {
          unitId: (item as any).unitId,
          unitName: item.unitName,
          unitMultiplier: item.unitMultiplier ?? (item as any).multiplier,
        });
        const multiplier = verifiedUnit.multiplier;
        const totalBaseQty = convertToBase(qty, {
          name: verifiedUnit.unitName,
          multiplier,
          isWeight: baseUnitOf(unitRows).isWeight || isWeightUnitName(verifiedUnit.unitName),
        });
        const operationalSnapshot = (
          await loadOperationalSellableStockMap(
            trx,
            tenantId,
            [pid],
            new Map([[pid, { stock_qty: prod.stock_qty, reserved_qty: prod.reserved_qty }]]),
          )
        ).get(pid);
        const availableStock =
          operationalSnapshot?.operationalSellableQty ??
          Math.max(0, Number(prod.stock_qty || 0) - Number(prod.reserved_qty || 0));

        if (availableStock < totalBaseQty) {
          throw new AppError(
            `رصيد المخزن المتاح للصنف "${prod.name}" لا يكفي. المتاح للحجز: ${availableStock}، المطلوب: ${totalBaseQty}`,
            'INSUFFICIENT_WAREHOUSE_STOCK',
            400,
          );
        }

        // Determine baseline list price (Credit Price is official catalog baseline):
        const creditBasePrice =
          prod.credit_price != null && Number(prod.credit_price) > 0
            ? Number(prod.credit_price) * multiplier
            : Number(prod.retail_price || 0) * multiplier;

        const cashBasePrice = Number(prod.retail_price || 0) * multiplier;
        const listPrice = Math.max(creditBasePrice, cashBasePrice);

        const isCredit = payload.paymentMethod === 'credit';
        // When cash: grant cash discount equal to difference between list/credit price and cash price
        const cashDiscountPerUnit = isCredit ? 0 : Math.max(0, roundMoney(listPrice - cashBasePrice, moneyDigits));

        // Pack 4 server-only pricing: a client-sent unitPrice is
        // ignored entirely. Cash = retail x verified multiplier,
        // credit = the credit/list baseline, then the server offer
        // below — the calculate-item-price semantics, computed here
        // from the locked product row, never from the request.
        let unitPrice = isCredit ? listPrice : cashBasePrice;
        let pricingTierType: 'cash' | 'credit' | 'offer' = isCredit ? 'credit' : 'cash';
        let unitOfferSavings = 0;

        // Check applicable offers
        const activeOffers = offersByProduct.get(pid) || [];
        const getMinQty = (o: any) =>
          o.offer_type === 'bogo'
            ? Number(o.bogo_buy_qty || 1) + Number(o.bogo_get_qty || 1)
            : Math.max(1, Number(o.min_qty || 1));
        const matchingOffer = activeOffers
          .filter((off) => totalBaseQty >= getMinQty(off))
          .sort((a, b) => getMinQty(b) - getMinQty(a))[0];

        if (matchingOffer) {
          const offerVal = Number(matchingOffer.value || 0);
          if (matchingOffer.offer_type === 'percent' && offerVal > 0) {
            unitPrice = Math.max(0, roundMoney(unitPrice * (1 - offerVal / 100), moneyDigits));
            pricingTierType = 'offer';
            unitOfferSavings = Math.max(0, roundMoney(listPrice - unitPrice, moneyDigits));
          } else if (matchingOffer.offer_type === 'fixed' && offerVal > 0) {
            unitPrice = Math.max(0, roundMoney(unitPrice - offerVal * multiplier, moneyDigits));
            pricingTierType = 'offer';
            unitOfferSavings = Math.max(0, roundMoney(listPrice - unitPrice, moneyDigits));
          } else if (matchingOffer.offer_type === 'price' && offerVal > 0) {
            unitPrice = roundMoney(offerVal * multiplier, moneyDigits);
            pricingTierType = 'offer';
            unitOfferSavings = Math.max(0, roundMoney(listPrice - unitPrice, moneyDigits));
          } else if (matchingOffer.offer_type === 'bundle' && offerVal > 0) {
            const minQ = Math.max(1, Number(matchingOffer.min_qty || 1));
            const bundles = Math.floor(qty / minQ);
            const rem = qty % minQ;
            const bundleTotal = bundles * offerVal + rem * unitPrice;
            unitPrice = roundMoney(bundleTotal / qty, moneyDigits);
            pricingTierType = 'offer';
            unitOfferSavings = Math.max(0, roundMoney(listPrice - unitPrice, moneyDigits));
          } else if (matchingOffer.offer_type === 'bogo') {
            const buyQ = Math.max(1, Number(matchingOffer.bogo_buy_qty || 1));
            const getQ = Math.max(1, Number(matchingOffer.bogo_get_qty || 1));
            const discPct = Math.min(
              100,
              Math.max(0, Number(matchingOffer.bogo_discount_percent ?? (offerVal || 100))),
            );
            const cycle = buyQ + getQ;
            if (qty >= cycle) {
              const fullCycles = Math.floor(qty / cycle);
              const rem = qty % cycle;
              const freeUnits = fullCycles * getQ + Math.max(0, rem - buyQ);
              const discAmt = freeUnits * unitPrice * (discPct / 100);
              const netTot = Math.max(0, qty * unitPrice - discAmt);
              unitPrice = roundMoney(netTot / qty, moneyDigits);
              pricingTierType = 'offer';
              unitOfferSavings = Math.max(0, roundMoney(listPrice - unitPrice, moneyDigits));
            }
          }
        }

        const lineGrossTotal = roundMoney(listPrice * qty, moneyDigits);
        const lineNetTotal = roundMoney(unitPrice * qty, moneyDigits);
        const lineDiscount = Math.max(0, roundMoney(lineGrossTotal - lineNetTotal, moneyDigits));

        grossSubtotalAmount += lineGrossTotal;
        totalDiscountAmount += lineDiscount;
        totalAmount += lineNetTotal;

        const consumerPrice =
          prod.consumer_price != null && Number(prod.consumer_price) > 0
            ? roundMoney(Number(prod.consumer_price) * multiplier, moneyDigits)
            : null;

        preparedOrderItems.push({
          productId: pid,
          productName: prod.name,
          unitName: verifiedUnit.unitName,
          quantity: qty,
          unitMultiplier: multiplier,
          totalBaseQty,
          listPrice,
          unitPrice,
          consumerPrice,
          pricingTierType,
          unitOfferSavings,
          cashDiscountPerUnit,
          lineDiscount,
          lineTotal: lineNetTotal,
        });
      }

      // Atomically reserve inventory at location and product level
      await reserveLocationStock(trx, {
        tenantId,
        accountId,
        locationId: warehouseLocId > 0 ? warehouseLocId : null,
        items: preparedOrderItems.map((item) => ({
          productId: item.productId,
          qty: item.totalBaseQty,
        })),
      });

      // Generate order number SO-YYMMDD-XXXX
      const tempOrderNo = `TMP-SO-${Date.now()}`;
      const [insertedOrder] = await trxAny
        .insertInto('sales_orders')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          order_number: tempOrderNo,
          customer_id: customerId,
          customer_name: customerName,
          customer_phone: customerPhone,
          customer_address: customerAddress,
          branch_id: null,
          warehouse_location_id: warehouseLocId > 0 ? warehouseLocId : null,
          rep_id: repId,
          order_source: PRE_SALES_ORDER_SOURCE,
          payment_terms: payload.paymentMethod,
          subtotal: roundMoney(grossSubtotalAmount, moneyDigits),
          discount_amount: roundMoney(totalDiscountAmount, moneyDigits),
          tax_amount: 0,
          total_amount: roundMoney(totalAmount, moneyDigits),
          status: 'pending_approval',
          notes: payload.notes || null,
          client_tx_id: clientTxId,
          delivery_date: payload.deliveryDate ? new Date(payload.deliveryDate) : null,
          created_by: null,
          created_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .returning(['id'])
        .execute();

      orderId = Number(insertedOrder.id);
      finalOrderNumber = formatDailyDocumentNumber(
        'SO',
        orderId,
        new Date(),
        4,
        await getTenantTimezone(trx, tenantId),
      );

      await trxAny
        .updateTable('sales_orders')
        .set({ order_number: finalOrderNumber })
        .where('id', '=', orderId)
        .where('tenant_id', '=', tenantId)
        .execute();

      for (const poi of preparedOrderItems) {
        await trxAny
          .insertInto('sales_order_items')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            sales_order_id: orderId,
            product_id: poi.productId,
            product_name: poi.productName,
            unit_name: poi.unitName,
            unit_multiplier: poi.unitMultiplier,
            quantity: poi.quantity,
            reserved_quantity: poi.totalBaseQty,
            delivered_quantity: 0,
            unit_price: poi.unitPrice,
            consumer_price: poi.consumerPrice,
            pricing_tier_type: poi.pricingTierType,
            unit_offer_savings: poi.unitOfferSavings,
            discount: poi.lineDiscount,
            total: poi.lineTotal,
            created_at: sql`NOW()`,
          })
          .execute();
      }
    });

    return {
      ok: true,
      orderId,
      orderNumber: finalOrderNumber,
      totalAmount,
      itemsCount: payload.items.length,
    };
  }
}
