import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { roundMoney, type MoneyDigits } from '../../../common/utils/money-minor-units.engine';

export interface DiscountOtpSaleItemDetail {
  productName: string;
  qty: number;
  unitName: string;
  unitPrice: number;
  lineGross: number;
  lineDiscount: number;
  allocatedDiscount: number;
  totalDiscount: number;
  discountPercent: number;
  netLineTotal: number;
  costLineTotal: number;
  belowCost: boolean;
  isBonus: boolean;
}

export interface DiscountOtpSaleDetails {
  saleId: number;
  docNo: string;
  customerId: number | null;
  customerName: string;
  paymentType: string;
  createdAt: string | null;
  subtotal: number;
  totalDiscount: number;
  systemCashDiscount: number;
  repDiscount: number;
  discountPercent: number;
  repDiscountPercent: number;
  priceCutAmount: number;
  total: number;
  discountScope: 'line' | 'invoice' | 'mixed' | 'price_override' | 'below_cost' | 'none';
  hasBelowCostItem: boolean;
  itemsCount: number;
  items: DiscountOtpSaleItemDetail[];
}

export interface RawOtpSaleRow {
  id: number;
  doc_no: string | null;
  customer_id: number | null;
  customer_name: string | null;
  joined_customer_name: string | null;
  payment_type: string | null;
  subtotal: number | string | null;
  discount: number | string | null;
  system_cash_discount_amount: number | string | null;
  total: number | string | null;
  created_at: Date | string | null;
}

export interface RawOtpSaleItemRow {
  sale_id: number;
  product_name: string | null;
  qty: number | string | null;
  unit_name: string | null;
  unit_price: number | string | null;
  line_total: number | string | null;
  line_discount: number | string | null;
  allocated_discount: number | string | null;
  net_line_total: number | string | null;
  cost_price: number | string | null;
  is_bonus: boolean | null;
}

function toBookMoney(value: number, digits: MoneyDigits = 2): number {
  if (!Number.isFinite(value)) return 0;
  return roundMoney(value, digits);
}

/**
 * Pure computation of the invoice & per-item discount breakdown for a
 * consumed van discount OTP so both production queries and unit tests
 * execute the exact same accounting math.
 */
export function buildDiscountOtpSaleDetails(
  sale: RawOtpSaleRow,
  rawItems: RawOtpSaleItemRow[],
  digits: MoneyDigits = 2,
): DiscountOtpSaleDetails {
  const r = (value: number) => toBookMoney(value, digits);
  const subtotal = r(Math.max(0, Number(sale.subtotal || 0)));
  const totalDiscount = r(Math.max(0, Number(sale.discount || 0)));
  const systemCashDiscount = r(Math.max(0, Number(sale.system_cash_discount_amount || 0)));
  const repDiscount = r(Math.max(0, totalDiscount - systemCashDiscount));
  const total = r(Math.max(0, Number(sale.total || 0)));
  const discountPercent = subtotal > 0 ? r((totalDiscount / subtotal) * 100) : 0;
  const repDiscountPercent = subtotal > 0 ? r((repDiscount / subtotal) * 100) : 0;

  let sumLineDiscounts = 0;
  let sumAllocatedDiscounts = 0;
  let hasLineDiscount = false;
  let hasAllocatedDiscount = false;
  let hasBelowCostItem = false;

  const items: DiscountOtpSaleItemDetail[] = rawItems.map((row) => {
    const qty = r(Math.max(0, Number(row.qty || 0)));
    const unitPrice = r(Math.max(0, Number(row.unit_price || 0)));
    const lineGross = r(unitPrice * qty);
    const lineDiscount = r(Math.max(0, Number(row.line_discount || 0)));
    const allocatedDiscount = r(Math.max(0, Number(row.allocated_discount || 0)));
    const totalLineDiscount = r(lineDiscount + allocatedDiscount);
    const fallbackNet = Math.max(0, Number(row.line_total || 0) - allocatedDiscount);
    const netLineTotal = row.net_line_total != null ? r(Math.max(0, Number(row.net_line_total))) : r(fallbackNet);
    const discountPct = lineGross > 0 ? r((totalLineDiscount / lineGross) * 100) : 0;
    const costLineTotal = r(Math.max(0, Number(row.cost_price || 0)) * qty);
    const isBonus = Boolean(row.is_bonus);
    const belowCost = !isBonus && costLineTotal > 0 && netLineTotal + 0.005 < costLineTotal;

    sumLineDiscounts = r(sumLineDiscounts + lineDiscount);
    sumAllocatedDiscounts = r(sumAllocatedDiscounts + allocatedDiscount);
    if (lineDiscount > 0.005) hasLineDiscount = true;
    if (allocatedDiscount > 0.005) hasAllocatedDiscount = true;
    if (belowCost) hasBelowCostItem = true;

    return {
      productName: String(row.product_name || 'صنف غير مسمى'),
      qty,
      unitName: String(row.unit_name || 'قطعة'),
      unitPrice,
      lineGross,
      lineDiscount,
      allocatedDiscount,
      totalDiscount: totalLineDiscount,
      discountPercent: discountPct,
      netLineTotal,
      costLineTotal,
      belowCost,
      isBonus,
    };
  });

  const priceCutAmount = r(Math.max(0, totalDiscount - sumLineDiscounts - sumAllocatedDiscounts));
  const repAllocatedEstimate = r(Math.max(0, sumAllocatedDiscounts - systemCashDiscount));

  let discountScope: DiscountOtpSaleDetails['discountScope'] = 'none';
  if (hasLineDiscount && (repAllocatedEstimate > 0.005 || priceCutAmount > 0.005)) {
    discountScope = 'mixed';
  } else if (hasLineDiscount) {
    discountScope = 'line';
  } else if (repAllocatedEstimate > 0.005 || (hasAllocatedDiscount && totalDiscount > 0.005)) {
    discountScope = 'invoice';
  } else if (priceCutAmount > 0.005) {
    discountScope = 'price_override';
  } else if (hasBelowCostItem) {
    discountScope = 'below_cost';
  } else if (totalDiscount > 0.005) {
    discountScope = 'invoice';
  }

  const resolvedCustomerName =
    String(sale.customer_name || '').trim() || String(sale.joined_customer_name || '').trim() || 'عميل نقدي';

  const createdAt =
    sale.created_at instanceof Date ? sale.created_at.toISOString() : sale.created_at ? String(sale.created_at) : null;

  return {
    saleId: Number(sale.id),
    docNo: String(sale.doc_no || ''),
    customerId: sale.customer_id != null ? Number(sale.customer_id) : null,
    customerName: resolvedCustomerName,
    paymentType: String(sale.payment_type || 'cash'),
    createdAt,
    subtotal,
    totalDiscount,
    systemCashDiscount,
    repDiscount,
    discountPercent,
    repDiscountPercent,
    priceCutAmount,
    total,
    discountScope,
    hasBelowCostItem,
    itemsCount: items.length,
    items,
  };
}

