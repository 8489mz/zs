import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { requestValidationPipe } from '../../src/common/pipes/request-validation.pipe';
import { TelegramAlertsService } from '../../src/core/alerts/telegram-alerts.service';
import { ReportOfflineQuarantineDto } from '../../src/modules/delivery-reps/dto/van-driver-field.dto';
import { VanOfflineQuarantineAlertService } from '../../src/modules/delivery-reps/services/van-offline-quarantine-alert.service';
import { VanSalesController } from '../../src/modules/delivery-reps/van-sales.controller';
import { SaasDiagnosticsService } from '../../src/modules/saas-admin/saas-diagnostics.service';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SAAS_DIAGNOSTICS_PATH = path.join(
  REPO_ROOT,
  'backend',
  'src',
  'modules',
  'saas-admin',
  'saas-diagnostics.service.ts',
);

const TELEGRAM_TOKEN_LITERAL_RE = /\d{8,10}:[A-Za-z0-9_-]{30,}/;

async function testNoHardcodedTelegramCredentialsInSaasDiagnostics(): Promise<void> {
  const source = fs.readFileSync(SAAS_DIAGNOSTICS_PATH, 'utf8');
  assert.ok(
    !TELEGRAM_TOKEN_LITERAL_RE.test(source),
    'saas-diagnostics.service.ts must never contain a literal Telegram bot token',
  );
  assert.ok(
    !source.includes('6553830927'),
    'saas-diagnostics.service.ts must never contain a hardcoded fallback Telegram chatId',
  );
  assert.ok(
    source.includes('process.env.TELEGRAM_BOT_TOKEN') && source.includes('process.env.TELEGRAM_CHAT_ID'),
    'saas-diagnostics.service.ts must read Telegram credentials from process.env',
  );

  // Verify live dispatchWebhookAlert behavior with env unset vs set
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChatId = process.env.TELEGRAM_CHAT_ID;
  const prevWebhook = process.env.CRITICAL_ALERT_WEBHOOK_URL;
  const prevAlertWebhook = process.env.ALERT_WEBHOOK_URL;
  const originalFetch = globalThis.fetch;

  const fetchCalls: Array<{ url: string; body: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetchCalls.push({ url: String(input), body: String(init?.body || '') });
    return {
      ok: true,
      json: async () => ({ ok: true }),
    } as unknown as Response;
  }) as typeof fetch;

  try {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    delete process.env.CRITICAL_ALERT_WEBHOOK_URL;
    delete process.env.ALERT_WEBHOOK_URL;

    const service = new SaasDiagnosticsService({} as never);
    const dispatch = (
      service as unknown as {
        dispatchWebhookAlert: (p: {
          clientName: string;
          clientIdentifier: string;
          appVersion: string;
          logPeriod: string;
          errorCount500: number;
          samples: string[];
        }) => void;
      }
    ).dispatchWebhookAlert.bind(service);

    // 1) Unconfigured env -> silent no-op (zero fetch calls)
    dispatch({
      clientName: 'Shop A',
      clientIdentifier: 'shop-a',
      appVersion: '1.1.42',
      logPeriod: '2026-12',
      errorCount500: 3,
      samples: ['ERR sample'],
    });
    assert.equal(fetchCalls.length, 0, 'dispatchWebhookAlert must skip Telegram when env vars are unset');

    // 2) Configured env -> sends to env token + chatId
    process.env.TELEGRAM_BOT_TOKEN = 'env-test-bot-token';
    process.env.TELEGRAM_CHAT_ID = '-100999888777';
    dispatch({
      clientName: 'Shop B',
      clientIdentifier: 'shop-b',
      appVersion: '1.1.42',
      logPeriod: '2026-12',
      errorCount500: 2,
      samples: ['ERR 500 sample'],
    });
    assert.equal(fetchCalls.length, 1, 'dispatchWebhookAlert must call Telegram when env vars are configured');
    assert.equal(fetchCalls[0].url, 'https://api.telegram.org/botenv-test-bot-token/sendMessage');
    assert.ok(fetchCalls[0].body.includes('-100999888777'), 'Telegram payload must use env TELEGRAM_CHAT_ID');
  } finally {
    globalThis.fetch = originalFetch;
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    if (prevChatId === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevChatId;
    if (prevWebhook === undefined) delete process.env.CRITICAL_ALERT_WEBHOOK_URL;
    else process.env.CRITICAL_ALERT_WEBHOOK_URL = prevWebhook;
    if (prevAlertWebhook === undefined) delete process.env.ALERT_WEBHOOK_URL;
    else process.env.ALERT_WEBHOOK_URL = prevAlertWebhook;
  }
  console.log('  saas-diagnostics env-only Telegram credentials passed');
}

