import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { getTenantTimezone } from '../../../../common/utils/tenant-timezone.util';
import {
  prefetchPriceListItemsByProduct,
  resolveListEffectivePrice,
  resolvePriceListContext,
} from '../../engines/price-list-resolution.engine';
import {
  buildPreparedSaleItem,
  calculateAllowedSaleUnitPrice,
  roundSaleResidual,
} from '../../helpers/sales-write.helper';
import {
  decideOfflineSalePriceDrift,
  decideOfflineSaleStockGate,
  type OfflinePriceDriftItem,
  type OfflineStockShortfallItem,
} from '../../engines/pos-offline-sale.engine';
import { fetchSaleUnitsByProduct, resolveVerifiedSaleUnit } from '../../../../common/utils/sale-unit-multiplier.engine';
import type { ManualPriceReductionLine } from '../../../../common/utils/owner-alert.port';
import { buildManualPriceReductionLine } from '../../helpers/sales-owner-alert.helper';
import { approvedUnitPriceKey, type CreateSaleContext, type CreateSaleDeps } from './create-sale-types';
import {
  evaluateAppliedPriceListLine,
  priceListIsOwn,
  resolvePriceListDiscountCap,
} from '../../engines/price-list-discount-cap.engine';

export class PrepareSaleItemsService {
  constructor(
    private readonly assertUnitPriceChangeAllowed: CreateSaleDeps['assertUnitPriceChangeAllowed'],
    private readonly buildInsufficientStockError: CreateSaleDeps['buildInsufficientStockError'],
  ) {}

