import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { isCloudSaasOwnerAlertsRuntime } from '../../src/common/utils/owner-alert.port';
import {
  buildOutboxDedupeKey,
  computeNextRetryDelayMs,
  DEFAULT_OWNER_ALERT_SETTINGS,
  detectTamperChanges,
  evaluateManualDiscountAndPriceEdit,
  evaluateStrictBelowCostLines,
} from '../../src/core/owner-alerts/engines/owner-alert-rules.engine';
import {
  formatCameraTimestamp,
  formatManualDiscountAlert,
  formatSaleCancelledAlert,
  formatShiftCloseDigestAlert,
} from '../../src/core/owner-alerts/engines/owner-alert-formatter.engine';
import { OwnerAlertVelocityService } from '../../src/core/owner-alerts/services/owner-alert-velocity.service';
import { verifyTelegramWebhookSecret } from '../../src/core/owner-alerts/services/owner-alert-webhook.service';
import { hashOwnerLinkToken } from '../../src/core/owner-alerts/services/owner-alert-management.service';
import {
  CloudSaasOnlyGuard,
  OwnerAlertsAdminOnlyGuard,
} from '../../src/core/owner-alerts/guards/cloud-saas-only.guard';
import {
  SILENT_PRESET_FORBIDDEN_PERMS,
  SILENT_PRESET_SAFE_CASHIER_PERMS,
} from '../../src/core/owner-alerts/services/owner-alert-preset.service';

function makeExecCtx(role?: string): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ authContext: role ? { role } : undefined }),
    }),
  } as unknown as ExecutionContext;
}

function testDefaultsAndSafePresetAllowlist(): void {
  assert.equal(DEFAULT_OWNER_ALERT_SETTINGS.manualDiscountAlertPct, 10, 'Default manualDiscountAlertPct must be 10%');
  assert.equal(DEFAULT_OWNER_ALERT_SETTINGS.returnAlertThreshold, 200, 'Default returnAlertThreshold must be 200');
  assert.equal(DEFAULT_OWNER_ALERT_SETTINGS.enabled, false, 'Owner alerts must default to disabled until linked');

  for (const perm of SILENT_PRESET_SAFE_CASHIER_PERMS) {
    assert.ok(
      !SILENT_PRESET_FORBIDDEN_PERMS.has(perm),
      `Safe preset perm ${perm} must never overlap forbidden admin/accounting/invoice-edit perms`,
    );
  }
  assert.ok(SILENT_PRESET_FORBIDDEN_PERMS.has('canEditInvoices'));
  assert.ok(SILENT_PRESET_FORBIDDEN_PERMS.has('canDelete'));
  assert.ok(SILENT_PRESET_FORBIDDEN_PERMS.has('accounting'));
  assert.ok(SILENT_PRESET_FORBIDDEN_PERMS.has('canViewProfit'));
}

function testManualDiscountAndPriceEditRules(): void {
  // 1) Below 10% threshold -> not triggered
  const small = evaluateManualDiscountAndPriceEdit(
    {
      grossDiscountBase: 1000,
      manualHeaderDiscount: 80,
      lineDiscountTotal: 0,
      maxSingleLineDiscountPct: 8,
      manualPriceReductions: [],
    },
    10,
  );
  assert.equal(small.triggered, false);
  assert.equal(small.invoiceReductionPct, 8);

  // 2) Exact 10% threshold -> triggered
  const exact = evaluateManualDiscountAndPriceEdit(
    {
      grossDiscountBase: 1000,
      manualHeaderDiscount: 100,
      lineDiscountTotal: 0,
      maxSingleLineDiscountPct: 10,
      manualPriceReductions: [],
    },
    10,
  );
  assert.equal(exact.triggered, true);
  assert.equal(exact.effectivePct, 10);

  // 3) High single-line discount hidden in large invoice -> triggered via maxSingleLineReductionPct
  const hiddenLine = evaluateManualDiscountAndPriceEdit(
    {
      grossDiscountBase: 10000,
      manualHeaderDiscount: 0,
      lineDiscountTotal: 250,
      maxSingleLineDiscountPct: 25,
      manualPriceReductions: [],
    },
    10,
  );
  assert.equal(hiddenLine.triggered, true);
  assert.equal(hiddenLine.invoiceReductionPct, 2.5);
  assert.equal(hiddenLine.maxSingleLineReductionPct, 25);
  assert.equal(hiddenLine.effectivePct, 25);

  // 4) Zero header/line discount, BUT manual unit price lowered from 100 -> 80 (-20%)
  const priceEditOnly = evaluateManualDiscountAndPriceEdit(
    {
      grossDiscountBase: 160,
      manualHeaderDiscount: 0,
      lineDiscountTotal: 0,
      maxSingleLineDiscountPct: 0,
      manualPriceReductions: [
        {
          productId: 5,
          productName: 'قميص قطن',
          qty: 2,
          allowedUnitPrice: 100,
          providedUnitPrice: 80,
          reductionAmount: 40,
          reductionPct: 20,
        },
      ],
    },
    10,
  );
  assert.equal(priceEditOnly.triggered, true);
  assert.equal(priceEditOnly.hasPriceEdits, true);
  assert.equal(priceEditOnly.hasManualDiscount, false);
  assert.equal(priceEditOnly.totalManualReductionAmount, 40);
  assert.equal(priceEditOnly.invoiceReductionPct, 20);
  assert.equal(priceEditOnly.maxSingleLineReductionPct, 20);

  // 5) Zero manual discount (loyalty / system cash discount excluded before call)
  const zeroManual = evaluateManualDiscountAndPriceEdit(
    {
      grossDiscountBase: 500,
      manualHeaderDiscount: 0,
      lineDiscountTotal: 0,
      maxSingleLineDiscountPct: 0,
      manualPriceReductions: [],
    },
    10,
  );
  assert.equal(zeroManual.triggered, false);
}

