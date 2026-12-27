/*
 * Behaviour of the two Electron helpers, run with node (no Electron):
 * install secrets survive an unreadable file, and both application
 * windows get the same settings and navigation rules.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const ELECTRON = path.resolve(__dirname, '../../../frontend/electron');
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plain .cjs helper under test
const { loadOrCreateSecrets } = require(path.join(ELECTRON, 'install-secrets.cjs'));
// eslint-disable-next-line @typescript-eslint/no-require-imports -- plain .cjs helper under test
const security = require(path.join(ELECTRON, 'window-security.cjs'));

const vault = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (text: string) => Buffer.from(`enc:${text}`),
  decryptString: (data: Buffer) => {
    const text = data.toString();
    if (!text.startsWith('enc:')) throw new Error('cannot decrypt');
    return text.slice(4);
  },
});
const logs: string[] = [];
const log = { error: (message: string) => logs.push(message) };
const asideFiles = (dir: string) => fs.readdirSync(dir).filter((n) => n.startsWith('secrets.unreadable-'));

function testSecrets(): void {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-secrets-'));
  const file = path.join(dataDir, 'secrets.json');
  const load = (safeStorage = vault()) => loadOrCreateSecrets({ dataDir, safeStorage, log });
  try {
    const first = load();
    assert.match(first.sessionSecret, /^[a-f0-9]{64}$/);
    assert.match(first.developerMasterPassword, /^[a-f0-9]{48}$/);
    assert.ok(!fs.readFileSync(file, 'utf8').includes(first.sessionSecret), 'stored encrypted');
    assert.deepEqual(load(), first, 'second start reads the same secrets');
    assert.ok(!fs.existsSync(`${file}.tmp`), 'atomic write leaves no temporary file');

    // Legacy plain file is read and re-saved encrypted; missing keys are added.
    fs.writeFileSync(file, JSON.stringify({ sessionSecret: 'old-session', csrfSecret: 'old-csrf' }));
    const upgraded = load();
    assert.equal(upgraded.sessionSecret, 'old-session');
    assert.ok(upgraded.developerMasterPassword);
    assert.equal(asideFiles(dataDir).length, 0);

    for (const [content, safeStorage] of [
      ['{ broken', vault()],
      [JSON.stringify({ encrypted: Buffer.from('other-user').toString('base64') }), vault()],
    ] as const) {
      for (const name of asideFiles(dataDir)) fs.rmSync(path.join(dataDir, name));
      fs.writeFileSync(file, content);
      const fresh = load(safeStorage);
      assert.match(fresh.sessionSecret, /^[a-f0-9]{64}$/, 'the shop still opens');
      const kept = asideFiles(dataDir);
      assert.equal(kept.length, 1);
      assert.equal(fs.readFileSync(path.join(dataDir, kept[0]), 'utf8'), content, 'original preserved');
    }
    assert.ok(logs.some((line) => line.includes('secrets.unreadable-')));

    // Encryption service unavailable at one start: nothing is touched, the next start reads it again.
    for (const name of asideFiles(dataDir)) fs.rmSync(path.join(dataDir, name));
    fs.rmSync(file);
    const original = load();
    const onDisk = fs.readFileSync(file, 'utf8');
    const temporary = load(vault(false));
    assert.notEqual(temporary.sessionSecret, original.sessionSecret);
    assert.equal(fs.readFileSync(file, 'utf8'), onDisk, 'file left untouched');
    assert.equal(asideFiles(dataDir).length, 0);
    assert.deepEqual(load(), original, 'the original secrets come back');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

function testWindows(): void {
  const prefs = security.appWebPreferences({ port: 3001 });
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.ok(prefs.preload.endsWith('preload.cjs'));

  const app = 'file:///C:/app/dist/index.html#/pos';
  assert.equal(security.isAllowedNavigation('file:///C:/app/dist/index.html#/sales', app, false), true);
  assert.equal(security.isAllowedNavigation('file:///C:/other.html', app, false), false);
  assert.equal(security.isAllowedNavigation('https://example.com/', app, false), false);
  assert.equal(security.isAllowedNavigation('http://127.0.0.1:5173/#/pos', app, true), true);
  assert.equal(security.isAllowedNavigation('http://127.0.0.1:5173/#/pos', app, false), false);

  const opened: string[] = [];
  let openHandler: (details: { url: string }) => { action: string } = () => ({ action: 'allow' });
  const listeners: Record<string, (event: { preventDefault(): void }, arg: unknown) => void> = {};
  security.guardAppWindow(
    {
      webContents: {
        setWindowOpenHandler: (handler: typeof openHandler) => (openHandler = handler),
        on: (name: string, listener: (typeof listeners)[string]) => (listeners[name] = listener),
        getURL: () => app,
      },
    },
    { shell: { openExternal: async (url: string) => void opened.push(url) }, log },
  );
  assert.equal(openHandler({ url: 'https://example.com/a' }).action, 'deny');
  assert.equal(openHandler({ url: 'file:///C:/x.html' }).action, 'deny');
  assert.equal(openHandler({ url: 'about:blank' }).action, 'allow');
  let prevented = 0;
  listeners['will-navigate']({ preventDefault: () => (prevented += 1) }, 'https://example.com/b');
  assert.equal(prevented, 1);
  assert.deepEqual(opened, ['https://example.com/a', 'https://example.com/b']);
}

testSecrets();
testWindows();
console.log('electron-secrets-window.spec: ok');
