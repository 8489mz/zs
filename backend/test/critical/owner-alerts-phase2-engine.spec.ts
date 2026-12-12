import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { DEFAULT_OWNER_ALERT_SETTINGS } from '../../src/core/owner-alerts/engines/owner-alert-rules.engine';
import {
  applyPrefToggle,
  detectRecipientPrefTamper,
  isLockedAlertType,
  isPrefEnabled,
  normalizePrefs,
  sanitizePrefsPayload,
  selectRecipientsForAlert,
} from '../../src/core/owner-alerts/engines/owner-alert-prefs.engine';
import {
  formatCashShiftQuery,
  formatCreditSuppliersQuery,
  formatPctChange,
  formatRadarTodayQuery,
  formatSalesTodayQuery,
  formatStockLowQuery,
} from '../../src/core/owner-alerts/engines/owner-alert-query-formatter.engine';
import {
  formatDailyDigest,
  formatLateShiftOpenAlert,
  formatMorningBrief,
  formatWeeklyPulse,
  formatZeroSaleGapAlert,
} from '../../src/core/owner-alerts/engines/owner-alert-digest-formatter.engine';
import {
  TG_BTN_SWITCH_BRANCH,
  buildMainReplyKeyboard,
  buildPrefsInlineMarkup,
  parseTelegramCallbackData,
} from '../../src/core/owner-alerts/engines/owner-alert-telegram-ui.engine';
import {
  addDaysToDateKey,
  computeDueScheduledItems,
  computeNextCheckDelayMs,
  evaluateZeroSaleGap,
  getLocalClock,
} from '../../src/core/owner-alerts/engines/owner-alert-schedule.engine';
import {
  OWNER_ALERT_QUERY_RATE_LIMIT_MS,
  OWNER_ALERT_QUERY_TTL_MS,
  OwnerAlertQueryCacheService,
} from '../../src/core/owner-alerts/services/owner-alert-query-cache.service';
import { OwnerAlertSettingsCacheService } from '../../src/core/owner-alerts/services/owner-alert-settings-cache.service';
import type { Kysely } from '../../src/database/kysely';
import type { Database } from '../../src/database/database.types';

function testRecipientPrefsAndSecurityTamperLock(): void {
  const settings = { ...DEFAULT_OWNER_ALERT_SETTINGS, enabled: true, dailyDigestEnabled: false };

  // Locked check
  assert.equal(isLockedAlertType('security_tamper'), true);
  assert.equal(isLockedAlertType('sale_cancelled'), false);

  // Toggling security_tamper is ALWAYS rejected
  const lockedRes = applyPrefToggle(settings, null, 'security_tamper', false);
  assert.deepEqual(lockedRes, { ok: false, reason: 'locked' });

  // Unknown key rejected
  assert.deepEqual(applyPrefToggle(settings, null, 'nonexistent_key'), { ok: false, reason: 'unknown_key' });

  // Sanitizer strips security_tamper and reports it in rejected
  const sanitized = sanitizePrefsPayload({
    sale_cancelled: false,
    daily_digest: true,
    security_tamper: false,
    bogus: true,
  });
  assert.deepEqual(sanitized.prefs, { sale_cancelled: false, daily_digest: true });
  assert.ok(sanitized.rejected.includes('security_tamper'));
  assert.ok(sanitized.rejected.includes('bogus'));

  // normalizePrefs drops security_tamper even if manually injected in JSON
  assert.deepEqual(normalizePrefs('{"sale_cancelled":false,"security_tamper":false}'), { sale_cancelled: false });

  // Effective pref resolution: recipient override beats org default
  assert.equal(isPrefEnabled(settings, null, 'sale_cancelled'), true);
  assert.equal(isPrefEnabled(settings, { sale_cancelled: false }, 'sale_cancelled'), false);
  assert.equal(isPrefEnabled(settings, null, 'daily_digest'), false);
  assert.equal(isPrefEnabled(settings, { daily_digest: true }, 'daily_digest'), true);

  // Multi-key recipient filtering (e.g. invoice edit requires BOTH sale_edited and manual_discount)
  const recipients = [
    { id: 1, prefs: null },
    { id: 2, prefs: { sale_edited: false } },
    { id: 3, prefs: { manual_discount: false } },
  ];
  const filtered = selectRecipientsForAlert(settings, recipients, ['sale_edited', 'manual_discount']);
  assert.deepEqual(
    filtered.map((r) => r.id),
    [1],
  );

  // Recipient tamper detection triggers ONLY when fraud-sensitive key flips true -> false
  const tamper = detectRecipientPrefTamper(
    settings,
    null,
    { below_cost: false, daily_digest: false, shift_digest: false },
    'هاتف الشريك',
  );
  assert.equal(tamper.length, 1);
  assert.equal(tamper[0].field, 'recipient_pref:below_cost');
}

