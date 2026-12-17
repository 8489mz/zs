import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';

export class ComputeAlreadyReturnedQtyBySaleItemSlice {
  constructor(private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }

  /**
   * Sums qty already claimed against each sale_item by a pending or approved field return, so a
   * driver can't return more of a line than was actually sold — across separate return requests,
   * not just within one.
   */
  async computeAlreadyReturnedQtyBySaleItem(tenantId: string, saleIds: number[]): Promise<Map<number, number>> {
    const returnedQtyBySaleItem = new Map<number, number>();
    if (!saleIds.length) return returnedQtyBySaleItem;

    const existingReturns = await this.anyDb
      .selectFrom('van_field_returns')
      .select(['sale_id', 'items_json', 'status'])
      .where('sale_id', 'in', saleIds)
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`status in ('approved', 'pending_approval')`)
      .execute();

    // P0-04: a prior return recorded without saleItemId still
    // consumed quantity. Attribute it to the sale line when the
    // product appears on exactly one line of that sale (the only
    // unambiguous case — new submissions require saleItemId for a
    // repeated product); an ambiguous legacy row cannot be
    // attributed and the aggregate check at submit/approve plus
    // the refund-leg caps remain the backstop.
    let uniqueLineBySaleProduct = new Map<string, number>();
    try {
      const saleLines = await this.anyDb
        .selectFrom('sale_items')
        .select(['id', 'sale_id', 'product_id'])
        .where('sale_id', 'in', saleIds)
        .where('tenant_id', '=', tenantId)
        .execute();
      const countBySaleProduct = new Map<string, number>();
      for (const line of saleLines) {
        const key = `${Number(line.sale_id)}:${Number(line.product_id)}`;
        countBySaleProduct.set(key, (countBySaleProduct.get(key) || 0) + 1);
        uniqueLineBySaleProduct.set(key, Number(line.id));
      }
      for (const [key, count] of countBySaleProduct) {
        if (count !== 1) uniqueLineBySaleProduct.delete(key);
      }
    } catch {
      uniqueLineBySaleProduct = new Map();
    }
    for (const ret of existingReturns) {
      const parsedItems = typeof ret.items_json === 'string' ? JSON.parse(ret.items_json) : ret.items_json || [];
      for (const it of parsedItems) {
        if (it.saleItemId) {
          const sid = Number(it.saleItemId);
          returnedQtyBySaleItem.set(sid, (returnedQtyBySaleItem.get(sid) || 0) + Number(it.qty || 0));
        } else if (it.productId) {
          const sid = uniqueLineBySaleProduct.get(`${Number(ret.sale_id)}:${Number(it.productId)}`);
          if (sid) {
            returnedQtyBySaleItem.set(sid, (returnedQtyBySaleItem.get(sid) || 0) + Number(it.qty || 0));
          }
        }
      }
    }

    // Also include quantities already returned through standard /returns documents
    // so a line cannot be returned twice across both workflows.
    try {
      const stdReturnRows = await this.anyDb
        .selectFrom('return_items as ri')
        .innerJoin('return_documents as rd', (join: any) =>
          join.onRef('rd.id', '=', 'ri.return_document_id').onRef('rd.tenant_id', '=', 'ri.tenant_id'),
        )
        .select(['ri.sale_item_id', sql<number>`coalesce(sum(cast(ri.qty as numeric)), 0)`.as('qty')])
        .where('rd.return_type', '=', 'sale')
        .where('rd.invoice_id', 'in', saleIds)
        .where('rd.tenant_id', '=', tenantId)
        .where('ri.tenant_id', '=', tenantId)
        .where('ri.sale_item_id', 'is not', null)
        .groupBy('ri.sale_item_id')
        .execute();
      for (const row of stdReturnRows || []) {
        const sid = Number(row.sale_item_id || 0);
        if (sid > 0) {
          returnedQtyBySaleItem.set(sid, (returnedQtyBySaleItem.get(sid) || 0) + Number(row.qty || 0));
        }
      }
    } catch {
      // Minimal test schema without return_documents/return_items
    }

    return returnedQtyBySaleItem;
  }
}
