/**
 * INV-VAN-PRESALES-ORDER-SOURCE: the single `order_source` value a
 * rep pre-sales order carries. Create writes it, the list read
 * filters on it, convert and consolidate look it up — all through
 * this one constant, so the literal can never drift again.
 *
 * The drift it pins: create wrote `'pre_sales_rep'` while convert
 * and consolidate demanded `'van_presales'`, a value nothing ever
 * wrote, so every real pre-sales order 404d on conversion and on
 * load-permit generation before its status was ever checked. No
 * migration, no data fix — the stored rows already carry this value.
 */
export const PRE_SALES_ORDER_SOURCE = 'pre_sales_rep' as const;