function testTelegramUiAndKeyboards(): void {
  const singleBranchKb = buildMainReplyKeyboard(false);
  assert.ok('keyboard' in singleBranchKb);
  assert.equal(singleBranchKb.resize_keyboard, true);
  assert.ok(!JSON.stringify(singleBranchKb).includes(TG_BTN_SWITCH_BRANCH));

  const multiBranchKb = buildMainReplyKeyboard(true);
  assert.ok(JSON.stringify(multiBranchKb).includes(TG_BTN_SWITCH_BRANCH));

  const inline = buildPrefsInlineMarkup(
    42,
    { ...DEFAULT_OWNER_ALERT_SETTINGS, enabled: true },
    { sale_cancelled: false },
  );
  const flat = inline.inline_keyboard.flat();
  assert.ok(flat.some((b) => b.callback_data === 'p:t:42:sale_cancelled' && b.text.startsWith('❌')));
  assert.ok(flat.some((b) => b.callback_data === 'p:t:42:below_cost' && b.text.startsWith('✅')));
  assert.ok(flat.some((b) => b.callback_data === 'p:locked' && b.text.includes('مقفول أمنياً')));

  // Callback parser guards security_tamper even if crafted manually
  assert.deepEqual(parseTelegramCallbackData('p:t:42:security_tamper'), { kind: 'locked_pref' });
  assert.deepEqual(parseTelegramCallbackData('p:locked'), { kind: 'locked_pref' });
  assert.deepEqual(parseTelegramCallbackData('q:r:sales_today'), { kind: 'refresh', queryType: 'sales_today' });
  assert.deepEqual(parseTelegramCallbackData('b:s:99'), { kind: 'switch_branch', recipientId: 99 });
}

