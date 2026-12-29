'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DesktopErrorTelemetry,
  isReportablePrintCodeBug,
  sanitizeText,
} = require('../frontend/electron/desktop-error-telemetry.cjs');

test('DesktopErrorTelemetry survives corrupted NDJSON line and preserves concurrent writes on flush', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-elec-telemetry-'));
  try {
    let now = Date.parse('2026-12-29T12:00:00.000Z');
    const telemetry = new DesktopErrorTelemetry({
      getLogsDir: () => tmpDir,
      getAppVersion: () => '1.1.46',
      readLicenseCode: () => 'SIGNED_PAYLOAD_BASE64.SIGNED_SIGNATURE_BASE64',
      getRuntimeConfig: () => ({ runtimeMode: 'standalone', serverUrl: null, port: 3001 }),
      nowFn: () => now,
    });

    assert.equal(
      telemetry.record({
        source: 'electron_main',
        type: 'uncaughtException',
        message: 'Crash with password=supersecret123',
        route: 'electron:main',
      }),
      true,
    );

    // Duplicate within 15 minutes is deduped locally.
    assert.equal(
      telemetry.record({
        source: 'electron_main',
        type: 'uncaughtException',
        message: 'Crash with password=supersecret123',
        route: 'electron:main',
      }),
      false,
    );

    // Simulate power loss leaving a half-written trailing line on disk.
    fs.appendFileSync(telemetry.getQueuePath(), '{"eventId":"broken-partial', 'utf8');

    // Captive portal returning HTML must NOT prune the queue.
    const portalRes = await telemetry.flushOnce({
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: { get: () => 'text/html' },
        text: async () => '<html>Login to WiFi</html>',
      }),
    });
    assert.equal(portalRes.ok, false);
    assert.equal(fs.existsSync(telemetry.getQueuePath()), true);

    // Real Cloud SaaS JSON ack prunes acknowledged event while keeping a concurrent event written mid-flight.
    const receivedBatches = [];
    const okRes = await telemetry.flushOnce({
      fetchFn: async (url, init) => {
        assert.equal(url, 'https://app.zsystemai.com/api/logs/desktop-errors');
        assert.equal(init.headers['X-ZS-License'], 'SIGNED_PAYLOAD_BASE64.SIGNED_SIGNATURE_BASE64');
        const body = JSON.parse(init.body);
        receivedBatches.push(body);
        assert.ok(!body.events[0].message.includes('supersecret123'));
        assert.ok(body.events[0].message.includes('[REDACTED]'));

        // Simulate a brand new error written while HTTP request is in-flight.
        now += 1000;
        telemetry.record({
          source: 'electron_db',
          type: 'pg-crash',
          message: 'Concurrent DB failure',
          route: 'electron:postgres',
        });

        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ ok: true, acceptedIds: [body.events[0].eventId] }),
        };
      },
    });

    assert.equal(okRes.ok, true);
    assert.equal(okRes.flushed, 1);
    assert.equal(okRes.remaining, 1);
    assert.equal(receivedBatches.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('lan_client flushes to shop lan_server relay without requiring a local license', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-elec-lan-'));
  try {
    const telemetry = new DesktopErrorTelemetry({
      getLogsDir: () => tmpDir,
      getAppVersion: () => '1.1.46',
      readLicenseCode: () => null,
      getRuntimeConfig: () => ({ runtimeMode: 'lan_client', serverUrl: 'http://192.168.1.10:3001', port: 3001 }),
    });

    telemetry.record({
      source: 'electron_renderer',
      type: 'render-process-gone',
      message: 'reason=crashed, exitCode=139',
    });

    let capturedUrl = '';
    const res = await telemetry.flushOnce({
      fetchFn: async (url, init) => {
        capturedUrl = url;
        assert.equal(init.headers['X-ZS-License'], undefined);
        const body = JSON.parse(init.body);
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          text: async () => JSON.stringify({ ok: true, acceptedIds: [body.events[0].eventId] }),
        };
      },
    });

    assert.equal(res.ok, true);
    assert.equal(capturedUrl, 'http://192.168.1.10:3001/api/logs/desktop-lan-relay');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('print classifier separates internal print code bugs from hardware/spooler noise', () => {
  assert.equal(isReportablePrintCodeBug('Invalid print document'), true);
  assert.equal(isReportablePrintCodeBug('TypeError: Cannot read properties of undefined'), true);
  assert.equal(isReportablePrintCodeBug('Connection timeout'), false);
  assert.equal(isReportablePrintCodeBug('Print failed'), false);
  assert.equal(isReportablePrintCodeBug('Printer not found'), false);
  assert.ok(!sanitizeText('Bearer abc123xyz').includes('abc123xyz'));
});
