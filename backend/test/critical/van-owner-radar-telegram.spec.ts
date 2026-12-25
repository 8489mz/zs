import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { AUDIT_EVENT_CODES } from '../../src/core/audit/audit.service';
import { DEFAULT_OWNER_ALERT_SETTINGS } from '../../src/core/owner-alerts/engines/owner-alert-rules.engine';
import {
  isOwnerAlertPrefKey,
  isPrefEnabled,
  selectRecipientsForAlert,
} from '../../src/core/owner-alerts/engines/owner-alert-prefs.engine';
import { formatVanRadarAlert } from '../../src/core/owner-alerts/engines/owner-alert-formatter.engine';
import {
  classifyVanSuspicionCategory,
  VAN_RADAR_EVENT_CODES,
  VanFraudRadarService,
} from '../../src/modules/delivery-reps/services/van-fraud-radar.service';
import { normalizeVanFraudRadarService } from '../../src/modules/delivery-reps/services/van-fraud-radar-normalize.helper';

/**
 * INV-VAN-GPS-MANAGER-POLISH: every van suspicion event the gates
 * record reaches the owner's Telegram through the platform
 * owner-alerts outbox, gated by the van_radar recipient pref (owner
 * role only). New aggregate detectors: many invoices same place,
 * device-date change, repeated settlement shortage.
 */

function testPrefGate(): void {
  assert.equal(isOwnerAlertPrefKey('van_radar'), true);
  // Default ON for the owner, never for warehouse/purchasing roles.
  assert.equal(isPrefEnabled(DEFAULT_OWNER_ALERT_SETTINGS, null, 'van_radar', 'owner'), true);
  assert.equal(isPrefEnabled(DEFAULT_OWNER_ALERT_SETTINGS, null, 'van_radar', 'warehouse_keeper'), false);
  assert.equal(isPrefEnabled(DEFAULT_OWNER_ALERT_SETTINGS, null, 'van_radar', 'purchasing_officer'), false);
  // Owner can switch it off per recipient.
  assert.equal(isPrefEnabled(DEFAULT_OWNER_ALERT_SETTINGS, { van_radar: false }, 'van_radar', 'owner'), false);
  const picked = selectRecipientsForAlert(
    DEFAULT_OWNER_ALERT_SETTINGS,
    [
      { role: 'owner' as const, prefs: null },
      { role: 'owner' as const, prefs: { van_radar: false } },
      { role: 'warehouse_keeper' as const, prefs: null },
    ],
    ['van_radar'],
  );
  assert.equal(picked.length, 1, 'only the opted-in owner recipient gets van radar');
}

function testFormatterEscapesAndStatesEvidence(): void {
  const html = formatVanRadarAlert(
    {
      repName: 'محسن <script>',
      customerName: 'عميل & ابن',
      titleAr: 'خصم فوق الحد',
      detailsAr: 'حاول خصم 20%',
      amountInvolved: 350,
      wasBlocked: true,
    },
    { businessName: 'عماد فخرى', currencySymbol: 'ج.م', moneyDigits: 2, timeZone: 'Africa/Cairo' },
  );
  assert.ok(!html.includes('<script>'), 'rep name escaped');
  assert.ok(html.includes('عميل &amp; ابن'), 'customer name escaped');
  assert.ok(html.includes('350.00'), 'amount at book digits');
  assert.ok(html.includes('تم إيقاف العملية'), 'blocked state stated');
  const committed = formatVanRadarAlert(
    { repName: 'بيتر', titleAr: 'بيع لعميل مندوب تاني', detailsAr: 'البيع تم', wasBlocked: false },
    { businessName: 'عماد فخرى', currencySymbol: 'ج.م', moneyDigits: 2, timeZone: 'Africa/Cairo' },
  );
  assert.ok(committed.includes('العملية تمت ومسجلة للمراجعة'), 'committed evidence stated');
}

