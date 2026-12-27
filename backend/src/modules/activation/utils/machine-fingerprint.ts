import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import os from 'os';
import { execFileSync } from 'child_process';

const REQUEST_CODE_PREFIX = 'ZSR1';
const REQUEST_CODE_VERSION = 1;
const BASE32_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const BASE32_LOOKUP = new Map<string, number>([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));

const OEM_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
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

export function sanitizeHardwareValue(raw: string | null | undefined): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!cleaned || cleaned.length < 3) return '';
  for (const pattern of OEM_PLACEHOLDER_PATTERNS) {
    if (pattern.test(cleaned)) return '';
  }
  return cleaned;
}

function safeExec(command: string, args: string[]): string {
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

function readWindowsMachineGuid(): string {
  const output = safeExec('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid']);
  const line = output
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => /^MachineGuid\s+/i.test(entry));
  return sanitizeHardwareValue(line ? line.split(/\s+/).pop() || '' : '');
}

function readWindowsCsProductUuid(): string {
  const wmic = safeExec('wmic', ['csproduct', 'get', 'uuid']);
  const val = wmic
    .split(/\r?\n/)
    .map((x) => x.trim())
    .find((x) => x && x.toLowerCase() !== 'uuid');
  const cleanedWmic = sanitizeHardwareValue(val);
  if (cleanedWmic) return cleanedWmic;
  const ps = safeExec('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    '(Get-CimInstance Win32_ComputerSystemProduct).UUID',
  ]);
  const psVal = ps
    ? ps
        .split(/\r?\n/)
        .map((x) => x.trim())
        .find(Boolean) || ''
    : '';
  return sanitizeHardwareValue(psVal);
}

function readWindowsBiosSerial(): string {
  const wmic = safeExec('wmic', ['bios', 'get', 'serialnumber']);
  const val = wmic
    .split(/\r?\n/)
    .map((x) => x.trim())
    .find((x) => x && x.toLowerCase() !== 'serialnumber');
  const cleanedWmic = sanitizeHardwareValue(val);
  if (cleanedWmic) return cleanedWmic;
  const ps = safeExec('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    '(Get-CimInstance Win32_BIOS).SerialNumber',
  ]);
  const psVal = ps
    ? ps
        .split(/\r?\n/)
        .map((x) => x.trim())
        .find(Boolean) || ''
    : '';
  return sanitizeHardwareValue(psVal);
}

/**
 * Read serial of the first FIXED internal disk on Windows, strictly excluding
 * USB flash drives and removable/external media so plugging a thumb drive
 * during activation never alters the disk component hash.
 */