function testStrictBelowCostRules(): void {
  const flagged = evaluateStrictBelowCostLines(
    [
      // Below cost: cost 80 * 2 = 160, net = 150 -> loss 10
      { productId: 1, productName: 'زيت 1 لتر', qty: 2, unitCost: 80, netLineTotal: 150 },
      // Profitable: cost 80 * 2 = 160, net = 165 -> NOT below cost
      { productId: 2, productName: 'سكر 1 كجم', qty: 2, unitCost: 80, netLineTotal: 165 },
      // Service item -> ignored
      { productId: 3, productName: 'توصيل', isService: true, qty: 1, unitCost: 50, netLineTotal: 0 },
    ],
    2,
  );
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].productId, 1);
  assert.equal(flagged[0].totalCost, 160);
  assert.equal(flagged[0].lossAmount, 10);

  // 3dp currency precision check (KWD)
  const flagged3dp = evaluateStrictBelowCostLines(
    [{ productId: 9, productName: 'عطر', qty: 1, unitCost: 12.5, netLineTotal: 12.125 }],
    3,
  );
  assert.equal(flagged3dp.length, 1);
  assert.equal(flagged3dp[0].lossAmount, 0.375);
}

function testTamperDetectionRules(): void {
  const baseline = { ...DEFAULT_OWNER_ALERT_SETTINGS, enabled: true };

  // Tightening thresholds must NOT trigger tamper
  const tightened = {
    ...baseline,
    manualDiscountAlertPct: 5,
    returnAlertThreshold: 100,
    velocityMaxCancelsPerShift: 2,
  };
  assert.equal(detectTamperChanges(baseline, tightened).length, 0);

  // Weakening / disabling MUST report exact fields and old -> new values
  const weakened = {
    ...baseline,
    enabled: false,
    alertOnBelowCost: false,
    manualDiscountAlertPct: 35,
    velocityMaxReturnsPerShift: 12,
  };
  const changes = detectTamperChanges(baseline, weakened);
  assert.equal(changes.length, 4);
  const byField = new Map(changes.map((c) => [c.field, c]));
  assert.equal(byField.get('enabled')?.oldValue, 'مفعّل');
  assert.equal(byField.get('enabled')?.newValue, 'معطّل');
  assert.equal(byField.get('alertOnBelowCost')?.newValue, 'معطّل');
  assert.equal(byField.get('manualDiscountAlertPct')?.oldValue, '10%');
  assert.equal(byField.get('manualDiscountAlertPct')?.newValue, '35%');
  assert.equal(byField.get('velocityMaxReturnsPerShift')?.oldValue, '3');
  assert.equal(byField.get('velocityMaxReturnsPerShift')?.newValue, '12');

  assert.equal(buildOutboxDedupeKey('sale_cancel:42', '999'), 'sale_cancel:42:chat:999');
  assert.equal(computeNextRetryDelayMs(1), 10_000);
  assert.equal(computeNextRetryDelayMs(2), 20_000);
}

