import { strict as assert } from 'node:assert';
import {
  applyPackagingRounding,
  buildSmartReplenishmentPlan,
  classifyOperationalLocations,
  computeVelocityMetrics,
  type ActiveBranchInput,
  type OperationalLocationInput,
  type SmartReplenishmentProductInput,
} from '../../src/common/utils/smart-replenishment.engine';
import {
  applyPrefToggle,
  canReceiveSecurityTamper,
  filterOwnerRecipients,
  isPrefAllowedForRole,
  isQueryAllowedForRole,
  selectRecipientsForAlert,
} from '../../src/core/owner-alerts/engines/owner-alert-prefs.engine';
import { DEFAULT_OWNER_ALERT_SETTINGS } from '../../src/core/owner-alerts/engines/owner-alert-rules.engine';
import {
  formatSmartStockMessages,
  splitBlocksToTelegramMessages,
} from '../../src/core/owner-alerts/engines/owner-alert-stock-formatter.engine';
import {
  buildMainReplyKeyboard,
  buildPrefsInlineMarkup,
  TG_BTN_PURCHASE_STOCK,
  TG_BTN_SALES_TODAY,
  TG_BTN_WAREHOUSE_LOAD,
} from '../../src/core/owner-alerts/engines/owner-alert-telegram-ui.engine';

const FORMAT_CTX = {
  businessName: 'شركة النور للتجارة',
  currencySymbol: 'ج.م',
  moneyDigits: 2 as const,
  timeZone: 'Africa/Cairo',
  occurredAt: new Date('2026-12-13T08:00:00.000Z'),
};

