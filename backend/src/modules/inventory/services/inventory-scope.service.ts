import { normalizeArabicSearch } from '../../../common/utils/arabic-search.util';
import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { boundedPage } from '../../../common/utils/bounded-page';
import {
  applyStockDelta,
  deleteEmptyLocationStockRow,
  lockStockProducts,
} from '../../../common/utils/location-stock-ledger';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import {
  branchRowVisible,
  branchScopeSqlPredicate,
  canAccessCentralBranchScope,
} from '../../../common/utils/branch-scope-predicate.util';

@Injectable()
export class InventoryScopeService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private tenantId(auth: AuthContext): string {
    return requireTenantScope(auth).tenantId;
  }

  private canAccessEveryBranch(auth: AuthContext): boolean {
    return ['owner', 'admin', 'super_admin'].includes(auth.role);
  }

  // INV-INV-COUNT-TRANSFER-SQL-PAGINATION: the SQL pagination needs to
  // know whether the caller is unrestricted (all branches) — branchScope()
  // returns [] for BOTH unrestricted users and restricted users with no
  // branches, so the distinction needs its own accessor.
  isUnrestrictedBranchScope(auth: AuthContext): boolean {
    return this.canAccessEveryBranch(auth);
  }

  /**
   * Van Package 4 slice B (P1-43): branch NULL is explicit CENTRAL
   * scope. The shared predicate (branch-scope-predicate.util) is the
   * one rule for count/transfer/bins/list/stocks/overview/reordering:
   * unrestricted sees all, zero-branch restricted sees nothing, own
   * branches always, central only with canManageBranchStock.
   */
  canAccessCentralScope(auth: AuthContext): boolean {
    return canAccessCentralBranchScope(auth);
  }

  branchPredicate(auth: AuthContext, scopeIds: number[], columnExpr: string) {
    return branchScopeSqlPredicate(auth, scopeIds, columnExpr);
  }

  branchVisible(auth: AuthContext, scopeIds: number[], branchId: number | string | null | undefined): boolean {
    return branchRowVisible(auth, scopeIds, branchId);
  }

  async branchScope(auth: AuthContext, executor: Kysely<Database> = this.db): Promise<number[]> {
    const tenantId = this.tenantId(auth);
    if (this.canAccessEveryBranch(auth)) return [];
    const user = await executor
      .selectFrom('users')
      .select(['default_branch_id'])
      .where('id', '=', auth.userId)
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .executeTakeFirst();
    if (!user) return [];
    const rows = await executor
      .selectFrom('user_branches')
      .select(['branch_id'])
      .where('user_id', '=', auth.userId)
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute();
    const ids = rows.map((entry) => Number(entry.branch_id)).filter((entry) => Number.isInteger(entry) && entry > 0);
    if (user.default_branch_id && !ids.includes(user.default_branch_id)) {
      // Validate that default_branch_id belongs to the actor's tenant before trusting it (CORE-007)
      const branchBelongsToTenant = await executor
        .selectFrom('branches')
        .select('id')
        .where('id', '=', user.default_branch_id)
        .where(sql<boolean>`tenant_id = ${tenantId}`)
        .executeTakeFirst();
      if (branchBelongsToTenant) {
        ids.push(user.default_branch_id);
      }
    }
    return Array.from(new Set(ids));
  }

  async assertLocationScope(
    locationId: number,
    auth: AuthContext,
    allowInactive = false,
    action: 'read' | 'write' = 'read',
    executor: Kysely<Database> = this.db,
  ): Promise<{ id: number; name: string; branchId: number | null; locationType: string }> {
    const tenantId = this.tenantId(auth);
    const location = await executor
      .selectFrom('stock_locations')
      .select(['id', 'name', 'branch_id', 'location_type'])
      .where('id', '=', locationId)
      .where((eb) => (allowInactive ? eb.val(true) : eb('is_active', '=', true)))
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .executeTakeFirst();

    if (!location) {
      throw new AppError('Location not found', 'LOCATION_NOT_FOUND', 404);
    }

    // In-transit is a system-owned clearing location. Letting a cashier adjust
    // it directly strands transfer document serial/batch snapshots and hides
    // shrinkage; only the transfer transaction may move these balances.
    if (action === 'write' && location.location_type === 'in_transit') {
      throw new AppError('مخزن البضاعة بالطريق مخصص لتسوية التحويلات آلياً فقط', 'IN_TRANSIT_LOCATION_RESTRICTED', 409);
    }

    // Package 3 slice C: a van_stock location is a rep's rolling
    // custody, moved only by the van paths (load dispatch, field
    // sale/return, inter-van transfer, settlement unload) — none of
    // which pass through this generic scope assertion. A generic
    // adjustment/count/transfer/assign writing it directly would
    // change the rep's custody with no trip, permit or journal
    // behind it, exactly the in_transit hazard above. Reads stay
    // allowed; every generic write is refused for every role.
    if (action === 'write' && location.location_type === 'van_stock') {
      throw new AppError(
        'مخزن سيارة التوزيع عهدة مندوب لا تُعدَّل من المخزون العام؛ الحركة تكون عبر إذن التحميل أو التحويل بين السيارات أو تصفية الرحلة',
        'VAN_STOCK_LOCATION_RESTRICTED',
        409,
      );
    }

    if (location.location_type === 'branch_stock') {
      const isSuper = ['owner', 'admin', 'super_admin'].includes(auth.role);
      const hasPerm = auth.permissions?.includes('canManageBranchStock');

      if (action === 'write' && !isSuper && !hasPerm) {
        throw new AppError('You do not have permission to modify branch stock', 'LOCATION_SCOPE_FORBIDDEN', 403);
      }

      if (action === 'read' && auth.role === 'storekeeper' && !hasPerm) {
        throw new AppError('Location not found', 'LOCATION_NOT_FOUND', 404);
      }
    }

    const scope = await this.branchScope(auth, executor);
    if (!branchRowVisible(auth, scope, location.branch_id)) {
      throw new AppError('Location is outside assigned branches', 'LOCATION_SCOPE_FORBIDDEN', 403);
    }

    return {
      id: location.id,
      name: location.name || '',
      branchId: location.branch_id || null,
      locationType: location.location_type || '',
    };
  }

  async filterByScope<T extends { branchId?: string; fromBranchId?: string; toBranchId?: string }>(
    rows: T[],
    auth: AuthContext,
    executor: Kysely<Database> = this.db,
  ): Promise<T[]> {
    const scope = await this.branchScope(auth, executor);
    if (this.canAccessEveryBranch(auth)) return rows;
    if (!scope.length) return [];
    return rows.filter((row) => {
      // Every leg must be visible; an empty leg is CENTRAL (NULL),
      // visible only with the central permission — never public.
      const legs = [row.branchId, row.fromBranchId, row.toBranchId].filter((leg) => leg !== undefined);
      if (!legs.length) return branchRowVisible(auth, scope, null);
      return legs.every((leg) => branchRowVisible(auth, scope, leg ? Number(leg) : null));
    });
  }

  async listLocations(auth: AuthContext, includeInactive?: boolean): Promise<Record<string, unknown>> {
    const tenantId = this.tenantId(auth);
    const scope = await this.branchScope(auth);
    if (!this.canAccessEveryBranch(auth) && !scope.length) return { locations: [] };
    let query = this.db
      .selectFrom('stock_locations as l')
      .leftJoin('branches as b', (join: any) =>
        join.onRef('b.id', '=', 'l.branch_id').on(sql<boolean>`b.tenant_id = ${tenantId}`),
      )
      .select(['l.id', 'l.name', 'l.code', 'l.branch_id', 'b.name as branch_name', 'l.is_active', 'l.location_type'])
      .where(sql<boolean>`l.tenant_id = ${tenantId}`)
      .orderBy('l.id', 'asc');

    if (auth.role === 'storekeeper' && !auth.permissions?.includes('canManageBranchStock')) {
      query = query.where('l.location_type', '!=', 'branch_stock');
    }

    if (!includeInactive) {
      query = query.where((eb) =>
        eb.or([
          eb('l.is_active', '=', true),
          eb.exists(
            eb
              .selectFrom('product_location_stock as s')
              .select('s.id')
              .whereRef('s.location_id', '=', 'l.id')
              .whereRef('s.tenant_id', '=', 'l.tenant_id')
              .where('s.qty', '<>', 0),
          ),
        ]),
      );
    }
    if (!this.canAccessEveryBranch(auth)) {
      query = query.where(this.branchPredicate(auth, scope, 'l.branch_id'));
    }
    const rows = await query.execute();
    return {
      locations: rows.map((row) => ({
        id: String(row.id),
        name: row.name + (!row.is_active ? ' (محذوف)' : ''),
        code: row.code || '',
        branchId: row.branch_id ? String(row.branch_id) : '',
        branchName: row.branch_name || '',
        locationType: row.location_type,
      })),
    };
  }
  /**
   * INV-VAN-GENERIC-FEFO: read-only list of the generic batch ledger
   * (inventory_batches) — mirror of PharmacyService.listBatches minus
   * the drug column; expiry may be NULL (shown as "no expiry").
   */
  async listInventoryBatches(
    auth: AuthContext,
    filters?: { status?: string; q?: string; page?: number; pageSize?: number },
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    // Prompt 6 [I10]: batch list is branch-scoped via its location.
    const branchIds = await this.branchScope(auth);
    let query = this.db
      .selectFrom('inventory_batches as ib')
      .leftJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'ib.product_id').onRef('p.tenant_id', '=', 'ib.tenant_id'),
      )
      .leftJoin('stock_locations as sl', (join: any) =>
        join.onRef('sl.id', '=', 'ib.location_id').onRef('sl.tenant_id', '=', 'ib.tenant_id'),
      )
      .where(sql<boolean>`ib.tenant_id = ${scope.tenantId}`)
      .where(this.branchPredicate(auth, branchIds, 'sl.branch_id'));

    if (filters?.status && filters.status !== 'all') {
      query = query.where('ib.status', '=', filters.status);
    }

    if (filters?.q && filters.q.trim()) {
      const term = `%${normalizeArabicSearch(filters.q)}%`;
      query = query.where(sql<boolean>`(
        lower(ib.batch_number) like ${term}
        OR lower(coalesce(ib.supplier_name, '')) like ${term}
        OR lower(coalesce(ib.notes, '')) like ${term}
        OR lower(coalesce(p.name, '')) like ${term}
        OR lower(coalesce(p.barcode, '')) like ${term}
      )`);
    }

    const totalRes = await query.select((eb) => eb.fn.count('ib.id').as('count')).executeTakeFirst();
    const total = Number(totalRes?.count || 0);

    const page = Math.max(1, Number(filters?.page || 1));
    const pageSize = Math.min(100, Math.max(1, Number(filters?.pageSize || 25)));
    const offset = (page - 1) * pageSize;

    const batches = await query
      .select([
        'ib.id',
        'ib.tenant_id',
        'ib.account_id',
        'ib.product_id',
        'ib.batch_number',
        'ib.expiry_date',
        'ib.quantity',
        'ib.unit_cost',
        'ib.location_id',
        'ib.supplier_name',
        'ib.status',
        'ib.notes',
        'ib.created_at',
        'ib.updated_at',
        'p.name as product_name',
        'p.barcode as product_barcode',
      ])
      .orderBy('ib.id', 'desc')
      .limit(pageSize)
      .offset(offset)
      .execute();

    return {
      batches,
      pagination: {
        page,
        pageSize,
        totalItems: total,
        totalPages: Math.ceil(total / pageSize),
      },
    };
  }

  async getAllLocationStocks(
    auth: AuthContext,
    pagination?: { page?: unknown; pageSize?: unknown },
  ): Promise<Record<string, unknown>> {
    const { tenantId, accountId } = requireTenantScope(auth);
    const scope = await this.branchScope(auth);
    if (!this.canAccessEveryBranch(auth) && !scope.length) return { stocks: [] };
    let query = this.db
      .selectFrom('product_location_stock as s')
      .leftJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 's.product_id').onRef('p.tenant_id', '=', 's.tenant_id'),
      )
      .innerJoin('stock_locations as l', (join: any) =>
        join.onRef('l.id', '=', 's.location_id').onRef('l.tenant_id', '=', 's.tenant_id'),
      )
      .select(['s.product_id', 's.location_id', 's.qty', sql<number>`COALESCE(s.reserved_qty, 0)`.as('reserved_qty')])
      .where('p.is_active', '=', true)
      .where((eb) => eb.or([eb('l.is_active', '=', true), eb('s.qty', '>', 0)]))
      .where(
        sql<boolean>`s.tenant_id = ${tenantId} AND (s.account_id = ${accountId} OR s.account_id = ${tenantId} OR s.account_id IS NULL)`,
      );

    if (auth.role === 'storekeeper' && !auth.permissions?.includes('canManageBranchStock')) {
      query = query.where('l.location_type', '!=', 'branch_stock');
    }

    if (!this.canAccessEveryBranch(auth)) {
      query = query.where(this.branchPredicate(auth, scope, 's.branch_id'));
    }

    // Prompt 9: mandatory ceiling. Default page covers the POS/tree
    // working set (max 20000 rows); page/pageSize walk beyond it.
    const { page, pageSize, offset } = boundedPage(pagination?.page, pagination?.pageSize, 20000, 20000);
    const rows = await query.orderBy('s.product_id', 'asc').limit(pageSize).offset(offset).execute();
    return {
      pagination: { page, pageSize, returned: rows.length, truncated: rows.length >= pageSize },
      stocks: rows.map((r) => {
        const qty = Number(r.qty || 0);
        const reservedQty = Number((r as { reserved_qty?: unknown }).reserved_qty || 0);
        return {
          productId: String(r.product_id),
          locationId: r.location_id ? String(r.location_id) : '',
          qty,
          availableQty: Math.max(0, Number((qty - reservedQty).toFixed(3))),
        };
      }),
    };
  }

  async getLocationCategories(locationId: number, auth: AuthContext): Promise<Record<string, unknown>> {
    await this.assertLocationScope(locationId, auth);
    const { tenantId, accountId } = requireTenantScope(auth);
    const rows = await this.db
      .selectFrom('product_categories as c')
      .leftJoin('products as p', (join: any) =>
        join.onRef('p.category_id', '=', 'c.id').onRef('p.tenant_id', '=', 'c.tenant_id'),
      )
      .leftJoin('product_location_stock as s', (join: any) =>
        join
          .onRef('s.product_id', '=', 'p.id')
          .onRef('s.tenant_id', '=', 'p.tenant_id')
          .on('s.location_id', '=', locationId),
      )
      .select([
        'c.id',
        'c.name',
        sql<number>`COUNT(s.product_id)`.as('assignedProductCount'),
        sql<number>`SUM(CASE WHEN s.qty > 0 THEN 1 ELSE 0 END)`.as('positiveStockProductCount'),
      ])
      .where('c.is_active', '=', true)
      .where('c.tenant_id', '=', tenantId)
      .where('c.account_id', '=', accountId)
      .groupBy(['c.id', 'c.name'])
      .orderBy('c.name')
      .execute();

    return {
      categories: rows.map((r) => ({
        id: String(r.id),
        name: r.name || '',
        assignedProductCount: Number(r.assignedProductCount) || 0,
        positiveStockProductCount: Number(r.positiveStockProductCount) || 0,
      })),
    };
  }

  async getLocationCategoryProducts(
    locationId: number,
    categoryId: number | 'all',
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    await this.assertLocationScope(locationId, auth);
    const { tenantId, accountId } = requireTenantScope(auth);
    let query = this.db
      .selectFrom('products as p')
      .innerJoin('product_location_stock as s', (join: any) =>
        join.onRef('s.product_id', '=', 'p.id').onRef('s.tenant_id', '=', 'p.tenant_id'),
      )
      .select(['p.id', 'p.name', 'p.barcode', 's.qty', 'p.stock_qty'])
      .where('s.location_id', '=', locationId)
      .where('p.is_active', '=', true)
      .where('p.tenant_id', '=', tenantId)
      .where('p.account_id', '=', accountId);

    if (categoryId !== 'all') {
      query = query.where('p.category_id', '=', categoryId);
    }

    const rows = await query.orderBy('p.name').execute();
    return {
      products: rows.map((r) => ({
        id: String(r.id),
        name: r.name || '',
        barcode: r.barcode || '',
        stockQty: Number(r.qty || 0),
        globalStockQty: Number(r.stock_qty || 0),
      })),
    };
  }

  /**
   * INV-WAREHOUSE-VALUE-ONE-SOURCE (2026-12-23): the ONE server-side
   * valuation per location behind the advanced-overview payload that
   * BOTH the warehouses list and the warehouse detail read, so the
   * two screens can never disagree (no second endpoint to drift).
   * Every non-zero quantity row is valued at qty x cost_price —
   * negative rows and inactive products included, the same basis the
   * inventory GL carries — while the product count keeps its rule of
   * counting only products with positive stock. The account predicate
   * is the tolerant one the catalog product list uses (account_id =
   * account, = tenant, or NULL): the old strict equality silently
   * dropped tenant products whose account_id carries the tenant id,
   * which the browser-computed detail total did include.
   */
  private async locationValuationRows(
    auth: AuthContext,
    locationIds: number[],
  ): Promise<Array<{ location_id: number; category_id: number | null; productCount: number; inventoryValue: number }>> {
    const { tenantId, accountId } = requireTenantScope(auth);
    if (locationIds.length === 0) return [];
    const rows = await this.db
      .selectFrom('product_location_stock as pls')
      .innerJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
      )
      .select([
        'pls.location_id',
        'p.category_id',
        sql<number>`count(distinct case when pls.qty > 0 then p.id end)`.as('productCount'),
        sql<number>`sum(pls.qty * p.cost_price)`.as('inventoryValue'),
      ])
      .where('pls.qty', '<>', 0)
      .where('pls.location_id', 'in', locationIds)
      .where('pls.tenant_id', '=', tenantId)
      .where(sql<boolean>`(pls.account_id = ${accountId} OR pls.account_id = ${tenantId} OR pls.account_id IS NULL)`)
      .where('p.tenant_id', '=', tenantId)
      .where(sql<boolean>`(p.account_id = ${accountId} OR p.account_id = ${tenantId} OR p.account_id IS NULL)`)
      .groupBy(['pls.location_id', 'p.category_id'])
      .execute();
    return rows.map((row) => ({
      location_id: Number(row.location_id),
      category_id: row.category_id === null ? null : Number(row.category_id),
      productCount: Number(row.productCount) || 0,
      inventoryValue: Number(row.inventoryValue) || 0,
    }));
  }

  private async categoryNameById(auth: AuthContext): Promise<Map<number, string>> {
    const { tenantId, accountId } = requireTenantScope(auth);
    const categories = await this.db
      .selectFrom('product_categories')
      .select(['id', 'name'])
      .where('tenant_id', '=', tenantId)
      .where('account_id', '=', accountId)
      .execute();
    return new Map(categories.map((category) => [Number(category.id), category.name]));
  }

  async getAdvancedOverview(auth: AuthContext): Promise<Record<string, unknown>> {
    const { tenantId, accountId } = requireTenantScope(auth);
    const branchScope = await this.branchScope(auth);
    if (!this.canAccessEveryBranch(auth) && !branchScope.length) return { locations: [], totalGlobalValue: 0 };

    const locationsRaw = await this.db
      .selectFrom('stock_locations as l')
      .select(['l.id', 'l.name', 'l.is_active', 'l.branch_id'])
      .where((eb) =>
        eb.or([
          eb('l.is_active', '=', true),
          eb.exists(
            eb
              .selectFrom('product_location_stock as s')
              .select('s.id')
              .whereRef('s.location_id', '=', 'l.id')
              .whereRef('s.tenant_id', '=', 'l.tenant_id')
              .where('s.qty', '<>', 0),
          ),
        ]),
      )
      .where('l.tenant_id', '=', tenantId)
      .where('l.account_id', '=', accountId)
      .execute();

    const allowedLocationIds = locationsRaw
      .filter((l) => branchRowVisible(auth, branchScope, l.branch_id))
      .map((l) => Number(l.id));
    if (allowedLocationIds.length === 0) return { locations: [], totalGlobalValue: 0 };
    const locations = locationsRaw
      .filter((l) => allowedLocationIds.includes(Number(l.id)))
      .map((l) => ({
        id: l.id,
        name: l.name + (!l.is_active ? ' (محذوف)' : ''),
      }));

    const [stockCounts, categoryNameById] = await Promise.all([
      this.locationValuationRows(auth, allowedLocationIds),
      this.categoryNameById(auth),
    ]);

    const stockByLocation = new Map<number, typeof stockCounts>();
    for (const stock of stockCounts) {
      const locationId = Number(stock.location_id);
      const rows = stockByLocation.get(locationId) || [];
      rows.push(stock);
      stockByLocation.set(locationId, rows);
    }

    let totalGlobalValue = 0;

    const overview = locations.map((loc) => {
      const locStocks = stockByLocation.get(Number(loc.id)) || [];
      let locationTotalValue = 0;

      const locCategories = locStocks
        .map((s) => {
          const categoryName = categoryNameById.get(Number(s.category_id));
          const value = Number(s.inventoryValue) || 0;
          locationTotalValue += value;
          return {
            id: String(s.category_id),
            name: categoryName || 'بدون قسم',
            productCount: Number(s.productCount) || 0,
            inventoryValue: value,
          };
        })
        .filter((c) => c.productCount > 0 || c.inventoryValue !== 0);

      totalGlobalValue += locationTotalValue;

      return {
        id: String(loc.id),
        name: loc.name,
        totalValue: locationTotalValue,
        categories: locCategories,
      };
    });

    return { locations: overview, totalGlobalValue };
  }

  async assignProductsToLocation(
    locationId: number,
    productIds: number[],
    auth: AuthContext,
  ): Promise<{ success: boolean }> {
    await this.assertLocationScope(locationId, auth, false, 'write');
    if (!productIds || productIds.length === 0) return { success: true };

    await this.db.transaction().execute(async (trx) => {
      const { tenantId, accountId } = requireTenantScope(auth);
      const location = await trx
        .selectFrom('stock_locations')
        .select('branch_id')
        .where('id', '=', locationId)
        .where('tenant_id', '=', tenantId)
        .where('account_id', '=', accountId)
        .executeTakeFirst();
      if (!location) throw new AppError('Location not found', 'NOT_FOUND', 404);

      await lockStockProducts(trx, { tenantId, accountId, productIds });
      for (const pid of [...new Set(productIds.map(Number))].sort((a, b) => a - b)) {
        // Zero delta provisions the location through the same locked ledger path.
        // INV-LOCATION-ASSIGN-NO-DRAIN: disableAutoDrain, so provisioning
        // never re-homes the floating (unassigned) pool into the new
        // location -- assigning a product must only make it visible
        // there, at quantity zero, with no movement, journal or audit
        // trace for stock that was never physically moved.
        await applyStockDelta(trx, {
          tenantId,
          accountId,
          productId: pid,
          branchId: location.branch_id,
          locationId,
          delta: 0,
          skipGlobalUpdate: true,
          disableAutoDrain: true,
        });
      }
    });

    return { success: true };
  }

  async removeProductFromLocation(
    locationId: number,
    productId: number,
    auth: AuthContext,
  ): Promise<{ success: boolean }> {
    await this.assertLocationScope(locationId, auth, false, 'write');
    await this.db.transaction().execute(async (trx) => {
      const { tenantId, accountId } = requireTenantScope(auth);
      await deleteEmptyLocationStockRow(trx, { tenantId, accountId, productId, locationId });
    });

    return { success: true };
  }
}