function testZReportFormatterAndHtmlEscaping(): void {
  const ctx = {
    businessName: 'شركة النور <اختبار>',
    currencySymbol: 'ج.م',
    moneyDigits: 2,
    timeZone: 'Africa/Cairo',
    occurredAt: new Date('2026-12-11T16:05:09.000Z'),
  };

  const ts = formatCameraTimestamp(ctx.occurredAt, ctx.timeZone);
  assert.equal(ts.dateStr, '2026-12-11');
  assert.equal(ts.cctvTime, '18:05:09'); // Cairo UTC+2 in December

  const digest = formatShiftCloseDigestAlert(
    {
      tenantId: 't1',
      accountId: 'a1',
      shiftId: 77,
      docNo: 'SHF-261211-0007',
      stage: 'closed_direct',
      branchName: 'الفرع الرئيسي',
      openerUserId: 7,
      openerName: 'أحمد كاشير',
      closerName: 'أحمد كاشير',
      expectedCash: 5000,
      countedCash: 4920,
      cashVariance: -80,
      electronicVariance: {
        cardDelta: -20,
        walletDelta: 0,
        instapayDelta: 0,
        totalElectronicDelta: -20,
      },
      totalCombinedVariance: -100,
      cashSalesTotal: 5200,
      cardSalesTotal: 2100,
      walletSalesTotal: 450,
      instapaySalesTotal: 650,
      creditSalesTotal: 300,
      returnsTotal: 200,
      grossSalesBeforeDiscount: 9800,
      shiftDiscountTotal: 1100,
      shiftDiscountPct: 11.2,
      closeNote: 'عجز فكة <script>alert(1)</script>',
      overrideStamps: ['[إعفاء إداري من إقرار المدفوعات الإلكترونية — المبرر: عطل ماكينة الفيزا]'],
      occurredAt: ctx.occurredAt,
    },
    {
      cancelCount: 2,
      cancelTotal: 350,
      returnCount: 1,
      returnTotal: 200,
      discountCount: 4,
      discountTotal: 1100,
      priceEditCount: 3,
      priceEditTotal: 180,
      negativeStockCount: 0,
      negativeStockTotal: 0,
    },
    10,
    ctx,
  );

  // Required Z-Report sections
  assert.ok(digest.includes('توقيت الكاميرا (CCTV):</b> <code>2026-12-11 18:05:09</code>'));
  assert.ok(digest.includes('• كاش: 5,200.00 ج.م'));
  assert.ok(digest.includes('• بطاقات (فيزا): 2,100.00 ج.م'));
  assert.ok(digest.includes('• محافظ إلكترونية: 450.00 ج.م'));
  assert.ok(digest.includes('• إنستاباي: 650.00 ج.م'));
  assert.ok(digest.includes('• آجل: 300.00 ج.م'));
  assert.ok(digest.includes('1,100.00 ج.م (11.2% من المبيعات قبل الخصم)'));
  assert.ok(digest.includes('[تحذير: تخطت حد الخصم]'));
  assert.ok(digest.includes('فارق نقدية الدرج: <b>-80.00 ج.م</b>'));
  assert.ok(digest.includes('فارق المدفوعات الإلكترونية: <b>-20.00 ج.م</b>'));
  assert.ok(digest.includes('إجمالي الفارق النهائي للوردية: <b>-100.00 ج.م</b>'));
  assert.ok(digest.includes('إلغاءات: 2 | مرتجعات: 1 | خصومات يدوية: 4 | تعديلات سعر: 3'));
  assert.ok(digest.includes('ملاحظة الإغلاق:'));
  assert.ok(digest.includes('إعفاء إداري من إقرار المدفوعات الإلكترونية'));
  // HTML escaping check
  assert.ok(!digest.includes('<script>'));
  assert.ok(digest.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(digest.includes('شركة النور &lt;اختبار&gt;'));

  // Spot-check post-close cancel & manual discount formatter
  const cancelMsg = formatSaleCancelledAlert(
    {
      tenantId: 't1',
      accountId: 'a1',
      saleId: 10,
      docNo: 'INV-261211-0001',
      total: 450,
      actorId: 2,
      actorName: 'مدير',
      reason: 'خطأ عميل',
      postCloseCancel: true,
    },
    ctx,
  );
  assert.ok(cancelMsg.includes('بعد إقفال الوردية'));

  const discMsg = formatManualDiscountAlert(
    {
      docNo: 'INV-261211-0002',
      total: 800,
      actorName: 'كاشير',
      evalResult: evaluateManualDiscountAndPriceEdit(
        {
          grossDiscountBase: 1000,
          manualHeaderDiscount: 200,
          lineDiscountTotal: 0,
          maxSingleLineDiscountPct: 20,
          manualPriceReductions: [],
        },
        10,
      ),
    },
    ctx,
  );
  assert.ok(discMsg.includes('200.00 ج.م'));
}

function testVelocityTracker(): void {
  const velocity = new OwnerAlertVelocityService();

  // Limit = 3 cancels in shift 55
  const r1 = velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 55, kind: 'cancel', amount: 50, limit: 3 });
  const r2 = velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 55, kind: 'cancel', amount: 75, limit: 3 });
  const r3 = velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 55, kind: 'cancel', amount: 25, limit: 3 });
  const r4 = velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 55, kind: 'cancel', amount: 40, limit: 3 });
  const r5 = velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 55, kind: 'cancel', amount: 10, limit: 3 });
  const r6 = velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 55, kind: 'cancel', amount: 100, limit: 3 });

  assert.equal(r1.crossedMilestone, null);
  assert.equal(r2.crossedMilestone, null);
  assert.equal(r3.crossedMilestone, 3);
  assert.equal(r3.cumulativeAmount, 150);
  assert.equal(r4.crossedMilestone, null);
  assert.equal(r5.crossedMilestone, null);
  assert.equal(r6.crossedMilestone, 6);
  assert.equal(r6.cumulativeAmount, 300);

  // Separate shift must stay isolated
  velocity.recordEvent({ tenantId: 't1', userId: 7, shiftId: 56, kind: 'price_edit', amount: 30, limit: 3 });

  const consumed = velocity.consumeShiftSummary('t1', 7, 55);
  assert.equal(consumed.cancelCount, 6);
  assert.equal(consumed.cancelTotal, 300);
  assert.equal(consumed.priceEditCount, 0);

  // Consumed bucket must be cleared
  const afterConsume = velocity.peekShiftSummary('t1', 7, 55);
  assert.equal(afterConsume.cancelCount, 0);
  assert.equal(velocity.peekShiftSummary('t1', 7, 56).priceEditCount, 1);
}