function testRadarCodesCoverEveryGate(): void {
  const codes = new Set<string>(VAN_RADAR_EVENT_CODES as readonly string[]);
  for (const code of [
    AUDIT_EVENT_CODES.VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT,
    AUDIT_EVENT_CODES.VAN_SUSPICION_UNAUTHORIZED_CASH_DISCOUNT,
    AUDIT_EVENT_CODES.VAN_SUSPICION_CASH_COLLECTION_FLAG,
    AUDIT_EVENT_CODES.VAN_SUSPICION_CREDIT_LIMIT_FLAG,
    AUDIT_EVENT_CODES.VAN_SUSPICION_MANY_INVOICES_SAME_PLACE,
    AUDIT_EVENT_CODES.VAN_SUSPICION_DATE_CHANGE_ATTEMPT,
    AUDIT_EVENT_CODES.VAN_SUSPICION_REPEATED_SETTLEMENT_SHORTAGE,
    AUDIT_EVENT_CODES.VAN_SUSPICION_CROSS_REP_SALE,
    AUDIT_EVENT_CODES.VAN_SUSPICION_FRAUDULENT_RETURN,
    AUDIT_EVENT_CODES.VAN_SUSPICION_GEOFENCE_VIOLATION,
    AUDIT_EVENT_CODES.VAN_SUSPICION_FAKE_CUSTOMER,
    AUDIT_EVENT_CODES.VAN_SUSPICION_SETTLEMENT_SHORTAGE,
  ]) {
    assert.ok(codes.has(code), `${code} must be in the radar event list`);
  }
  assert.equal(classifyVanSuspicionCategory(AUDIT_EVENT_CODES.VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT), 'price_bonus');
  assert.equal(
    classifyVanSuspicionCategory(AUDIT_EVENT_CODES.VAN_SUSPICION_REPEATED_SETTLEMENT_SHORTAGE),
    'settlement_shortage',
  );
  assert.equal(classifyVanSuspicionCategory(AUDIT_EVENT_CODES.VAN_SUSPICION_MANY_INVOICES_SAME_PLACE), 'geofence');
}

function makeFakeDb(captured: { inserts: any[] }) {
  const builder: any = {
    select: () => builder,
    where: () => builder,
    orderBy: () => builder,
    limit: () => builder,
    execute: async () => [],
    executeTakeFirst: async () => undefined,
  };
  return {
    selectFrom: () => builder,
    insertInto: () => ({
      values: (v: any) => {
        captured.inserts.push(v);
        return { execute: async () => [] };
      },
    }),
  } as any;
}

async function testRecordFansOutToTelegramPort(): Promise<void> {
  const captured = { inserts: [] as any[] };
  const enqueued: any[] = [];
  const port: any = {
    enqueueVanRadar: async (_trx: any, input: any) => {
      enqueued.push(input);
    },
  };
  const radar = new VanFraudRadarService(makeFakeDb(captured), undefined, port);
  await radar.recordSuspicionEvent({
    tenantId: 't1',
    accountId: 'default',
    repId: 7,
    repName: 'محسن',
    eventCode: AUDIT_EVENT_CODES.VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT,
    severity: 'high',
    titleAr: 'خصم فوق الحد المسموح',
    detailsAr: 'حاول خصم فوق سقف 5%',
    amountInvolved: 120,
    wasBlocked: true,
  });
  assert.equal(captured.inserts.length, 1, 'audit row written');
  assert.equal(enqueued.length, 1, 'telegram outbox enqueue called');
  assert.equal(enqueued[0].eventCode, 'VAN_SUSPICION_DISCOUNT_ABOVE_LIMIT');
  assert.equal(enqueued[0].repName, 'محسن');
  assert.equal(enqueued[0].wasBlocked, true);
}

