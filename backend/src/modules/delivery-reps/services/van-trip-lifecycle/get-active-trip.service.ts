import { Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { normalizeCustomerCode, getCustomerRepBalancesMap, getMonthlyOfficialHolidayDates } from '../van-common.util';
import { getRepMonthlyFigures, resolveRepMonthBounds } from '../rep-month-figures.helper';
import {
  calculateRepTargetMetrics,
  evaluateBatchExpiryStatus,
  extractAssignedRepIds,
  customerRouteOrNameAssignment,
  repVisibleAvailableCredit,
  resolveIsolatedRepCustomerBalance,
  getVanRepDiscountCapPercent,
} from '../../rep-target.engine';
import { getTenantTimezone, todayTenantDate } from '../../../../common/utils/tenant-timezone.util';
import { getCashDiscountPercent } from '../../../../common/utils/rep-settings.slice';
import { loadVanStockCountCeilingInputs, physicalCountCeiling } from './van-stock-count-ceiling.slice';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../../../accounting/accounting-door';
import {
  type GetActiveTripResult,
  type VanStockItem,
  type VanTripLifecycleDeps,
  type VanTripSummary,
} from './van-trip-types';
import { collectPackagingUnits, pickDefaultPackagingUnit } from '../../../../common/utils/packaging-units.util';
import { getVanFeatureFlags } from '../van-feature-lock.helper';
import { buildVanOffersByProduct } from './van-offer-payload.helper';
import { signTripPrices } from './van-price-proof.helper';
import {
  getVanTenantTax,
  loadAssignedVehicle,
  loadVanReceiptSettings,
  type VanReceiptSettings,
} from './active-trip-reads.helper';
import { isCreditUnlimited } from '../../../../common/utils/customer-credit-limit';
import { loadVanBlindSettings } from '../van-blind-settings.helper';
@Injectable()
export class GetActiveTripService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly getOrCreateVanLocation: VanTripLifecycleDeps['getOrCreateVanLocation'],
    private readonly listRepServedCustomerIds: VanTripLifecycleDeps['listRepServedCustomerIds'],
    private readonly isSupervisorPinRequiredForSettlement: (tenantId: string) => Promise<boolean>,
    private readonly isBlindSettlementEnabled: (tenantId: string) => Promise<boolean>,
  ) {}

  private get anyDb(): any {
    return this.db;
  }

  async getReceiptSettings(tenantId: string): Promise<VanReceiptSettings> {
    return loadVanReceiptSettings(this.anyDb, tenantId);
  }

  /**
   * Retrieves active open trip and current car inventory for a delivery representative.
   */
  async getActiveTrip(repId: number, tenantId: string, accountId: string): Promise<GetActiveTripResult> {
    const requireSupervisorPinForSettlement = await this.isSupervisorPinRequiredForSettlement(tenantId);
    const blindSettings = await loadVanBlindSettings(this.anyDb, tenantId);
    // INV-VAN-DEFERRED-STOCK-COUNT: surface the morning count owed
    // from last night's cash-only close; expected qty only when the
    // count is not blind.
    const pendingDeferredRow = await this.anyDb
      .selectFrom('van_sales_trips')
      .select(['id', 'van_location_id', 'stock_count_deferred_at', 'stock_count_snapshot'])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('stock_count_deferred_at', 'is not', null)
      .where('stock_count_resolved_at', 'is', null)
      .orderBy('id', 'desc')
      .executeTakeFirst()
      .catch(() => null);
    // Cumulative pending count: items are the vehicle's CURRENT
    // book stock merged with the deferral snapshot (sold-out items
    // stay at expected 0), so loads on top are counted too.
    let pendingDeferredCount: any = null;
    if (pendingDeferredRow) {
      const snapRows =
        (typeof pendingDeferredRow.stock_count_snapshot === 'string'
          ? JSON.parse(pendingDeferredRow.stock_count_snapshot)
          : pendingDeferredRow.stock_count_snapshot) || [];
      const currentRows = await this.anyDb
        .selectFrom('product_location_stock as pls')
        .innerJoin('products as p', (join: any) =>
          join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
        )
        .select([
          'pls.product_id as productId',
          sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
          sql<string>`coalesce(p.name, '')`.as('name'),
        ])
        .where('pls.location_id', '=', Number(pendingDeferredRow.van_location_id))
        .where('pls.tenant_id', '=', tenantId)
        .where(sql<boolean>`cast(pls.qty as numeric) <> 0`)
        .execute()
        .catch(() => []);
      const byId = new Map<number, any>();
      for (const i of snapRows)
        byId.set(Number(i.productId), {
          productId: Number(i.productId),
          productName: String(i.productName || ''),
          expectedQty: 0,
        });
      for (const r of currentRows)
        byId.set(Number(r.productId), {
          productId: Number(r.productId),
          productName: String(r.name || ''),
          expectedQty: Number(r.qty || 0),
        });
      pendingDeferredCount = {
        tripId: Number(pendingDeferredRow.id),
        deferredAt: String(pendingDeferredRow.stock_count_deferred_at),
        items: [...byId.values()].map((i: any) => ({
          productId: i.productId,
          productName: i.productName,
          ...(blindSettings.blindCount ? {} : { expectedQty: i.expectedQty }),
        })),
      };
    }
    const isBlindSettlement = blindSettings.blindCash;
    const serverTimezone = await getTenantTimezone(this.anyDb, tenantId);
    const serverTime = new Date().toISOString();
    const discountCapPercent = await getVanRepDiscountCapPercent(this.anyDb, tenantId);
    const cashDiscountPercent = await getCashDiscountPercent(this.anyDb, tenantId);
    const vanFeatures = await getVanFeatureFlags(this.anyDb, tenantId);
    const { taxRate, taxMode } = await getVanTenantTax(this.anyDb, tenantId);
    const receiptSettings = await loadVanReceiptSettings(this.anyDb, tenantId);
    const vanLoc = await this.getOrCreateVanLocation(repId, tenantId, accountId);

    const assignedVehicle = await loadAssignedVehicle(this.anyDb, tenantId, repId, vanLoc.id);

    const tripRow = await this.anyDb
      .selectFrom('van_sales_trips as vt')
      .leftJoin('stock_locations as src', (join: any) =>
        join.onRef('src.id', '=', 'vt.source_warehouse_id').onRef('src.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('stock_locations as van', (join: any) =>
        join.onRef('van.id', '=', 'vt.van_location_id').onRef('van.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vt.rep_id').onRef('dr.tenant_id', '=', 'vt.tenant_id'),
      )
      .leftJoin('fleet_vehicles as fv', (join: any) =>
        join.onRef('fv.id', '=', 'vt.vehicle_id').onRef('fv.tenant_id', '=', 'vt.tenant_id'),
      )
      .select([
        'vt.id',
        'vt.rep_id as repId',
        sql<string>`coalesce(dr.name, '')`.as('repName'),
        'vt.vehicle_id as vehicleId',
        sql<string>`coalesce(fv.plate_number, '')`.as('vehiclePlate'),
        sql<string>`coalesce(fv.model_name, '')`.as('vehicleModel'),
        sql<number>`cast(coalesce(vt.start_odometer, fv.current_odometer, 0) as numeric)`.as('startOdometer'),
        sql<number>`cast(coalesce(vt.end_odometer, 0) as numeric)`.as('endOdometer'),
        'vt.van_location_id as vanLocationId',
        sql<string>`coalesce(van.name, '')`.as('vanLocationName'),
        'vt.source_warehouse_id as sourceWarehouseId',
        sql<string>`coalesce(src.name, '')`.as('sourceWarehouseName'),
        'vt.status',
        'vt.settlement_status as settlementStatus',
        'vt.opened_at as openedAt',
        'vt.closed_at as closedAt',
        'vt.submitted_at as submittedAt',
        sql<number>`cast(coalesce(vt.loaded_amount, 0) as numeric)`.as('loadedAmount'),
        sql<number>`cast(coalesce(vt.sales_amount, 0) as numeric)`.as('salesAmount'),
        sql<number>`cast(coalesce(vt.cash_collected, 0) as numeric)`.as('cashCollected'),
        sql<number>`cast(coalesce(vt.credit_sales, 0) as numeric)`.as('creditSales'),
        sql<number>`cast(coalesce(vt.returns_amount, 0) as numeric)`.as('returnsAmount'),
        sql<number>`cast(coalesce(vt.cash_refunds, 0) as numeric)`.as('cashRefunds'),
        sql<number>`cast(coalesce(vt.variance, 0) as numeric)`.as('variance'),
        sql<number>`cast(coalesce(vt.distance_km, 0) as numeric)`.as('distanceKm'),
        sql<number>`cast(coalesce(vt.stock_variance_amount, 0) as numeric)`.as('stockVarianceAmount'),
        sql<number>`cast(coalesce(vt.total_instapay_sales, 0) as numeric)`.as('totalInstapaySales'),
        sql<number>`cast(coalesce(vt.total_instapay_collections, 0) as numeric)`.as('totalInstapayCollections'),
        'vt.night_stock_approved as nightStockApproved',
        'vt.notes',
      ])
      .where('vt.rep_id', '=', repId)
      .where('vt.tenant_id', '=', tenantId)
      .where('vt.status', '=', 'open')
      .orderBy('vt.id', 'desc')
      .executeTakeFirst();

    // Fetch current inventory in the Van
    const invRows = await this.anyDb
      .selectFrom('product_location_stock as pls')
      .innerJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
      )
      .leftJoin('product_units as pu', (join: any) =>
        join
          .onRef('pu.product_id', '=', 'p.id')
          .onRef('pu.tenant_id', '=', 'pls.tenant_id')
          .on('pu.multiplier', '>', 1),
      )
      .select([
        'p.id as productId',
        'p.name as productName',
        'p.barcode',
        'p.metadata as productMetadata',
        sql<boolean>`COALESCE((to_jsonb(p)->>'bonus_enabled')::boolean, false)`.as('bonusEnabled'),
        sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
        sql<number>`cast(coalesce(p.cost_price, 0) as numeric)`.as('costPrice'),
        sql<number>`cast(coalesce(p.retail_price, 0) as numeric)`.as('retailPrice'),
        sql<number>`cast(coalesce(p.wholesale_price, 0) as numeric)`.as('wholesalePrice'),
        sql<string | null>`to_jsonb(p)->>'half_wholesale_price'`.as('halfWholesalePrice'),
        'pu.name as unitName',
      ])
      .where('pls.location_id', '=', vanLoc.id)
      .where('pls.tenant_id', '=', tenantId)
      .where(sql<boolean>`cast(pls.qty as numeric) > 0`)
      .orderBy('p.name', 'asc')
      .execute();

    // Determine source warehouse to query main stock
    let sourceWarehouseId = tripRow?.sourceWarehouseId ? Number(tripRow.sourceWarehouseId) : null;
    if (!sourceWarehouseId) {
      const defaultWh = await this.anyDb
        .selectFrom('stock_locations')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where(sql<boolean>`location_type in ('branch_stock', 'internal_warehouse')`)
        .where('is_active', '=', true)
        .orderBy('id', 'asc')
        .executeTakeFirst();
      if (defaultWh) sourceWarehouseId = Number(defaultWh.id);
    }

    const mainStockMap = new Map<number, number>();
    if (sourceWarehouseId) {
      const sourceStocks = await this.anyDb
        .selectFrom('product_location_stock')
        .select(['product_id', sql<number>`cast(coalesce(qty, 0) as numeric)`.as('qty')])
        .where('location_id', '=', sourceWarehouseId)
        .where('tenant_id', '=', tenantId)
        .execute();
      for (const s of sourceStocks) {
        mainStockMap.set(Number(s.product_id), Number(s.qty || 0));
      }
    }

    // Query active promotional offers for van inventory items
    const prodIds = invRows.map((r: any) => Number(r.productId)).filter((id: number) => id > 0);
    // Offer windows use the TENANT day (P7, single-server-clock
    // rule): the same clock the sale writers use, so the inventory
    // fetch agrees with the writer instead of sampling host-local.
    const todayIso = todayTenantDate(await getTenantTimezone(this.anyDb, tenantId));
    const activeOffers =
      prodIds.length > 0
        ? await this.anyDb
            .selectFrom('product_offers')
            .select([
              'id',
              'product_id',
              'offer_type',
              'value',
              'start_date',
              'end_date',
              'min_qty',
              'bogo_buy_qty',
              'bogo_get_qty',
              'bogo_discount_percent',
              sql<string | null>`to_jsonb(product_offers)->>'happy_hour_start'`.as('happy_hour_start'),
              sql<string | null>`to_jsonb(product_offers)->>'happy_hour_end'`.as('happy_hour_end'),
              sql<string | null>`to_jsonb(product_offers)->>'days_of_week'`.as('days_of_week'),
            ])
            .where('product_id', 'in', prodIds)
            .where('tenant_id', '=', tenantId)
            .where('is_active', '=', true)
            .where((eb: any) =>
              eb.and([
                eb.or([eb('start_date', 'is', null), eb('start_date', '<=', todayIso)]),
                eb.or([eb('end_date', 'is', null), eb('end_date', '>=', todayIso)]),
              ]),
            )
            .orderBy('id', 'desc')
            .execute()
        : [];

    const offerPayloadByProdId = buildVanOffersByProduct(activeOffers, vanFeatures.bogo);
    const offersByProdId = new Map<number, any>();
    for (const off of activeOffers) {
      if (!vanFeatures.bogo && off.offer_type === 'bogo') continue; // week-1 BOGO lock
      const pid = Number(off.product_id);
      if (!offersByProdId.has(pid)) {
        offersByProdId.set(pid, off);
      }
    }

    // Query product units and FEFO batches for van inventory items
    const [rawUnits, batchRows] =
      prodIds.length > 0
        ? await Promise.all([
            this.anyDb
              .selectFrom('product_units')
              .select(['id', 'product_id', 'name', 'multiplier', 'is_base_unit', 'is_sale_unit_default'])
              .where('tenant_id', '=', tenantId)
              .where('product_id', 'in', prodIds)
              .orderBy('multiplier', 'asc')
              .execute(),
            this.anyDb
              .selectFrom('pharmacy_batches')
              .select(['product_id', 'batch_number', 'expiry_date', 'quantity'])
              .where('tenant_id', '=', tenantId)
              .where('product_id', 'in', prodIds)
              .where(sql<boolean>`cast(coalesce(quantity, 0) as numeric) > 0`)
              .orderBy('expiry_date', 'asc')
              .execute()
              .catch(() => []),
          ])
        : [[], []];

    const fefoBatchByProdId = new Map<number, { batchNumber: string | null; expiryDate: string }>();
    for (const b of batchRows || []) {
      const pid = Number(b.product_id);
      if (!pid || !b.expiry_date) continue;
      if (!fefoBatchByProdId.has(pid)) {
        fefoBatchByProdId.set(pid, {
          batchNumber: b.batch_number ? String(b.batch_number) : null,
          expiryDate: String(b.expiry_date),
        });
      }
    }

    const unitsByProdId = new Map<number, any[]>();
    for (const u of rawUnits) {
      const pid = Number(u.product_id);
      if (!unitsByProdId.has(pid)) unitsByProdId.set(pid, []);
      unitsByProdId.get(pid)!.push({
        id: Number(u.id),
        name: u.name,
        multiplier: Number(u.multiplier || 1),
        isBase: Boolean(u.is_base_unit) || Number(u.multiplier) === 1,
        isSaleUnitDefault: Boolean(u.is_sale_unit_default),
      });
    }

    // Book digits resolved once (D4): the offer prices below round
    // at book digits, never a hardcoded 2dp.
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));

    // Optional enrichment for price-list preview (safe against minimal test schemas):
    // category_id / credit_price on products, price_list_id on customers, and active price_lists.
    const [productExtrasRows, customerPriceListRows, priceListRows, priceListItemRows] = await Promise.all([
      prodIds.length > 0
        ? this.anyDb
            .selectFrom('products')
            .select(['id', 'category_id', 'credit_price'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', prodIds)
            .execute()
            .catch(() => [])
        : Promise.resolve([]),
      this.anyDb
        .selectFrom('customers')
        .select(['id', 'price_list_id'])
        .where('tenant_id', '=', tenantId)
        .where('price_list_id', 'is not', null)
        .execute()
        .catch(() => []),
      this.anyDb
        .selectFrom('price_lists')
        .select(['id', 'name', 'type', 'default_discount_percent', 'is_default'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .orderBy('is_default', 'desc')
        .execute()
        .catch(() => []),
      // P1-42: product rules are read only for products actually in
      // the van (the rep's sellable scope); category rules
      // (product_id null) are filtered to van categories when the
      // response lists are assembled below.
      this.anyDb
        .selectFrom('price_list_items')
        .select(['price_list_id', 'product_id', 'category_id', 'min_quantity', 'fixed_price', 'discount_percent'])
        .where('tenant_id', '=', tenantId)
        .where((eb: any) =>
          prodIds.length > 0
            ? eb.or([eb('product_id', 'is', null), eb('product_id', 'in', prodIds)])
            : eb('product_id', 'is', null),
        )
        .orderBy('min_quantity', 'desc')
        .execute()
        .catch(() => []),
    ]);

    const productExtrasById = new Map<number, { categoryId: number | null; creditPrice: number | null }>();
    for (const row of productExtrasRows || []) {
      productExtrasById.set(Number(row.id), {
        categoryId: row.category_id != null ? Number(row.category_id) : null,
        creditPrice: row.credit_price != null ? Number(row.credit_price) : null,
      });
    }
    const customerPriceListById = new Map<number, number>();
    for (const row of customerPriceListRows || []) {
      if (row.price_list_id != null) {
        customerPriceListById.set(Number(row.id), Number(row.price_list_id));
      }
    }
    const priceListItemsByListId = new Map<
      number,
      Array<{
        productId: number | null;
        categoryId: number | null;
        minQuantity: number;
        fixedPrice: number | null;
        discountPercent: number | null;
      }>
    >();
    for (const item of priceListItemRows || []) {
      const listId = Number(item.price_list_id);
      if (!priceListItemsByListId.has(listId)) priceListItemsByListId.set(listId, []);
      priceListItemsByListId.get(listId)!.push({
        productId: item.product_id != null ? Number(item.product_id) : null,
        categoryId: item.category_id != null ? Number(item.category_id) : null,
        minQuantity: Number(item.min_quantity || 1),
        fixedPrice: item.fixed_price != null ? Number(item.fixed_price) : null,
        discountPercent: item.discount_percent != null ? Number(item.discount_percent) : null,
      });
    }
    // P1-42: the response price lists are assembled AFTER the rep's
    // scoped customers are known (below) — only the lists those
    // customers use plus the tenant default list leave the server,
    // never every active tenant list.

    const nowRef = new Date();
    // INV-VAN-SETTLE-COUNT-CEILING: the physical ceiling per item
    // (opening van qty + qty loaded on this trip) the settle tab
    // blocks on — the same ceiling the settle service enforces, so
    // the two can never disagree. No active trip means no window
    // start, so the read falls back to all movement history.
    const countCeilings = await loadVanStockCountCeilingInputs(this.anyDb, {
      tenantId,
      vanLocationId: vanLoc.id,
      openedAt: tripRow?.openedAt ? String(tripRow.openedAt) : null,
    });
    const inventory: VanStockItem[] = invRows.map((r: any) => {
      const pid = Number(r.productId);
      const baseRetail = Number(r.retailPrice || 0);
      const offer = offersByProdId.get(pid);
      const availUnits = unitsByProdId.get(pid) || [];
      const packagingUnits = collectPackagingUnits(availUnits);
      const packUnitObj = pickDefaultPackagingUnit(packagingUnits);
      let effectiveRetail = baseRetail;
      let discountPerUnit = 0;
      let offerBadge: string | undefined;

      if (offer) {
        const offVal = Number(offer.value || 0);
        if (offer.offer_type === 'percent' && offVal > 0) {
          discountPerUnit = roundMoney((baseRetail * offVal) / 100, moneyDigits);
          effectiveRetail = Math.max(0, roundMoney(baseRetail - discountPerUnit, moneyDigits));
          offerBadge = `خصم ${offVal}%`;
        } else if (offer.offer_type === 'fixed' && offVal > 0) {
          discountPerUnit = Math.min(baseRetail, offVal);
          effectiveRetail = Math.max(0, roundMoney(baseRetail - discountPerUnit, moneyDigits));
          offerBadge = `خصم ${offVal} ج.م`;
        } else if (offer.offer_type === 'price' && offVal > 0) {
          effectiveRetail = offVal;
          discountPerUnit = Math.max(0, roundMoney(baseRetail - effectiveRetail, moneyDigits));
          offerBadge = `سعر عرض خاص`;
        } else if (offer.offer_type === 'bundle' && offVal > 0) {
          const minQ = Math.max(1, Number(offer.min_qty || 1));
          effectiveRetail = roundMoney(offVal / minQ, moneyDigits);
          discountPerUnit = Math.max(0, roundMoney(baseRetail - effectiveRetail, moneyDigits));
          offerBadge = `باقة ${minQ} قطع بسعر ${offVal}`;
        } else if (offer.offer_type === 'bogo') {
          const buyQ = Number(offer.bogo_buy_qty || 1);
          const getQ = Number(offer.bogo_get_qty || 1);
          const discPct = Number(offer.bogo_discount_percent ?? 100);
          const cycle = buyQ + getQ;
          const fullDisc = getQ * baseRetail * (discPct / 100);
          effectiveRetail = roundMoney(Math.max(0, cycle * baseRetail - fullDisc) / cycle, moneyDigits);
          discountPerUnit = Math.max(0, roundMoney(baseRetail - effectiveRetail, moneyDigits));
          offerBadge =
            discPct === 100 ? `اشتري ${buyQ} واحصل على ${getQ} مجاناً` : `اشتري ${buyQ} و${getQ} بخصم ${discPct}%`;
        }
      }

      let metaObj: any = null;
      if (r.productMetadata) {
        if (typeof r.productMetadata === 'string') {
          try {
            metaObj = JSON.parse(r.productMetadata);
          } catch {
            metaObj = null;
          }
        } else if (typeof r.productMetadata === 'object') {
          metaObj = r.productMetadata;
        }
      }
      const fefoBatch = fefoBatchByProdId.get(pid);
      const rawExpiry = fefoBatch?.expiryDate || metaObj?.expiry_date || metaObj?.expiryDate || null;
      const rawBatchNo = fefoBatch?.batchNumber || metaObj?.batch_number || metaObj?.batchNumber || null;
      const expiryInfo = evaluateBatchExpiryStatus(rawExpiry, nowRef, 60);

      return {
        productId: pid,
        productName: r.productName || `صنف #${pid}`,
        barcode: r.barcode || '',
        qty: Number(r.qty || 0),
        ceilingQty: physicalCountCeiling(Number(r.qty || 0), countCeilings.get(pid)).ceilingQty,
        mainWarehouseQty: mainStockMap.get(pid) || 0,
        // P1-42: no costPrice (or any cost/margin field) in the
        // rep-facing response. The cost read above stays server-side
        // only, where it resolves markup_cost price lists into ready
        // fixed prices below — the rep sees the selling price, never
        // the cost behind it.
        retailPrice: effectiveRetail,
        // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: raw wholesale selling
        // price for the rep cart; the writer re-derives the
        // authoritative price server-side.
        wholesalePrice: Number(r.wholesalePrice || 0),
        // Phone-side pricing inputs: the pre-offer retail base, the
        // half-wholesale tier and every offer in its window. retailPrice
        // above stays offer-inclusive for older phones.
        baseRetailPrice: baseRetail,
        halfWholesalePrice: Number(r.halfWholesalePrice || 0),
        offers: offerPayloadByProdId.get(pid) ?? [],
        creditPrice: productExtrasById.get(pid)?.creditPrice ?? null,
        categoryId: productExtrasById.get(pid)?.categoryId ?? null,
        originalPrice: offer && discountPerUnit > 0 ? baseRetail : undefined,
        discountPerUnit: discountPerUnit > 0 ? discountPerUnit : undefined,
        hasActiveOffer: Boolean(offer && discountPerUnit > 0),
        // Per-item bonus permission: the rep cart shows +بونص only
        // on enabled items (BOGO entitlement still binds the qty).
        bonusEnabled: Boolean(r.bonusEnabled),
        offerBadge,
        unitName: r.unitName || 'قطعة',
        // INV-VAN-PIECE-COUNT-BASIS: qty is in BASE units
        // (product_location_stock.qty is pieces), so the stock balance
        // is labeled with the base unit name — not the packaging name.
        // unitName stays the packaging name for the cart/picker, which
        // legitimately sells in cartons.
        stockUnitName: availUnits.find((u) => u.isBase)?.name || 'قطعة',
        packagingUnit: packUnitObj,
        packagingUnits,
        availableUnits: availUnits.length > 0 ? availUnits : undefined,
        earliestExpiryDate: expiryInfo.earliestExpiryDate,
        batchNumber: rawBatchNo ? String(rawBatchNo) : null,
        expiryStatus: expiryInfo.status,
        daysToExpiry: expiryInfo.daysRemaining,
      };
    });

    // Fetch route customers with per-rep isolated debt balances.
    // INV-REP-SCOPED-CUSTOMER-READS (H7/D1): the trip row is rep-scoped
    // but this list was not — it returned every active tenant customer.
    // A rep now sees only his own customers: explicitly assigned
    // (assigned_rep_ids in the customer metadata) plus served (a field
    // visit, a pre-sale order, or a delivered sale — the same served
    // definition as assertRepServedCustomer). Another rep's customers
    // and unassigned customers are excluded, with the same per-customer
    // field shape as before.
    const customerRows = await this.anyDb
      .selectFrom('customers as c')
      .select([
        'c.id',
        'c.name',
        'c.phone',
        'c.address',
        'c.metadata',
        'c.customer_type',
        sql<number>`cast(coalesce(c.credit_limit, 0) as numeric)`.as('creditLimit'),
        sql<number>`coalesce(c.balance, 0)`.as('balance'),
        sql<string | null>`to_jsonb(c)->>'credit_unlimited'`.as('creditUnlimitedRaw'),
      ])
      .where('c.tenant_id', '=', tenantId)
      .where('c.is_active', '=', true)
      .orderBy('c.name', 'asc')
      .limit(2500)
      .execute();

    const servedCustomerIds = await this.listRepServedCustomerIds(tenantId, Number(repId));
    const scopedCustomerRows = customerRows.filter((c: any) => {
      const cid = Number(c.id);
      return (
        extractAssignedRepIds(c.metadata).includes(Number(repId)) ||
        servedCustomerIds.has(cid) ||
        // INV-VAN-IMPORT-REP-LINK-HEAL: imported before the rep was
        // registered — sheet route/name assignment still counts.
        customerRouteOrNameAssignment(
          c.metadata,
          String(tripRow?.repName || ''),
          String(tripRow?.vehiclePlate || ''),
        ) !== null
      );
    });

    const customerIds: number[] = [];
    const customerTotalBalances: Record<number, number> = {};
    for (const c of scopedCustomerRows) {
      const cid = Number(c.id);
      customerIds.push(cid);
      customerTotalBalances[cid] = Number(c.balance || 0);
    }

    const repBalancesMap = await getCustomerRepBalancesMap(this.anyDb, tenantId, {
      customerIds,
      customerTotalBalances,
      moneyDigits,
    });

    const customers = scopedCustomerRows.map((c: any) => {
      const cid = Number(c.id);
      let meta: any = {};
      if (typeof c.metadata === 'string') {
        try {
          meta = JSON.parse(c.metadata);
        } catch {
          meta = {};
        }
      } else if (c.metadata && typeof c.metadata === 'object') {
        meta = c.metadata;
      }
      const assignedRepIds = extractAssignedRepIds(meta);
      const healedExclusive =
        assignedRepIds.length === 0 &&
        customerRouteOrNameAssignment(meta, String(tripRow?.repName || ''), String(tripRow?.vehiclePlate || '')) ===
          'exclusive';
      const isolated = resolveIsolatedRepCustomerBalance({
        repId: Number(repId),
        breakdown: repBalancesMap.get(cid),
        assignedRepIds: healedExclusive ? [Number(repId)] : assignedRepIds,
        fallbackTotalBalance: Number(c.balance || 0),
        moneyDigits,
      });
      return {
        id: cid,
        name: c.name || `عميل #${cid}`,
        phone: c.phone || '',
        address: c.address || '',
        balance: isolated.repBalance,
        // Cross-rep privacy: own share + server-derived available
        // credit only — never the total or another rep's share.
        availableCredit: repVisibleAvailableCredit({
          creditLimit: Number(c.creditLimit || 0),
          creditUnlimited: isCreditUnlimited(c.creditUnlimitedRaw, Number(c.creditLimit || 0)),
          totalCustomerBalance: isolated.totalCustomerBalance,
          moneyDigits,
        }),
        creditLimit: Number(c.creditLimit || 0),
        creditUnlimited: isCreditUnlimited(c.creditUnlimitedRaw, Number(c.creditLimit || 0)),
        customerCode: normalizeCustomerCode(meta.customer_code || meta.code, cid),
        route: meta.route || '',
        // INV-VAN-FIELD-SALE-WHOLESALE-PRICE: the rep cart prices by
        // customer type, so the type rides the trip customers payload.
        customer_type: c.customer_type || 'cash',
        priceListId: customerPriceListById.get(cid) ?? null,
        assignedRepIds,
        locationUrl:
          meta.location_url ||
          (meta.gps_lat && meta.gps_lng ? `https://maps.google.com/?q=${meta.gps_lat},${meta.gps_lng}` : ''),
      };
    });

    // P1-42: rep-scoped price lists. Only the lists assigned to this
    // rep's scoped customers plus the tenant default list (the
    // fallback the sale writer resolves to) are returned, and their
    // items only cover van products / van categories. A markup_cost
    // list is resolved HERE, server-side, into per-product fixed
    // prices at each quantity breakpoint (same precedence as the
    // sale writer: product rule, then category rule, then list
    // default), so the rep's price preview stays exact without the
    // cost ever leaving the server. The one case that cannot be a
    // fixed price — markup with zero cost, where the writer falls
    // back to a discount off the selling base — stays a
    // discountPercent rule, which the preview applies off the base
    // exactly like the writer.
    const repPriceListIds = new Set<number>();
    for (const c of customers) {
      if (c.priceListId != null) repPriceListIds.add(Number(c.priceListId));
    }
    const vanCategoryIds = new Set<number>();
    for (const pid of prodIds) {
      const catId = productExtrasById.get(pid)?.categoryId;
      if (catId != null) vanCategoryIds.add(catId);
    }
    const costByProductId = new Map<number, number>();
    for (const r of invRows) {
      costByProductId.set(Number(r.productId), Math.max(0, Number(r.costPrice || 0)));
    }
    type RepPriceListItem = {
      productId: number | null;
      categoryId: number | null;
      minQuantity: number;
      fixedPrice: number | null;
      discountPercent: number | null;
    };
    const resolveMarkupItems = (listItems: RepPriceListItem[], defaultPct: number): RepPriceListItem[] => {
      const resolved: RepPriceListItem[] = [];
      for (const pid of prodIds) {
        const catId = productExtrasById.get(pid)?.categoryId ?? null;
        const prodRules = listItems.filter((it) => it.productId === pid);
        const catRules = catId != null ? listItems.filter((it) => it.productId == null && it.categoryId === catId) : [];
        const breakpoints = Array.from(
          new Set([
            1,
            ...prodRules.map((it) => Math.max(1, it.minQuantity)),
            ...catRules.map((it) => Math.max(1, it.minQuantity)),
          ]),
        ).sort((a, b) => a - b);
        const cost = costByProductId.get(pid) || 0;
        let lastKey = '';
        for (const qty of breakpoints) {
          const pick = (rules: RepPriceListItem[]) =>
            rules.filter((it) => it.minQuantity <= qty).sort((a, b) => b.minQuantity - a.minQuantity)[0];
          const matched = pick(prodRules) || pick(catRules);
          let fixedPrice: number | null = null;
          let discountPercent: number | null = null;
          if (matched && matched.fixedPrice != null && matched.fixedPrice >= 0) {
            fixedPrice = matched.fixedPrice;
          } else {
            const pct =
              matched && matched.discountPercent != null && matched.discountPercent > 0
                ? matched.discountPercent
                : defaultPct > 0
                  ? defaultPct
                  : 0;
            if (pct > 0) {
              if (cost > 0) fixedPrice = roundMoney(cost * (1 + pct / 100), moneyDigits);
              else discountPercent = pct;
            }
          }
          if (fixedPrice == null && discountPercent == null) continue;
          const key = `${fixedPrice}|${discountPercent}`;
          if (key === lastKey) continue;
          lastKey = key;
          resolved.push({ productId: pid, categoryId: null, minQuantity: qty, fixedPrice, discountPercent });
        }
      }
      return resolved;
    };
    const priceLists = (priceListRows || [])
      .filter((pl: any) => Boolean(pl.is_default) || repPriceListIds.has(Number(pl.id)))
      .map((pl: any) => {
        const listType = String(pl.type || 'percentage');
        const defaultPct = Number(pl.default_discount_percent || 0);
        const scopedItems = (priceListItemsByListId.get(Number(pl.id)) || []).filter(
          (it) =>
            (it.productId != null && prodIds.includes(it.productId)) ||
            (it.productId == null && it.categoryId != null && vanCategoryIds.has(it.categoryId)),
        );
        const isMarkupCost = listType === 'markup_cost';
        return {
          id: Number(pl.id),
          name: String(pl.name || ''),
          type: listType,
          // Markup defaults are already baked into the resolved
          // per-product items; sending the percent too would let the
          // preview apply it a second time off the selling base.
          defaultDiscountPercent: isMarkupCost ? 0 : defaultPct,
          isDefault: Boolean(pl.is_default),
          items: isMarkupCost ? resolveMarkupItems(scopedItems, defaultPct) : scopedItems,
        };
      });

    // Fetch sales, collections and returns on this trip
    let recentSales: any[] = [];
    let tripCollections: any[] = [];
    let tripReturns: any[] = [];
    let tripSwaps: any[] = [];
    if (tripRow?.id) {
      const rawSales = await this.anyDb
        .selectFrom('sales as s')
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
        )
        .select([
          's.id',
          's.doc_no as docNo',
          sql<number>`cast(s.total as double precision)`.as('total'),
          sql<number>`cast(coalesce(s.subtotal, s.total) as double precision)`.as('subtotal'),
          sql<number>`cast(coalesce(s.discount, 0) as double precision)`.as('discount'),
          's.payment_type as paymentMethod',
          's.created_at as createdAt',
          'c.name as customerName',
        ])
        .where('s.tenant_id', '=', tenantId)
        .where(sql<boolean>`s.van_trip_id = ${Number(tripRow.id)}`)
        .orderBy('s.id', 'desc')
        .limit(100)
        .execute();

      recentSales = rawSales.map((s: any) => ({
        ...s,
        id: Number(s.id),
        total: Number(s.total || 0),
        subtotal: Number(s.subtotal || s.total || 0),
        discount: Number(s.discount || 0),
      }));

      tripCollections = await this.anyDb
        .selectFrom('customer_ledger as cl')
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 'cl.customer_id').onRef('c.tenant_id', '=', 'cl.tenant_id'),
        )
        .select([
          'cl.id',
          sql<number>`cast(abs(coalesce(cl.amount, 0)) as numeric)`.as('amount'),
          'cl.created_at as createdAt',
          sql<string>`coalesce(c.name, 'عميل')`.as('customerName'),
          'cl.note',
          sql<number>`cast(cl.gps_lat as double precision)`.as('gpsLat'),
          sql<number>`cast(cl.gps_lng as double precision)`.as('gpsLng'),
        ])
        .where('cl.tenant_id', '=', tenantId)
        .where(sql<boolean>`cl.van_trip_id = ${Number(tripRow.id)}`)
        .where('cl.entry_type', 'in', ['payment', 'customer_collection'])
        .orderBy('cl.id', 'desc')
        .execute();

      tripReturns = await this.anyDb
        .selectFrom('van_field_returns as vfr')
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 'vfr.customer_id').onRef('c.tenant_id', '=', 'vfr.tenant_id'),
        )
        .select([
          'vfr.id',
          'vfr.doc_no as docNo',
          sql<number>`cast(coalesce(vfr.total_amount, 0) as numeric)`.as('totalAmount'),
          'vfr.return_reason as returnReason',
          'vfr.refund_method as refundMethod',
          'vfr.status',
          'vfr.created_at as createdAt',
          sql<string>`coalesce(c.name, '')`.as('customerName'),
        ])
        .where('vfr.tenant_id', '=', tenantId)
        .where(sql<boolean>`vfr.trip_id = ${Number(tripRow.id)}`)
        .orderBy('vfr.id', 'desc')
        .execute();

      tripSwaps = await this.anyDb
        .selectFrom('van_damaged_swaps as vds')
        .leftJoin('products as dp', (join: any) =>
          join.onRef('dp.id', '=', 'vds.damaged_product_id').onRef('dp.tenant_id', '=', 'vds.tenant_id'),
        )
        .leftJoin('products as rp', (join: any) =>
          join.onRef('rp.id', '=', 'vds.replacement_product_id').onRef('rp.tenant_id', '=', 'vds.tenant_id'),
        )
        .leftJoin('customers as c', (join: any) =>
          join.onRef('c.id', '=', 'vds.customer_id').onRef('c.tenant_id', '=', 'vds.tenant_id'),
        )
        .select([
          'vds.id',
          'vds.damaged_product_id as damagedProductId',
          sql<string>`coalesce(dp.name, 'صنف تالف')`.as('damagedProductName'),
          sql<number>`cast(vds.damaged_qty as numeric)`.as('damagedQty'),
          'vds.damage_reason as damageReason',
          'vds.replacement_product_id as replacementProductId',
          sql<string>`coalesce(rp.name, 'صنف بديل')`.as('replacementProductName'),
          sql<number>`cast(vds.replacement_qty as numeric)`.as('replacementQty'),
          sql<number>`cast(vds.price_difference as numeric)`.as('priceDifference'),
          'vds.notes',
          'vds.created_at as createdAt',
          sql<string>`coalesce(c.name, '')`.as('customerName'),
        ])
        .where('vds.tenant_id', '=', tenantId)
        .where(sql<boolean>`vds.trip_id = ${Number(tripRow.id)}`)
        .orderBy('vds.id', 'desc')
        .execute();
    }

    // Calculate Monthly Sales Target for this representative
    const bounds = await resolveRepMonthBounds(this.db, tenantId);
    const currentPeriodMonth = bounds.month;

    const targetRow = await this.anyDb
      .selectFrom('delivery_rep_targets')
      .select(['target_amount', 'collection_target', 'visits_target'])
      .where('rep_id', '=', repId)
      .where('period_month', '=', currentPeriodMonth)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    const targetAmount = Number(targetRow?.target_amount || 0);
    const collectionTarget = targetRow?.collection_target != null ? Number(targetRow.collection_target) : null;
    const visitsTarget = targetRow?.visits_target != null ? Number(targetRow.visits_target) : null;

    const monthFigures = (await getRepMonthlyFigures(this.db, tenantId, bounds, repId)).get(Number(repId));
    const actualSalesMtd = monthFigures?.netSales || 0;
    const actualCollectionsMtd = monthFigures?.collections || 0;

    const visitsMtdRow = await this.anyDb
      .selectFrom('van_field_visits')
      .select([sql<number>`count(*)`.as('total_visits')])
      .where('rep_id', '=', repId)
      .where('tenant_id', '=', tenantId)
      .where('visited_at', '>=', bounds.start)
      .where('visited_at', '<=', bounds.end)
      .executeTakeFirst();
    const actualVisitsMtd = Number(visitsMtdRow?.total_visits || 0);

    const todayVisitsRow = await this.anyDb
      .selectFrom('van_field_visits')
      .select([sql<number>`count(*)`.as('today_visits')])
      .where('rep_id', '=', repId)
      .where('tenant_id', '=', tenantId)
      .where('visited_at', '>=', bounds.todayStart)
      .where('visited_at', '<=', bounds.todayEnd)
      .executeTakeFirst();
    const todayVisits = Number(todayVisitsRow?.today_visits || 0);

    const officialHolidays = await getMonthlyOfficialHolidayDates(
      this.anyDb,
      tenantId,
      bounds.calendarStart,
      bounds.calendarEnd,
    );

    const metricsMoneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.anyDb, tenantId));
    const baseMetrics = calculateRepTargetMetrics({
      targetAmount,
      actualSalesMTD: actualSalesMtd,
      collectionTarget,
      actualCollectionsMTD: actualCollectionsMtd,
      visitsTarget,
      actualVisitsMTD: actualVisitsMtd,
      currentDate: bounds.todayKey,
      weekendDays: [5], // Friday
      officialHolidays,
      moneyDigits: metricsMoneyDigits,
    });

    const todaySales = Number(tripRow?.salesAmount || 0);
    const todayCollections = Number(tripRow?.cashCollected || 0);

    const targetMetrics = {
      ...baseMetrics,
      todaySales,
      todayCollections,
      todayVisits,
    };

    // Sent identically with and without an open trip: add any new
    // rep setting/value HERE, once, and both responses carry it.
    const sharedResponse: Omit<GetActiveTripResult, 'hasActiveTrip' | 'recentSales'> = {
      assignedVehicle,
      vanLocation: vanLoc,
      inventory,
      customers,
      targetMetrics: blindSettings.showRepTargets ? targetMetrics : undefined,
      requireSupervisorPinForSettlement,
      isBlindSettlement,
      isBlindCount: blindSettings.blindCount,
      pendingDeferredCount,
      isBlindCash: blindSettings.blindCash,
      showRepTargets: blindSettings.showRepTargets,
      serverTime,
      serverTimezone,
      discountCapPercent,
      cashDiscountPercent,
      taxRate,
      taxMode,
      vanFeatures,
      receiptSettings,
      priceLists,
    };

    if (!tripRow) {
      return {
        hasActiveTrip: false,
        recentSales: [],
        ...sharedResponse,
      };
    }

    const trip: VanTripSummary = {
      id: Number(tripRow.id),
      repId: Number(tripRow.repId),
      repName: tripRow.repName,
      vehicleId: tripRow.vehicleId ? Number(tripRow.vehicleId) : assignedVehicle ? assignedVehicle.id : undefined,
      vehiclePlate: tripRow.vehiclePlate || assignedVehicle?.plateNumber,
      vehicleModel: tripRow.vehicleModel || assignedVehicle?.modelName,
      startOdometer: Number(tripRow.startOdometer || assignedVehicle?.currentOdometer || 0),
      endOdometer: Number(tripRow.endOdometer || 0),
      vanLocationId: Number(tripRow.vanLocationId),
      vanLocationName: tripRow.vanLocationName,
      sourceWarehouseId: Number(tripRow.sourceWarehouseId),
      sourceWarehouseName: tripRow.sourceWarehouseName,
      status: tripRow.status,
      openedAt: String(tripRow.openedAt),
      closedAt: tripRow.closedAt ? String(tripRow.closedAt) : undefined,
      loadedAmount: Number(tripRow.loadedAmount || 0),
      salesAmount: Number(tripRow.salesAmount || 0),
      cashCollected: Number(tripRow.cashCollected || 0),
      creditSales: Number(tripRow.creditSales || 0),
      returnsAmount: Number(tripRow.returnsAmount || 0),
      cashRefunds: Number(tripRow.cashRefunds || 0),
      totalInstapaySales: Number(tripRow.totalInstapaySales || 0),
      totalInstapayCollections: Number(tripRow.totalInstapayCollections || 0),
      variance: Number(tripRow.variance || 0),
      notes: tripRow.notes || '',
    };

    return {
      hasActiveTrip: true,
      trip,
      recentSales,
      sales: recentSales,
      collections: tripCollections,
      returns: tripReturns,
      swaps: tripSwaps,
      ...sharedResponse,
      // Signs `inventory` and `priceLists` in place (the phone returns them with a sale).
      priceProof: signTripPrices({ tenantId, repId, tripId: trip.id }, inventory, priceLists, serverTime),
    };
  }
}
