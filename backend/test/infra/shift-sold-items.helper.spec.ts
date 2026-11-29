import assert from 'node:assert/strict';
import { buildShiftSoldItemsPayload } from '../../src/modules/cash-drawer/helpers/shift-sold-items.helper';
import {
  ALL_SOLD_PRODUCTS_MAX_LIMIT,
  DEFAULT_TOP_PRODUCTS_LIMIT,
  buildTopProducts,
  resolveSummaryProductsLimit,
} from '../../src/modules/reports/helpers/reports-summary.helper';

function runTests() {
  // 1. Overnight restaurant shift sold items sorted descending with exact totals & KWD precision
  const overnightShift = {
    id: 42,
    doc_no: 'SHF-261129-0001',
    status: 'closed',
    created_at: new Date('2026-11-29T12:00:00.000Z'),
    closed_at: new Date('2026-11-30T01:30:00.000Z'),
    opened_by_name: 'أحمد الكاشير',
    closed_by_name: 'مدير المطعم',
    branch_name: 'فرع المعادي',
    location_name: 'المطبخ الرئيسي',
  };

  const payload = buildShiftSoldItemsPayload({
    shift: overnightShift,
    rawItems: [
      { product_name: 'بيبسي كانز', qty: 20, revenue: 300, orders_count: 15 },
      { product_name: 'شاورما فراخ سوري', qty: 18, revenue: 1440, orders_count: 12 },
      { product_name: 'فتة شاورما لحمة', qty: 10, revenue: 1440, orders_count: 8 },
      { product_name: 'صنف ملغي صفري', qty: 0, revenue: 0, orders_count: 0 },
    ],
    invoiceCount: 25,
    salesTotal: 3180,
    discountsTotal: 80,
    returnsTotal: 100,
    digits: 2,
  });

  assert.equal(payload.shift.id, '42');
  assert.equal(payload.shift.docNo, 'SHF-261129-0001');
  assert.equal(payload.shift.openedAt, '2026-11-29T12:00:00.000Z');
  assert.equal(payload.shift.closedAt, '2026-11-30T01:30:00.000Z');
  assert.equal(payload.items.length, 3, 'Zero-quantity/zero-revenue rows must be excluded');
  // Tie-break on equal revenue (1440) sorts by higher quantity first (18 > 10)
  assert.equal(payload.items[0].name, 'شاورما فراخ سوري');
  assert.equal(payload.items[1].name, 'فتة شاورما لحمة');
  assert.equal(payload.items[2].name, 'بيبسي كانز');
  assert.equal(payload.summary.itemsCount, 3);
  assert.equal(payload.summary.totalQty, 48);
  assert.equal(payload.summary.itemsRevenueTotal, 3180);
  assert.equal(payload.summary.salesTotal, 3180);
  assert.equal(payload.summary.discountsTotal, 80);
  assert.equal(payload.summary.returnsTotal, 100);
  assert.equal(payload.summary.netSales, 3080);

  // 2. 3-decimal currency (KWD) survives without cent truncation
  const kwdPayload = buildShiftSoldItemsPayload({
    shift: { id: 7, status: 'open', created_at: '2026-11-29T10:00:00.000Z' },
    rawItems: [{ product_name: 'مجبوس دجاج', qty: 1.5, revenue: 3.375, orders_count: 1 }],
    invoiceCount: 1,
    salesTotal: 3.375,
    discountsTotal: 0,
    returnsTotal: 0.125,
    digits: 3,
  });
  assert.equal(kwdPayload.items[0].revenue, 3.375);
  assert.equal(kwdPayload.summary.netSales, 3.25);

  // 3. Reports summary limit resolver & full-items mode (> 10 products)
  assert.equal(resolveSummaryProductsLimit({}), DEFAULT_TOP_PRODUCTS_LIMIT);
  assert.equal(resolveSummaryProductsLimit({ limit: 25 }), 25);
  assert.equal(resolveSummaryProductsLimit({ includeAllProducts: true }), ALL_SOLD_PRODUCTS_MAX_LIMIT);

  const manyRows = Array.from({ length: 18 }, (_, i) => ({
    product_id: i + 1,
    product_name: `صنف مطعم ${i + 1}`,
    qty: i + 1,
    unit_multiplier: 1,
    line_total: (i + 1) * 50,
  }));

  const defaultTop = buildTopProducts(manyRows, resolveSummaryProductsLimit({}));
  assert.equal(defaultTop.length, 10);
  assert.equal(defaultTop[0].name, 'صنف مطعم 18');

  const allItems = buildTopProducts(manyRows, resolveSummaryProductsLimit({ includeAllProducts: true }));
  assert.equal(allItems.length, 18, 'includeAllProducts must return all sold items without truncating at 10');
  assert.equal(allItems[0].name, 'صنف مطعم 18');
  assert.equal(allItems[17].name, 'صنف مطعم 1');

  console.log('PASS: shift-sold-items.helper.spec.ts (all assertions passed)');
}

runTests();