  /**
   * Phase 2 — load products, offers, BOMs and stock; build the prepared
   * items, their subtotal and the auto-production list. Facade L831-1004.
   */
  async prepareSaleItems(ctx: CreateSaleContext): Promise<void> {
    const { trx, scope, normalized, auth, effectiveTerms, moneyDigits, allowNegativeStockSales, eligibleLocations } =
      ctx;
    // P7 (single-server-clock rule): offer windows are evaluated in
    // the TENANT day — resolve the zone once per sale on this
    // transaction handle and pass it to the shared selector.
    const businessTimezone = await getTenantTimezone(trx, scope.tenantId);
    const productIds = Array.from(new Set(normalized.items.map((it) => it.productId)));
    const productRows =
      productIds.length > 0
        ? await trx
            .selectFrom('products as p')
            .leftJoin('manufacturing_boms as b', (join: any) =>
              join
                .onRef('b.product_id', '=', 'p.id')
                .onRef('b.tenant_id', '=', 'p.tenant_id')
                .on('b.is_active', '=', true),
            )
            .select([
              'p.id',
              'p.name',
              'p.name_en',
              'p.stock_qty',
              'p.reserved_qty',
              'p.retail_price',
              'p.wholesale_price',
              'p.half_wholesale_price',
              'p.credit_price',
              'p.cost_price',
              'p.min_selling_price',
              'p.item_type',
              'b.id as bom_id',
            ])
            .where('p.id', 'in', productIds)
            .where(sql<boolean>`p.tenant_id = ${scope.tenantId}`)
            .where('p.is_active', '=', true)
            .execute()
        : [];
    const productMap = new Map(productRows.map((p) => [Number(p.id), p]));
    const saleUnitsByProduct = await fetchSaleUnitsByProduct(trx, scope.tenantId, productIds);

    const allOffers =
      productIds.length > 0
        ? await trx
            .selectFrom('product_offers')
            .select([
              'product_id',
              'offer_type',
              'value',
              'start_date',
              'end_date',
              'min_qty',
              'bogo_buy_qty',
              'bogo_get_qty',
              'bogo_discount_percent',
              'happy_hour_start',
              'happy_hour_end',
              'days_of_week',
            ])
            .where('product_id', 'in', productIds)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .where('is_active', '=', true)
            .orderBy('id', 'desc')
            .execute()
        : [];
    const offersByProductId = new Map<number, typeof allOffers>();
    for (const off of allOffers) {
      const pId = Number(off.product_id);
      if (!offersByProductId.has(pId)) offersByProductId.set(pId, []);
      offersByProductId.get(pId)!.push(off);
    }

    const bomIds = productRows.map((p) => (p.bom_id ? Number(p.bom_id) : 0)).filter((id) => id > 0);
    const allBomLines =
      bomIds.length > 0
        ? await trx
            .selectFrom('manufacturing_bom_lines as l')
            .innerJoin('products as p', (join: any) =>
              join.onRef('p.id', '=', 'l.component_product_id').on('p.tenant_id', '=', scope.tenantId),
            )
            .select(['l.bom_id', 'p.name as component_name'])
            .where('l.bom_id', 'in', bomIds)
            .where('l.tenant_id', '=', scope.tenantId)
            .execute()
        : [];
    const bomNamesByBomId = new Map<number, string[]>();
    for (const bl of allBomLines) {
      const bId = Number(bl.bom_id);
      if (!bomNamesByBomId.has(bId)) bomNamesByBomId.set(bId, []);
      bomNamesByBomId.get(bId)!.push(String(bl.component_name || ''));
    }

    const allStockRows =
      normalized.locationId && productIds.length > 0
        ? await trx
            .selectFrom('product_location_stock')
            .select(['product_id', 'location_id', 'branch_id', 'qty', 'reserved_qty'])
            .where('product_id', 'in', productIds)
            .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
            .execute()
        : [];
    const stockRowsByProductId = new Map<number, typeof allStockRows>();
    for (const sr of allStockRows) {
      const pId = Number(sr.product_id);
      if (!stockRowsByProductId.has(pId)) stockRowsByProductId.set(pId, []);
      stockRowsByProductId.get(pId)!.push(sr);
    }

    // INV-VAN-PRICE-LIST-WIRING: the customer's list (assigned, or
    // the tenant default) is resolved ONCE per sale, on the sale
    // transaction — the customer row was already locked by
    // loadSaleContext, and a pool-handle read inside the open
    // transaction would deadlock on PGlite's single connection.
    // Walk-in sales (no customer) have no list and price at retail.
    const priceListContext = normalized.customerId
      ? await resolvePriceListContext(trx, scope.tenantId, normalized.customerId)
      : null;
    const prefetchedListItemsByProduct =
      priceListContext && productIds.length > 0
        ? await prefetchPriceListItemsByProduct(trx, scope.tenantId, priceListContext.priceListId, productIds)
        : null;
    // The engine's credit branch runs only for non-wholesale
    // customers on credit terms (wholesale beats credit).
    const enginePaymentTerms: 'cash' | 'credit' =
      ctx.customer?.customer_type === 'wholesale' ? 'cash' : normalized.paymentType === 'credit' ? 'credit' : 'cash';

    let subtotal = 0;
    const preparedItems = [];
    const autoProduceItems = [];
    const offlineStockShortfalls: OfflineStockShortfallItem[] = [];
    const offlinePriceDrifts: OfflinePriceDriftItem[] = [];
    let offlinePriceDriftAmount = 0;
    const manualPriceReductions: ManualPriceReductionLine[] = [];
    const isOfflineSyncSale = Boolean(ctx.isOfflineSyncSale);
    // S3 closure: offline drift is bounded by the normal authorised
    // discount cap from settings (default 10%), read once per sync.
    // Van critical P1 item 2: the same cap also judges every applied
    // price-list line at sale time (legacy lists included), so the
    // settings read runs whenever a list resolved for this sale too.
    let offlineDriftCapPercent = 10;
    let priceListCap = resolvePriceListDiscountCap(new Map());
    if (isOfflineSyncSale || priceListContext) {
      const capRows = await trx
        .selectFrom('settings')
        .select(['key', 'value'])
        .where('tenant_id', '=', scope.tenantId)
        .where('key', 'in', [
          'posMaxDiscountThresholdEnabled',
          'posMaxDiscountThresholdType',
          'posMaxDiscountThresholdValue',
        ])
        .execute()
        .catch(() => []);
      const capSettings = new Map<string, unknown>();
      for (const row of capRows) {
        let value: unknown = row.value;
        if (typeof value === 'string') {
          try {
            value = JSON.parse(value);
          } catch {
            value = row.value;
          }
        }
        capSettings.set(String(row.key), value);
      }
      priceListCap = resolvePriceListDiscountCap(capSettings);
      offlineDriftCapPercent = priceListCap.capPercent;
    }
    for (const item of normalized.items) {
      if (Number(item.price || 0) <= 0) {
        throw new AppError('Sale item price must be greater than zero', 'INVALID_SALE_PRICE', 400);
      }
      const product = productMap.get(item.productId);
      if (!product) throw new AppError(`Product #${item.productId} not found`, 'PRODUCT_NOT_FOUND', 404);
      // INV-SALE-UNIT-MULTIPLIER-VERIFIED: the stored product_units
      // factor replaces the client-sent one before any price, stock
      // or cost math; an unknown unit fails closed. Service lines
      // carry no stock conversion, so they pin to the base factor.
      if (product.item_type === 'service') {
        item.unitMultiplier = 1;
      } else {
        const verifiedUnit = resolveVerifiedSaleUnit(
          item.productId,
          saleUnitsByProduct.get(item.productId) || [],
          item,
        );
        item.unitMultiplier = verifiedUnit.multiplier;
        item.unitName = verifiedUnit.unitName;
      }

      const activeOffers = offersByProductId.get(item.productId) || [];
      // INV-VAN-PRICE-LIST-WIRING: the tier is derived server-side
      // from the customer type — the client-supplied priceType is
      // accepted by the DTO for compatibility but is never the
      // authority (a caller cannot claim wholesale by sending it).
      // Walk-in (no customer) prices at retail; VIP without a list
      // prices at retail (a list, when assigned, wins via the
      // engine below). The customer's assigned list (or the tenant
      // default), resolved once per sale above, discounts from the
      // tier base; when a list rule applies, the list price is the
      // allowed price and offers do not stack on it.
      const customerType = ctx.customer?.customer_type as string | undefined;
      const derivedPriceType: 'retail' | 'wholesale' | 'half_wholesale' | 'credit' =
        customerType === 'wholesale'
          ? 'wholesale'
          : customerType === 'half_wholesale'
            ? 'half_wholesale'
            : customerType === 'credit'
              ? 'credit'
              : 'retail';
      const tierBasePrice =
        Number(
          derivedPriceType === 'wholesale'
            ? product.wholesale_price || product.retail_price
            : derivedPriceType === 'half_wholesale'
              ? product.half_wholesale_price || product.wholesale_price || product.retail_price
              : derivedPriceType === 'credit'
                ? product.credit_price || product.retail_price
                : product.retail_price,
        ) || 0;
      const effectiveUnitMultiplier = Math.max(0.0001, Number(item.unitMultiplier || 1));
      const baseUnitsQty = item.qty * effectiveUnitMultiplier;
      const listPrice = await resolveListEffectivePrice(
        trx,
        scope.tenantId,
        priceListContext,
        item.productId,
        baseUnitsQty,
        tierBasePrice,
        {
          paymentTerms: enginePaymentTerms,
          prefetchedCreditPrice: product.credit_price != null ? Number(product.credit_price) : null,
          prefetchedListItems: prefetchedListItemsByProduct
            ? prefetchedListItemsByProduct.get(item.productId) || []
            : undefined,
          categoryId:
            (product as Record<string, unknown>).category_id != null
              ? Number((product as Record<string, unknown>).category_id)
              : null,
          costPrice: Number(product.cost_price || 0),
        },
        moneyDigits,
      );
      const listApplies = listPrice.appliedRule !== 'none';
      const allowedUnitPrice = calculateAllowedSaleUnitPrice({
        retailPrice: product.retail_price,
        wholesalePrice: product.wholesale_price,
        halfWholesalePrice: product.half_wholesale_price,
        creditPrice: product.credit_price,
        priceType: derivedPriceType,
        listEffectivePrice: listApplies ? listPrice.effectivePrice : null,
        offers: activeOffers,
        qty: item.qty,
        unitMultiplier: item.unitMultiplier,
        // INV-OFFLINE-SYNC-SERVER-TIMESTAMP: offers are judged at
        // the server sync instant, never at the client-claimed sale
        // time — an offer that expired during the outage no longer
        // applies. The price-drift absorber below posts the
        // collected price with an audit tag, so the sale does not
        // trip SALE_TOTAL_MISMATCH over the expired offer.
        now: ctx.serverSyncAt,
        businessTimezone,
        moneyDigits,
      });
      // The derived tier is what the prepared item (and the stored
      // sale_items row) carries — the client's priceType never does.
      item.priceType = derivedPriceType;
      const approvedLineUnitPrice =
        effectiveTerms?.approvedLineUnitPrices?.[
          `${item.productId}:${Math.max(0.0001, Number(item.unitMultiplier || 1))}:${Number(item.price || 0)}`
        ];
      // S4: the approved price binds to product AND verified sale
      // unit — a piece approval never approves a carton line.
      const approvedUnitPrice =
        approvedLineUnitPrice !== undefined
          ? approvedLineUnitPrice
          : effectiveTerms?.approvedUnitPrices?.[approvedUnitPriceKey(item.productId, item.unitMultiplier)];
      const isApprovedPrice =
        approvedUnitPrice !== undefined && Math.abs(Number(item.price || 0) - Number(approvedUnitPrice)) <= 0.0001;
      // Wave 2 #8: when a customer's price list applies and the caller sent
      // the unmodified catalog tier price (no manual edit), automatically adopt
      // the list's allowedUnitPrice instead of ignoring the price list for
      // admins/canEditPrice cashiers or rejecting other cashiers with 403.
      const unmodifiedCatalogPrice = roundSaleResidual(tierBasePrice * effectiveUnitMultiplier, moneyDigits);
      if (
        listApplies &&
        !isApprovedPrice &&
        !isOfflineSyncSale &&
        normalized.expectedTotal == null &&
        Math.abs(Number(item.price || 0) - unmodifiedCatalogPrice) <= 0.01 &&
        Math.abs(allowedUnitPrice - unmodifiedCatalogPrice) > 0.0001
      ) {
        item.price = allowedUnitPrice;
      }
      if (!isApprovedPrice) {
        try {
          await this.assertUnitPriceChangeAllowed(
            trx,
            auth,
            Number(item.price || 0),
            allowedUnitPrice,
            item.productId,
            normalized.managerPin,
          );
        } catch (priceErr) {
          const driftDecision = decideOfflineSalePriceDrift({
            isOfflineSyncSale,
            providedUnitPrice: Number(item.price || 0),
            allowedUnitPrice,
            productId: item.productId,
            productName: product.name,
            source: normalized.source,
            costPrice: Number(product.cost_price || 0),
            minSellingPrice: Number(product.min_selling_price || 0),
            maxDriftPercent: offlineDriftCapPercent,
          });
          if (!driftDecision.acceptWithAudit) {
            throw priceErr;
          }
          if (driftDecision.drift) {
            offlinePriceDrifts.push(driftDecision.drift);
            // The accepted drift is discount money: Phase 3 judges
            // it stacked with the invoice/line discount, never as a
            // second free allowance under the same cap.
            offlinePriceDriftAmount = roundSaleResidual(
              offlinePriceDriftAmount +
                Math.max(0, allowedUnitPrice - Number(item.price || 0)) * Number(item.qty || 0),
              moneyDigits,
            );
          }
        }
        const priceReduction = buildManualPriceReductionLine({
          productId: item.productId,
          productName: product.name,
          qty: Number(item.qty || 0),
          allowedUnitPrice,
          providedUnitPrice: Number(item.price || 0),
          moneyDigits,
        });
        if (priceReduction) manualPriceReductions.push(priceReduction);
      }
      // S2 closure: a list this seller created or last edited never
      // lowers their own POS floor — the floor's approved-terms price
      // falls back to the system terms (tier + offers, no list), so
      // the floor stays max(cost, min_selling) unless a manager PIN
      // approves below it.
      // Van critical P1 item 2: that exemption-by-creator is closed.
      // EVERY applied list line is judged at sale time against the
      // discount cap and the selling floor, whoever created the list
      // (own / legacy with no recorded creator / another user): a
      // line above the cap or below the floor never lowers the floor
      // and carries priceListNeedsManagerPin into compute-totals,
      // where a manager PIN is required before the sale posts. The
      // judged price is the price actually charged per base unit,
      // capped at the list price — a cashier who manually raises the
      // price back inside the cap/floor grants no deep discount and
      // needs no PIN for the list. Approved-terms lines keep their
      // own authority channel and are not re-judged as list lines.
      const chargedPerBaseUnit = Number(item.price || 0) / effectiveUnitMultiplier;
      const listVerdict =
        listApplies && listPrice.appliedRule !== 'list_no_discount' && !isApprovedPrice
          ? evaluateAppliedPriceListLine({
              basePrice: listPrice.basePrice,
              effectivePrice: Math.min(listPrice.effectivePrice, chargedPerBaseUnit),
              costPrice: Number(product.cost_price || 0),
              minSellingPrice: Number(product.min_selling_price || 0),
              capPercent: priceListCap.capPercent,
              fixedCapAmount: priceListCap.fixedCapAmount,
            })
          : null;
      const priceListNeedsManagerPin = Boolean(listVerdict?.needsManagerPin);
      const ownListApplies = listApplies && priceListIsOwn(priceListContext, auth.userId);
      const systemAllowedUnitPrice =
        ownListApplies || priceListNeedsManagerPin
          ? calculateAllowedSaleUnitPrice({
              retailPrice: product.retail_price,
              wholesalePrice: product.wholesale_price,
              halfWholesalePrice: product.half_wholesale_price,
              creditPrice: product.credit_price,
              priceType: derivedPriceType,
              listEffectivePrice: null,
              offers: activeOffers,
              qty: item.qty,
              unitMultiplier: item.unitMultiplier,
              now: ctx.serverSyncAt,
              businessTimezone,
              moneyDigits,
            })
          : allowedUnitPrice;
      const effectiveAllowedUnitPrice =
        isApprovedPrice && approvedUnitPrice !== undefined ? Number(approvedUnitPrice) : systemAllowedUnitPrice;

      let availableStockQty = 0;
      const productStockRows = stockRowsByProductId.get(item.productId) || [];
      if (!normalized.locationId) {
        availableStockQty = Math.max(0, Number(product.stock_qty || 0) - Number(product.reserved_qty || 0));
      } else if (eligibleLocations.length === 1) {
        const locRow = productStockRows.find((r) => Number(r.location_id) === Number(normalized.locationId));
        const unassignedRow = productStockRows.find((r) => r.location_id == null && r.branch_id == null);
        const locAvail = Math.max(0, Number(locRow?.qty || 0) - Number(locRow?.reserved_qty || 0));
        const unassignedAvail = Math.max(0, Number(unassignedRow?.qty || 0) - Number(unassignedRow?.reserved_qty || 0));
        availableStockQty = Number((locAvail + unassignedAvail).toFixed(3));
      } else {
        // If all_operational_locations is enabled, sum the stock of all eligible locations + unassigned
        const locIds = eligibleLocations.map((l) => l.id).filter((id) => id != null);
        let totalEligible = 0;
        for (const row of productStockRows) {
          const rowAvail = Math.max(0, Number(row.qty || 0) - Number(row.reserved_qty || 0));
          if (row.location_id == null && row.branch_id == null) {
            totalEligible += rowAvail;
          } else if (row.location_id != null && locIds.includes(Number(row.location_id))) {
            totalEligible += rowAvail;
          }
        }
        availableStockQty = Number(totalEligible.toFixed(3));
      }

      const hasBOM = !!product.bom_id;
      let finalProductName = product.name;

      if (hasBOM) {
        const bomLines = bomNamesByBomId.get(Number(product.bom_id)) || [];
        if (bomLines.length > 0) {
          finalProductName = `${product.name} (${bomLines.join(' + ')})`;
        }
      }

      const requiredQty = Number((Number(item.qty || 0) * Number(item.unitMultiplier || 1)).toFixed(3));
      const stockDecision = decideOfflineSaleStockGate({
        isOfflineSyncSale,
        allowNegativeStockSales,
        hasBom: hasBOM,
        isService: product.item_type === 'service',
        availableStockQty,
        requiredQty,
        productId: item.productId,
        productName: finalProductName,
      });
      if (!stockDecision.allowSale) {
        throw await this.buildInsufficientStockError(trx, {
          productId: item.productId,
          productName: finalProductName,
          currentLocationId: eligibleLocations.length === 1 ? eligibleLocations[0].id : null,
          currentLocationName: eligibleLocations.length > 1 ? 'المخازن المتاحة للفرع' : undefined,
          excludedLocationIds: eligibleLocations.map((l) => l.id).filter((id): id is number => id != null),
          currentAvailableQty: availableStockQty,
          requiredQty,
          tenantId: scope.tenantId,
        });
      }
      if (stockDecision.shortfall) {
        offlineStockShortfalls.push(stockDecision.shortfall);
      }

      const preparedItem = buildPreparedSaleItem(
        { ...product, name: finalProductName, stock_qty: availableStockQty },
        item,
        {
          allowNegativeStockSales: stockDecision.allowNegativeMovement,
          moneyDigits,
        },
      );

      subtotal += preparedItem.lineTotal;
      preparedItems.push({
        ...preparedItem,
        isService: product.item_type === 'service',
        effectiveAllowedUnitPrice,
        priceListNeedsManagerPin,
      });

      if (hasBOM) {
        autoProduceItems.push({
          productId: item.productId,
          requiredQty: preparedItem.requiredQty,
          availableQty: availableStockQty,
          hasBOM: true,
          bomId: Number(product.bom_id),
          unitMultiplier: item.unitMultiplier,
        });
      }
    }
    ctx.productMap = productMap;
    ctx.offersByProductId = offersByProductId;
    ctx.bomNamesByBomId = bomNamesByBomId;
    ctx.stockRowsByProductId = stockRowsByProductId;
    ctx.subtotal = subtotal;
    ctx.preparedItems = preparedItems;
    ctx.autoProduceItems = autoProduceItems;
    ctx.offlineStockShortfalls = offlineStockShortfalls;
    ctx.offlinePriceDrifts = offlinePriceDrifts;
    ctx.offlinePriceDriftAmount = offlinePriceDriftAmount;
    ctx.manualPriceReductions = manualPriceReductions;
  }
}