async function testWasBlockedDefaultsFalse(): Promise<void> {
  const captured = { inserts: [] as any[] };
  const enqueued: any[] = [];
  const port: any = {
    enqueueVanRadar: async (_trx: any, input: any) => {
      enqueued.push(input);
    },
  };
  const radar = new VanFraudRadarService(makeFakeDb(captured), undefined, port);
  // No explicit wasBlocked: a committed signal, never a block.
  await radar.recordSuspicionEvent({
    tenantId: 't1',
    repId: 7,
    repName: 'محسن',
    eventCode: AUDIT_EVENT_CODES.VAN_SUSPICION_CROSS_REP_SALE,
    titleAr: 'بيع لعميل مندوب تاني',
    detailsAr: 'البيع تم',
  });
  assert.equal(enqueued[0].wasBlocked, false, 'default wasBlocked is false');
  assert.equal(JSON.parse(captured.inserts[0].details).wasBlocked, false, 'audit row stores false');
}
async function testDateChangeDetector(): Promise<void> {
  const captured = { inserts: [] as any[] };
  const enqueued: any[] = [];
  const port: any = {
    enqueueVanRadar: async (_trx: any, input: any) => {
      enqueued.push(input);
    },
  };
  const radar = new VanFraudRadarService(makeFakeDb(captured), undefined, port);
  // Normal offline instant (1h ago): no signal.
  await radar.checkDateChangeAttempt({
    tenantId: 't1',
    repId: 7,
    repName: 'محسن',
    offlineCreatedAt: new Date(Date.now() - 3600_000).toISOString(),
    movementAr: 'فاتورة بيع ميداني',
  });
  assert.equal(enqueued.length, 0, 'honest offline stamp stays silent');
  // Phone clock pushed a day ahead: signal.
  await radar.checkDateChangeAttempt({
    tenantId: 't1',
    repId: 7,
    repName: 'محسن',
    offlineCreatedAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    movementAr: 'فاتورة بيع ميداني',
  });
  assert.equal(enqueued.length, 1, 'future stamp flagged');
  assert.equal(enqueued[0].eventCode, 'VAN_SUSPICION_DATE_CHANGE_ATTEMPT');
  assert.equal(enqueued[0].severity, 'critical');
  // Gate+record wrapper (field-sale path): honest stamp passes through
  // as a Date and stays silent; a future stamp is recorded, then the
  // gate's rejection is rethrown unchanged.
  const okStamp = await radar.validateOfflineCreatedAtOrRecord({
    tenantId: 't1',
    repId: 7,
    offlineCreatedAt: new Date(Date.now() - 3600_000).toISOString(),
    movementAr: 'فاتورة بيع ميداني',
  });
  assert.ok(okStamp instanceof Date, 'honest stamp returns the validated instant');
  assert.equal(enqueued.length, 1, 'honest stamp records nothing');
  await assert.rejects(
    radar.validateOfflineCreatedAtOrRecord({
      tenantId: 't1',
      repId: 7,
      offlineCreatedAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      movementAr: 'فاتورة بيع ميداني',
    }),
    'future stamp still rejected by the gate',
  );
  assert.equal(enqueued.length, 2, 'rejected future stamp recorded for the owner');
}

async function testNormalizePartialRadarStub(): Promise<void> {
  // Record-only stub (the shape dozens of field-sale specs inject):
  // the every-sale gate must run the pure offline-stamp validation,
  // not crash with "validateOfflineCreatedAtOrRecord is not a function".
  const recorded: any[] = [];
  const radar = normalizeVanFraudRadarService({
    recordSuspicionEvent: async (params: any) => {
      recorded.push(params);
    },
  } as never);
  const okStamp = await radar.validateOfflineCreatedAtOrRecord({
    tenantId: 't1',
    repId: 7,
    offlineCreatedAt: new Date(Date.now() - 3600_000).toISOString(),
    movementAr: 'فاتورة بيع ميداني',
  });
  assert.ok(okStamp instanceof Date, 'partial stub: honest stamp passes the gate');
  assert.equal(
    await radar.validateOfflineCreatedAtOrRecord({
      tenantId: 't1',
      repId: 7,
      offlineCreatedAt: undefined,
      movementAr: 'فاتورة بيع ميداني',
    }),
    null,
    'partial stub: absent stamp stays null (online path)',
  );
  await assert.rejects(
    radar.validateOfflineCreatedAtOrRecord({
      tenantId: 't1',
      repId: 7,
      offlineCreatedAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
      movementAr: 'فاتورة بيع ميداني',
    }),
    'partial stub: future stamp still rejected by the gate',
  );
  await radar.checkManyInvoicesSamePlace({ tenantId: 't1', repId: 7, lat: 30, lng: 31 } as never);
  await radar.recordSuspicionEvent({ tenantId: 't1', repId: 7, eventCode: 'X' } as never);
  assert.equal(recorded.length, 1, 'present recordSuspicionEvent is used as-is');

  // Absent radar (Object.create facade, no ctor): same gate, no crash.
  const absent = normalizeVanFraudRadarService(undefined);
  await assert.rejects(
    absent.validateOfflineCreatedAtOrRecord({
      tenantId: 't1',
      repId: 7,
      offlineCreatedAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(),
      movementAr: 'فاتورة بيع ميداني',
    }),
    'absent radar: stale stamp still rejected by the gate',
  );
  await absent.recordSuspicionEvent({ tenantId: 't1', repId: 7, eventCode: 'X' } as never);
  await absent.checkManyInvoicesSamePlace({ tenantId: 't1', repId: 7 } as never);
}

async function run(): Promise<void> {
  testPrefGate();
  testFormatterEscapesAndStatesEvidence();
  testRadarCodesCoverEveryGate();
  await testRecordFansOutToTelegramPort();
  await testWasBlockedDefaultsFalse();
  await testDateChangeDetector();
  await testNormalizePartialRadarStub();
  console.log('van-owner-radar-telegram.spec.ts: PASS');
}

run().catch((err) => {
  console.error('van-owner-radar-telegram.spec.ts: FAIL', err);
  process.exit(1);
});
