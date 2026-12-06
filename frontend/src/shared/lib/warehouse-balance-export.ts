// Pure grouping for the warehouse current-balance export/print.
// Rule: balance mode exports only balances above zero; short mode
// exports zero or at/below-minimum quantities. Both group under a
// headline per warehouse carrying that warehouse's total balance.
// Stock with no warehouse is its own explicit group, never dropped
// and never attributed to a warehouse it is not in.

export interface WarehouseBalanceLocation {
  locationId?: string | number | null;
  locationName?: string | null;
  branchName?: string | null;
  qty?: number | string | null;
}

export interface WarehouseBalanceRow {
  name: string;
  category?: string | null;
  supplier?: string | null;
  costPrice?: number | string | null;
  minStock?: number | string | null;
  stock?: number | string | null;
  unassignedQty?: number | string | null;
  locations?: WarehouseBalanceLocation[] | null;
}

export interface WarehouseBalanceItem {
  name: string;
  qty: number;
  category: string;
  supplier: string;
  costPrice: number;
  lineCost: number;
}

export interface WarehouseBalanceGroup {
  locationId: string;
  locationName: string;
  headline: string;
  totalQty: number;
  totalCost: number;
  items: WarehouseBalanceItem[];
}

export const UNASSIGNED_WAREHOUSE_NAME = 'مخزون غير مخصص';

export const WAREHOUSE_BALANCE_EXCEL_HEADERS = ['الصنف', 'الرصيد في المخزن', 'القسم', 'المورد', 'المخزن', 'التكلفة'];

