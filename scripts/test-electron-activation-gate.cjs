#!/usr/bin/env node
/**
 * Executable tests for the ASAR-packed Electron activation gate and AES-256-GCM
 * encrypted Activation Studio keystore (runs via `node --test`).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const activationGate = require(path.join(ROOT, 'frontend/electron/activation-gate.cjs'));

async function loadKeystore() {
  return import(pathToFileURL(path.join(ROOT, 'tools/activation-studio/crypto-keystore.mjs')).href);
}

test('AES-256-GCM encrypted keystore rejects paths inside repo, hides plaintext PEM, and decrypts only with right password', async () => {
  const ks = await loadKeystore();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-keystore-test-'));
  const keyFile = path.join(tempDir, 'activation-private.enc.zskey');
  const pubTs = path.join(tempDir, 'activation-public-key.ts');
  const pubCjs = path.join(tempDir, 'activation-public-key.cjs');

  try {
    assert.throws(
      () => ks.assertPathOutsideRepo(path.join(ROOT, 'secret.zskey'), ROOT),
      /ممنوع حفظ المفتاح الخاص داخل مجلد المشروع/,
    );

    const created = ks.generateEncryptedKeypair({
      privateOut: keyFile,
      passphrase: 'StrongOwnerPassword!2026',
      publicKeyFile: pubTs,
      electronPublicKeyFile: pubCjs,
      repoRoot: ROOT,
    });

    assert.equal(fs.existsSync(created.privatePath), true);
    const rawOnDisk = fs.readFileSync(keyFile, 'utf8');
    assert.ok(!rawOnDisk.includes('BEGIN PRIVATE KEY'), 'plaintext private key must NEVER be written to disk');
    assert.ok(rawOnDisk.includes('aes-256-gcm'), 'keystore must record AES-256-GCM cipher');

    assert.throws(
      () => ks.decryptKeystoreFile(keyFile, 'WrongPassword123'),
      /كلمة السر غير صحيحة/,
    );

    const unlocked = ks.decryptKeystoreFile(keyFile, 'StrongOwnerPassword!2026');
    assert.equal(unlocked.encrypted, true);
    assert.equal(unlocked.privateKey.asymmetricKeyType, 'ed25519');
    assert.equal(unlocked.publicKeyFingerprint, created.publicKeyFingerprint);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Electron pre-boot gate blocks fresh/enforced installs, hands off legacy DBs, bypasses LAN client, and unlocks on valid Ed25519 code', async () => {
  const ks = await loadKeystore();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-el-gate-test-'));
  const keyFile = path.join(tempDir, 'key.enc.zskey');
  const pubTs = path.join(tempDir, 'pub.ts');
  const pubCjs = path.join(tempDir, 'pub.cjs');
  const freshDataDir = path.join(tempDir, 'fresh-data');
  const legacyDataDir = path.join(tempDir, 'legacy-data');
  const enforcedDataDir = path.join(tempDir, 'enforced-data');
  const licFile = path.join(tempDir, 'license.zslic');

  fs.mkdirSync(freshDataDir, { recursive: true });
  fs.mkdirSync(legacyDataDir, { recursive: true });
  fs.mkdirSync(enforcedDataDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDataDir, 'PG_VERSION'), '16\n');
  fs.writeFileSync(path.join(enforcedDataDir, 'PG_VERSION'), '16\n');
  fs.writeFileSync(path.join(enforcedDataDir, '.enforced-install'), '{"enforcedSince":"2026-12-26"}');

  const prevLic = process.env.ZS_LICENSE_FILE;
  const prevPub = process.env.ACTIVATION_PUBLIC_KEY;
  const prevEnf = process.env.ACTIVATION_ENFORCED;

  try {
    const created = ks.generateEncryptedKeypair({
      privateOut: keyFile,
      passphrase: 'StrongOwnerPassword!2026',
      publicKeyFile: pubTs,
      electronPublicKeyFile: pubCjs,
      repoRoot: ROOT,
    });
    const { privateKey } = ks.decryptKeystoreFile(keyFile, 'StrongOwnerPassword!2026');

    process.env.ZS_LICENSE_FILE = licFile;
    process.env.ACTIVATION_PUBLIC_KEY = created.publicPem;
    process.env.ACTIVATION_ENFORCED = 'true';

    // 1) LAN client bypasses local file gate
    const lanRes = activationGate.evaluatePreBootGate({
      postgresDataDir: freshDataDir,
      isPackaged: false,
      runtimeMode: 'lan_client',
    });
    assert.equal(lanRes.allowed, true);
    assert.equal(lanRes.mode, 'bypass');

    // 2) Brand-new fresh install -> blocked immediately!
    const freshRes = activationGate.evaluatePreBootGate({
      postgresDataDir: freshDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
    });
    assert.equal(freshRes.allowed, false);
    assert.equal(freshRes.mode, 'activation_required');
    assert.ok(freshRes.requestCode.startsWith('ZSR1-'));

    // 3) Enforced install with .enforced-install marker -> blocked immediately!
    const enfRes = activationGate.evaluatePreBootGate({
      postgresDataDir: enforcedDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
    });
    assert.equal(enfRes.allowed, false);
    assert.equal(enfRes.mode, 'activation_required');

    // 4) Pre-enforcement legacy DB (PG_VERSION without .enforced-install) -> handed off to backend safely!
    const legRes = activationGate.evaluatePreBootGate({
      postgresDataDir: legacyDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
    });
    assert.equal(legRes.allowed, true);
    assert.equal(legRes.legacyPreEnforcementDb, true);
    assert.equal(legRes.mode, 'legacy_handoff');

    // 5) Bad code rejected
    const badRes = activationGate.activateInElectronGate('bad-code', { isPackaged: false });
    assert.equal(badRes.ok, false);

    // 6) Valid ZSR1 -> signed Ed25519 activation code -> persists license.zslic -> gate unlocks!
    const fp = activationGate.getMachineFingerprint();
    const decoded = ks.decodeDeviceRequestCode(fp.requestCode);
    const { activationCode } = ks.signDesktopLicense({
      privateKey,
      requestCode: decoded && decoded.presentCount >= 2 ? fp.requestCode : undefined,
      machineId: fp.machineId,
      customerName: 'عميل تجربة',
      expiresAt: null,
    });

    const actRes = activationGate.activateInElectronGate(activationCode, { isPackaged: false });
    assert.equal(actRes.ok, true);
    assert.equal(fs.existsSync(licFile), true);

    const postActRes = activationGate.evaluatePreBootGate({
      postgresDataDir: freshDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
    });
    assert.equal(postActRes.allowed, true);
    assert.equal(postActRes.mode, 'licensed');
  } finally {
    if (prevLic === undefined) delete process.env.ZS_LICENSE_FILE;
    else process.env.ZS_LICENSE_FILE = prevLic;
    if (prevPub === undefined) delete process.env.ACTIVATION_PUBLIC_KEY;
    else process.env.ACTIVATION_PUBLIC_KEY = prevPub;
    if (prevEnf === undefined) delete process.env.ACTIVATION_ENFORCED;
    else process.env.ACTIVATION_ENFORCED = prevEnf;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Dual-mirror license persistence survives Windows ProgramData wipe, auto-heals missing mirrors, rejects foreign copies, and keeps runtime/data empty for initdb', async () => {
  const ks = await loadKeystore();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-dual-mirror-test-'));
  const keyFile = path.join(tempDir, 'key.enc.zskey');
  const pubTs = path.join(tempDir, 'pub.ts');
  const pubCjs = path.join(tempDir, 'pub.cjs');
  const installRuntimeDir = path.join(tempDir, 'D_ZSystems', 'runtime');
  const installDataDir = path.join(installRuntimeDir, 'data');
  const installLicenseDir = path.join(installRuntimeDir, 'license');
  const programDataDir = path.join(tempDir, 'C_ProgramData');
  const appDataDir = path.join(tempDir, 'C_AppData');
  const homeDir = path.join(tempDir, 'C_Home');

  fs.mkdirSync(installDataDir, { recursive: true });
  fs.mkdirSync(programDataDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const installLicPath = path.join(installLicenseDir, 'license.zslic');
  const programDataLicPath = path.join(programDataDir, 'ZSystems', 'license.zslic');
  const licenseOptions = {
    platform: 'win32',
    installLicenseDir,
    programDataDir,
    appDataDir,
    homeDir,
  };

  const prevLic = process.env.ZS_LICENSE_FILE;
  const prevDir = process.env.ZS_LICENSE_DIR;
  const prevPub = process.env.ACTIVATION_PUBLIC_KEY;
  const prevEnf = process.env.ACTIVATION_ENFORCED;

  try {
    delete process.env.ZS_LICENSE_FILE;
    delete process.env.ZS_LICENSE_DIR;
    const created = ks.generateEncryptedKeypair({
      privateOut: keyFile,
      passphrase: 'StrongOwnerPassword!2026',
      publicKeyFile: pubTs,
      electronPublicKeyFile: pubCjs,
      repoRoot: ROOT,
    });
    const { privateKey } = ks.decryptKeystoreFile(keyFile, 'StrongOwnerPassword!2026');
    process.env.ACTIVATION_PUBLIC_KEY = created.publicPem;
    process.env.ACTIVATION_ENFORCED = 'true';

    const fp = activationGate.getMachineFingerprint();
    const decoded = ks.decodeDeviceRequestCode(fp.requestCode);
    const { activationCode } = ks.signDesktopLicense({
      privateKey,
      requestCode: decoded && decoded.presentCount >= 2 ? fp.requestCode : undefined,
      machineId: fp.machineId,
      customerName: 'عميل المرآة المزدوجة',
      expiresAt: null,
    });

    // 1) Activating writes BOTH runtime/license/license.zslic AND ProgramData\ZSystems\license.zslic
    // while leaving runtime/data 100% empty so PostgreSQL initdb never fails on first boot.
    const actRes = activationGate.activateInElectronGate(activationCode, { isPackaged: false, licenseOptions });
    assert.equal(actRes.ok, true);
    assert.equal(fs.existsSync(installLicPath), true, 'install mirror must be created on activation');
    assert.equal(fs.existsSync(programDataLicPath), true, 'ProgramData mirror must be created on activation');
    assert.deepEqual(fs.readdirSync(installDataDir), [], 'runtime/data must remain empty before initdb');

    // 2) Simulate Windows reinstall wiping C:\ProgramData\ZSystems\license.zslic:
    // Gate unlocks from D:\ZSystems\runtime\license\license.zslic AND auto-heals ProgramData!
    fs.rmSync(programDataLicPath, { force: true });
    assert.equal(fs.existsSync(programDataLicPath), false);
    const afterWinReinstall = activationGate.evaluatePreBootGate({
      postgresDataDir: installDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
      licenseOptions,
    });
    assert.equal(afterWinReinstall.allowed, true);
    assert.equal(afterWinReinstall.mode, 'licensed');
    assert.equal(fs.existsSync(programDataLicPath), true, 'ProgramData mirror must self-heal after Windows reinstall');

    // 3) Simulate legacy upgraded customer (only ProgramData exists, runtime/license missing):
    // Gate unlocks from ProgramData AND auto-heals D:\ZSystems\runtime\license\license.zslic!
    fs.rmSync(installLicPath, { force: true });
    assert.equal(fs.existsSync(installLicPath), false);
    const afterUpgrade = activationGate.evaluatePreBootGate({
      postgresDataDir: installDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
      licenseOptions,
    });
    assert.equal(afterUpgrade.allowed, true);
    assert.equal(afterUpgrade.mode, 'licensed');
    assert.equal(fs.existsSync(installLicPath), true, 'install mirror must self-heal from ProgramData on upgrade');

    // 4) Corrupted install mirror falls back to valid ProgramData mirror AND repairs install mirror.
    fs.writeFileSync(installLicPath, '{"activationCode":"corrupted.invalidtoken0000000000000000"}', 'utf8');
    const afterCorruption = activationGate.evaluatePreBootGate({
      postgresDataDir: installDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
      licenseOptions,
    });
    assert.equal(afterCorruption.allowed, true);
    assert.equal(afterCorruption.mode, 'licensed');
    assert.ok(fs.readFileSync(installLicPath, 'utf8').includes(activationCode), 'corrupted install mirror must be healed');

    // 5) Anti-piracy check: foreign machine license inside install folder (and no valid ProgramData) MUST be rejected.
    fs.rmSync(programDataLicPath, { force: true });
    const { activationCode: foreignCode } = ks.signDesktopLicense({
      privateKey,
      machineId: 'FFFF-EEEE-DDDD-CCCC-BBBB-AAAA',
      customerName: 'جهاز آخر',
      expiresAt: null,
    });
    fs.writeFileSync(installLicPath, JSON.stringify({ activationCode: foreignCode }), 'utf8');
    const copiedToAnotherPc = activationGate.evaluatePreBootGate({
      postgresDataDir: installDataDir,
      isPackaged: false,
      runtimeMode: 'standalone',
      licenseOptions,
    });
    assert.equal(copiedToAnotherPc.allowed, false, 'copied install folder with foreign license must remain blocked');
    assert.equal(copiedToAnotherPc.mode, 'activation_required');
    assert.equal(fs.existsSync(programDataLicPath), false, 'unverified foreign license must NEVER heal ProgramData');
  } finally {
    if (prevLic === undefined) delete process.env.ZS_LICENSE_FILE;
    else process.env.ZS_LICENSE_FILE = prevLic;
    if (prevDir === undefined) delete process.env.ZS_LICENSE_DIR;
    else process.env.ZS_LICENSE_DIR = prevDir;
    if (prevPub === undefined) delete process.env.ACTIVATION_PUBLIC_KEY;
    else process.env.ACTIVATION_PUBLIC_KEY = prevPub;
    if (prevEnf === undefined) delete process.env.ACTIVATION_ENFORCED;
    else process.env.ACTIVATION_ENFORCED = prevEnf;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Portable encrypted single-file HTML keygen works 100% offline without WebCrypto, hides plaintext key, and produces codes accepted by Electron gate', async () => {
  const vm = require('node:vm');
  const crypto = require('node:crypto');
  const builder = await import(pathToFileURL(path.join(ROOT, 'tools/activation-studio/build-portable-html.mjs')).href);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-portable-html-test-'));
  const prevLic = process.env.ZS_LICENSE_FILE;
  const prevPub = process.env.ACTIVATION_PUBLIC_KEY;
  const prevEnf = process.env.ACTIVATION_ENFORCED;

  try {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const keyFile = path.join(tempDir, 'activation-private.pem');
    const outHtml = path.join(tempDir, 'Z-Systems-Keygen.html');
    fs.writeFileSync(keyFile, privatePem, { encoding: 'utf8', mode: 0o600 });

    // 1) Refuses writing inside repo
    await assert.rejects(
      () =>
        builder.writePortableKeygenHtmlFile({
          keyPath: keyFile,
          htmlPassphrase: 'MyStrongUSBPassword!2026',
          outPath: path.join(ROOT, 'Z-Systems-Keygen.html'),
          repoRoot: ROOT,
          iterations: 5000,
        }),
      /ممنوع حفظ المفتاح الخاص داخل مجلد المشروع/,
    );

    // 2) Writes encrypted standalone HTML outside repo
    const written = await builder.writePortableKeygenHtmlFile({
      keyPath: keyFile,
      htmlPassphrase: 'MyStrongUSBPassword!2026',
      outPath: outHtml,
      repoRoot: ROOT,
      iterations: 5000,
    });
    assert.equal(fs.existsSync(written.outPath), true);
    const html = fs.readFileSync(written.outPath, 'utf8');
    assert.ok(!html.includes('BEGIN PRIVATE KEY'), 'HTML must never contain plaintext PEM');
    const { seed } = builder.extractEd25519RawSeedAndPublic(privateKey);
    assert.ok(!html.includes(seed.toString('hex')), 'HTML must never contain raw seed hex');
    assert.ok(!html.includes(seed.toString('base64')), 'HTML must never contain raw seed base64');

    // 3) Execute inline <script> inside strict offline VM (NO require, NO crypto.subtle, NO DOM)
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'standalone HTML must contain inline script');
    const sandbox = {
      Uint8Array,
      Uint32Array,
      Int32Array,
      DataView,
      ArrayBuffer,
      BigInt,
      Map,
      Math,
      Date,
      JSON,
      String,
      Number,
      Array,
      Error,
      TextEncoder,
      Promise,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      globalThis: {},
    };
    vm.createContext(sandbox);
    vm.runInContext(scriptMatch[1], sandbox);
    const api = sandbox.globalThis.__ZS_PORTABLE_KEYGEN_TEST__;
    assert.ok(api, 'headless test hook must exist in non-DOM sandbox');

    // 4) Wrong password fails cleanly
    await assert.rejects(() => api.unlock('WrongPassword123'), /كلمة السر غير صحيحة/);

    // 5) Right password unlocks and signs live ZSR1 request code with Arabic customer name
    await api.unlock('MyStrongUSBPassword!2026');
    const fp = activationGate.getMachineFingerprint();
    const { activationCode, payload } = api.sign({
      requestCode: fp.requestCode,
      customerName: 'Ai Kids — فرع المعادي',
      expiresAt: null,
      plan: 'pro',
    });
    assert.equal(payload.customerName, 'Ai Kids — فرع المعادي');
    assert.equal(payload.mode, 'desktop');

    // 6) Verify browser-signed activation code directly against Electron production gate!
    process.env.ZS_LICENSE_FILE = path.join(tempDir, 'license.zslic');
    process.env.ACTIVATION_PUBLIC_KEY = publicPem;
    process.env.ACTIVATION_ENFORCED = 'true';

    const verified = activationGate.verifyActivationCode(activationCode, { isPackaged: false });
    assert.equal(verified.ok, true, `Electron gate must accept HTML-signed code: ${verified.error || ''}`);
    assert.equal(verified.payload.customerName, 'Ai Kids — فرع المعادي');

    const activated = activationGate.activateInElectronGate(activationCode, { isPackaged: false });
    assert.equal(activated.ok, true);
    assert.equal(fs.existsSync(process.env.ZS_LICENSE_FILE), true);

    // 7) Lock wipes in-memory seed and blocks subsequent signing
    api.lock();
    assert.throws(() => api.sign({ requestCode: fp.requestCode, customerName: 'x' }), /المولد مقفول/);
  } finally {
    if (prevLic === undefined) delete process.env.ZS_LICENSE_FILE;
    else process.env.ZS_LICENSE_FILE = prevLic;
    if (prevPub === undefined) delete process.env.ACTIVATION_PUBLIC_KEY;
    else process.env.ACTIVATION_PUBLIC_KEY = prevPub;
    if (prevEnf === undefined) delete process.env.ACTIVATION_ENFORCED;
    else process.env.ACTIVATION_ENFORCED = prevEnf;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