async function testQuarantineDtoValidation(): Promise<void> {
  const valid = (await requestValidationPipe.transform(
    {
      clientTxId: 'van-tx-001',
      operationType: 'sale',
      docNo: 'VAN-261210-0001',
      errorMessage: 'Insufficient stock',
      httpStatus: 409,
      attempts: 1,
      quarantineReason: 'non_retryable_http',
    },
    { type: 'body', metatype: ReportOfflineQuarantineDto },
  )) as ReportOfflineQuarantineDto;
  assert.equal(valid.clientTxId, 'van-tx-001');
  assert.equal(valid.operationType, 'sale');

  await assert.rejects(
    () =>
      requestValidationPipe.transform(
        {
          clientTxId: 'van-tx-001',
          operationType: 'sale',
          unexpectedField: 'boom',
        },
        { type: 'body', metatype: ReportOfflineQuarantineDto },
      ),
    (err: unknown) =>
      err instanceof BadRequestException && (err.getResponse() as { code?: string }).code === 'VALIDATION_ERROR',
    'extra fields must be rejected by global validation pipe',
  );

  await assert.rejects(
    () =>
      requestValidationPipe.transform(
        {
          clientTxId: 'van-tx-001',
          operationType: 'invalid_op',
        },
        { type: 'body', metatype: ReportOfflineQuarantineDto },
      ),
    (err: unknown) =>
      err instanceof BadRequestException && (err.getResponse() as { code?: string }).code === 'VALIDATION_ERROR',
    'invalid operationType must be rejected by global validation pipe',
  );
  console.log('  ReportOfflineQuarantineDto validation passed');
}