function positiveQty(value: number | string | null | undefined): number {
  const parsed = Number(value || 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

export type WarehouseBalanceExportMode = 'balance' | 'short';

export function groupWarehouseBalances(
  rows: WarehouseBalanceRow[],
  selected?: { locationId?: string; locationName?: string; mode?: WarehouseBalanceExportMode },
): WarehouseBalanceGroup[] {
  const mode = selected?.mode || 'balance';
  const groups = new Map<string, WarehouseBalanceGroup>();
  const ensureGroup = (locationId: string, locationName: string) => {
    const key = locationId || `name:${locationName}`;
    const existing = groups.get(key);
    if (existing) return existing;
    const group: WarehouseBalanceGroup = {
      locationId,
      locationName,
      headline: '',
      totalQty: 0,
      totalCost: 0,
      items: [],
    };
    groups.set(key, group);
    return group;
  };

  if (selected?.locationId) {
    ensureGroup(String(selected.locationId), selected.locationName || 'المخزن');
  }

  for (const row of rows) {
    const costPrice = positiveQty(row.costPrice);
    const locations = Array.isArray(row.locations) ? row.locations : [];
    let assignedQty = 0;

    const minStock = positiveQty(row.minStock);
    for (const location of locations) {
      const rawQty = Number(location.qty || 0);
      const qty = Number.isFinite(rawQty) && rawQty > 0 ? rawQty : 0;
      // Short mode: zero, or at/below the minimum when one is set,
      // evaluated at this warehouse's quantity.
      const isShort = qty === 0 || (minStock > 0 && qty <= minStock);
      if (mode === 'balance' ? qty <= 0 : !isShort) continue;
      const locationId = location.locationId ? String(location.locationId) : '';
      if (locationId) assignedQty += qty;
      if (selected?.locationId && locationId !== String(selected.locationId)) continue;
      const locationName = locationId
        ? String(location.locationName || 'مخزن')
        : UNASSIGNED_WAREHOUSE_NAME;
      const group = ensureGroup(locationId, locationName);
      group.items.push({
        name: row.name,
        qty,
        category: row.category || '',
        supplier: row.supplier || '',
        costPrice,
        lineCost: qty * costPrice,
      });
    }

    if (!selected?.locationId && mode === 'balance') {
      const declaredUnassigned = positiveQty(row.unassignedQty);
      const derivedUnassigned = Math.max(0, positiveQty(row.stock) - assignedQty);
      const unassignedQty = round3(Math.max(declaredUnassigned, derivedUnassigned));
      const alreadyListed = locations.some(
        (location) => !location.locationId && positiveQty(location.qty) > 0,
      );
      if (unassignedQty > 0 && !alreadyListed) {
        ensureGroup('', UNASSIGNED_WAREHOUSE_NAME).items.push({
          name: row.name,
          qty: unassignedQty,
          category: row.category || '',
          supplier: row.supplier || '',
          costPrice,
          lineCost: unassignedQty * costPrice,
        });
      }
    }
  }

  const result = Array.from(groups.values())
    .filter((group) => group.items.length > 0 || Boolean(selected?.locationId))
    .sort((a, b) => {
      if (!a.locationId && b.locationId) return 1;
      if (a.locationId && !b.locationId) return -1;
      return a.locationName.localeCompare(b.locationName, 'ar');
    });

  for (const group of result) {
    group.items.sort((a, b) => a.name.localeCompare(b.name, 'ar'));
    group.totalQty = round3(group.items.reduce((sum, item) => sum + item.qty, 0));
    group.totalCost = group.items.reduce((sum, item) => sum + item.lineCost, 0);
    group.headline = mode === 'short'
      ? `${group.locationName} — ناقص: ${group.items.length} صنف، رصيده ${group.totalQty}`
      : `${group.locationName} — رصيده ${group.totalQty}`;
  }
  return result;
}

export function buildWarehouseBalanceExcelRows(
  groups: WarehouseBalanceGroup[],
): Array<Array<string | number>> {
  const rows: Array<Array<string | number>> = [];
  for (const group of groups) {
    rows.push([group.headline, group.totalQty, '', '', group.locationName, group.totalCost]);
    for (const item of group.items) {
      rows.push([item.name, item.qty, item.category, item.supplier, group.locationName, item.lineCost]);
    }
  }
  return rows;
}

export interface WarehouseBalanceCatalogProduct {
  id?: string | number | null;
  name?: string | null;
  categoryId?: string | number | null;
  categoryName?: string | null;
  category?: string | null;
  supplierName?: string | null;
  supplier?: string | null;
  costPrice?: number | string | null;
  cost?: number | string | null;
  minStock?: number | string | null;
  min_stock_qty?: number | string | null;
  stock?: number | string | null;
  stockQty?: number | string | null;
}

// Adapter for the warehouses screens, which hold the product catalog
// plus per-location stock rows instead of report rows.
export function buildWarehouseBalanceRowsFromCatalog(
  products: WarehouseBalanceCatalogProduct[],
  stocks: Array<{ productId: string | number; locationId: string | number; qty: number | string }>,
  locations: Array<{ id: string | number; name: string; branchName?: string }>,
  categoryNameById?: Map<string, string>,
): WarehouseBalanceRow[] {
  const locationById = new Map(locations.map((location) => [String(location.id), location]));
  const stocksByProduct = new Map<string, typeof stocks>();
  for (const stock of stocks) {
    const key = String(stock.productId);
    const current = stocksByProduct.get(key) || [];
    current.push(stock);
    stocksByProduct.set(key, current);
  }
  return products.map((product) => {
    const productStocks = stocksByProduct.get(String(product.id)) || [];
    const assignedQty = productStocks.reduce((sum, stock) => sum + positiveQty(stock.qty), 0);
    const globalStock = positiveQty((product.stock ?? product.stockQty) as number);
    return {
      name: String(product.name || ''),
      category: categoryNameById?.get(String(product.categoryId || ''))
        || String(product.categoryName || product.category || ''),
      supplier: String(product.supplierName || product.supplier || ''),
      costPrice: positiveQty((product.costPrice ?? product.cost) as number),
      minStock: positiveQty((product.minStock ?? product.min_stock_qty) as number),
      stock: Math.max(globalStock, assignedQty),
      unassignedQty: Math.max(0, globalStock - assignedQty),
      locations: productStocks.map((stock) => ({
        locationId: String(stock.locationId),
        locationName: locationById.get(String(stock.locationId))?.name || 'مخزن',
        branchName: locationById.get(String(stock.locationId))?.branchName || '',
        qty: stock.qty,
      })),
    };
  });
}
