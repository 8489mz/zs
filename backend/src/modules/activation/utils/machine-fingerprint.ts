import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import os from 'os';
import { execFileSync } from 'child_process';

function safeExec(command: string, args: string[]): string {
  try {
    return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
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
  return line ? line.split(/\s+/).pop() || '' : '';
}

function readWindowsCsProductUuid(): string {
  const wmic = safeExec('wmic', ['csproduct', 'get', 'uuid']);
  const val = wmic
    .split(/\r?\n/)
    .map((x) => x.trim())
    .find((x) => x && x.toLowerCase() !== 'uuid');
  if (val) return val;
  const ps = safeExec('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_ComputerSystemProduct).UUID']);
  return ps
    ? ps
        .split(/\r?\n/)
        .map((x) => x.trim())
        .find(Boolean) || ''
    : '';
}

function readWindowsBiosSerial(): string {
  const wmic = safeExec('wmic', ['bios', 'get', 'serialnumber']);
  const val = wmic
    .split(/\r?\n/)
    .map((x) => x.trim())
    .find((x) => x && x.toLowerCase() !== 'serialnumber');
  if (val) return val;
  const ps = safeExec('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_BIOS).SerialNumber']);
  return ps
    ? ps
        .split(/\r?\n/)
        .map((x) => x.trim())
        .find(Boolean) || ''
    : '';
}

function readWindowsDiskSerial(): string {
  const ps = safeExec('powershell', [
    '-NoProfile',
    '-Command',
    '(Get-CimInstance Win32_DiskDrive | Select-Object -First 1).SerialNumber',
  ]);
  return ps
    ? ps
        .split(/\r?\n/)
        .map((x) => x.trim())
        .find(Boolean) || ''
    : '';
}

function readLinuxFile(path: string): string {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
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
}

function hashComponent(value: string): string {
  const normalized = String(value || '')
    .trim()
    .toUpperCase();
  if (!normalized) return '';
  return createHash('sha256').update(normalized).digest('hex').toUpperCase();
}

/** Live component hashes (never persisted raw): MachineGuid / Board-BIOS / Disk. */
export function collectComponentHashes(): MachineComponentHashes {
  const platform = os.platform();
  if (platform === 'win32') {
    return {
      machineGuid: hashComponent(readWindowsMachineGuid()),
      boardBios: hashComponent(`${readWindowsCsProductUuid()}|${readWindowsBiosSerial()}`),
      disk: hashComponent(readWindowsDiskSerial()),
    };
  }
  if (platform === 'linux') {
    return {
      machineGuid: hashComponent(readLinuxFile('/etc/machine-id')),
      boardBios: hashComponent(
        `${readLinuxFile('/sys/class/dmi/id/product_uuid')}|${readLinuxFile('/sys/class/dmi/id/board_serial')}`,
      ),
      disk: hashComponent(readLinuxFile('/sys/class/dmi/id/product_serial')),
    };
  }
  return { machineGuid: hashComponent(os.hostname()), boardBios: '', disk: '' };
}

/** 2-of-3 rule: a license survives one replaced component (disk/board/GUID). */
export function countMatchingComponents(
  expected: Partial<MachineComponentHashes> | null | undefined,
  live: MachineComponentHashes,
): number {
  if (!expected) return 0;
  let matches = 0;
  for (const key of ['machineGuid', 'boardBios', 'disk'] as const) {
    const want = String(expected[key] || '')
      .trim()
      .toUpperCase();
    if (want && live[key] && want === live[key]) matches += 1;
  }
  return matches;
}

export function componentHashesPresent(expected: Partial<MachineComponentHashes> | null | undefined): number {
  if (!expected) return 0;
  return (['machineGuid', 'boardBios', 'disk'] as const).filter((key) => Boolean(String(expected[key] || '').trim()))
    .length;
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
  cachedFingerprint = { machineId: short, fingerprintHash: digest, componentHashes: collectComponentHashes() };
  return cachedFingerprint;
}

export function clearCachedMachineFingerprint(): void {
  cachedFingerprint = null;
}