function testQueryAndDigestFormatters(): void {
  const ctx2dp = {
    businessName: 'شركة <النور>',
    currencySymbol: 'ج.م',
    moneyDigits: 2,
    timeZone: 'Africa/Cairo',
    occurredAt: new Date('2026-12-12T18:30:00.000Z'),
  };
  const ctx3dp = { ...ctx2dp, currencySymbol: 'د.ك', moneyDigits: 3 };
  const now = new Date('2026-12-12T18:30:00.000Z');

  assert.equal(formatPctChange(120, 100), '+20.0%');
  assert.equal(formatPctChange(80, 100), '-20.0%');
  assert.equal(formatPctChange(0, 0), '—');

  const salesHtml = formatSalesTodayQuery(
    {
      netSales: 12500.5,
      grossSales: 13000.5,
      returnsTotal: 500,
      invoiceCount: 25,
      avgInvoice: 520.02,
      tender: { cash: 7000, card: 3000, wallet: 1500.5, credit: 1500 },
      yesterdayNetSameTime: 10000,
    },
    ctx2dp,
    now,
  );
  assert.ok(salesHtml.includes('12,500.50 ج.م'));
  assert.ok(salesHtml.includes('+25.0%'));
  assert.ok(salesHtml.includes('شركة &lt;النور&gt;'));
  assert.ok(!salesHtml.includes('<النور>'));

  const shiftHtml = formatCashShiftQuery(
    {
      openShifts: [
        {
          shiftId: 12,
          cashierName: 'علي <كاشير>',
          openedAt: new Date('2026-12-12T07:00:00.000Z'),
          openingCash: 100,
          cashSales: 500.125,
          electronicSales: 200,
          cashRefunds: 20,
          expenses: 30,
          expectedDrawer: 550.125,
        },
      ],
      lastClosed: null,
    },
    ctx3dp,
    now,
  );
  assert.ok(shiftHtml.includes('550.125 د.ك'));
  assert.ok(shiftHtml.includes('علي &lt;كاشير&gt;'));

  const radarHtml = formatRadarTodayQuery(
    {
      cancelledCount: 2,
      cancelledTotal: 350,
      discountOverLimitCount: 1,
      discountAlertPct: 10,
      returnsCount: 1,
      returnsTotal: 150,
      editsCount: 1,
      belowCostCount: 0,
      stockAdjustmentCount: 2,
    },
    ctx2dp,
    now,
  );
  assert.ok(radarHtml.includes('إجمالي المخالفات:</b> 7'));

  const stockHtml = formatStockLowQuery(
    { totalCount: 14, items: [{ name: 'سكر 1 كجم', stockQty: 0, minStockQty: 10 }] },
    ctx2dp,
    now,
  );
  assert.ok(stockHtml.includes('نفد'));
  assert.ok(stockHtml.includes('و13 صنف آخر'));

  const creditHtml = formatCreditSuppliersQuery(
    {
      customersTotal: 9000,
      customersCount: 3,
      topCustomers: [{ name: 'عميل أ', balance: 5000 }],
      suppliersDue7dTotal: 4200,
      suppliersDue7dCount: 2,
      suppliersOverdueTotal: 800,
    },
    ctx2dp,
    now,
  );
  assert.ok(creditHtml.includes('9,000.00 ج.م'));
  assert.ok(creditHtml.includes('4,200.00 ج.م'));

  const digestHtml = formatDailyDigest(
    {
      dateKey: '2026-12-12',
      netSales: 20000,
      yesterdayNetSales: 16000,
      tender: { cash: 12000, card: 4000, wallet: 2000, credit: 2000 },
      expensesTotal: 1000,
      netCashIn: 11000,
      estimatedMarginPct: 28.5,
      topItems: [{ name: 'زيت 1 لتر', qty: 40, revenue: 4000 }],
      shiftsClosedCount: 2,
      shiftVarianceTotal: -50,
      shiftShortageTotal: 50,
      shiftOverageTotal: 0,
    },
    ctx2dp,
  );
  assert.ok(digestHtml.includes('الملخص التنفيذي اليومي'));
  assert.ok(digestHtml.includes('28.5%'));
  assert.ok(digestHtml.includes('زيت 1 لتر'));

  const morningHtml = formatMorningBrief(
    {
      dateKey: '2026-12-12',
      suppliersDueToday: { count: 1, total: 1500 },
      suppliersDue48h: { count: 2, total: 3000 },
      suppliersOverdue: { count: 0, total: 0 },
      overdueCustomers: { count: 2, total: 4500, top: [{ name: 'محل الأمل', balance: 3000 }] },
      outOfStockYesterday: { totalCount: 1, names: ['شاي 250 جم'] },
    },
    ctx2dp,
  );
  assert.ok(morningHtml.includes('موجز السيولة الصباحي'));
  assert.ok(morningHtml.includes('شاي 250 جم'));

  const weeklyHtml = formatWeeklyPulse(
    {
      fromDateKey: '2026-12-06',
      toDateKey: '2026-12-12',
      weekTotal: 120000,
      previousWeekTotal: 100000,
      bestDay: { dateKey: '2026-12-11', total: 25000 },
      worstDay: { dateKey: '2026-12-08', total: 11000 },
      topCashier: { name: 'سارة', total: 65000 },
      discountsTotal: 2400,
      returnsTotal: 1200,
    },
    ctx2dp,
  );
  assert.ok(weeklyHtml.includes('نبض الأسبوع'));
  assert.ok(weeklyHtml.includes('+20.0%'));
  assert.ok(weeklyHtml.includes('سارة'));

  const lateHtml = formatLateShiftOpenAlert(
    { dateKey: '2026-12-12', expectedOpenTime: '09:00', graceMinutes: 15 },
    ctx2dp,
  );
  assert.ok(lateHtml.includes('تأخر فتح الوردية'));

  const gapHtml = formatZeroSaleGapAlert(
    {
      shiftId: 9,
      cashierName: 'محمد',
      gapMinutes: 165,
      thresholdMinutes: 150,
      anchorAt: now,
      anchorIsLastSale: true,
    },
    ctx2dp,
  );
  assert.ok(gapHtml.includes('سكون الكاشير'));
  assert.ok(gapHtml.includes('165 دقيقة'));
}

