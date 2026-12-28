import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';

export class ListFieldReturnsSlice {
  constructor(private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * Lists field returns for admin review and auditing.
   */
  async listFieldReturns(
    tenantId: string,
    filters: { status?: string; repId?: number; tripId?: number; customerId?: number } = {},
  ) {
    let q = this.anyDb
      .selectFrom('van_field_returns as vfr')
      .leftJoin('delivery_representatives as dr', (join: any) =>
        join.onRef('dr.id', '=', 'vfr.rep_id').onRef('dr.tenant_id', '=', 'vfr.tenant_id'),
      )
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'vfr.customer_id').onRef('c.tenant_id', '=', 'vfr.tenant_id'),
      )
      .leftJoin('sales as s', (join: any) =>
        join.onRef('s.id', '=', 'vfr.sale_id').onRef('s.tenant_id', '=', 'vfr.tenant_id'),
      )
      .leftJoin('users as u', (join: any) =>
        join.onRef('u.id', '=', 'vfr.approved_by').onRef('u.tenant_id', '=', 'vfr.tenant_id'),
      )
      .select([
        'vfr.id',
        'vfr.doc_no as docNo',
        'vfr.trip_id as tripId',
        'vfr.rep_id as repId',
        sql<string>`coalesce(dr.name, '')`.as('repName'),
        'vfr.customer_id as customerId',
        sql<string>`coalesce(c.name, '')`.as('customerName'),
        sql<number>`cast(coalesce(c.balance, 0) as numeric)`.as('customerBalance'),
        sql<number>`cast(coalesce(c.store_credit_balance, 0) as numeric)`.as('customerStoreCredit'),
        'vfr.sale_id as saleId',
        sql<string>`coalesce(s.doc_no, '')`.as('saleDocNo'),
        'vfr.status',
        'vfr.return_reason as returnReason',
        'vfr.refund_method as refundMethod',
        sql<number>`cast(vfr.total_amount as numeric)`.as('totalAmount'),
        'vfr.items_json as itemsJson',
        'vfr.notes',
        'vfr.rejection_reason as rejectionReason',
        sql<string>`coalesce(u.username, '')`.as('approvedByName'),
        'vfr.approved_at as approvedAt',
        'vfr.created_at as createdAt',
      ])
      .where('vfr.tenant_id', '=', tenantId);

    if (filters.status) q = q.where('vfr.status', '=', filters.status);
    if (filters.repId) q = q.where('vfr.rep_id', '=', filters.repId);
    if (filters.tripId) q = q.where('vfr.trip_id', '=', filters.tripId);
    if (filters.customerId) q = q.where('vfr.customer_id', '=', filters.customerId);

    const rows = await q.orderBy('vfr.id', 'desc').limit(100).execute();

    const parsed = rows.map((r: any) => ({
      ...r,
      totalAmount: Number(r.totalAmount || 0),
      customerBalance: Number(r.customerBalance || 0),
      customerStoreCredit: Number(r.customerStoreCredit || 0),
      items: typeof r.itemsJson === 'string' ? JSON.parse(r.itemsJson) : r.itemsJson || [],
    }));
    // items_json may carry only productId (older submits) — the admin
    // tab then read صنف #38070. Resolve real names from products.
    const missingIds = [
      ...new Set(
        parsed.flatMap((r: any) =>
          r.items.filter((i: any) => !i.productName && i.productId).map((i: any) => Number(i.productId)),
        ),
      ),
    ];
    if (missingIds.length) {
      const products = await this.anyDb
        .selectFrom('products')
        .select(['id', 'name'])
        .where('tenant_id', '=', tenantId)
        .where('id', 'in', missingIds)
        .execute()
        .catch(() => []);
      const nameById = new Map(products.map((x: any) => [Number(x.id), x.name]));
      for (const r of parsed)
        for (const i of r.items)
          if (!i.productName && nameById.has(Number(i.productId))) i.productName = nameById.get(Number(i.productId));
    }
    return parsed;
  }
}