function readWindowsDiskSerial(): string {
  const psScript = [
    "$disks = Get-CimInstance Win32_DiskDrive | Where-Object { $_.InterfaceType -ne 'USB' -and $_.MediaType -notmatch 'Removable|External' -and $_.SerialNumber } | Sort-Object Index;",
    'if ($disks) { ($disks | Select-Object -First 1).SerialNumber }',
  ].join(' ');
  const ps = safeExec('powershell', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
  const psVal = ps
    ? ps
        .split(/\r?\n/)
        .map((x) => x.trim())
        .find(Boolean) || ''
    : '';
  return sanitizeHardwareValue(psVal);
}

function readLinuxFile(path: string): string {
  try {
    return existsSync(path) ? sanitizeHardwareValue(readFileSync(path, 'utf8').trim()) : '';
  } catch {
    return '';
  }
}

function collectParts(): string[] {
  const platform = os.platform();
  const parts: string[] = [platform, os.arch()];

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

export interface MachineComponentHashes {
  machineGuid: string;
  boardBios: string;
  disk: string;
}

export interface MachineFingerprint {
  machineId: string;
  fingerprintHash: string;
  componentHashes: MachineComponentHashes;
  requestCode: string;
}

export interface DecodedDeviceRequestCode {
  version: number;
  componentHashes: Partial<MachineComponentHashes>;
  presentCount: number;
}

function hashComponent(value: string): string {
  const normalized = String(value || '')
    .trim()
    .toUpperCase();
  if (!normalized) return '';
  return createHash('sha256').update(normalized).digest('hex').toUpperCase();
}

function crc16Ccitt(bytes: Buffer): number {
  let crc = 0xffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function encodeBase32(bytes: Buffer): string {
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

function decodeBase32(encoded: string, expectedBytes: number): Buffer | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (let i = 0; i < encoded.length; i += 1) {
    const idx = BASE32_LOOKUP.get(encoded[i]);
    if (idx === undefined) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (out.length !== expectedBytes) return null;
  return Buffer.from(out);
}

/**
 * Encodes the 3 live component hashes (first 64 bits / 8 bytes each) + CRC-16
 * into a single copyable device request code (`ZSR1-XXXXX-...`) so the customer
 * sends ONE short code over WhatsApp and receives ONE signed activation code.
 */
export function encodeDeviceRequestCode(components: Partial<MachineComponentHashes>): string {
  const buf = Buffer.alloc(28, 0);
  buf[0] = REQUEST_CODE_VERSION;
  let mask = 0;
  const keys = ['machineGuid', 'boardBios', 'disk'] as const;
  keys.forEach((key, index) => {
    const hex = String(components[key] || '')
      .trim()
      .toUpperCase();
    if (/^[0-9A-F]{16,}$/.test(hex)) {
      mask |= 1 << index;
      Buffer.from(hex.slice(0, 16), 'hex').copy(buf, 2 + index * 8);
    }
  });
  buf[1] = mask;
  const crc = crc16Ccitt(buf.subarray(0, 26));
  buf.writeUInt16BE(crc, 26);

  const b32 = encodeBase32(buf);
  const grouped = b32.match(/.{1,5}/g)?.join('-') || b32;
  return `${REQUEST_CODE_PREFIX}-${grouped}`;
}

export function decodeDeviceRequestCode(raw: string): DecodedDeviceRequestCode | null {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '');
  if (!cleaned.startsWith(REQUEST_CODE_PREFIX)) return null;
  const body = cleaned.slice(REQUEST_CODE_PREFIX.length);
  const buf = decodeBase32(body, 28);
  if (!buf) return null;
  const expectedCrc = buf.readUInt16BE(26);
  const actualCrc = crc16Ccitt(buf.subarray(0, 26));
  if (expectedCrc !== actualCrc) return null;
  const version = buf[0];
  if (version !== REQUEST_CODE_VERSION) return null;
  const mask = buf[1];
  const componentHashes: Partial<MachineComponentHashes> = {};
  const keys = ['machineGuid', 'boardBios', 'disk'] as const;
  let presentCount = 0;
  keys.forEach((key, index) => {
    if ((mask & (1 << index)) !== 0) {
      componentHashes[key] = buf
        .subarray(2 + index * 8, 10 + index * 8)
        .toString('hex')
        .toUpperCase();
      presentCount += 1;
    }
  });
  return { version, componentHashes, presentCount };
}

/** Live component hashes (never persisted raw): MachineGuid / Board-BIOS / Disk. */
export function collectComponentHashes(): MachineComponentHashes {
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

function componentHashMatches(expectedHex: string, liveHex: string): boolean {
  const want = String(expectedHex || '')
    .trim()
    .toUpperCase();
  const actual = String(liveHex || '')
    .trim()
    .toUpperCase();
  if (!want || !actual) return false;
  if (!/^[0-9A-F]{16,}$/.test(want) || !/^[0-9A-F]{16,}$/.test(actual)) return false;
  if (want.length === 16) return actual.startsWith(want);
  if (actual.length === 16) return want.startsWith(actual);
  return want === actual;
}

/**
 * 2-of-3 rule: a license survives one replaced component (disk/board/GUID).
 * Supports both full 64-hex SHA-256 hashes and compact 16-hex (64-bit) hashes
 * emitted by ZSR1 device request codes.
 */
export function countMatchingComponents(
  expected: Partial<MachineComponentHashes> | null | undefined,
  live: MachineComponentHashes,
): number {
  if (!expected) return 0;
  let matches = 0;
  for (const key of ['machineGuid', 'boardBios', 'disk'] as const) {
    if (componentHashMatches(expected[key] || '', live[key] || '')) {
      matches += 1;
    }
  }
  return matches;
}

export function componentHashesPresent(expected: Partial<MachineComponentHashes> | null | undefined): number {
  if (!expected) return 0;
  return (['machineGuid', 'boardBios', 'disk'] as const).filter((key) =>
    /^[0-9A-F]{16,}$/i.test(String(expected[key] || '').trim()),
  ).length;
}

export function minimumRequiredComponentMatches(expected: Partial<MachineComponentHashes> | null | undefined): number {
  const present = componentHashesPresent(expected);
  if (present >= 2) return 2;
  return 0;
}

let cachedFingerprint: MachineFingerprint | null = null;

export function getMachineFingerprint(): MachineFingerprint {
  if (cachedFingerprint) {
    return cachedFingerprint;
  }
  const rawParts = collectParts();
  const raw = rawParts.join('|');
  const digest = createHash('sha256').update(raw).digest('hex').toUpperCase();
  const short =
    digest
      .slice(0, 24)
      .match(/.{1,4}/g)
      ?.join('-') || digest.slice(0, 24);
  const componentHashes = collectComponentHashes();
  const requestCode = encodeDeviceRequestCode(componentHashes);
  cachedFingerprint = { machineId: short, fingerprintHash: digest, componentHashes, requestCode };
  return cachedFingerprint;
}

export function clearCachedMachineFingerprint(): void {
  cachedFingerprint = null;
}
