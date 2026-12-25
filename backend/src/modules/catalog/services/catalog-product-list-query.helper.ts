import { normalizeArabicSearch } from '../../../common/utils/arabic-search.util';

/**
 * Pure query parser for the catalog product list, extracted from
 * CatalogProductListService so that file drops back under the
 * 1000-line file-size cap (it grew to 1007 with the bonus_enabled
 * select). Body is byte-identical to the former private method.
 */
export function parseCatalogListProductsQuery(query: Record<string, unknown>) {
  const rawSortBy = query.sortBy ? String(query.sortBy).trim().toLowerCase() : undefined;
  const rawSortDir = query.sortDir ? String(query.sortDir).trim().toLowerCase() : undefined;
  return {
    page: Math.max(1, Number(query.page || 1)),
    pageSize: Math.min(10000, Math.max(5, Number(query.pageSize || 20))),
    q: normalizeArabicSearch(query.q),
    rawQuery: String(query.q ?? '').trim(),
    identityOnly: String(query.identityOnly || '').toLowerCase() === 'true' || query.identityOnly === true,
    preferInStock: String(query.preferInStock || '').toLowerCase() === 'true' || query.preferInStock === true,
    view: String(query.view || 'all'),
    requestedLocationId: Number(query.locationId || 0),
    categoryId: query.categoryId ? Number(query.categoryId) : undefined,
    supplierId: query.supplierId ? Number(query.supplierId) : undefined,
    brief: String(query.brief || '').toLowerCase() === 'true' || query.brief === true,
    sortBy: rawSortBy,
    sortDir: rawSortDir === 'asc' || rawSortDir === 'desc' ? rawSortDir : undefined,
  };
}
