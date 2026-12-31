import 'reflect-metadata';
import * as crypto from 'crypto';
import { strict as assert } from 'node:assert';
import {
  buildErrorFingerprint,
  classifyBackendException,
  classifyDesktopError,
  classifyFrontendError,
  formatSystemErrorDigestHtml,
  formatSystemErrorTelegramHtml,
  resolveChannelLabel,
  sanitizeTelemetryText,
} from '../../src/core/alerts/system-error-classifier.engine';
import { verifyDesktopLicenseHeader } from '../../src/core/alerts/desktop-telemetry-auth.engine';
import { SystemErrorIncidentService } from '../../src/core/alerts/system-error-incident.service';
import type { TelegramAlertsService } from '../../src/core/alerts/telegram-alerts.service';

async function main(): Promise<void> {
  // 1. Backend classification: 5xx & schema mismatch -> report
  assert.equal(classifyBackendException({ status: 500, code: 'INTERNAL_ERROR', path: '/api/sales' }).report, true);
  const schemaMismatch = classifyBackendException({
    status: 500,
    code: 'DB_UNDEFINED_COLUMN',
    pgCode: '42703',
    path: '/api/sales',
  });
  assert.equal(schemaMismatch.report, true);
  assert.equal(schemaMismatch.category, 'db_schema_mismatch');
  assert.equal(schemaMismatch.severity, 'critical');

  // 2. Deploy maintenance 503 excluded; Windows OS policy 58P01 503 reported
  assert.equal(
    classifyBackendException({
      status: 503,
      code: 'maintenance',
      isMaintenancePayload: true,
      path: '/api/sales',
    }).report,
    false,
  );
  assert.equal(
    classifyBackendException({
      status: 503,
      code: 'DB_LIBRARY_BLOCKED_BY_OS_POLICY',
      pgCode: '58P01',
      path: '/api/sales',
    }).report,
    true,
  );

  // 3. Hidden DB & contract code bugs disguised under 400/409/422 -> report
  assert.equal(classifyBackendException({ status: 400, code: 'DB_QUERY_ERROR', path: '/api/products' }).report, true);
  assert.equal(
    classifyBackendException({
      status: 400,
      code: 'DB_INVALID_TEXT_REPRESENTATION',
      pgCode: '22P02',
      path: '/api/sales',
    }).report,
    true,
  );
  assert.equal(
    classifyBackendException({ status: 400, code: 'DB_NOT_NULL_VIOLATION', pgCode: '23502', path: '/api/sales' })
      .report,
    true,
  );
  assert.equal(
    classifyBackendException({ status: 400, code: 'DB_CHECK_VIOLATION', pgCode: '23514', path: '/api/sales' }).report,
    true,
  );
  assert.equal(
    classifyBackendException({
      status: 409,
      code: 'DB_FOREIGN_KEY_NOT_FOUND',
      pgColumn: 'location_id',
      path: '/api/products',
    }).report,
    true,
  );
  assert.equal(
    classifyBackendException({
      status: 400,
      code: 'VALIDATION_ERROR',
      rawErrorMessage: 'property unknownLegacyField should not exist',
      path: '/api/sales',
    }).report,
    true,
  );
  assert.equal(
    classifyBackendException({ status: 422, code: 'LEDGER_POSTING_MISSING', path: '/api/sales' }).report,
    true,
  );

  // 4. Deadlock 40P01 requires repeat threshold = 3
  const deadlock = classifyBackendException({
    status: 409,
    code: 'STOCK_CONFLICT',
    pgCode: '40P01',
    path: '/api/sales',
  });
  assert.equal(deadlock.report, true);
  assert.equal(deadlock.requiresRepeatThreshold, 3);

  // 5. Business/auth refusals & self-telemetry routes excluded
  assert.equal(
    classifyBackendException({ status: 400, code: 'SALE_ITEMS_REQUIRED', path: '/api/sales' }).report,
    false,
  );
  assert.equal(classifyBackendException({ status: 401, code: 'UNAUTHORIZED', path: '/api/sales' }).report, false);
  assert.equal(classifyBackendException({ status: 403, code: 'FORBIDDEN', path: '/api/sales' }).report, false);
  assert.equal(
    classifyBackendException({ status: 404, code: 'PRODUCT_NOT_FOUND', path: '/api/products/1' }).report,
    false,
  );
  assert.equal(
    classifyBackendException({ status: 409, code: 'DB_FOREIGN_KEY_CONFLICT', path: '/api/customers/1' }).report,
    false,
  );
  assert.equal(classifyBackendException({ status: 422, code: 'NO_STOCK', path: '/api/sales' }).report, false);
  assert.equal(classifyBackendException({ status: 429, code: 'HTTP_ERROR', path: '/api/auth/login' }).report, false);
  assert.equal(
    classifyBackendException({ status: 500, code: 'INTERNAL_ERROR', path: '/api/logs/frontend-error' }).report,
    false,
  );

  // 6. Frontend classification: real crashes vs browser noise / stale deploys
  assert.equal(
    classifyFrontendError({
      type: 'app-error-boundary',
      message: 'Cannot read properties of undefined',
      route: '/pos',
    }).report,
    true,
  );
  assert.equal(
    classifyFrontendError({
      type: 'settings-section-error-boundary',
      message: 'TypeError: x is not a function',
      route: '/settings/core',
    }).report,
    true,
  );
  assert.equal(
    classifyFrontendError({ type: 'service-worker-register', message: 'SW eval failed', route: '/' }).report,
    true,
  );
  assert.equal(
    classifyFrontendError({
      type: 'lazy-route-load',
      message: 'Failed to fetch dynamically imported module',
      buildId: 'abc1234',
      currentServerBuildId: 'abc1234',
      isOffline: false,
    }).report,
    true,
  );
  assert.equal(classifyFrontendError({ message: 'Script error.' }).report, false);
  assert.equal(classifyFrontendError({ message: 'ResizeObserver loop limit exceeded' }).report, false);
  assert.equal(classifyFrontendError({ message: 'AbortError: The user aborted a request' }).report, false);
  assert.equal(
    classifyFrontendError({ message: 'boom', stack: 'at chrome-extension://abcdef/content.js:1:1' }).report,
    false,
  );
  assert.equal(
    classifyFrontendError({ type: 'unhandledrejection', message: 'Forbidden', apiStatus: 403 }).report,
    false,
  );
  assert.equal(
    classifyFrontendError({
      type: 'unhandledrejection',
      message: 'Offline',
      apiStatus: 0,
      apiCode: 'network_error',
    }).report,
    false,
  );
  assert.equal(
    classifyFrontendError({ type: 'unhandledrejection', message: 'Server 500', apiStatus: 500 }).report,
    false,
  );
  assert.equal(
    classifyFrontendError({ type: 'unhandledrejection', message: 'Bad Gateway', apiStatus: 502 }).report,
    true,
  );
  assert.equal(
    classifyFrontendError({
      type: 'lazy-route-load',
      message: 'Failed to fetch dynamically imported module',
      buildId: 'old111',
      currentServerBuildId: 'new222',
    }).report,
    false,
  );
  assert.equal(
    classifyFrontendError({
      type: 'lazy-route-load',
      message: 'Failed to fetch dynamically imported module',
      isOffline: true,
    }).report,
    false,
  );
  assert.equal(
    classifyFrontendError({
      message: 'TypeError: x',
      route: '/store/shop1',
      userAgent: 'Mozilla/5.0 (compatible; Googlebot/2.1)',
    }).report,
    false,
  );

  // 7. Electron desktop classification: print code bugs vs hardware noise, renderer exits
  assert.equal(classifyDesktopError({ source: 'electron_print_code', message: 'Invalid print document' }).report, true);
  assert.equal(
    classifyDesktopError({ source: 'electron_print_code', message: 'Connection timeout while kicking cash drawer' })
      .report,
    false,
  );
  assert.equal(
    classifyDesktopError({ source: 'electron_print_code', message: 'Print failed: Printer not found' }).report,
    false,
  );
  assert.equal(
    classifyDesktopError({
      source: 'electron_renderer',
      type: 'render-process-gone',
      message: 'reason=clean-exit, exitCode=0',
    }).report,
    false,
  );
  assert.equal(
    classifyDesktopError({
      source: 'electron_renderer',
      type: 'render-process-gone',
      message: 'reason=crashed, exitCode=139',
    }).report,
    true,
  );
  assert.equal(
    classifyDesktopError({
      source: 'electron_renderer',
      type: 'did-fail-load',
      message: 'code=-3 (ERR_ABORTED)',
    }).report,
    false,
  );

  // 8. Fingerprinting stability across dynamic IDs + HTML escaping & secret redaction
  const fp1 = buildErrorFingerprint({
    source: 'online_backend',
    category: 'server_5xx',
    route: 'POST /api/sales/4421',
    errorCode: 'INTERNAL_ERROR',
    message: 'Failed on invoice INV-261229-0001 for id 9832',
    topFrames: ['at SalesService.create (/dist/sales.service.js:120:15)'],
  });
  const fp2 = buildErrorFingerprint({
    source: 'online_backend',
    category: 'server_5xx',
    route: 'POST /api/sales/9988',
    errorCode: 'INTERNAL_ERROR',
    message: 'Failed on invoice INV-261229-0099 for id 1234',
    topFrames: ['at SalesService.create (/dist/sales.service.js:120:15)'],
  });
  assert.equal(fp1, fp2);

  const html = formatSystemErrorTelegramHtml({
    incident: {
      fingerprint: 'electron_renderer:react_crash:abcdef123456',
      source: 'electron_renderer',
      channelLabel: resolveChannelLabel('electron_renderer'),
      category: 'react_crash',
      severity: 'critical',
      title: 'FashionGroupEditorCard @ /products',
      errorCode: 'app-error-boundary',
      message: sanitizeTelemetryText('Cannot render <FashionModal> when token=secret_xyz123 and qty < 0'),
      topFrames: ['at <Anonymous> (assets/Products.js:10:2)'],
      componentFrames: ['FashionGroupEditorCard', 'ProductModal'],
      route: '/products',
      buildId: '1.1.46',
      platform: 'electron',
      runtimeMode: 'standalone',
      tenantName: 'محل ملابس النور',
      activityType: 'fashion',
      machineId: 'ABCD-1234-EFGH',
      userSummary: 'ahmed (cashier)',
      occurredAtIso: '2026-12-29T10:00:00.000Z',
    },
    occurrenceCount: 1,
    affectedTenantsCount: 1,
  });
  assert.ok(html.includes('إلكترون أوفلاين — خطأ واجهة'));
  assert.ok(html.includes('[Z-ERP BUG TICKET]'));
  assert.ok(html.includes('&lt;FashionModal&gt;'));
  assert.ok(html.includes('&lt;Anonymous&gt;'));
  assert.ok(!html.includes('secret_xyz123'));
  assert.ok(html.includes('[REDACTED]'));

  // 9. Ed25519 license verification for Electron desktop telemetry
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const payloadObj = {
    machineId: 'AAAA-BBBB-CCCC-DDDD',
    customerName: 'عميل ملابس 1',
    plan: 'enterprise',
    issuedAt: '2026-12-29T00:00:00.000Z',
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sigB64 = crypto.sign(null, Buffer.from(payloadB64, 'utf8'), privateKey).toString('base64url');
  const signedCode = `${payloadB64}.${sigB64}`;

  const valid = verifyDesktopLicenseHeader(signedCode, { publicKeyOverride: pubPem });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.machineId, 'AAAA-BBBB-CCCC-DDDD');
    assert.equal(valid.customerName, 'عميل ملابس 1');
  }
  const tamperedSig = `${sigB64[0] === 'A' ? 'B' : 'A'}${sigB64.slice(1)}`;
  assert.deepEqual(verifyDesktopLicenseHeader(`${payloadB64}.${tamperedSig}`, { publicKeyOverride: pubPem }), {
    ok: false,
    reason: 'invalid_signature',
  });
  assert.deepEqual(
    verifyDesktopLicenseHeader(signedCode, {
      publicKeyOverride: pubPem,
      blockedMachinesRaw: 'AAAA-BBBB-CCCC-DDDD',
    }),
    { ok: false, reason: 'blocked' },
  );
  assert.deepEqual(verifyDesktopLicenseHeader(undefined, { publicKeyOverride: pubPem }), {
    ok: false,
    reason: 'missing',
  });

  // 10. Noise control: 100 identical hits -> 1 initial + 1 burst escalation, never 100 messages
  const prevMode = process.env.APP_MODE;
  process.env.APP_MODE = 'CLOUD_SAAS';
  try {
    const sent: string[] = [];
    const telegramStub = {
      sendRawHtmlMessage: async (msgHtml: string) => {
        sent.push(msgHtml);
        return { ok: true };
      },
    } as unknown as TelegramAlertsService;

    let fakeNow = Date.parse('2026-12-29T10:00:00.000Z');
    const svc = new SystemErrorIncidentService(undefined, telegramStub, () => fakeNow);

    for (let i = 0; i < 100; i += 1) {
      fakeNow += 500;
      await svc.recordFrontendError({
        type: 'app-error-boundary',
        message: `Cannot read properties of undefined on item #${i}`,
        route: '/pos',
        buildId: 'b100',
        tenantId: 'tenant-fashion-1',
      });
    }
    assert.equal(sent.length, 2, '100 identical errors must produce only 1 initial alert + 1 burst escalation');
    assert.ok(sent[0].includes('أونلاين — خطأ شاشة'));
    assert.ok(sent[1].includes('تصعيد فوري'));

    // Blast-radius escalation across 3 distinct tenants
    const sentMulti: string[] = [];
    const svcMulti = new SystemErrorIncidentService(
      undefined,
      {
        sendRawHtmlMessage: async (msgHtml: string) => {
          sentMulti.push(msgHtml);
          return { ok: true };
        },
      } as unknown as TelegramAlertsService,
      () => fakeNow,
    );
    for (const tenantId of ['shop-1', 'shop-2', 'shop-3']) {
      fakeNow += 10_000;
      await svcMulti.recordBackendError({
        status: 500,
        code: 'INTERNAL_ERROR',
        message: 'Null pointer in checkout',
        method: 'POST',
        path: '/api/sales',
        tenantId,
      });
    }
    assert.equal(sentMulti.length, 2);
    assert.ok(sentMulti[1].includes('3 عملاء مختلفين'));
  } finally {
    if (prevMode === undefined) delete process.env.APP_MODE;
    else process.env.APP_MODE = prevMode;
  }

  // INV-ERROR-ALERT-VERSION: 4h digest names client build + first frame.
  const digest = formatSystemErrorDigestHtml([
    {
      channelLabel: 'أونلاين (فان) — خطأ شاشة',
      route: '/van-sales',
      errorCode: 'window.error',
      sampleMessage: 'Maximum call stack size exceeded.',
      suppressedCount: 1,
      totalCount: 2,
      affectedTenantsCount: 1,
      lastTenantName: null,
      fingerprint: 'fp1',
      buildId: 'v1.1.54 (b775d91)',
      sampleStack: 'RangeError: Maximum call stack\n    at onFocus (decimal-input.tsx:10)',
    },
  ]);
  assert.ok(digest.includes('v1.1.54 (b775d91)'), 'digest must name client version/build');
  assert.ok(digest.includes('decimal-input'), 'digest must carry first stack frame');

  console.log('system-error-telemetry.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