function run(): void {
  // 1. Classify 1 shop + 6 reserve warehouses + 4 excluded non-operational locations
  const locations: OperationalLocationInput[] = [
    { id: 1, name: 'صالة المحل', branchId: 1, locationType: 'branch_stock', isActive: true },
    { id: 11, name: 'المخزن الرئيسي 1', branchId: 1, locationType: 'internal_warehouse', isActive: true },
    { id: 12, name: 'مخزن العبور 2', branchId: 1, locationType: 'internal_warehouse', isActive: true },
    { id: 13, name: 'مخزن أكتوبر 3', branchId: 1, locationType: 'external_warehouse', isActive: true },
    { id: 14, name: 'مخزن شبرا 4', branchId: 1, locationType: 'internal_warehouse', isActive: true },
    { id: 15, name: 'مخزن المعادي 5', branchId: 1, locationType: 'external_warehouse', isActive: true },
    { id: 16, name: 'مخزن التجمع 6', branchId: 1, locationType: 'internal_warehouse', isActive: true },
    { id: 91, name: 'مخزن التوالف', branchId: 1, locationType: 'damaged', isActive: true },
    { id: 92, name: 'بضاعة بالطريق', branchId: 1, locationType: 'in_transit', isActive: true },
    { id: 93, name: 'حجر فحص الجودة', branchId: 1, locationType: 'quarantine', isActive: true },
    { id: 94, name: 'عهدة سيارة توزيع', branchId: 1, locationType: 'van_stock', isActive: true },
  ];
  const branches: ActiveBranchInput[] = [{ id: 1, name: 'الفرع الرئيسي', defaultStockLocationId: 1, isActive: true }];

  const classified = classifyOperationalLocations(locations, branches);
  assert.equal(classified.shopLocations.length, 1);
  assert.equal(classified.reserveWarehouses.length, 6);
  assert.ok(!classified.operationalLocationIds.has(91), 'damaged excluded');
  assert.ok(!classified.operationalLocationIds.has(92), 'in_transit excluded');
  assert.ok(!classified.operationalLocationIds.has(93), 'quarantine excluded');
  assert.ok(!classified.operationalLocationIds.has(94), 'van_stock excluded');

  // 2. Velocity with returns subtracted + zero-velocity returns null (NEVER 365)
  const velWithReturns = computeVelocityMetrics(10, 84, 14, 14); // net 70 / 14 = 5/day -> 2 days
  assert.equal(velWithReturns.netSold, 70);
  assert.equal(velWithReturns.dailyVelocity, 5);
  assert.equal(velWithReturns.daysOfCover, 2);
  assert.equal(velWithReturns.hoursOfCover, 48);

  const zeroVel = computeVelocityMetrics(12, 0, 0, 14);
  assert.equal(zeroVel.daysOfCover, null, 'zero velocity must be null (UI shows —, never 365)');
  assert.equal(zeroVel.hoursOfCover, null);

  // 3. Carton rounding capped strictly within source availability
  const roundFits = applyPackagingRounding(15, 48, { name: 'كرتونة', multiplier: 12 });
  assert.equal(roundFits.qty, 24);
  assert.equal(roundFits.cartonsCount, 2);
  const roundCapped = applyPackagingRounding(15, 18, { name: 'كرتونة', multiplier: 12 });
  assert.equal(roundCapped.qty, 15, 'never exceeds source availability');
  const roundMax = applyPackagingRounding(30, 18, { name: 'كرتونة', multiplier: 12 });
  assert.equal(roundMax.qty, 18, 'never exceeds physical warehouse stock');

  // 4. Full 6-warehouse scenario:
  //    - P1: urgent (shop=2, vel=10/day -> 0.2d), WH 11 has 200 -> opens WH 11, rounds to carton of 12 (need 38 -> 48 = 4 cartons)
  //    - P2: Co-Load candidate (shop=25, vel=10/day -> 2.5d), in WH 11 (opened!) -> attached as Co-Load to WH 11!
  //    - P3: Co-Load candidate (shop=25, vel=10/day -> 2.5d), ONLY in WH 14 (NOT opened by any urgent item!) -> MUST NOT open WH 14!
  //    - P4: urgent split across 2 warehouses (shop=0, vel=10/day -> need 40; WH 12 has 25, WH 13 has 20) -> split 25 + 15!
  //    - P5: stock ONLY in damaged(91)=500 and in_transit(92)=300, shop=0 -> treated as 0 operational stock -> goes to External Purchase!
  //    - P6: service item (item_type='service', stock=0) -> completely ignored!
  //    - P7: zero sales velocity, operational stock=5 > min=2 -> healthy, daysRemaining === null!
  const products: SmartReplenishmentProductInput[] = [
    {
      productId: 101,
      productName: 'شاي العروسة',
      barcode: 'TEA-1',
      itemType: 'product',
      globalStockQty: 202,
      minStockQty: 10,
      costPrice: 50,
      supplierId: 1,
      supplierName: 'مورد الشاي',
      locationStocks: [
        { locationId: 1, qty: 2, reservedQty: 0 },
        { locationId: 11, qty: 200, reservedQty: 0 },
      ],
      grossSoldInWindow: 150,
      returnedInWindow: 10, // net 140 / 14 = 10/day
      packUnit: { name: 'كرتونة', multiplier: 12 },
    },
    {
      productId: 102,
      productName: 'سكر الأسرة',
      barcode: 'SUG-2',
      itemType: 'product',
      globalStockQty: 125,
      minStockQty: 5,
      costPrice: 30,
      locationStocks: [
        { locationId: 1, qty: 25, reservedQty: 0 },
        { locationId: 11, qty: 100, reservedQty: 0 },
      ],
      grossSoldInWindow: 140, // 10/day -> shop has 2.5d cover (Co-Load!)
    },
    {
      productId: 103,
      productName: 'مكرونة الملكة',
      barcode: 'PAS-3',
      itemType: 'product',
      globalStockQty: 125,
      minStockQty: 5,
      costPrice: 20,
      locationStocks: [
        { locationId: 1, qty: 25, reservedQty: 0 },
        { locationId: 14, qty: 100, reservedQty: 0 }, // WH 14 has NO urgent items
      ],
      grossSoldInWindow: 140, // 10/day -> 2.5d cover, should NOT open WH 14
    },
    {
      productId: 104,
      productName: 'زيت عافية',
      barcode: 'OIL-4',
      itemType: 'product',
      globalStockQty: 45,
      minStockQty: 10,
      costPrice: 80,
      supplierId: 2,
      supplierName: 'شركة الزيوت',
      locationStocks: [
        { locationId: 1, qty: 0, reservedQty: 0 },
        { locationId: 12, qty: 25, reservedQty: 0 },
        { locationId: 13, qty: 20, reservedQty: 0 },
      ],
      grossSoldInWindow: 140, // 10/day -> need 40 for 4 days -> splits 25 from WH12 + 15 from WH13
    },
    {
      productId: 105,
      productName: 'أرز الضحى',
      barcode: 'RIC-5',
      itemType: 'product',
      globalStockQty: 800,
      minStockQty: 15,
      costPrice: 35,
      supplierId: 3,
      supplierName: 'مورد الحبوب',
      locationStocks: [
        { locationId: 1, qty: 0, reservedQty: 0 },
        { locationId: 91, qty: 500, reservedQty: 0 }, // damaged -> excluded!
        { locationId: 92, qty: 300, reservedQty: 0 }, // in_transit -> excluded!
      ],
      grossSoldInWindow: 70, // 5/day
    },
    {
      productId: 106,
      productName: 'خدمة توصيل',
      itemType: 'service',
      globalStockQty: 0,
      minStockQty: 0,
      costPrice: 0,
      locationStocks: [],
      grossSoldInWindow: 100,
    },
    {
      productId: 107,
      productName: 'منتج بطيء الحركة',
      itemType: 'product',
      globalStockQty: 5,
      minStockQty: 2,
      costPrice: 10,
      locationStocks: [{ locationId: 1, qty: 5, reservedQty: 0 }],
      grossSoldInWindow: 0,
    },
  ];

  const plan = buildSmartReplenishmentPlan(products, locations, branches, {
    windowDays: 14,
    urgentDaysThreshold: 1.5,
    coLoadDaysThreshold: 3,
    targetCoverDays: 4,
    imminentDaysThreshold: 5,
  });

  // Service P6 excluded
  assert.ok(!plan.allEvaluatedProducts.some((p) => p.productId === 106), 'service items must be ignored');

  // WH 11 opened with P1 (urgent, 48 units = 4 cartons) AND P2 (co_load)
  const tripWh11 = plan.warehouseTrips.find((t) => t.sourceWarehouseId === 11);
  assert.ok(tripWh11, 'WH 11 must have a trip');
  assert.equal(tripWh11.urgentItems.length, 1);
  assert.equal(tripWh11.urgentItems[0].productId, 101);
  assert.equal(tripWh11.urgentItems[0].suggestedQty, 48);
  assert.equal(tripWh11.urgentItems[0].cartonsCount, 4);
  assert.equal(tripWh11.coLoadItems.length, 1, 'P2 must be injected as Smart Co-Load into already-opened WH 11');
  assert.equal(tripWh11.coLoadItems[0].productId, 102);

  // WH 14 MUST NOT be opened solely for Co-Load item P3
  assert.equal(
    plan.warehouseTrips.find((t) => t.sourceWarehouseId === 14),
    undefined,
    'WH 14 must NOT open a trip for a Co-Load-only item',
  );

  // P4 split across WH 12 (25) and WH 13 (15)
  const tripWh12 = plan.warehouseTrips.find((t) => t.sourceWarehouseId === 12);
  const tripWh13 = plan.warehouseTrips.find((t) => t.sourceWarehouseId === 13);
  assert.ok(tripWh12 && tripWh13, 'P4 must split across WH 12 and WH 13');
  assert.equal(tripWh12.urgentItems[0].suggestedQty, 25);
  assert.equal(tripWh12.urgentItems[0].isSplitAcrossWarehouses, true);
  assert.equal(tripWh13.urgentItems[0].suggestedQty, 15);
  assert.equal(tripWh13.urgentItems[0].isSplitAcrossWarehouses, true);

  // P5 (stock only in damaged/in_transit) has 0 operational stock -> external purchase, NOT internal transfer
  const p5Purchase = plan.externalPurchases.find((p) => p.productId === 105);
  assert.ok(p5Purchase, 'P5 with only damaged/in_transit stock must require external purchase');
  assert.equal(p5Purchase.currentOperationalStock, 0);
  assert.equal(p5Purchase.urgency, 'out_of_stock');

  // P7 zero velocity -> daysRemaining === null
  const p7 = plan.allEvaluatedProducts.find((p) => p.productId === 107);
  assert.ok(p7);
  assert.equal(p7.daysRemaining, null);

  // 5. Single-location tenant (0 reserve warehouses) -> 0 internal trips, external purchase still works
  const singleLocPlan = buildSmartReplenishmentPlan(
    [
      {
        productId: 201,
        productName: 'بن مطحون',
        itemType: 'product',
        globalStockQty: 2,
        minStockQty: 10,
        costPrice: 60,
        supplierId: 9,
        supplierName: 'مورد البن',
        locationStocks: [{ locationId: 1, qty: 2, reservedQty: 0 }],
        grossSoldInWindow: 28,
      },
    ],
    [{ id: 1, name: 'المحل الوحيد', branchId: 1, locationType: 'branch_stock', isActive: true }],
    [{ id: 1, name: 'الفرع', defaultStockLocationId: 1, isActive: true }],
  );
  assert.equal(singleLocPlan.warehouseTrips.length, 0);
  assert.equal(singleLocPlan.externalPurchases.length, 1);

  // 6. Strict RBAC role isolation for Telegram bot
  assert.equal(isQueryAllowedForRole('warehouse_keeper', 'sales_today'), false);
  assert.equal(isQueryAllowedForRole('warehouse_keeper', 'cash_shift'), false);
  assert.equal(isQueryAllowedForRole('warehouse_keeper', 'radar_today'), false);
  assert.equal(isQueryAllowedForRole('warehouse_keeper', 'credit_suppliers'), false);
  assert.equal(isQueryAllowedForRole('warehouse_keeper', 'stock_low'), true);

  assert.equal(isQueryAllowedForRole('purchasing_officer', 'sales_today'), false);
  assert.equal(isQueryAllowedForRole('purchasing_officer', 'cash_shift'), false);
  assert.equal(isQueryAllowedForRole('purchasing_officer', 'stock_low'), true);

  assert.equal(isPrefAllowedForRole('warehouse_keeper', 'daily_digest'), false);
  assert.equal(isPrefAllowedForRole('warehouse_keeper', 'stock_purchase_needed'), false);
  assert.equal(isPrefAllowedForRole('warehouse_keeper', 'stock_replenish'), true);
  assert.equal(isPrefAllowedForRole('purchasing_officer', 'stock_purchase_needed'), true);
  assert.equal(isPrefAllowedForRole('purchasing_officer', 'stock_replenish'), false);
  assert.equal(canReceiveSecurityTamper('owner'), true);
  assert.equal(canReceiveSecurityTamper('warehouse_keeper'), false);
  assert.equal(canReceiveSecurityTamper('purchasing_officer'), false);

  const toggleForbidden = applyPrefToggle(DEFAULT_OWNER_ALERT_SETTINGS, null, 'daily_digest', true, 'warehouse_keeper');
  assert.deepEqual(toggleForbidden, { ok: false, reason: 'role_forbidden' });

  const recipients = [
    { id: 1, role: 'owner' as const, prefs: { daily_digest: true, stock_replenish: true } },
    { id: 2, role: 'warehouse_keeper' as const, prefs: { daily_digest: true, stock_replenish: true } },
    { id: 3, role: 'purchasing_officer' as const, prefs: { stock_purchase_needed: true, daily_digest: true } },
  ];
  assert.deepEqual(
    selectRecipientsForAlert(DEFAULT_OWNER_ALERT_SETTINGS, recipients, ['daily_digest']).map((r) => r.id),
    [1],
    'only owner receives daily_digest even if prefs JSONB had stray keys',
  );
  assert.deepEqual(
    filterOwnerRecipients(recipients).map((r) => r.id),
    [1],
  );

  // Keyboards & prefs inline markup respect roles
  const whKb = buildMainReplyKeyboard(false, 'warehouse_keeper') as { keyboard: Array<Array<{ text: string }>> };
  const whTexts = whKb.keyboard.flat().map((b) => b.text);
  assert.deepEqual(whTexts, [TG_BTN_WAREHOUSE_LOAD]);
  assert.ok(!whTexts.includes(TG_BTN_SALES_TODAY));

  const poKb = buildMainReplyKeyboard(false, 'purchasing_officer') as { keyboard: Array<Array<{ text: string }>> };
  const poTexts = poKb.keyboard.flat().map((b) => b.text);
  assert.ok(poTexts.includes(TG_BTN_PURCHASE_STOCK));
  assert.ok(!poTexts.includes(TG_BTN_SALES_TODAY));

  const whPrefsMarkup = buildPrefsInlineMarkup(2, DEFAULT_OWNER_ALERT_SETTINGS, null, 'warehouse_keeper');
  const whCallbacks = whPrefsMarkup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.ok(!whCallbacks.includes('p:locked'), 'warehouse_keeper does not see security_tamper row');
  assert.ok(!whCallbacks.some((c) => c.includes('daily_digest')));

  // Warehouse keeper message strictly redacts all supplier names & costs!
  const whMsgs = formatSmartStockMessages(plan, FORMAT_CTX, 'warehouse_keeper', {
    includeReplenish: true,
    includePurchase: true,
    includeImminent: true,
  });
  assert.ok(whMsgs.length >= 1);
  const combinedWh = whMsgs.join('\n');
  assert.ok(combinedWh.includes('شاي العروسة'));
  assert.ok(combinedWh.includes('سكر الأسرة'), 'Co-Load item included');
  assert.ok(!combinedWh.includes('مورد الحبوب'), 'supplier name MUST be redacted for warehouse_keeper');
  assert.ok(!combinedWh.includes('ج.م'), 'currency/prices MUST be redacted for warehouse_keeper');

  // 7. 4096-char Telegram chunking splits cleanly at block boundaries
  const bigBlocks = Array.from(
    { length: 12 },
    (_, idx) => `<b>مخزن ${idx + 1}</b>\n${'صنف تجريبي 1234567890\n'.repeat(20)}`,
  );
  const chunks = splitBlocksToTelegramMessages('<b>العنوان</b>', bigBlocks, 1200);
  assert.ok(chunks.length >= 3, 'large payload must split into multiple messages');
  for (const ch of chunks) {
    assert.ok(ch.length <= 1200, `chunk exceeded max limit: ${ch.length}`);
  }

  console.log('smart-replenishment-unified.spec: ALL assertions passed!');
}

run();