function testSecurityAndRuntimeIsolation(): void {
  assert.equal(verifyTelegramWebhookSecret('my-secret-token-123', 'my-secret-token-123'), true);
  assert.equal(verifyTelegramWebhookSecret('wrong-secret-token', 'my-secret-token-123'), false);
  assert.equal(verifyTelegramWebhookSecret('short', 'my-secret-token-123'), false);
  assert.equal(verifyTelegramWebhookSecret('', 'my-secret-token-123'), false);
  assert.equal(verifyTelegramWebhookSecret('anything', ''), false);

  const hash = hashOwnerLinkToken('raw-secret-link-token-abc');
  assert.equal(hash.length, 64);
  assert.ok(!hash.includes('raw-secret-link-token'));

  const prevAppMode = process.env.APP_MODE;
  const prevElectron = process.env.IS_ELECTRON;
  const prevPortable = process.env.PORTABLE_MODE;
  try {
    const cloudGuard = new CloudSaasOnlyGuard();
    const ctx = makeExecCtx('admin');

    process.env.APP_MODE = 'CLOUD_SAAS';
    delete process.env.IS_ELECTRON;
    delete process.env.PORTABLE_MODE;
    assert.equal(isCloudSaasOwnerAlertsRuntime(), true);
    assert.equal(cloudGuard.canActivate(ctx), true);

    process.env.IS_ELECTRON = 'true';
    assert.equal(isCloudSaasOwnerAlertsRuntime(), false);
    assert.throws(() => cloudGuard.canActivate(ctx), ForbiddenException);

    delete process.env.IS_ELECTRON;
    process.env.PORTABLE_MODE = 'true';
    assert.equal(isCloudSaasOwnerAlertsRuntime(), false);

    delete process.env.PORTABLE_MODE;
    process.env.APP_MODE = 'SELF_CONTAINED';
    assert.equal(isCloudSaasOwnerAlertsRuntime(), false);
    assert.throws(() => cloudGuard.canActivate(ctx), ForbiddenException);

    process.env.APP_MODE = 'LOCAL_PILOT';
    assert.equal(isCloudSaasOwnerAlertsRuntime(), false);
  } finally {
    if (prevAppMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = prevAppMode;
    if (prevElectron === undefined) delete process.env.IS_ELECTRON;
    else process.env.IS_ELECTRON = prevElectron;
    if (prevPortable === undefined) delete process.env.PORTABLE_MODE;
    else process.env.PORTABLE_MODE = prevPortable;
  }

  const adminGuard = new OwnerAlertsAdminOnlyGuard();
  assert.equal(adminGuard.canActivate(makeExecCtx('admin')), true);
  assert.equal(adminGuard.canActivate(makeExecCtx('super_admin')), true);
  assert.throws(() => adminGuard.canActivate(makeExecCtx('cashier')), ForbiddenException);
  assert.throws(() => adminGuard.canActivate(makeExecCtx(undefined)), ForbiddenException);
}

async function run(): Promise<void> {
  testDefaultsAndSafePresetAllowlist();
  testManualDiscountAndPriceEditRules();
  testStrictBelowCostRules();
  testTamperDetectionRules();
  testZReportFormatterAndHtmlEscaping();
  testVelocityTracker();
  testSecurityAndRuntimeIsolation();
  console.log('owner-alerts-engine.spec.ts: PASS');
}

run().catch((err) => {
  console.error('owner-alerts-engine.spec.ts: FAIL', err);
  process.exit(1);
});
