import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { VanReportContext } from './van-reports-context.helper';
import type { ReturnDocRow } from './van-reports-query2.helper';

/**
 * Return documents (the general returns screen) of posted van_sale
 * invoices, by return date. Read only: the trip cash counter is already
 * net of cash refunds, so custody is never reduced from here.
 */

const num = (value: unknown): number => Number(value || 0);
const idOrNull = (value: unknown): number | null => (value == null ? null : Number(value));

export interface RefundSplit {
  cashAmount: number;
  creditAmount: number;
  refundMethod: string;
}

/** Cash / receivable legs of one sale return document. */
export function splitReturnRefund(doc: {
  total: number;
  refundAllocations: unknown;
  refundMethod: string | null;
  settlementMode: string | null;
  salePaymentType: string | null;
}): RefundSplit {
  let allocations: unknown = doc.refundAllocations;
  if (typeof allocations === 'string') {
    try {
      allocations = JSON.parse(allocations);
    } catch {
      allocations = null;
    }
  }
  const legs = Array.isArray(allocations)
    ? (allocations as Array<{ tender?: string; amount?: unknown }>)
    : [
        {
          // Documents older than refund_allocations: same derivation the return engine uses.
          tender:
            doc.settlementMode === 'store_credit'
              ? 'store_credit'
              : doc.salePaymentType === 'credit'
                ? 'receivable'
                : doc.refundMethod === 'cash'
                  ? 'cash'
                  : 'card',
          amount: doc.total,
        },
      ];
  const sumOf = (tender: string) =>
    legs.filter((leg) => leg?.tender === tender).reduce((acc, leg) => acc + num(leg.amount), 0);
  const cashAmount = sumOf('cash');
  const creditAmount = sumOf('receivable');
  const tenders = [...new Set(legs.filter((leg) => num(leg?.amount) > 0).map((leg) => String(leg.tender)))];
  const single: Record<string, string> = {
    cash: 'cash',
    receivable: 'credit',
    card: 'electronic',
    store_credit: 'store_credit',
  };
  const refundMethod = tenders.length === 1 ? (single[tenders[0]] ?? 'mixed') : 'mixed';
  return { cashAmount, creditAmount, refundMethod };
}

export async function fetchInvoiceReturns(db: Kysely<Database>, ctx: VanReportContext): Promise<ReturnDocRow[]> {
  const rows = await db
    .selectFrom('return_documents as rd')
    .innerJoin('sales as s', (join) =>
      join.onRef('s.id', '=', 'rd.invoice_id').onRef('s.tenant_id', '=', 'rd.tenant_id'),
    )
    .leftJoin('van_sales_trips as t', (join) =>
      join.onRef('t.id', '=', 's.van_trip_id').onRef('t.tenant_id', '=', 'rd.tenant_id'),
    )
    .leftJoin('stock_locations as vl', (join) =>
      join.onRef('vl.id', '=', 't.van_location_id').onRef('vl.tenant_id', '=', 'rd.tenant_id'),
    )
    .leftJoin('customers as c', (join) =>
      join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 'rd.tenant_id'),
    )
    .leftJoin('delivery_representatives as dr', (join) =>
      join.onRef('dr.id', '=', 's.delivery_rep_id').onRef('dr.tenant_id', '=', 'rd.tenant_id'),
    )
    .select([
      'rd.id',
      'rd.created_at as createdAt',
      'rd.total',
      'rd.refund_method as refundMethod',
      'rd.refund_allocations as refundAllocations',
      'rd.settlement_mode as settlementMode',
      's.payment_type as salePaymentType',
      's.customer_id as customerId',
      's.customer_name as saleCustomerName',
      'c.name as customerName',
      's.delivery_rep_id as repId',
      'dr.name as repName',
      's.van_trip_id as tripId',
      's.branch_id as saleBranchId',
      't.source_warehouse_id as warehouseId',
      't.vehicle_id as vehicleId',
      'vl.branch_id as vanBranchId',
      sql<number>`COALESCE((
        SELECT SUM(ri.allocated_tax) FROM return_items ri
        WHERE ri.tenant_id = rd.tenant_id AND ri.return_document_id = rd.id
      ), 0)`.as('taxShare'),
    ])
    .where('rd.tenant_id', '=', ctx.tenantId)
    .where('rd.return_type', '=', 'sale')
    .where('s.sale_origin', '=', 'van_sale')
    .where('s.status', '=', 'posted')
    .where('rd.created_at', '>=', ctx.range.from)
    .where('rd.created_at', '<=', ctx.range.to)
    .orderBy('rd.created_at', 'desc')
    .limit(5000)
    .execute();
  return rows.map((row) => {
    const total = num(row.total);
    const split = splitReturnRefund({
      total,
      refundAllocations: row.refundAllocations,
      refundMethod: row.refundMethod,
      settlementMode: row.settlementMode,
      salePaymentType: row.salePaymentType,
    });
    return {
      id: Number(row.id),
      createdAt: row.createdAt,
      approvedAt: null,
      customerId: Number(row.customerId || 0),
      customerName: row.customerName || row.saleCustomerName || '',
      repId: num(row.repId),
      repName: row.repName || '',
      status: 'approved',
      refundMethod: split.refundMethod,
      reason: '',
      totalAmount: total,
      taxShare: num(row.taxShare),
      cashAmount: split.cashAmount,
      creditAmount: split.creditAmount,
      source: 'invoice' as const,
      tripId: idOrNull(row.tripId),
      warehouseId: idOrNull(row.warehouseId),
      vehicleId: idOrNull(row.vehicleId),
      branchId: idOrNull(row.vanBranchId ?? row.saleBranchId),
    };
  });
}
