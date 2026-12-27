import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

export interface StoredLicenseFile {
  activationCode: string;
  activatedAt?: string;
}

function candidateLicenseDirs(): string[] {
  const explicit = String(process.env.ZS_LICENSE_FILE || '').trim();
  if (explicit) {
    return [path.dirname(explicit)];
  }
  if (process.platform === 'win32') {
    return [
      process.env.PROGRAMDATA ? path.join(process.env.PROGRAMDATA, 'ZSystems') : '',
      process.env.APPDATA ? path.join(process.env.APPDATA, 'ZSystems') : '',
      path.join(os.homedir(), '.zsystems'),
    ].filter(Boolean);
  }
  return [path.join(os.homedir(), '.zsystems')];
}

export function resolveLicenseFilePaths(): string[] {
  const explicit = String(process.env.ZS_LICENSE_FILE || '').trim();
  if (explicit) return [explicit];
  return candidateLicenseDirs().map((dir) => path.join(dir, 'license.zslic'));
}

function atomicWriteJson(targetPath: string, data: Record<string, unknown>): boolean {
  try {
    mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the persisted Ed25519-signed license code from disk (`%ProgramData%\ZSystems\license.zslic`
 * with `%APPDATA%` fallback). Only the signed token is persisted; never a raw HWID or unsigned flag.
 */
export function readPersistedLicenseCode(): string | null {
  for (const filePath of resolveLicenseFilePaths()) {
    try {
      if (!existsSync(filePath)) continue;
      const raw = readFileSync(filePath, 'utf8').trim();
      if (!raw) continue;
      if (raw.startsWith('{')) {
        const parsed = JSON.parse(raw) as Partial<StoredLicenseFile>;
        if (typeof parsed.activationCode === 'string' && parsed.activationCode.trim()) {
          return parsed.activationCode.trim();
        }
      } else if (/^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/.test(raw)) {
        return raw;
      }
    } catch {
      // Try next fallback location
    }
  }
  return null;
}

/**
 * Writes the verified Ed25519-signed license token to the machine-level store so
 * reinstalling the app or restoring a DB backup on the same PC never loses activation.
 */
export function writePersistedLicenseCode(activationCode: string): string | null {
  const trimmed = String(activationCode || '').trim();
  if (!trimmed) return null;
  const payload: StoredLicenseFile = {
    activationCode: trimmed,
    activatedAt: new Date().toISOString(),
  };
  for (const filePath of resolveLicenseFilePaths()) {
    if (atomicWriteJson(filePath, payload as unknown as Record<string, unknown>)) {
      return filePath;
    }
  }
  return null;
}

export function readPersistedMonotonicMs(): number {
  let highest = 0;
  for (const licensePath of resolveLicenseFilePaths()) {
    const monoPath = path.join(path.dirname(licensePath), 'monotonic.json');
    try {
      if (!existsSync(monoPath)) continue;
      const parsed = JSON.parse(readFileSync(monoPath, 'utf8')) as { lastSeenAt?: string };
      const ms = Date.parse(String(parsed?.lastSeenAt || ''));
      if (Number.isFinite(ms) && ms > highest) highest = ms;
    } catch {
      // Ignore unreadable mirror
    }
  }
  return highest;
}

export function writePersistedMonotonicIso(iso: string): void {
  for (const licensePath of resolveLicenseFilePaths()) {
    const monoPath = path.join(path.dirname(licensePath), 'monotonic.json');
    if (atomicWriteJson(monoPath, { lastSeenAt: iso })) {
      return;
    }
  }
}
