import { strict as assert } from 'node:assert';
import {
  buildSmartReplenishmentPlan,
  type ActiveBranchInput,
  type OperationalLocationInput,
  type SmartReplenishmentProductInput,
} from '../../src/common/utils/smart-replenishment.engine';
import { OWNER_ALERT_PREF_META } from '../../src/core/owner-alerts/engines/owner-alert-prefs.engine';
import { formatSmartStockMessages } from '../../src/core/owner-alerts/engines/owner-alert-stock-formatter.engine';

const LOCATIONS: OperationalLocationInput[] = [
  { id: 1, name: 'صالة المحل', branchId: 1, locationType: 'branch_stock', isActive: true },
  { id: 2, name: 'المخزن الرئيسي', branchId: 1, locationType: 'internal_warehouse', isActive: true },
];

const BRANCHES: ActiveBranchInput[] = [{ id: 1, name: 'الفرع الرئيسي', defaultStockLocationId: 1, isActive: true }];

const FORMAT_CTX = {
  businessName: 'متجر البيع بالسالب',
  currencySymbol: 'ج.م',
  moneyDigits: 2 as const,
  timeZone: 'Africa/Cairo',
  occurredAt: new Date('2026-12-13T08:00:00.000Z'),
};

function run(): void {
  // (أ) Full negative-stock / untracked tenant: 0 positive stock, 0 min_stock_qty, 0 reordering_rules
  {
    const negProducts: SmartReplenishmentProductInput[] = [
      {
        productId: 1,
        productName: 'سكر سائب',
        itemType: 'product',
        globalStockQty: -25,
        minStockQty: 0,
        costPrice: 30,
        locationStocks: [{ locationId: 1, qty: -25, reservedQty: 0 }],
        grossSoldInWindow: 140, // 10/day negative sales!
        hasPriorSupply: false,
      },
      {
        productId: 2,
        productName: 'شاي كشري',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 0,
        costPrice: 40,
        locationStocks: [{ locationId: 1, qty: 0, reservedQty: 0 }],
        grossSoldInWindow: 28, // 2/day negative sales!
        hasPriorSupply: false,
      },
      {
        productId: 3,
        productName: 'صنف كتالوج خامل',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 0,
        costPrice: 15,
        locationStocks: [],
        grossSoldInWindow: 0,
        hasPriorSupply: false,
      },
    ];

    const plan = buildSmartReplenishmentPlan(negProducts, LOCATIONS, BRANCHES, { windowDays: 14 });
    assert.equal(plan.inventoryMode, 'untracked_inventory_mode');
    assert.equal(plan.untrackedInventoryMode, true);
    assert.equal(plan.summary.untrackedInventoryMode, true);
    assert.equal(
      plan.externalPurchases.length,
      0,
      'negative-stock tenant must produce 0 external purchases by default',
    );
    assert.equal(plan.warehouseTrips.length, 0);
    assert.equal(plan.imminentWatch.length, 0);
    assert.equal(plan.summary.needsReorderCount, 0);
    assert.equal(plan.summary.outOfStockCount, 0);
    assert.equal(plan.summary.excludedUntrackedZeroCount, 3);

    // Scheduled Telegram formatter returns [] (zero spam!)
    const scheduledMsgs = formatSmartStockMessages(
      plan,
      FORMAT_CTX,
      'owner',
      { includeReplenish: true, includePurchase: true, includeImminent: true },
      { isInstantQuery: false },
    );
    assert.equal(scheduledMsgs.length, 0, 'scheduled messages must be suppressed in untracked_inventory_mode');

    // Manual Telegram button returns clean explanatory Arabic message
    const manualMsgs = formatSmartStockMessages(
      plan,
      FORMAT_CTX,
      'owner',
      { includeReplenish: true, includePurchase: true, includeImminent: true },
      { isInstantQuery: true },
    );
    assert.equal(manualMsgs.length, 1);
    assert.ok(manualMsgs[0].includes('بدون أرصدة مخزنية مسجلة'), 'manual reply explains untracked mode');
    assert.ok(manualMsgs[0].includes('البيع بالسالب'), 'manual reply mentions negative-stock sales');

    // Opt-in includeUntrackedZeroStock=true allows manual review on /purchases/reorder
    const manualReviewPlan = buildSmartReplenishmentPlan(negProducts, LOCATIONS, BRANCHES, {
      windowDays: 14,
      includeUntrackedZeroStock: true,
    });
    assert.equal(manualReviewPlan.untrackedInventoryMode, true, 'banner mode stays true even when opt-in filter is ON');
    assert.equal(manualReviewPlan.externalPurchases.length, 3, 'opt-in reveals all 3 zero/negative stock items');
    assert.equal(manualReviewPlan.externalPurchases[0].productId, 1, 'fastest seller first even in opt-in review');
  }

  // (ب) Partial inventory tenant: 1 tracked stocked item + tracked depleted items + untracked negative-sale items
  {
    const partialProducts: SmartReplenishmentProductInput[] = [
      {
        productId: 10,
        productName: 'أرز مجرود (متوفر)',
        itemType: 'product',
        globalStockQty: 50,
        minStockQty: 10,
        costPrice: 35,
        locationStocks: [{ locationId: 1, qty: 50, reservedQty: 0 }],
        grossSoldInWindow: 14, // 1/day -> 50 days cover -> healthy
        hasPriorSupply: true,
      },
      {
        productId: 11,
        productName: 'زيت مجرود (نفد بعد توريد)',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 0,
        costPrice: 80,
        locationStocks: [{ locationId: 1, qty: 0, reservedQty: 0 }],
        grossSoldInWindow: 28, // 2/day
        hasPriorSupply: true, // had prior opening/purchase/transfer-in!
      },
      {
        productId: 12,
        productName: 'سمن بحد أدنى صريح',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 8,
        costPrice: 120,
        locationStocks: [{ locationId: 1, qty: 0, reservedQty: 0 }],
        grossSoldInWindow: 0,
        hasPriorSupply: false, // tracked via explicit minStockQty > 0!
      },
      {
        productId: 13,
        productName: 'صنف يُباع بالسالب بلا جرد (سريع)',
        itemType: 'product',
        globalStockQty: -40,
        minStockQty: 0,
        costPrice: 20,
        locationStocks: [{ locationId: 1, qty: -40, reservedQty: 0 }],
        grossSoldInWindow: 280, // 20/day negative sales — MUST NOT pollute externalPurchases!
        hasPriorSupply: false,
      },
      {
        productId: 14,
        productName: 'صنف كتالوج غير مجرود بلا حركة',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 0,
        costPrice: 10,
        locationStocks: [],
        grossSoldInWindow: 0,
        hasPriorSupply: false,
      },
    ];

    const plan = buildSmartReplenishmentPlan(partialProducts, LOCATIONS, BRANCHES, { windowDays: 14 });
    assert.equal(
      plan.inventoryMode,
      'tracked',
      'partial inventory with >=1 positive stock is NOT untracked_inventory_mode',
    );
    assert.equal(plan.untrackedInventoryMode, false);

    const purchaseIds = plan.externalPurchases.map((i) => i.productId);
    assert.deepEqual(
      purchaseIds,
      [11, 12],
      'ONLY tracked depleted/min-stock items (11, 12) appear; negative-sale untracked items (13, 14) must be excluded',
    );
    assert.equal(plan.summary.excludedUntrackedZeroCount, 2);
    assert.equal(plan.allEvaluatedProducts.find((p) => p.productId === 13)?.isUntrackedZeroStock, true);
    assert.equal(plan.allEvaluatedProducts.find((p) => p.productId === 13)?.needsReorder, false);
  }

  // (ج) Commercial priority sorting: dailyVelocity DESC, then deficit ratio vs effective_min_qty DESC
  {
    const sortProducts: SmartReplenishmentProductInput[] = [
      {
        productId: 101,
        productName: 'بطيء نافد (2/يوم)',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 10,
        costPrice: 10,
        locationStocks: [{ locationId: 1, qty: 0, reservedQty: 0 }],
        grossSoldInWindow: 28, // 2/day, out_of_stock
      },
      {
        productId: 102,
        productName: 'سريع جداً تحذيري (20/يوم)',
        itemType: 'product',
        globalStockQty: 65,
        minStockQty: 10,
        costPrice: 10,
        locationStocks: [{ locationId: 1, qty: 65, reservedQty: 0 }],
        grossSoldInWindow: 280, // 20/day -> 3.25d cover (warning: leadTime=3 -> <=10d, rop=60+10=70)
      },
      {
        productId: 103,
        productName: 'متوسط عجز 50% (5/يوم)',
        itemType: 'product',
        globalStockQty: 5,
        minStockQty: 10,
        costPrice: 10,
        locationStocks: [{ locationId: 1, qty: 5, reservedQty: 0 }],
        grossSoldInWindow: 70, // 5/day, deficit ratio = (10-5)/10 = 0.50
      },
      {
        productId: 104,
        productName: 'متوسط عجز 90% (5/يوم)',
        itemType: 'product',
        globalStockQty: 1,
        minStockQty: 10,
        costPrice: 10,
        locationStocks: [{ locationId: 1, qty: 1, reservedQty: 0 }],
        grossSoldInWindow: 70, // 5/day, deficit ratio = (10-1)/10 = 0.90
      },
      {
        productId: 105,
        productName: 'بلا سحب عجز 40%',
        itemType: 'product',
        globalStockQty: 6,
        minStockQty: 10,
        costPrice: 10,
        locationStocks: [{ locationId: 1, qty: 6, reservedQty: 0 }],
        grossSoldInWindow: 0, // 0/day, deficit ratio = 0.40
      },
      {
        productId: 106,
        productName: 'بلا سحب عجز 100%',
        itemType: 'product',
        globalStockQty: 0,
        minStockQty: 10,
        costPrice: 10,
        locationStocks: [{ locationId: 1, qty: 0, reservedQty: 0 }],
        grossSoldInWindow: 0, // 0/day, deficit ratio = 1.00
      },
    ];

    const plan = buildSmartReplenishmentPlan(sortProducts, LOCATIONS, BRANCHES, { windowDays: 14 });
    assert.deepEqual(
      plan.externalPurchases.map((i) => i.productId),
      [102, 104, 103, 101, 106, 105],
      'externalPurchases must be sorted by dailyVelocity DESC, then min-stock deficit ratio DESC',
    );
  }

  // (د) Telegram cosmetic checks: shortened prefs label + Arabic plural footer (`صنفاً آخر`)
  {
    const replenishMeta = OWNER_ALERT_PREF_META.find((m) => m.key === 'stock_replenish');
    assert.ok(replenishMeta, 'stock_replenish meta exists');
    assert.ok(
      replenishMeta.labelAr.length <= 16,
      `labelAr should be concise to avoid clipping, got: ${replenishMeta.labelAr}`,
    );

    const manyTracked: SmartReplenishmentProductInput[] = Array.from({ length: 25 }, (_, i) => ({
      productId: 500 + i,
      productName: `صنف تجريبي ${i + 1}`,
      itemType: 'product',
      globalStockQty: 0,
      minStockQty: 5,
      costPrice: 10,
      locationStocks: [{ locationId: 1, qty: 0, reservedQty: 0 }],
      grossSoldInWindow: 14,
    }));
    const bigPlan = buildSmartReplenishmentPlan(manyTracked, LOCATIONS, BRANCHES, { windowDays: 14 });
    const msgs = formatSmartStockMessages(
      bigPlan,
      FORMAT_CTX,
      'owner',
      { includeReplenish: false, includePurchase: true, includeImminent: false },
      { maxItems: 10 },
    );
    assert.ok(msgs.length >= 1);
    assert.ok(msgs.join('\n').includes('15 صنفاً آخر'), 'footer for 11+ remaining items must use "صنفاً آخر"');
  }

  console.log('smart-replenishment.engine.spec: ALL assertions passed!');
}

run();
