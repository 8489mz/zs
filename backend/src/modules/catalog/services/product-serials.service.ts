import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from '../../../database/kysely';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';
import { branchRowVisible, isUnrestrictedBranchActor } from '../../../common/utils/branch-scope-predicate.util';
import {
  assertSerialLocationBalance,
  countActiveSerialsAtLocation,
  hasSerialLocationColumn,
  lockSerialLocationBalance,
  requireSerialLocationId,
  resolveSerialLocationId,
} from '../../../common/utils/serial-location-balance.helper';

export interface ProductSerialItemInput {
  serialNumber: string;
  imei2?: string | null;
  costPrice?: number;
  branchId?: number | null;
  locationId?: number | null;
  purchaseId?: number | null;
  purchaseItemId?: number | null;
  warrantyEndDate?: string | null;
  notes?: string | null;
}

@Injectable()
export class ProductSerialsService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
  ) {}

  private scope(actor: AuthContext) {
    return requireTenantScope(actor);
  }

  private tenantPredicate(actor: AuthContext, alias?: string) {
    const { tenantId, accountId } = this.scope(actor);
    return alias
      ? sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${tenantId} AND (${sql.ref(`${alias}.account_id`)} = ${accountId} OR ${sql.ref(`${alias}.account_id`)} = ${tenantId} OR ${sql.ref(`${alias}.account_id`)} IS NULL)`
      : sql<boolean>`tenant_id = ${tenantId} AND (account_id = ${accountId} OR account_id = ${tenantId} OR account_id IS NULL)`;
  }

  /** Prompt 6 [I12]: cost/supplier/customer serial data is permission-gated. */
  private canViewSensitive(actor: AuthContext): boolean {
    if (['owner', 'admin', 'super_admin'].includes(actor.role)) return true;
    const perms = actor.permissions || [];
    return ['*', 'canViewProfit', 'canViewCost', 'purchases', 'inventory'].some((k) => perms.includes(k));
  }

  private async actorBranchIds(db: Kysely<Database>, actor: AuthContext): Promise<number[]> {
    if (isUnrestrictedBranchActor(actor)) return [];
    const scope = this.scope(actor);
    const ids = new Set<number>();
    const user = await db
      .selectFrom('users')
      .select(['default_branch_id'])
      .where('id', '=', actor.userId)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .executeTakeFirst()
      .catch(() => null);
    if (user?.default_branch_id) ids.add(Number(user.default_branch_id));
    const rows = await db
      .selectFrom('user_branches')
      .select(['branch_id'])
      .where('user_id', '=', actor.userId)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .execute()
      .catch(() => [] as Array<{ branch_id: number }>);
    for (const row of rows) if (Number(row.branch_id) > 0) ids.add(Number(row.branch_id));
    return Array.from(ids);
  }

  async listSerials(
    productId: number,
    query: { status?: string; search?: string; locationId?: number; branchId?: number },
    actor: AuthContext,
  ) {
    const scope = this.scope(actor);
    let q = this.db
      .selectFrom('product_serials as ps')
      .leftJoin('stock_locations as sl', (join) =>
        join.onRef('sl.id', '=', 'ps.location_id').onRef('sl.tenant_id', '=', 'ps.tenant_id'),
      )
      .leftJoin('branches as b', (join) =>
        join.onRef('b.id', '=', 'ps.branch_id').onRef('b.tenant_id', '=', 'ps.tenant_id'),
      )
      .select([
        'ps.id',
        'ps.product_id',
        'ps.serial_number',
        'ps.imei_2',
        'ps.status',
        'ps.branch_id',
        'ps.location_id',
        'ps.cost_price',
        'ps.purchase_id',
        'ps.purchase_item_id',
        'ps.sale_id',
        'ps.sale_item_id',
        'ps.warranty_end_date',
        'ps.notes',
        'ps.created_at',
        'sl.name as location_name',
        'b.name as branch_name',
      ])
      .where('ps.product_id', '=', productId)
      .where(this.tenantPredicate(actor, 'ps'));

    if (query.status) {
      q = q.where('ps.status', '=', query.status as any);
    }

    if (query.locationId) {
      q = q.where('ps.location_id', '=', query.locationId);
    }

    if (query.branchId) {
      q = q.where('ps.branch_id', '=', query.branchId);
    }

    if (query.search) {
      const searchTerm = `%${query.search.trim().toLowerCase()}%`;
      q = q.where((eb) =>
        eb.or([
          sql<boolean>`LOWER(ps.serial_number) LIKE ${searchTerm}`,
          sql<boolean>`LOWER(ps.imei_2) LIKE ${searchTerm}`,
          sql<boolean>`LOWER(ps.notes) LIKE ${searchTerm}`,
        ]),
      );
    }

    const rows = await q.orderBy('ps.id', 'desc').execute();
    const sensitive = this.canViewSensitive(actor);

    return {
      serials: rows.map((r) => ({
        id: String(r.id),
        productId: String(r.product_id),
        serialNumber: r.serial_number,
        imei2: r.imei_2 || '',
        status: r.status,
        branchId: r.branch_id ? String(r.branch_id) : null,
        branchName: r.branch_name || '',
        locationId: r.location_id ? String(r.location_id) : null,
        locationName: r.location_name || '',
        costPrice: sensitive ? Number(r.cost_price || 0) : null,
        purchaseId: sensitive && r.purchase_id ? String(r.purchase_id) : null,
        saleId: sensitive && r.sale_id ? String(r.sale_id) : null,
        warrantyEndDate: r.warranty_end_date || null,
        notes: r.notes || '',
        createdAt: r.created_at,
      })),
    };
  }

  async lookupSerial(serialOrImei: string, actor: AuthContext) {
    const cleanSerial = serialOrImei.trim();
    // LF-P4: the response key is `item`, not `serial`. The only frontend
    // consumer (frontend/src/features/products/api/product-serials.api.ts)
    // reads `res?.item`, so the old `serial` key never reached the IMEI
    // history page: serialItem was always null and the header could never
    // show the price / branch / warranty the query already selected.
    if (!cleanSerial) return { found: false, item: null };

    const row = await this.db
      .selectFrom('product_serials as ps')
      .innerJoin('products as p', (join) =>
        join.onRef('p.id', '=', 'ps.product_id').onRef('p.tenant_id', '=', 'ps.tenant_id'),
      )
      .leftJoin('stock_locations as sl', (join) =>
        join.onRef('sl.id', '=', 'ps.location_id').onRef('sl.tenant_id', '=', 'ps.tenant_id'),
      )
      .leftJoin('branches as b', (join) =>
        join.onRef('b.id', '=', 'ps.branch_id').onRef('b.tenant_id', '=', 'ps.tenant_id'),
      )
      // R2-A: the sale/purchase document details the IMEI header reads.
      // ps.sale_id is stamped by markSerialsSold, ps.purchase_id by the
      // purchase intake; the doc numbers and partner names live on the
      // joined rows (sales.doc_no, purchases.doc_no, suppliers.name).
      // Customer name/phone: the sale row itself carries the sale-time
      // snapshot (sales.customer_name / customer_phone) and the customers
      // table carries the canonical record — snapshot wins, table is the
      // fallback, exactly the dual-source pattern of
      // sales-query.service.ts (s.customer_name + c.name as
      // customer_name_ref). Nothing is invented: a missing join leaves
      // null and the page keeps its honest fallback text.
      .leftJoin('sales as s', (join) => join.onRef('s.id', '=', 'ps.sale_id').onRef('s.tenant_id', '=', 'ps.tenant_id'))
      .leftJoin('customers as c', (join) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 'ps.tenant_id'),
      )
      .leftJoin('purchases as pu', (join) =>
        join.onRef('pu.id', '=', 'ps.purchase_id').onRef('pu.tenant_id', '=', 'ps.tenant_id'),
      )
      .leftJoin('suppliers as sup', (join) =>
        join.onRef('sup.id', '=', 'pu.supplier_id').onRef('sup.tenant_id', '=', 'ps.tenant_id'),
      )
      .select([
        'ps.id',
        'ps.product_id',
        'ps.serial_number',
        'ps.imei_2',
        'ps.status',
        'ps.branch_id',
        'ps.location_id',
        'ps.cost_price',
        'ps.warranty_end_date',
        'ps.notes',
        'ps.sale_id',
        'ps.purchase_id',
        'p.name as product_name',
        'p.barcode as product_barcode',
        'p.retail_price as product_retail_price',
        'p.wholesale_price as product_wholesale_price',
        'sl.name as location_name',
        'b.name as branch_name',
        's.doc_no as sale_doc_no',
        's.customer_name as sale_customer_name',
        's.customer_phone as sale_customer_phone',
        'c.name as customer_name_ref',
        'c.phone as customer_phone_ref',
        'pu.doc_no as purchase_doc_no',
        'sup.name as supplier_name',
      ])
      .where(this.tenantPredicate(actor, 'ps'))
      .where((eb) =>
        eb.or([
          sql<boolean>`LOWER(ps.serial_number) = ${cleanSerial.toLowerCase()}`,
          sql<boolean>`LOWER(ps.imei_2) = ${cleanSerial.toLowerCase()}`,
        ]),
      )
      .executeTakeFirst();

    if (!row) {
      return { found: false, item: null };
    }
    const sensitive = this.canViewSensitive(actor);

    return {
      found: true,
      // LF-P4: `item` is the key the frontend lookup client reads.
      // branchName / locationName stay honestly empty when the serial row
      // has no branch/location (trade-in intake records none, and its
      // stock lands in the unassigned balance, so no stock-location
      // fallback could recover a real one — never invent one here).
      item: {
        id: String(row.id),
        productId: String(row.product_id),
        productName: row.product_name,
        productBarcode: row.product_barcode || '',
        productRetailPrice: Number(row.product_retail_price || 0),
        productWholesalePrice: sensitive ? Number(row.product_wholesale_price || 0) : null,
        serialNumber: row.serial_number,
        imei2: row.imei_2 || '',
        status: row.status,
        branchId: row.branch_id ? String(row.branch_id) : null,
        branchName: row.branch_name || '',
        locationId: row.location_id ? String(row.location_id) : null,
        locationName: row.location_name || '',
        costPrice: sensitive ? Number(row.cost_price || 0) : null,
        warrantyEndDate: row.warranty_end_date || null,
        notes: row.notes || '',
        // R2-A: sale/purchase document details for the IMEI header
        // (frontend/src/features/products/pages/ImeiHistoryPage.tsx reads
        // exactly these fields; the type already declares them). Unsold
        // serials keep saleDocNo null so the page keeps showing
        // "لم يتم بيعه بعد"; a purchase with no doc/supplier keeps nulls
        // so the page keeps its tradeins[0] waiver fallback. The Z-<id>
        // fallback for a sale whose doc_no is null mirrors
        // sales-query.service.ts: `docNo: sale.doc_no || \`Z-${sale.id}\``
        // — derived from the real sale row, never invented.
        saleId: sensitive && row.sale_id ? String(row.sale_id) : null,
        saleDocNo: sensitive ? row.sale_doc_no || (row.sale_id ? `Z-${row.sale_id}` : null) : null,
        purchaseId: sensitive && row.purchase_id ? String(row.purchase_id) : null,
        purchaseDocNo: sensitive ? row.purchase_doc_no || null : null,
        customerName: sensitive ? row.sale_customer_name || row.customer_name_ref || null : null,
        customerPhone: sensitive ? row.sale_customer_phone || row.customer_phone_ref || null : null,
        supplierName: sensitive ? row.supplier_name || null : null,
      },
    };
  }

  async addSerials(productId: number, items: ProductSerialItemInput[], actor: AuthContext, trx?: Kysely<Database>) {
    if (!items || items.length === 0) return { count: 0 };
    // Liquidation 2 [I11]: without a caller transaction the whole
    // check-then-insert runs in one transaction, so the product and
    // location-stock row locks actually serialize concurrent serial
    // intake instead of racing on a pooled connection. The audit log
    // stays outside that transaction.
    const result = trx
      ? await this.addSerialsInTransaction(productId, items, actor, trx)
      : await this.db.transaction().execute((inner) => this.addSerialsInTransaction(productId, items, actor, inner));
    await this.audit.log(
      'إضافة سريالات أجهزة',
      `تم تسجيل ${items.length} رقم سريال/IMEI للمنتج #${productId} بواسطة ${actor.username}`,
      actor,
    );
    return result;
  }

  private async addSerialsInTransaction(
    productId: number,
    items: ProductSerialItemInput[],
    actor: AuthContext,
    db: Kysely<Database>,
  ) {
    const scope = this.scope(actor);

    // IDOR: every caller-supplied ref written onto the serial row must
    // belong to this tenant (Axis 5).
    await assertTenantOwnsIds(db, scope.tenantId, [
      { table: 'products', ids: [productId] },
      { table: 'branches', ids: items.map((item) => item.branchId) },
      { table: 'stock_locations', ids: items.map((item) => item.locationId) },
      { table: 'purchases', ids: items.map((item) => item.purchaseId) },
      { table: 'purchase_items', ids: items.map((item) => item.purchaseItemId) },
    ]);

    // Check for duplicates in the payload
    const serialSet = new Set<string>();
    for (const item of items) {
      const s = item.serialNumber.trim();
      if (!s) throw new AppError('Serial number / IMEI cannot be empty', 'SERIAL_EMPTY', 400);
      if (serialSet.has(s.toLowerCase())) {
        throw new AppError(`Duplicate serial number in input: ${s}`, 'SERIAL_DUPLICATE_IN_INPUT', 400);
      }
      serialSet.add(s.toLowerCase());
    }

    // Check for existing serials in DB
    const existing = await db
      .selectFrom('product_serials')
      .select(['serial_number', 'status'])
      .where(this.tenantPredicate(actor))
      .where(sql<boolean>`LOWER(serial_number) in (${sql.join(Array.from(serialSet))})`)
      .execute();

    if (existing.length > 0) {
      const existingSerials = existing.map((e) => e.serial_number).join(', ');
      throw new AppError(
        `Serial number(s) already exist in database: ${existingSerials}`,
        'SERIAL_ALREADY_EXISTS',
        400,
      );
    }

    // Prompt 6 [I11]: in_stock serials may only label stock that
    // already exists — balance match, branch scope, and a stock
    // movement (or posted purchase receipt) behind the units. This
    // dialog never creates stock or a journal by itself.
    const product = await db
      .selectFrom('products')
      .select([
        'id',
        sql<string | null>`to_jsonb(products)->>'stock_qty'`.as('stock_qty'),
        sql<string | null>`to_jsonb(products)->>'cost_price'`.as('cost_price'),
      ])
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', productId)
      .forUpdate()
      .executeTakeFirst();
    if (!product) throw new AppError('Product not found', 'PRODUCT_NOT_FOUND', 404);
    const branchIds = await this.actorBranchIds(db, actor);
    const resolvedBranchIds: Array<number | null> = [];
    for (const item of items) {
      // I11 closure: location is mandatory for every catalog serial
      // (explicit, or the single unambiguous active default).
      item.locationId = await resolveSerialLocationId(db, scope.tenantId, item.locationId, item.branchId);
      let itemBranchId = item.branchId || null;
      if (item.locationId) {
        const loc = await db
          .selectFrom('stock_locations')
          .select(['branch_id'])
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', item.locationId)
          .executeTakeFirst();
        if (itemBranchId && loc?.branch_id && Number(loc.branch_id) !== Number(itemBranchId)) {
          throw new AppError(
            'Serial branch does not match its location branch',
            'SERIAL_BRANCH_LOCATION_MISMATCH',
            422,
          );
        }
        itemBranchId = itemBranchId || (loc?.branch_id ? Number(loc.branch_id) : null);
      }
      if (!branchRowVisible(actor, branchIds, itemBranchId)) {
        throw new AppError('Serial branch is outside assigned branches', 'SERIAL_BRANCH_SCOPE_FORBIDDEN', 403);
      }
      // Liquidation 2 [I11]: the branch inferred from the location is
      // what gets stored on the serial row, not only validated.
      resolvedBranchIds.push(itemBranchId);
      if (item.purchaseId) {
        const purchase = await db
          .selectFrom('purchases')
          .select(['id', 'status'])
          .where('tenant_id', '=', scope.tenantId)
          .where('id', '=', item.purchaseId)
          .executeTakeFirst();
        if (!purchase || String(purchase.status) !== 'posted') {
          throw new AppError('Serial purchase must be a posted invoice', 'SERIAL_PURCHASE_NOT_POSTED', 422);
        }
      }
    }
    const inStock = await db
      .selectFrom('product_serials')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('status', '=', 'in_stock')
      .executeTakeFirst();
    const availableUnits = Math.floor(Number(product.stock_qty || 0) + 1e-9);
    if (Number(inStock?.n || 0) + items.length > availableUnits) {
      throw new AppError(
        'Serial count exceeds the stock balance; receive the stock first',
        'SERIAL_COUNT_EXCEEDS_STOCK',
        422,
      );
    }
    // Liquidation 2 [I11]: serials assigned to a location may only
    // label stock that location actually holds — existing in_stock
    // serials at the location plus the new ones may not exceed the
    // floored location quantity, read under the location-stock row
    // lock. Items without a location keep the global balance check
    // above; product_location_stock is queried only when a located
    // item exists (hand-DDL harnesses may not seed that table).
    const locatedCounts = new Map<number, number>();
    for (const item of items) {
      const locationId = requireSerialLocationId(item.locationId);
      locatedCounts.set(locationId, (locatedCounts.get(locationId) || 0) + 1);
    }
    for (const locationId of Array.from(locatedCounts.keys()).sort((a, b) => a - b)) {
      const balance = await lockSerialLocationBalance(db, {
        tenantId: scope.tenantId,
        productId,
        locationId,
      });
      const existingAtLocation = await countActiveSerialsAtLocation(db, {
        tenantId: scope.tenantId,
        productId,
        locationId,
      });
      assertSerialLocationBalance({
        mode: 'catalog',
        existingActive: existingAtLocation,
        newCount: locatedCounts.get(locationId) || 0,
        balance,
        errorCode: 'SERIAL_COUNT_EXCEEDS_LOCATION_STOCK',
      });
    }
    const movementEvidence = await db
      .selectFrom('stock_movements')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('qty', '>', 0)
      .limit(1)
      .executeTakeFirst()
      .catch(() => null);
    const hasPostedPurchase = items.some((item) => item.purchaseId);
    if (!movementEvidence && !hasPostedPurchase) {
      throw new AppError(
        'No stock movement behind these units; receive stock before adding serials',
        'SERIAL_NO_STOCK_MOVEMENT',
        422,
      );
    }

    const rowsToInsert = items.map((item, index) => ({
      tenant_id: scope.tenantId,
      account_id: scope.accountId,
      product_id: productId,
      serial_number: item.serialNumber.trim(),
      imei_2: item.imei2?.trim() || null,
      status: 'in_stock' as const,
      branch_id: resolvedBranchIds[index] ?? item.branchId ?? null,
      location_id: requireSerialLocationId(item.locationId),
      cost_price: Number(item.costPrice || 0) > 0 ? Number(item.costPrice) : Number(product.cost_price || 0),
      purchase_id: item.purchaseId || null,
      purchase_item_id: item.purchaseItemId || null,
      warranty_end_date: item.warrantyEndDate || null,
      notes: item.notes || null,
    }));

    await db.insertInto('product_serials').values(rowsToInsert).execute();

    return { count: items.length };
  }

  async markSerialsSold(
    saleId: number,
    saleItemId: number,
    productId: number,
    serialNumbers: string[],
    actor: AuthContext,
    trx?: Kysely<Database>,
  ) {
    if (!serialNumbers || serialNumbers.length === 0) return;
    const db = trx || this.db;
    const cleanSerials = serialNumbers.map((s) => s.trim().toLowerCase());

    const result = await db
      .updateTable('product_serials')
      .set({
        status: 'sold',
        sale_id: saleId,
        sale_item_id: saleItemId,
        updated_at: sql`NOW()`,
      })
      .where(this.tenantPredicate(actor))
      .where('product_id', '=', productId)
      .where(sql<boolean>`LOWER(serial_number) in (${sql.join(cleanSerials)})`)
      .executeTakeFirst();

    return result;
  }

  async markSerialsReturned(
    returnItemId: number,
    serialNumbers: string[],
    actor: AuthContext,
    trx?: Kysely<Database>,
    locationId?: number | null,
  ) {
    if (!serialNumbers || serialNumbers.length === 0) return;
    const db = trx || this.db;
    const cleanSerials = serialNumbers.map((s) => s.trim().toLowerCase());

    // I11 closure: returned serials re-enter at a concrete location;
    // a serial whose stored location is null cannot re-enter without
    // one being named.
    const rows = await db
      .selectFrom('product_serials')
      .select(['id', sql<string | null>`to_jsonb(product_serials)->>'location_id'`.as('location_id')])
      .where('tenant_id', '=', this.scope(actor).tenantId)
      .where(this.tenantPredicate(actor))
      .where(sql<boolean>`LOWER(serial_number) in (${sql.join(cleanSerials)})`)
      .execute();
    const canStamp = await hasSerialLocationColumn(db);
    const resolvedLocationId = !canStamp
      ? null
      : locationId != null && Number(locationId) > 0
        ? requireSerialLocationId(locationId)
        : rows.length > 0 && rows.every((row) => row.location_id != null)
          ? null
          : requireSerialLocationId(locationId);
    const result = await db
      .updateTable('product_serials')
      .set({
        status: 'in_stock',
        sale_id: null,
        sale_item_id: null,
        ...(resolvedLocationId != null ? { location_id: resolvedLocationId } : {}),
        updated_at: sql`NOW()`,
      })
      .where(this.tenantPredicate(actor))
      .where(sql<boolean>`LOWER(serial_number) in (${sql.join(cleanSerials)})`)
      .executeTakeFirst();

    return result;
  }
}
