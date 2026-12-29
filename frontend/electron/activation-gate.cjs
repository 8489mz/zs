'use strict';

/**
 * Dual-layer Electron activation gate (packed inside app.asar, protected by
 * Electron ASAR Integrity Fuse). Verifies Ed25519-signed licenses against live
 * 2-of-3 hardware components BEFORE starting bundled PostgreSQL or the NestJS
 * backend, so editing unpacked backend JS alone cannot bypass activation.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { EMBEDDED_ACTIVATION_PUBLIC_KEY } = require('./activation-public-key.cjs');

const REQUEST_CODE_PREFIX = 'ZSR1';
const REQUEST_CODE_VERSION = 1;
const BASE32_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SIGNED_CODE_REGEX = /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/;
const CLOCK_ROLLBACK_TOLERANCE_MS = 24 * 60 * 60 * 1000;

const OEM_PLACEHOLDER_PATTERNS = [
  /^to\s+be\s+filled\s+by\s+o\.?e\.?m\.?$/i,
  /^default\s+string$/i,
  /^system\s+serial\s+number$/i,
  /^base\s*board\s+serial\s+number$/i,
  /^chassis\s+serial\s+number$/i,
  /^not\s+(?:specified|available|applicable|present)$/i,
  /^none$/i,
  /^n\/a$/i,
  /^unknown$/i,
  /^standard$/i,
  /^oem$/i,
  /^invalid$/i,
  /^0+$/,
  /^f+$/i,
  /^0{8}-0{4}-0{4}-0{4}-0{12}$/i,
  /^f{8}-f{4}-f{4}-f{4}-f{12}$/i,
  /^1234567890?$/,
];

function sanitizeHardwareValue(raw) {
  const cleaned = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length < 3) return '';
  for (const pattern of OEM_PLACEHOLDER_PATTERNS) {
    if (pattern.test(cleaned)) return '';
  }
  return cleaned;
}

function safeExec(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

function readWindowsMachineGuid() {
  const out = safeExec('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
  const line = out.split(/\r?\n/).map((x) => x.trim()).find((x) => /^MachineGuid\s+/i.test(x));
  return sanitizeHardwareValue(line ? line.split(/\s+/).pop() || '' : '');
}

function readWindowsCsProductUuid() {
  const wmic = safeExec('wmic', ['csproduct', 'get', 'uuid']);
  const val = wmic.split(/\r?\n/).map((x) => x.trim()).find((x) => x && x.toLowerCase() !== 'uuid');
  const cleanedWmic = sanitizeHardwareValue(val);
  if (cleanedWmic) return cleanedWmic;
  const ps = safeExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_ComputerSystemProduct).UUID']);
  const psVal = ps ? ps.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '' : '';
  return sanitizeHardwareValue(psVal);
}

function readWindowsBiosSerial() {
  const wmic = safeExec('wmic', ['bios', 'get', 'serialnumber']);
  const val = wmic.split(/\r?\n/).map((x) => x.trim()).find((x) => x && x.toLowerCase() !== 'serialnumber');
  const cleanedWmic = sanitizeHardwareValue(val);
  if (cleanedWmic) return cleanedWmic;
  const ps = safeExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_BIOS).SerialNumber']);
  const psVal = ps ? ps.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '' : '';
  return sanitizeHardwareValue(psVal);
}

function readWindowsDiskSerial() {
  const psScript = [
    "$disks = Get-CimInstance Win32_DiskDrive | Where-Object { $_.InterfaceType -ne 'USB' -and $_.MediaType -notmatch 'Removable|External' -and $_.SerialNumber } | Sort-Object Index;",
    'if ($disks) { ($disks | Select-Object -First 1).SerialNumber }',
  ].join(' ');
  const ps = safeExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
  const psVal = ps ? ps.split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '' : '';
  return sanitizeHardwareValue(psVal);
}

function readLinuxFile(filePath) {
  try {
    return fs.existsSync(filePath) ? sanitizeHardwareValue(fs.readFileSync(filePath, 'utf8').trim()) : '';
  } catch {
    return '';
  }
}

function hashComponent(value) {
  const normalized = String(value || '').trim().toUpperCase();
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex').toUpperCase();
}

function crc16Ccitt(bytes) {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function encodeBase32(bytes) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function encodeDeviceRequestCode(components) {
  const buf = Buffer.alloc(28, 0);
  buf[0] = REQUEST_CODE_VERSION;
  let mask = 0;
  const keys = ['machineGuid', 'boardBios', 'disk'];
  keys.forEach((key, index) => {
    const hex = String((components && components[key]) || '').trim().toUpperCase();
    if (/^[0-9A-F]{16,}$/.test(hex)) {
      mask |= 1 << index;
      Buffer.from(hex.slice(0, 16), 'hex').copy(buf, 2 + index * 8);
    }
  });
  buf[1] = mask;
  const crc = crc16Ccitt(buf.subarray(0, 26));
  buf.writeUInt16BE(crc, 26);
  const b32 = encodeBase32(buf);
  const grouped = b32.match(/.{1,5}/g).join('-');
  return `${REQUEST_CODE_PREFIX}-${grouped}`;
}

function collectComponentHashes() {
  const platform = os.platform();
  if (platform === 'win32') {
    const guid = readWindowsMachineGuid();
    const uuid = readWindowsCsProductUuid();
    const bios = readWindowsBiosSerial();
    const boardCombined = [uuid, bios].filter(Boolean).join('|');
    const disk = readWindowsDiskSerial();
    return {
      machineGuid: hashComponent(guid),
      boardBios: hashComponent(boardCombined),
      disk: hashComponent(disk),
    };
  }
  if (platform === 'linux') {
    const guid = readLinuxFile('/etc/machine-id');
    const uuid = readLinuxFile('/sys/class/dmi/id/product_uuid');
    const board = readLinuxFile('/sys/class/dmi/id/board_serial');
    const boardCombined = [uuid, board].filter(Boolean).join('|');
    const disk = readLinuxFile('/sys/class/dmi/id/product_serial');
    return {
      machineGuid: hashComponent(guid),
      boardBios: hashComponent(boardCombined),
      disk: hashComponent(disk),
    };
  }
  return { machineGuid: hashComponent(os.hostname()), boardBios: '', disk: '' };
}

function collectParts() {
  const platform = os.platform();
  const parts = [platform, os.arch()];
  if (platform === 'win32') {
    parts.push(readWindowsMachineGuid(), readWindowsCsProductUuid(), readWindowsBiosSerial());
  } else if (platform === 'linux') {
    parts.push(
      readLinuxFile('/etc/machine-id'),
      readLinuxFile('/sys/class/dmi/id/product_uuid'),
      readLinuxFile('/sys/class/dmi/id/board_serial'),
    );
  } else {
    parts.push(os.hostname());
  }
  return parts.filter(Boolean);
}

let cachedFingerprint = null;
function getMachineFingerprint() {
  if (cachedFingerprint) return cachedFingerprint;
  const raw = collectParts().join('|');
  const digest = crypto.createHash('sha256').update(raw).digest('hex').toUpperCase();
  const short = (digest.slice(0, 24).match(/.{1,4}/g) || [digest.slice(0, 24)]).join('-');
  const componentHashes = collectComponentHashes();
  const requestCode = encodeDeviceRequestCode(componentHashes);
  cachedFingerprint = { machineId: short, fingerprintHash: digest, componentHashes, requestCode };
  return cachedFingerprint;
}

function componentHashMatches(expectedHex, liveHex) {
  const want = String(expectedHex || '').trim().toUpperCase();
  const actual = String(liveHex || '').trim().toUpperCase();
  if (!want || !actual) return false;
  if (!/^[0-9A-F]{16,}$/.test(want) || !/^[0-9A-F]{16,}$/.test(actual)) return false;
  if (want.length === 16) return actual.startsWith(want);
  if (actual.length === 16) return want.startsWith(actual);
  return want === actual;
}

function componentHashesPresent(expected) {
  if (!expected) return 0;
  return ['machineGuid', 'boardBios', 'disk'].filter((k) => /^[0-9A-F]{16,}$/i.test(String(expected[k] || '').trim())).length;
}

function countMatchingComponents(expected, live) {
  if (!expected) return 0;
  let matches = 0;
  for (const key of ['machineGuid', 'boardBios', 'disk']) {
    if (componentHashMatches(expected[key] || '', live[key] || '')) matches += 1;
  }
  return matches;
}

let configuredInstallLicenseDir = null;

function setInstallLicenseDir(dirPath) {
  const clean = String(dirPath || '').trim();
  configuredInstallLicenseDir = clean ? path.resolve(clean) : null;
}

function resolveInstallLicenseDir(options = {}) {
  const candidate =
    (options && options.installLicenseDir) ||
    String(process.env.ZS_LICENSE_DIR || '').trim() ||
    configuredInstallLicenseDir ||
    '';
  return candidate ? path.resolve(String(candidate).trim()) : null;
}

function resolveLicenseTargets(options = {}) {
  const explicit = String((options && options.explicitFile) || process.env.ZS_LICENSE_FILE || '').trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    return { explicit: true, installPath: null, systemPaths: [resolved], allPaths: [resolved] };
  }
  const platform = (options && options.platform) || process.platform;
  const installDir = resolveInstallLicenseDir(options);
  const installPath = installDir ? path.join(installDir, 'license.zslic') : null;
  const homeDir = (options && options.homeDir) || os.homedir();
  let systemPaths = [];
  if (platform === 'win32') {
    const programData =
      options && Object.prototype.hasOwnProperty.call(options, 'programDataDir')
        ? options.programDataDir
        : process.env.PROGRAMDATA;
    const appData =
      options && Object.prototype.hasOwnProperty.call(options, 'appDataDir')
        ? options.appDataDir
        : process.env.APPDATA;
    systemPaths = [
      programData ? path.join(programData, 'ZSystems', 'license.zslic') : '',
      appData ? path.join(appData, 'ZSystems', 'license.zslic') : '',
      homeDir ? path.join(homeDir, '.zsystems', 'license.zslic') : '',
    ].filter(Boolean);
  } else {
    systemPaths = [homeDir ? path.join(homeDir, '.zsystems', 'license.zslic') : ''].filter(Boolean);
  }
  const seen = new Set();
  const dedupeKey = (p) => (platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const allPaths = [];
  for (const p of [installPath, ...systemPaths]) {
    if (!p) continue;
    const key = dedupeKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    allPaths.push(p);
  }
  return { explicit: false, installPath, systemPaths, allPaths };
}

function resolveLicenseFilePaths(options = {}) {
  return resolveLicenseTargets(options).allPaths;
}

function atomicWriteJson(targetPath, data) {
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, targetPath);
    return true;
  } catch {
    return false;
  }
}

function readLicenseCodeFromFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (typeof parsed.activationCode === 'string' && parsed.activationCode.trim()) {
        return parsed.activationCode.trim();
      }
    } else if (SIGNED_CODE_REGEX.test(raw)) {
      return raw;
    }
  } catch {}
  return null;
}

function readPersistedLicenseCandidates(options = {}) {
  const candidates = [];
  for (const filePath of resolveLicenseFilePaths(options)) {
    const code = readLicenseCodeFromFile(filePath);
    if (code) candidates.push({ filePath, code });
  }
  return candidates;
}

function readPersistedLicenseCode(options = {}) {
  const first = readPersistedLicenseCandidates(options)[0];
  return first ? first.code : null;
}

function writePersistedLicenseCode(activationCode, options = {}) {
  const trimmed = String(activationCode || '').trim();
  if (!trimmed) return null;
  const payload = { activationCode: trimmed, activatedAt: new Date().toISOString() };
  const targets = resolveLicenseTargets(options);
  if (targets.explicit) {
    return atomicWriteJson(targets.systemPaths[0], payload) ? targets.systemPaths[0] : null;
  }
  const written = [];
  // Mirror 1: install-local runtime/license/license.zslic (survives Windows C: format)
  if (targets.installPath && atomicWriteJson(targets.installPath, payload)) {
    written.push(targets.installPath);
  }
  // Mirror 2: machine-wide ProgramData (falls back to AppData/home only if ProgramData fails)
  for (const sysPath of targets.systemPaths) {
    if (targets.installPath && path.resolve(sysPath).toLowerCase() === path.resolve(targets.installPath).toLowerCase()) {
      continue;
    }
    if (atomicWriteJson(sysPath, payload)) {
      written.push(sysPath);
      break;
    }
  }
  return written[0] || null;
}

function healPersistedLicenseMirrors(verifiedCode, options = {}) {
  const trimmed = String(verifiedCode || '').trim();
  if (!trimmed) return [];
  const targets = resolveLicenseTargets(options);
  if (targets.explicit) return [];
  const payload = { activationCode: trimmed, activatedAt: new Date().toISOString() };
  const healed = [];
  if (targets.installPath && readLicenseCodeFromFile(targets.installPath) !== trimmed) {
    if (atomicWriteJson(targets.installPath, payload)) healed.push(targets.installPath);
  }
  const primarySys = targets.systemPaths[0];
  if (primarySys && readLicenseCodeFromFile(primarySys) !== trimmed) {
    for (const sysPath of targets.systemPaths) {
      if (targets.installPath && path.resolve(sysPath).toLowerCase() === path.resolve(targets.installPath).toLowerCase()) {
        continue;
      }
      if (readLicenseCodeFromFile(sysPath) === trimmed) break;
      if (atomicWriteJson(sysPath, payload)) {
        healed.push(sysPath);
        break;
      }
    }
  }
  return healed;
}

function readMonotonicMs(options = {}) {
  let highest = 0;
  for (const filePath of resolveLicenseFilePaths(options)) {
    const monoPath = path.join(path.dirname(filePath), 'monotonic.json');
    try {
      if (!fs.existsSync(monoPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(monoPath, 'utf8'));
      const ms = Date.parse(String((parsed && parsed.lastSeenAt) || ''));
      if (Number.isFinite(ms) && ms > highest) highest = ms;
    } catch {}
  }
  if (process.platform === 'win32') {
    const out = safeExec('reg', ['query', 'HKCU\\Software\\ZSystems\\Activation', '/v', 'monotonicLastSeenAt']);
    const match = out.match(/monotonicLastSeenAt\s+REG_SZ\s+(\S+)/i);
    const regMs = match ? Date.parse(match[1]) : NaN;
    if (Number.isFinite(regMs) && regMs > highest) highest = regMs;
  }
  return highest;
}

function resolvePublicKey(isPackaged) {
  if (!isPackaged) {
    const envKey = String(process.env.ACTIVATION_PUBLIC_KEY || '').trim();
    if (envKey) return envKey;
  }
  return EMBEDDED_ACTIVATION_PUBLIC_KEY.trim();
}

function verifySignature(payloadBase64, signatureBase64, publicKey) {
  if (!publicKey) return false;
  const sig = Buffer.from(signatureBase64, 'base64url');
  try {
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(payloadBase64);
    verifier.end();
    if (verifier.verify(publicKey, sig)) return true;
  } catch {}
  try {
    return crypto.verify(null, Buffer.from(payloadBase64, 'utf8'), publicKey, sig);
  } catch {
    return false;
  }
}

function verifyActivationCode(activationCode, options = {}) {
  const isPackaged = Boolean(options.isPackaged);
  const trimmed = String(activationCode || '').trim();
  if (!SIGNED_CODE_REGEX.test(trimmed)) {
    return { ok: false, error: 'صيغة كود التفعيل غير صحيحة. تأكد من لصق الكود بالكامل.' };
  }
  const [payloadBase64, signatureBase64] = trimmed.split('.');
  const publicKey = resolvePublicKey(isPackaged);
  if (!publicKey) {
    return { ok: false, error: 'المفتاح العام للتحقق غير مضبوط في هذه النسخة.' };
  }
  if (!verifySignature(payloadBase64, signatureBase64, publicKey)) {
    return { ok: false, error: 'توقيع كود التفعيل غير صالح أو تم التلاعب به.' };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadBase64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'بيانات كود التفعيل غير مقروءة.' };
  }

  const machine = getMachineFingerprint();
  const present = componentHashesPresent(payload.componentHashes);
  let matchesHardware = false;
  if (present >= 2) {
    matchesHardware = countMatchingComponents(payload.componentHashes, machine.componentHashes) >= 2;
  } else {
    const idOk = String(payload.machineId || '').trim().toUpperCase() === machine.machineId;
    const hashOk = !payload.machineHash || String(payload.machineHash).trim().toUpperCase() === machine.fingerprintHash;
    matchesHardware = idOk && hashOk;
  }
  if (!matchesHardware) {
    return { ok: false, error: 'كود التفعيل هذا لا يخص هذا الجهاز.' };
  }

  // Time-limited licenses check monotonic clock (24h tolerance). Perpetual licenses never fail on CMOS clock drift.
  if (payload.expiresAt) {
    const expiresMs = Date.parse(String(payload.expiresAt));
    if (!Number.isFinite(expiresMs)) {
      return { ok: false, error: 'تاريخ انتهاء الترخيص غير صالح.' };
    }
    const nowMs = Date.now();
    const monotonicMs = readMonotonicMs(options.licenseOptions);
    if (monotonicMs > 0 && nowMs < monotonicMs - CLOCK_ROLLBACK_TOLERANCE_MS) {
      return { ok: false, error: 'تاريخ ساعة الجهاز متأخر عن آخر تشغيل. يرجى ضبط التاريخ والوقت الصحيحين ثم المحاولة.' };
    }
    const effectiveNowMs = Math.max(nowMs, monotonicMs);
    if (expiresMs < effectiveNowMs) {
      return { ok: false, error: 'انتهت صلاحية كود التفعيل لهذا الجهاز. تواصل مع الإدارة للتجديد.' };
    }
  }

  return {
    ok: true,
    payload,
    machine,
  };
}

function evaluatePreBootGate({ postgresDataDir, isPackaged, runtimeMode, licenseOptions }) {
  if (runtimeMode === 'lan_client' || runtimeMode === 'invalid') {
    return { allowed: true, legacyPreEnforcementDb: false, mode: 'bypass' };
  }
  const devForceEnforced = String(process.env.ACTIVATION_ENFORCED || '').trim().toLowerCase() === 'true';
  if (!isPackaged && !devForceEnforced) {
    return { allowed: true, legacyPreEnforcementDb: false, mode: 'dev' };
  }

  const machine = getMachineFingerprint();
  for (const candidate of readPersistedLicenseCandidates(licenseOptions)) {
    const verified = verifyActivationCode(candidate.code, { isPackaged, licenseOptions });
    if (verified.ok) {
      // Self-heal any missing/stale mirror (e.g. ProgramData wiped on Windows reinstall,
      // or runtime/license/license.zslic missing on an upgraded legacy install).
      try {
        healPersistedLicenseMirrors(candidate.code, licenseOptions);
      } catch {}
      return {
        allowed: true,
        legacyPreEnforcementDb: false,
        mode: 'licensed',
        customerName: verified.payload.customerName || null,
        requestCode: machine.requestCode,
        machineId: machine.machineId,
      };
    }
  }

  const hasExistingPgData = Boolean(postgresDataDir && fs.existsSync(path.join(postgresDataDir, 'PG_VERSION')));
  const hasEnforcedMarker = Boolean(postgresDataDir && fs.existsSync(path.join(postgresDataDir, '.enforced-install')));
  if (hasExistingPgData && !hasEnforcedMarker) {
    // Existing pre-enforcement customer database: let backend check legacyOrigin (2-of-3)
    // or grant a one-time 14-day non-blocking grace window so existing customers are never locked out.
    return {
      allowed: true,
      legacyPreEnforcementDb: true,
      mode: 'legacy_handoff',
      requestCode: machine.requestCode,
      machineId: machine.machineId,
    };
  }

  return {
    allowed: false,
    legacyPreEnforcementDb: false,
    mode: 'activation_required',
    requestCode: machine.requestCode,
    machineId: machine.machineId,
    componentCount: componentHashesPresent(machine.componentHashes),
  };
}

function activateInElectronGate(activationCode, options = {}) {
  const verified = verifyActivationCode(activationCode, options);
  if (!verified.ok) {
    return { ok: false, error: verified.error };
  }
  const savedPath = writePersistedLicenseCode(String(activationCode).trim(), options.licenseOptions);
  if (!savedPath) {
    return { ok: false, error: 'تعذر حفظ ملف الترخيص على الجهاز. تأكد من صلاحيات الكتابة ثم أعد المحاولة.' };
  }
  return {
    ok: true,
    customerName: verified.payload.customerName || null,
    expiresAt: verified.payload.expiresAt || null,
    plan: verified.payload.plan || null,
    savedPath,
  };
}

module.exports = {
  SIGNED_CODE_REGEX,
  sanitizeHardwareValue,
  collectComponentHashes,
  encodeDeviceRequestCode,
  getMachineFingerprint,
  componentHashesPresent,
  countMatchingComponents,
  setInstallLicenseDir,
  resolveLicenseFilePaths,
  readPersistedLicenseCandidates,
  readPersistedLicenseCode,
  writePersistedLicenseCode,
  healPersistedLicenseMirrors,
  verifyActivationCode,
  evaluatePreBootGate,
  activateInElectronGate,
};