function testQueryCacheAndRateLimiter(): void {
  const settingsCache = new OwnerAlertSettingsCacheService({} as unknown as Kysely<Database>);
  const qCache = new OwnerAlertQueryCacheService(settingsCache);

  const t0 = 1_700_000_000_000;
  qCache.setResult('t1', 'sales_today', '<b>ok</b>', t0);
  assert.equal(qCache.getFresh('t1', 'sales_today', t0 + OWNER_ALERT_QUERY_TTL_MS - 1)?.html, '<b>ok</b>');
  assert.equal(qCache.getFresh('t1', 'sales_today', t0 + OWNER_ALERT_QUERY_TTL_MS), undefined);
  // Stale copy remains available briefly for rate-limited fallback
  assert.equal(qCache.getStale('t1', 'sales_today', t0 + OWNER_ALERT_QUERY_TTL_MS + 1000)?.html, '<b>ok</b>');

  // 3-second per-chat rate limit
  assert.equal(qCache.tryAcquireUncachedSlot('chat-1', t0), true);
  assert.equal(qCache.tryAcquireUncachedSlot('chat-1', t0 + OWNER_ALERT_QUERY_RATE_LIMIT_MS - 1), false);
  assert.equal(qCache.tryAcquireUncachedSlot('chat-2', t0 + 100), true); // separate chat unaffected
  assert.equal(qCache.tryAcquireUncachedSlot('chat-1', t0 + OWNER_ALERT_QUERY_RATE_LIMIT_MS), true);

  // Invalidation wiring from settingsCache drops chat context immediately
  qCache.setChatContext(
    'chat-1',
    [
      {
        recipientId: 1,
        tenantId: 't1',
        accountId: 'a1',
        label: 'المالك',
        role: 'owner',
        businessName: 'متجر 1',
        isQueryDefault: true,
        prefs: null,
      },
    ],
    t0,
  );
  assert.equal(qCache.getChatContext('chat-1', t0 + 1000)?.length, 1);
  settingsCache.invalidate('t1');
  assert.equal(qCache.getChatContext('chat-1', t0 + 1000), undefined);
}

