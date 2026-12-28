# Van line-discount double count — old invoices impact report (2026-12-28)

## What was wrong

`sale_items.line_total` is already net of the per-line discount (and of
offer / price cuts) in every writer. The van sale writer then allocated
`sales.discount` over those already-net line totals to compute
`allocated_discount` / `net_line_total`. On a van invoice
`sales.discount` is gross-minus-net — line + offer + invoice + system
cash discounts together — so the line discount was subtracted twice
from the stored net lines.

Proven example (Claude review, بند 4): invoice 400 with a 20 line
discount totals **380**, but its stored net lines summed to **360**.

## Fix (prospective only)

- New van invoices allocate only the invoice-level parts
  (`appliedInvoiceDiscount + systemCashDiscountAmount`) —
  `INV-LINE-DISCOUNT-NOT-ALLOCATED-TWICE`.
- Legacy backfill readers (ordinary sale return, legacy reconciliation,
  return relief preview) derive the invoice-level part from stored
  data instead of trusting `sales.discount`:
  `sum(line_total) - (total - delivery_fee - service_charge - tip_amount - (prices_include_tax ? 0 : tax_amount))`
  (`deriveInvoiceLevelDiscount`), so a NULL-net legacy line backfills
  correctly.
- **No stored invoice is rewritten.** Old `net_line_total` /
  `allocated_discount` values stay exactly as posted.

## Impact on old invoices (no data change)

What was always correct, even on affected invoices:

- Header `sales.total`, the journal, customer balance / subledger,
  trip counters and cash custody — none of them read net lines.
- Van field returns: `computeEffectiveSaleLineNetUnit` prorates net
  lines back to the invoice total, so the returnable unit price was
  already right (and is now also net of late discounts).

What reads low on affected old invoices:

- Stored `net_line_total` / `net_unit_price` per line (understated by
  that line's share of the double-counted line/offer discount) and
  `allocated_discount` (overstated by the same share).
- Ordinary `/returns` pricing from stored net lines
  (`buildSaleReturnLine`) under-refunds by the returned share of the
  double count, until the line is legacy-backfilled (NULL only —
  already-stored wrong values are not touched).
- Reports that sum `coalesce(net_line_total, line_total)`
  (dynamic pivot revenue/profit) understate revenue/profit for the
  affected invoices by the double-counted amount.

## Read-only measurement (run per tenant, changes nothing)

```sql
-- Affected invoices and the double-counted amount per invoice.
SELECT s.tenant_id,
       count(*) AS affected_invoices,
       sum(x.double_counted) AS total_double_counted
FROM sales s
JOIN LATERAL (
  SELECT (s.total - coalesce(s.delivery_fee,0) - coalesce(s.service_charge,0)
          - coalesce(s.tip_amount,0))
         - sum(coalesce(si.net_line_total,0) + coalesce(si.allocated_tax,0))
         AS double_counted
  FROM sale_items si
  WHERE si.sale_id = s.id AND si.tenant_id = s.tenant_id
    AND si.net_line_total IS NOT NULL
) x ON x.double_counted > 0.005
WHERE s.van_trip_id IS NOT NULL AND s.status = 'posted'
GROUP BY s.tenant_id;
```

Decision recorded: measure with the query above if a tenant asks;
correcting stored net lines would rewrite posted history and is not
done. New invoices are correct from this fix forward.
