import { Inject, Injectable, BadRequestException } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { KYSELY_DB } from '../../../database/database.constants';
import { loadAntiTheftSettings } from '../../../common/utils/anti-theft-settings.util';
import {
  collectPackagingUnits,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';
import { NON_OPERATIONAL_LOCATION_TYPES } from '../../../common/utils/smart-replenishment.engine';
import { InventoryScopeService } from './inventory-scope.service';
import { InventoryTransferService } from './inventory-transfer.service';
import {
  evaluateSmartShelfSuggestion,
  type AlternativeLocationStock,
  type ReplenishmentSuggestionItem,
} from '../engines/inventory-replenishment.engine';

export type { AlternativeLocationStock, ReplenishmentSuggestionItem };

@Injectable()
export class InventoryReplenishmentService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly scopeService: InventoryScopeService,
    private readonly transferService: InventoryTransferService,
  ) {}

  async getSuggestions(
    params: { fromLocationId: number; toLocationId: number; coverDays?: number },
    auth: AuthContext,
  ): Promise<{
    fromLocation: { id: number; name: string };
    toLocation: { id: number; name: string };
    items: ReplenishmentSuggestionItem[];
    totalItems: number;
    totalSuggestedQty: number;
    coverageHours: number;
  }> {
    const { tenantId } = requireTenantScope(auth);
    const coverDays = Math.max(1, Math.min(Number(params.coverDays) || 2, 7));
    const coverageHours = coverDays * 24;

    const fromLoc = await this.scopeService.assertLocationScope(params.fromLocationId, auth, false, 'read');
    const toLoc = await this.scopeService.assertLocationScope(params.toLocationId, auth, false, 'read');

    if (fromLoc.id === toLoc.id) {
      throw new BadRequestException('يجب أن يكون المخزن المصدر مختلفاً عن موقع المحل');
    }

    // 1. Fetch all OPERATIONAL locations for multi-warehouse awareness
    //    (strictly exclude damaged, in_transit, quarantine, van_stock!)
    const allLocations = (
      await this.db
        .selectFrom('stock_locations')
        .select(['id', 'name', 'location_type'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .execute()
    ).filter((l) => !NON_OPERATIONAL_LOCATION_TYPES.has(String(l.location_type || '')));

    const operationalLocationIds = new Set<number>(allLocations.map((l) => Number(l.id)));
    const locationNameMap = new Map<number, string>();
    for (const l of allLocations) {
      locationNameMap.set(Number(l.id), l.name || `مخزن #${l.id}`);
    }

    // 2. Fetch active physical products only (`item_type = 'product'`)
    const products = await this.db
      .selectFrom('products')
      .select(['id', 'name', 'barcode', 'min_stock_qty', 'cost_price', 'retail_price', 'stock_qty', 'reserved_qty'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('item_type', '=', 'product')
      .execute();

    if (!products.length) {
      return {
        fromLocation: { id: fromLoc.id, name: fromLoc.name },
        toLocation: { id: toLoc.id, name: toLoc.name },
        items: [],
        totalItems: 0,
        totalSuggestedQty: 0,
        coverageHours,
      };
    }

    const productIds = products.map((p) => p.id);

    // 3. Fetch available stock levels (`max(0, qty - reserved_qty)`) across OPERATIONAL locations only
    const allStocks = await this.db
      .selectFrom('product_location_stock')
      .select(['product_id', 'location_id', 'qty', 'reserved_qty'])
      .where('tenant_id', '=', tenantId)
      .where('product_id', 'in', productIds)
      .execute();

    // Map: productId -> locationId -> available qty
    const productLocationStockMap = new Map<number, Map<number, number>>();
    const productTotalEnterpriseStockMap = new Map<number, number>();

    for (const s of allStocks) {
      const pid = Number(s.product_id);
      const locId = Number(s.location_id);
      if (!operationalLocationIds.has(locId)) continue;
      const qty = Math.max(0, Number(s.qty || 0) - Math.max(0, Number(s.reserved_qty || 0)));

      if (!productLocationStockMap.has(pid)) {
        productLocationStockMap.set(pid, new Map());
      }
      productLocationStockMap.get(pid)!.set(locId, qty);

      const curTotal = productTotalEnterpriseStockMap.get(pid) || 0;
      productTotalEnterpriseStockMap.set(pid, curTotal + qty);
    }

    // 4. Fetch net sales velocity (posted sales minus sale returns) over the coverage period
    const intervalString = `${coverageHours} hours`;
    const salesVelocityRows = await this.db
      .selectFrom('sale_items as si')
      .innerJoin('sales as s', (join: any) =>
        join.onRef('s.id', '=', 'si.sale_id').onRef('s.tenant_id', '=', 'si.tenant_id'),
      )
      .select(['si.product_id', sql<number>`SUM(si.qty)`.as('sold_qty')])
      .where('s.tenant_id', '=', tenantId)
      .where((eb) =>
        eb.or([
          eb('s.location_id', '=', toLoc.id),
          toLoc.branchId ? eb('s.branch_id', '=', toLoc.branchId) : eb.val(false),
        ]),
      )
      .where('s.status', '=', 'posted')
      .where(sql<boolean>`s.created_at >= NOW() - ${intervalString}::interval`)
      .groupBy('si.product_id')
      .execute();

    const returnVelocityRows = await this.db
      .selectFrom('return_items as ri')
      .innerJoin('return_documents as rd', (j) =>
        j.onRef('rd.id', '=', 'ri.return_document_id').onRef('rd.tenant_id', '=', 'ri.tenant_id'),
      )
      .select(['ri.product_id', sql<number>`COALESCE(SUM(ri.qty), 0)`.as('returned_qty')])
      .where('rd.tenant_id', '=', tenantId)
      .where('rd.return_type', '=', 'sale')
      .where(sql<boolean>`rd.created_at >= NOW() - ${intervalString}::interval`)
      .groupBy('ri.product_id')
      .execute();

    const returnedMap = new Map<number, number>();
    for (const row of returnVelocityRows) {
      if (row.product_id) {
        returnedMap.set(Number(row.product_id), Number(row.returned_qty || 0));
      }
    }

    const salesMap = new Map<number, number>();
    for (const row of salesVelocityRows) {
      if (row.product_id) {
        const pid = Number(row.product_id);
        const net = Math.max(0, Number(row.sold_qty || 0) - (returnedMap.get(pid) || 0));
        salesMap.set(pid, net);
      }
    }

    // 5. Fetch packaging units (cartons / packs). INV-VAN-PACKAGING-UNITS-ALL:
    // rounding uses the sale-default pack when marked, else the LARGEST
    // pack — the old smallest-factor pick rounded to the middle unit
    // (علبة) and hid the carton the warehouse actually ships.
    const unitsRows = await this.db
      .selectFrom('product_units')
      .select(['product_id', 'name', 'multiplier', 'is_base_unit', 'is_sale_unit_default'])
      .where('tenant_id', '=', tenantId)
      .where('multiplier', '>', 1)
      .where('product_id', 'in', productIds)
      .orderBy('multiplier', 'asc')
      .execute();

    const packagingUnitsByProduct = new Map<number, PackagingUnit[]>();
    for (const u of unitsRows) {
      const pid = Number(u.product_id);
      const list = packagingUnitsByProduct.get(pid) || [];
      list.push({
        name: u.name || 'كرتونة',
        multiplier: Number(u.multiplier || 1),
        isSaleUnitDefault: Boolean(u.is_sale_unit_default),
      });
      packagingUnitsByProduct.set(pid, list);
    }
    const packagingUnitMap = new Map<number, { name: string; multiplier: number }>();
    for (const [pid, units] of packagingUnitsByProduct) {
      const chosen = pickDefaultPackagingUnit(collectPackagingUnits(units));
      if (chosen) packagingUnitMap.set(pid, chosen);
    }

    // 6. Evaluate replenishment candidates with multi-warehouse awareness & purchase deadline
    const candidates: ReplenishmentSuggestionItem[] = [];

    for (const product of products) {
      const pid = product.id;
      const locStocks = productLocationStockMap.get(pid) || new Map();
      const shopStock = locStocks.get(toLoc.id) || 0;
      const warehouseStock = locStocks.get(fromLoc.id) || 0;
      // A zero sum over existing location rows is a true zero — fall
      // back to the global column ONLY when the product has no
      // location rows at all (a falsy `||` here used to resurrect a
      // stale global stock and hide a real enterprise stock-out).
      const totalEnterpriseStock = productTotalEnterpriseStockMap.has(pid)
        ? productTotalEnterpriseStockMap.get(pid)!
        : Math.max(0, Number(product.stock_qty || 0) - Math.max(0, Number(product.reserved_qty || 0)));

      // Alternatives across the other 5+ warehouses
      const alternativeLocations: AlternativeLocationStock[] = [];
      locStocks.forEach((qty, locId) => {
        if (locId !== fromLoc.id && locId !== toLoc.id && qty > 0) {
          alternativeLocations.push({
            locationId: locId,
            locationName: locationNameMap.get(locId) || `مخزن #${locId}`,
            qty,
          });
        }
      });

      const soldQty = salesMap.get(pid) || 0;
      const reorderPoint = Number(product.min_stock_qty || 0);
      const packUnit = packagingUnitMap.get(pid);

      // The per-product verdict, quantity, source routing and
      // enterprise-out flag live in the pure engine (same rules,
      // same formulas — see the engine header).
      const suggestion = evaluateSmartShelfSuggestion({
        productId: pid,
        productName: product.name || `صنف #${pid}`,
        barcode: product.barcode || '',
        shopStock,
        sourceStock: warehouseStock,
        totalEnterpriseStock,
        alternativeLocations,
        soldQty,
        reorderPoint,
        costPrice: Number(product.cost_price || 0),
        salePrice: Number(product.retail_price || 0),
        coverDays,
        packUnit,
      });
      if (suggestion) {
        candidates.push(suggestion);
      }
    }

    // Sort: available items first (out_of_stock -> low_stock -> sales_replenish), unavailable at end
    candidates.sort((a, b) => {
      const order = { out_of_stock: 0, low_stock: 1, sales_replenish: 2, unavailable_in_source: 3 };
      if (order[a.urgency] !== order[b.urgency]) {
        return order[a.urgency] - order[b.urgency];
      }
      return b.sold48h - a.sold48h;
    });

    const totalSuggestedQty = candidates.reduce((sum, c) => sum + c.suggestedQty, 0);

    return {
      fromLocation: { id: fromLoc.id, name: fromLoc.name },
      toLocation: { id: toLoc.id, name: toLoc.name },
      items: candidates,
      totalItems: candidates.length,
      totalSuggestedQty,
      coverageHours,
    };
  }

  async executeReplenishment(
    payload: {
      fromLocationId: number;
      toLocationId: number;
      items: { productId: number; qty: number }[];
      note?: string;
      carrierEmployeeId?: number;
      carrierName?: string;
    },
    auth: AuthContext,
  ): Promise<{
    ok: boolean;
    transferId: number;
    docNo: string;
    status: 'sent' | 'received';
    itemsCount: number;
    totalQty: number;
  }> {
    if (!payload.items || !payload.items.length) {
      throw new BadRequestException('يجب تحديد صنف واحد على الأقل لإتمام التحويل');
    }

    const cleanedItems = payload.items
      .map((it) => ({
        productId: Number(it.productId),
        qty: Number(it.qty || 0),
      }))
      .filter((it) => it.productId > 0 && it.qty > 0);

    if (!cleanedItems.length) {
      throw new BadRequestException('الكميات المحددة للأصناف يجب أن تكون أكبر من صفر');
    }

    const { tenantId } = requireTenantScope(auth);
    const antiTheft = await loadAntiTheftSettings(this.db, tenantId);
    const note = payload.note || 'إذن إمداد أرفف ذكي معتمد آلياً';
    const totalQty = cleanedItems.reduce((acc, it) => acc + it.qty, 0);

    if (antiTheft.strictTwoStepTransfers) {
      const result = await this.transferService.createStockTransfer(
        {
          fromLocationId: Number(payload.fromLocationId),
          toLocationId: Number(payload.toLocationId),
          items: cleanedItems,
          note,
          issueMode: 'transfer_to_branch_stock',
          carrierEmployeeId: payload.carrierEmployeeId,
          carrierName: payload.carrierName,
        },
        auth,
      );
      const transfers = Array.isArray(result.stockTransfers) ? result.stockTransfers : [];
      const created = transfers.find((t: any) => String(t.id) === String(result.transferId));
      return {
        ok: true,
        transferId: Number(result.transferId || 0),
        docNo: String((created as { docNo?: unknown } | undefined)?.docNo || `TR-${result.transferId || 'AUTO'}`),
        status: 'sent',
        itemsCount: cleanedItems.length,
        totalQty,
      };
    }

    const result = await this.transferService.internalTransferProducts(
      {
        fromLocationId: Number(payload.fromLocationId),
        toLocationId: Number(payload.toLocationId),
        items: cleanedItems,
        note,
        carrierEmployeeId: payload.carrierEmployeeId,
        carrierName: payload.carrierName,
      },
      auth,
    );

    return {
      ok: true,
      transferId: Number(result.transferId || 0),
      docNo: String(result.docNo || 'TR-AUTO'),
      status: 'received',
      itemsCount: cleanedItems.length,
      totalQty,
    };
  }
}