function testScheduleEngineAndZeroGapCooldown(): void {
  assert.equal(addDaysToDateKey('2026-12-01', -1), '2026-11-30');
  // Friday 2026-12-11 20:05 UTC => 22:05 Africa/Cairo (dow=5)
  const fridayNight = getLocalClock(new Date('2026-12-11T20:05:00.000Z'), 'Africa/Cairo');
  assert.equal(fridayNight.dateKey, '2026-12-11');
  assert.equal(fridayNight.dow, 5);
  assert.equal(fridayNight.minutes, 22 * 60 + 5);

  const settings = {
    ...DEFAULT_OWNER_ALERT_SETTINGS,
    enabled: true,
    dailyDigestEnabled: true,
    dailyDigestTime: '22:00',
    morningBriefEnabled: true,
    morningBriefTime: '09:30',
    weeklyPulseEnabled: true,
    weeklyPulseDay: 5,
    weeklyPulseTime: '22:00',
    lateShiftOpenEnabled: true,
    expectedOpenTime: '09:00',
    lateOpenGraceMinutes: 15,
    workingDays: [0, 1, 2, 3, 4, 5, 6],
    workHoursEnd: '23:59',
    zeroSaleGapEnabled: true,
    zeroSaleGapMinutes: 150,
  };

  const due = computeDueScheduledItems(settings, fridayNight);
  const kinds = due.map((d) => d.kind);
  assert.ok(kinds.includes('daily_digest'));
  assert.ok(kinds.includes('weekly_pulse'));
  assert.ok(kinds.includes('late_shift_open'));
  assert.ok(kinds.includes('zero_sale_gap'));
  assert.ok(!kinds.includes('morning_brief'), '09:30 morning brief is outside 3h catch-up window at 22:05');

  // Working day exclusion: Friday excluded -> no late_shift_open and no zero_sale_gap
  const nonWorkingDue = computeDueScheduledItems({ ...settings, workingDays: [0, 1, 2, 3, 4] }, fridayNight);
  assert.ok(!nonWorkingDue.some((d) => d.kind === 'late_shift_open'));
  assert.ok(!nonWorkingDue.some((d) => d.kind === 'zero_sale_gap'));

  // Zero-sale gap cooldown: same anchor => same dedupeBase; new sale moves anchor => re-armed
  const openedAt = new Date('2026-12-12T08:00:00.000Z');
  const now1 = new Date('2026-12-12T10:40:00.000Z'); // 160 min since open
  const d1 = evaluateZeroSaleGap({ shiftId: 7, openedAt, lastSaleAt: null }, 150, now1);
  assert.equal(d1.shouldAlert, true);
  assert.equal(d1.anchorIsLastSale, false);

  const now2 = new Date('2026-12-12T11:10:00.000Z'); // 190 min since open, still no sale
  const d2 = evaluateZeroSaleGap({ shiftId: 7, openedAt, lastSaleAt: null }, 150, now2);
  assert.equal(d2.dedupeBase, d1.dedupeBase, 'Same quiet spell must keep identical dedupeBase (cooldown)');

  // A sale happens at 11:15 -> resets gap, then 160m later triggers with a NEW dedupeBase
  const saleAt = new Date('2026-12-12T11:15:00.000Z');
  const d3 = evaluateZeroSaleGap(
    { shiftId: 7, openedAt, lastSaleAt: saleAt },
    150,
    new Date('2026-12-12T12:00:00.000Z'),
  );
  assert.equal(d3.shouldAlert, false);
  const d4 = evaluateZeroSaleGap(
    { shiftId: 7, openedAt, lastSaleAt: saleAt },
    150,
    new Date('2026-12-12T14:00:00.000Z'),
  );
  assert.equal(d4.shouldAlert, true);
  assert.equal(d4.anchorIsLastSale, true);
  assert.notEqual(d4.dedupeBase, d1.dedupeBase);

  const delay = computeNextCheckDelayMs(settings, fridayNight);
  assert.ok(delay >= 30_000 && delay <= 5 * 60_000);
}

async function run(): Promise<void> {
  testRecipientPrefsAndSecurityTamperLock();
  testTelegramUiAndKeyboards();
  testQueryAndDigestFormatters();
  testQueryCacheAndRateLimiter();
  testScheduleEngineAndZeroGapCooldown();
  console.log('owner-alerts-phase2-engine.spec.ts: PASS');
}

run().catch((err) => {
  console.error('owner-alerts-phase2-engine.spec.ts: FAIL', err);
  process.exit(1);
});