async function testQuarantineAlertDedupAndFailSoft(): Promise<void> {
  // 1) Dedup per (tenantId, clientTxId) for >= 1 hour
  const calls: Array<{ title: string; message: string; severity: string; metadata?: Record<string, unknown> }> = [];
  const fakeTelegram = {
    sendIncidentAlert: async (title: string, message: string, severity: string, metadata?: Record<string, unknown>) => {
      calls.push({ title, message, severity, metadata });
    },
  } as unknown as TelegramAlertsService;

  const service = new VanOfflineQuarantineAlertService(fakeTelegram);
  const t0 = 1_700_000_000_000;
  const dto: ReportOfflineQuarantineDto = {
    clientTxId: 'tx-quarantine-1',
    operationType: 'collection',
    docNo: 'COL-261210-0001',
    errorMessage: 'Customer account locked <script>',
    httpStatus: 422,
    attempts: 1,
    quarantineReason: 'non_retryable_http',
  };

  const first = await service.reportQuarantine({ tenantId: 'tenant-1', repId: 7, name: 'أحمد' }, dto, { now: t0 });
  assert.deepEqual(first, { ok: true, notified: true, deduplicated: false });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].message.includes('tenant-1'));
  assert.ok(calls[0].message.includes('#7'));
  assert.ok(calls[0].message.includes('tx-quarantine-1'));
  assert.ok(calls[0].message.includes('collection'));
  assert.ok(!calls[0].message.includes('<script>'), 'HTML characters must be escaped');

  // Same tenant + same clientTxId within 1 hour -> deduplicated (no second alert)
  const second = await service.reportQuarantine({ tenantId: 'tenant-1', repId: 7, name: 'أحمد' }, dto, {
    now: t0 + 30 * 60 * 1000,
  });
  assert.deepEqual(second, { ok: true, notified: false, deduplicated: true });
  assert.equal(calls.length, 1);

  // Different tenant with same clientTxId -> NOT deduplicated
  const otherTenant = await service.reportQuarantine({ tenantId: 'tenant-2', repId: 9, name: 'محمود' }, dto, {
    now: t0 + 30 * 60 * 1000,
  });
  assert.deepEqual(otherTenant, { ok: true, notified: true, deduplicated: false });
  assert.equal(calls.length, 2);

  // Same tenant after 1-hour TTL expires -> notifies again
  const afterTtl = await service.reportQuarantine({ tenantId: 'tenant-1', repId: 7, name: 'أحمد' }, dto, {
    now: t0 + VanOfflineQuarantineAlertService.DEDUP_TTL_MS + 1,
  });
  assert.deepEqual(afterTtl, { ok: true, notified: true, deduplicated: false });
  assert.equal(calls.length, 3);

  // 2) Unconfigured real TelegramAlertsService -> succeeds cleanly without failing request
  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChatId = process.env.TELEGRAM_CHAT_ID;
  try {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    const realTelegram = new TelegramAlertsService({} as never);
    const realAlertService = new VanOfflineQuarantineAlertService(realTelegram);
    const res = await realAlertService.reportQuarantine({ tenantId: 'tenant-1', repId: 7, name: 'أحمد' }, dto);
    assert.equal(res.ok, true);
    assert.equal(res.deduplicated, false);
  } finally {
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    if (prevChatId === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevChatId;
  }

  // 3) Telegram rejection -> fail-soft, never fails the HTTP endpoint
  const throwingTelegram = {
    sendIncidentAlert: async () => {
      throw new Error('Telegram API unreachable');
    },
  } as unknown as TelegramAlertsService;
  const resilientService = new VanOfflineQuarantineAlertService(throwingTelegram);
  const softRes = await resilientService.reportQuarantine({ tenantId: 'tenant-1', repId: 7, name: 'أحمد' }, dto);
  assert.deepEqual(softRes, { ok: true, notified: false, deduplicated: false });

  // 4) Controller authenticates via Driver JWT (verifyDriverToken + assertDriverPinChanged) and delegates
  let verifiedHeader = '';
  let pinCheckedRepId = 0;
  const fakeDeliveryRepsService = {
    verifyDriverToken: async (header: string) => {
      verifiedHeader = header;
      return { repId: 15, tenantId: 'tenant-ctrl', accountId: 'acc-1', name: 'سالم', phone: '01000000000' };
    },
    assertDriverPinChanged: async (driver: { repId: number }) => {
      pinCheckedRepId = driver.repId;
    },
  };
  const controllerAlertService = new VanOfflineQuarantineAlertService(fakeTelegram);
  const controller = new VanSalesController(
    {} as never,
    fakeDeliveryRepsService as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    undefined,
    controllerAlertService,
  );
  const ctrlRes1 = await controller.reportOfflineQuarantine('Bearer driver-jwt-token', {
    clientTxId: 'ctrl-tx-1',
    operationType: 'sale',
    errorMessage: 'Conflict 409',
    httpStatus: 409,
  });
  const ctrlRes2 = await controller.reportOfflineQuarantine('Bearer driver-jwt-token', {
    clientTxId: 'ctrl-tx-1',
    operationType: 'sale',
    errorMessage: 'Conflict 409',
    httpStatus: 409,
  });
  assert.equal(verifiedHeader, 'Bearer driver-jwt-token');
  assert.equal(pinCheckedRepId, 15);
  assert.deepEqual(ctrlRes1, { ok: true, notified: true, deduplicated: false });
  assert.deepEqual(ctrlRes2, { ok: true, notified: false, deduplicated: true });

  // 5) Server-side persistence of quarantined_open rows for admin visibility
  //    (inserts on first report, updates on retry, never overwrites resolved rows)
  const storedRows = new Map<string, Record<string, unknown>>();
  const fakeDb = {
    selectFrom: () => {
      const filters: Record<string, unknown> = {};
      const chain = {
        select: () => chain,
        where: (col: string, _op: string, val: unknown) => {
          filters[col] = val;
          return chain;
        },
        executeTakeFirst: async () => storedRows.get(`${filters.tenant_id}::${filters.client_tx_id}`),
      };
      return chain;
    },
    insertInto: () => ({
      values: (val: Record<string, unknown>) => ({
        onConflict: () => ({
          execute: async () => {
            const k = `${val.tenant_id}::${val.client_tx_id}`;
            if (!storedRows.has(k)) storedRows.set(k, { id: storedRows.size + 1, ...val });
          },
        }),
      }),
    }),
    updateTable: () => ({
      set: (patch: Record<string, unknown>) => {
        const filters: Record<string, unknown> = {};
        const chain = {
          where: (col: string, _op: string, val: unknown) => {
            filters[col] = val;
            return chain;
          },
          execute: async () => {
            for (const [k, row] of storedRows.entries()) {
              if (row.tenant_id === filters.tenant_id && row.id === filters.id) {
                storedRows.set(k, { ...row, ...patch });
              }
            }
          },
        };
        return chain;
      },
    }),
  };
  const persistedService = new VanOfflineQuarantineAlertService(fakeTelegram, fakeDb as never);
  await persistedService.reportQuarantine(
    { tenantId: 'tenant-vis', accountId: 'acc-vis', repId: 47, name: 'محمود' },
    {
      clientTxId: 'van_col_stuck_1',
      operationType: 'collection',
      docNo: 'COL-261229-OFF-0021',
      errorMessage: 'يوجد تحصيل مسجل بالفعل',
      customerId: 2925,
      amount: 650,
    },
    { now: t0 },
  );
  const firstStored = storedRows.get('tenant-vis::van_col_stuck_1');
  assert.ok(firstStored, 'quarantined_open row must be persisted for admin visibility');
  assert.equal(firstStored.status, 'quarantined_open');
  assert.equal(firstStored.customer_id, 2925);
  assert.equal(firstStored.amount, 650);

  // Repeat report even within Telegram dedup window refreshes open row metadata
  const secondPersisted = await persistedService.reportQuarantine(
    { tenantId: 'tenant-vis', accountId: 'acc-vis', repId: 47, name: 'محمود' },
    {
      clientTxId: 'van_col_stuck_1',
      operationType: 'collection',
      docNo: 'COL-261229-OFF-0021',
      errorMessage: 'سبب محدث',
      customerId: 2925,
      amount: 650,
    },
    { now: t0 + 1000 },
  );
  assert.deepEqual(secondPersisted, { ok: true, notified: false, deduplicated: true });
  assert.equal(storedRows.get('tenant-vis::van_col_stuck_1')?.reason, 'سبب محدث');

  // Fresh service instance (simulates PM2 / deploy restart with empty RAM cache)
  // still deduplicates via persisted van_quarantine_resolutions within 24h,
  // and alerts again only after the 24h TTL expires.
  const restartedService = new VanOfflineQuarantineAlertService(fakeTelegram, fakeDb as never);
  const afterRestartWithin24h = await restartedService.reportQuarantine(
    { tenantId: 'tenant-vis', accountId: 'acc-vis', repId: 47, name: 'محمود' },
    {
      clientTxId: 'van_col_stuck_1',
      operationType: 'collection',
      docNo: 'COL-261229-OFF-0021',
      errorMessage: 'سبب محدث بعد الريستارت',
      customerId: 2925,
      amount: 650,
    },
    { now: t0 + 60 * 60 * 1000 },
  );
  assert.deepEqual(afterRestartWithin24h, { ok: true, notified: false, deduplicated: true });

  const afterRestartPast24h = await restartedService.reportQuarantine(
    { tenantId: 'tenant-vis', accountId: 'acc-vis', repId: 47, name: 'محمود' },
    {
      clientTxId: 'van_col_stuck_1',
      operationType: 'collection',
      docNo: 'COL-261229-OFF-0021',
      errorMessage: 'تذكير يومي بعد 24 ساعة',
      customerId: 2925,
      amount: 650,
    },
    { now: t0 + VanOfflineQuarantineAlertService.DEDUP_TTL_MS + 1000 },
  );
  assert.deepEqual(afterRestartPast24h, { ok: true, notified: true, deduplicated: false });

  // Once resolved (pending_admin_review), a stale retry report must NOT downgrade it or alert
  storedRows.set('tenant-vis::van_col_stuck_1', {
    ...storedRows.get('tenant-vis::van_col_stuck_1')!,
    status: 'pending_admin_review',
    reason: 'قرار المندوب',
  });
  const staleAfterResolve = await restartedService.reportQuarantine(
    { tenantId: 'tenant-vis', accountId: 'acc-vis', repId: 47, name: 'محمود' },
    {
      clientTxId: 'van_col_stuck_1',
      operationType: 'collection',
      docNo: 'COL-261229-OFF-0021',
      errorMessage: 'محاولة قديمة',
    },
    { now: t0 + 2 * VanOfflineQuarantineAlertService.DEDUP_TTL_MS },
  );
  assert.deepEqual(staleAfterResolve, { ok: true, notified: false, deduplicated: true });
  assert.equal(storedRows.get('tenant-vis::van_col_stuck_1')?.status, 'pending_admin_review');
  assert.equal(storedRows.get('tenant-vis::van_col_stuck_1')?.reason, 'قرار المندوب');

  console.log('  VanOfflineQuarantineAlertService dedup + fail-soft + controller auth + open persistence passed');
}

async function main(): Promise<void> {
  await testNoHardcodedTelegramCredentialsInSaasDiagnostics();
  await testQuarantineDtoValidation();
  await testQuarantineAlertDedupAndFailSoft();
  console.log('van-quarantine-and-telegram-security: all cases passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
