import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { getTenantTimezone } from '../../../../common/utils/tenant-timezone.util';
import {
  adoptListUnitPrice,
  judgeSaleLineList,
  loadSaleListLookup,
  resolveSaleLineAllowedPrice,
} from '../sale-line-allowed-price';
import { buildPreparedSaleItem, roundSaleResidual } from '../../helpers/sales-write.helper';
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
import { resolvePriceListDiscountCap } from '../../engines/price-list-discount-cap.engine';
import { loadPosDiscountCapSettings } from '../../helpers/pos-discount-cap-settings.helper';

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
              sql<string | null>`to_jsonb(p)->>'category_id'`.as('category_id'),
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

    // The list (assigned, or the tenant default, walk-in included) is
    // resolved ONCE per sale on the sale transaction, with its rules.
    const listLookup = await loadSaleListLookup(trx, scope.tenantId, normalized.customerId, productRows);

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
    if (isOfflineSyncSale || listLookup.context) {
      priceListCap = resolvePriceListDiscountCap(await loadPosDiscountCapSettings(trx, scope.tenantId));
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

      // The tier is derived server-side from the customer type — the
      // client-supplied priceType is accepted but is never the
      // authority. Offers are judged at the server sync instant
      // (INV-OFFLINE-SYNC-SERVER-TIMESTAMP).
      const linePrice = await resolveSaleLineAllowedPrice({
        trx,
        tenantId: scope.tenantId,
        customerType: ctx.customer?.customer_type,
        paymentType: normalized.paymentType,
        lookup: listLookup,
        product,
        unitMultiplier: Number(item.unitMultiplier || 1),
        offers: offersByProductId.get(item.productId) || [],
        qty: item.qty,
        now: ctx.serverSyncAt,
        businessTimezone,
        moneyDigits,
      });
      const allowedUnitPrice = linePrice.allowedUnitPrice;
      const effectiveUnitMultiplier = linePrice.unitMultiplier;
      // The derived tier is what the prepared item (and the stored
      // sale_items row) carries — the client's priceType never does.
      item.priceType = linePrice.priceType;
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
      // Wave 2 #8: an unmodified catalog tier price under a price list
      // adopts the list's allowed price instead of being refused.
      if (!isApprovedPrice && !isOfflineSyncSale && normalized.expectedTotal == null) {
        item.price = adoptListUnitPrice(linePrice, Number(item.price || 0));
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
              offlinePriceDriftAmount + Math.max(0, allowedUnitPrice - Number(item.price || 0)) * Number(item.qty || 0),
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
      // Every applied list line is judged at sale time against the
      // discount cap and the selling floor, whoever created the list;
      // above either it needs a manager PIN in compute-totals.
      // Approved-terms lines keep their own authority channel.
      const listVerdict = judgeSaleLineList(isApprovedPrice ? { ...linePrice, appliedList: null } : linePrice, {
        chargedUnitPrice: Number(item.price || 0),
        costPrice: Number(product.cost_price || 0),
        minSellingPrice: Number(product.min_selling_price || 0),
        capPercent: priceListCap.capPercent,
        fixedCapAmount: priceListCap.fixedCapAmount,
        sellerUserId: auth.userId,
        isOfflineSyncSale,
      });
      const priceListNeedsManagerPin = listVerdict.needsManagerPin;
      const effectiveAllowedUnitPrice =
        isApprovedPrice && approvedUnitPrice !== undefined ? Number(approvedUnitPrice) : listVerdict.floorUnitPrice;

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