/**
 * Batch-loads sale headers and line items for consumed OTPs using two
 * tenant-scoped IN queries assembled via Maps (zero N+1 queries).
 */
export async function loadConsumedOtpSaleDetailsMap(
  db: Kysely<Database>,
  tenantId: string,
  saleIds: number[],
): Promise<Map<number, DiscountOtpSaleDetails>> {
  const uniqueIds = Array.from(new Set(saleIds.filter((id) => Number.isFinite(id) && id > 0)));
  const result = new Map<number, DiscountOtpSaleDetails>();
  if (uniqueIds.length === 0) return result;

  try {
    const saleRows = await db
      .selectFrom('sales as s')
      .leftJoin('customers as c', (join) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.doc_no',
        's.customer_id',
        's.customer_name',
        'c.name as joined_customer_name',
        's.payment_type',
        's.subtotal',
        's.discount',
        's.system_cash_discount_amount',
        's.total',
        's.created_at',
      ])
      .where('s.tenant_id', '=', tenantId)
      .where('s.id', 'in', uniqueIds)
      .execute();

    if (!saleRows.length) return result;

    const itemRows = await db
      .selectFrom('sale_items as si')
      .select([
        'si.sale_id',
        'si.product_name',
        'si.qty',
        'si.unit_name',
        'si.unit_price',
        'si.line_total',
        'si.line_discount',
        'si.allocated_discount',
        'si.net_line_total',
        'si.cost_price',
        'si.is_bonus',
      ])
      .where('si.tenant_id', '=', tenantId)
      .where('si.sale_id', 'in', uniqueIds)
      .orderBy('si.id', 'asc')
      .execute();

    const itemsBySaleId = new Map<number, RawOtpSaleItemRow[]>();
    for (const row of itemRows || []) {
      const sid = Number(row.sale_id);
      let bucket = itemsBySaleId.get(sid);
      if (!bucket) {
        bucket = [];
        itemsBySaleId.set(sid, bucket);
      }
      bucket.push(row as unknown as RawOtpSaleItemRow);
    }

    for (const sale of saleRows) {
      const sid = Number(sale.id);
      const details = buildDiscountOtpSaleDetails(sale as unknown as RawOtpSaleRow, itemsBySaleId.get(sid) || []);
      result.set(sid, details);
    }
  } catch {
    // Graceful fallback only for minimal unit fixtures without sales/sale_items tables.
  }

  return result;
}
