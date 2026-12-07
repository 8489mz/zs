/**
 * Silent Windows HTML print endpoints (bridge-server.js).
 * Headless Node has no rendering engine, so print-windows must answer 501
 * naming the missing Electron capability. Pins the routing + error contract,
 * NOT actual Windows printing (that needs the C# exe / Electron tray on a PC).
 * Run with the bridge stopped (the test binds 127.0.0.1:18181 itself):
 *   node --test test/windows-print.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Isolate bridge-config.json in a temporary file and bind an ephemeral port
// so tests never collide with a live z-systems-bridge.exe on 18181 or touch real config.
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-bridge-test-'));
const tempConfigPath = path.join(tempDir, 'bridge-config.json');
process.env.ZS_BRIDGE_CONFIG_PATH = tempConfigPath;
process.env.ZS_BRIDGE_PORT = '0';

const { server } = require('../src/server/bridge-server');

function request(method, path, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 18181;
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: payload
        ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
        : {},
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(data) }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test.before(async () => {
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

test('print-windows rejects an empty document with 400', async () => {
  const res = await request('POST', '/api/printer/print-windows', { html: '   ' });
  assert.equal(res.status, 400);
  assert.equal(res.json.success, false);
  assert.match(res.json.error, /HTML/);
});

test('print-windows in headless Node answers 501 naming the Electron capability', async () => {
  const res = await request('POST', '/api/printer/print-windows', {
    html: '<html><body>receipt</body></html>',
    deviceName: 'EPSON WF-C5290BA',
    pageSize: 'A4',
  });
  assert.equal(res.status, 501);
  assert.equal(res.json.success, false);
  assert.match(res.json.error, /Electron/);
});

test('printer list answers with either a printers array or a clear capability error', async () => {
  const res = await request('GET', '/api/printer/list');
  assert.equal(typeof res.json.success, 'boolean');
  if (res.json.success) {
    assert.ok(Array.isArray(res.json.printers));
  } else {
    // Non-Windows headless host: the error must name the missing capability.
    assert.equal(typeof res.json.error, 'string');
    assert.ok(res.json.error.length > 0);
    if (process.platform !== 'win32') {
      assert.match(res.json.error, /Electron/);
    }
  }
});

test('health still answers ONLINE and includes machine identity & local printer config metadata', async () => {
  const res = await request('GET', '/health');
  assert.equal(res.status, 200);
  assert.equal(res.json.status, 'ONLINE');
  assert.equal(res.json.supportsLocalPrinterConfig, true);
  assert.equal(typeof res.json.deviceId, 'string');
  assert.ok(res.json.deviceId.length > 0);
  assert.equal(typeof res.json.machineName, 'string');
  assert.equal(typeof res.json.printers, 'object');
});

test('machine-local printer config persists per PC, overrides stale deviceName by role, and isolates barcode', async () => {
  // 1. Save machine-local printers on this PC
  const saveRes = await request('POST', '/api/printer/config', {
    cashier: 'Xprinter XP-80C',
    barcode: '',
    document: 'HP LaserJet Pro',
    receiptWidthMm: 58,
  });
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.json.success, true);
  assert.equal(saveRes.json.printers.configured, true);
  assert.equal(saveRes.json.printers.cashier, 'Xprinter XP-80C');
  assert.equal(saveRes.json.printers.barcode, '');
  assert.equal(saveRes.json.printers.document, 'HP LaserJet Pro');
  assert.equal(saveRes.json.printers.receiptWidthMm, 58);

  // 2. GET /api/printer/config reflects persisted values
  const getRes = await request('GET', '/api/printer/config');
  assert.equal(getRes.status, 200);
  assert.equal(getRes.json.printers.cashier, 'Xprinter XP-80C');
  assert.equal(getRes.json.printers.receiptWidthMm, 58);
  assert.ok(fs.existsSync(tempConfigPath));

  // 3. Even if another PC's stale cloud deviceName is sent, role='cashier' resolves THIS PC's printer
  const cashierPrintRes = await request('POST', '/api/printer/print-windows', {
    html: '<html><body>receipt</body></html>',
    role: 'cashier',
    deviceName: 'Other-Machine-Printer-XP-Q200',
    pageSize: 'receipt',
  });
  assert.equal(cashierPrintRes.status, 501);
  assert.equal(cashierPrintRes.json.resolvedPrinter, 'Xprinter XP-80C');

  // 4. role='barcode' must NEVER fall back to the cashier printer when barcode is empty
  const barcodePrintRes = await request('POST', '/api/printer/print-windows', {
    html: '<html><body>barcode</body></html>',
    role: 'barcode',
    deviceName: 'Other-Machine-Barcode',
    pageSize: 'auto',
  });
  assert.equal(barcodePrintRes.status, 400);
  assert.equal(barcodePrintRes.json.success, false);
  assert.match(barcodePrintRes.json.error, /باركود/);

  // 5. Partial update adds barcode printer without erasing cashier/document printers
  const partialRes = await request('POST', '/api/printer/config', {
    barcode: 'Xprinter XP-246B',
  });
  assert.equal(partialRes.status, 200);
  assert.equal(partialRes.json.printers.cashier, 'Xprinter XP-80C');
  assert.equal(partialRes.json.printers.barcode, 'Xprinter XP-246B');
  assert.equal(partialRes.json.printers.document, 'HP LaserJet Pro');

  const barcodeReadyRes = await request('POST', '/api/printer/print-windows', {
    html: '<html><body>barcode</body></html>',
    role: 'barcode',
    pageSize: 'auto',
  });
  assert.equal(barcodeReadyRes.status, 501);
  assert.equal(barcodeReadyRes.json.resolvedPrinter, 'Xprinter XP-246B');
});
