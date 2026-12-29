import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';

export interface StoredLicenseFile {
  activationCode: string;
  activatedAt?: string;
}

export interface LicenseStoreOptions {
  explicitFile?: string;
  installLicenseDir?: string | null;
  programDataDir?: string | null;
  appDataDir?: string | null;
  homeDir?: string;
  platform?: NodeJS.Platform;
}

export interface LicenseMirrorTargets {
  explicit: boolean;
  installPath: string | null;
  systemPaths: string[];
  allPaths: string[];
}

export interface PersistedLicenseCandidate {
  filePath: string;
  code: string;
}

const SIGNED_CODE_REGEX = /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/;

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function resolveInstallLicenseDir(options?: LicenseStoreOptions): string | null {
  if (options && options.installLicenseDir !== undefined) {
    const clean = String(options.installLicenseDir || '').trim();
    return clean ? path.resolve(clean) : null;
  }
  const explicitDir = String(process.env.ZS_LICENSE_DIR || '').trim();
  if (explicitDir) return path.resolve(explicitDir);

  // Portable/self-contained fallback: derive `<install>/runtime/license` next to `runtime/data`
  // without touching `runtime/data` (PostgreSQL PGDATA must stay clean before initdb).
  const zDataDir = String(process.env.Z_DATA_DIR || '').trim();
  if (zDataDir && path.basename(zDataDir).toLowerCase() === 'data') {
    const parent = path.dirname(path.resolve(zDataDir));
    const programDataZSystems = process.env.PROGRAMDATA ? path.join(process.env.PROGRAMDATA, 'ZSystems') : '';
    if (!programDataZSystems || !samePath(parent, programDataZSystems, options?.platform || process.platform)) {
      return path.join(parent, 'license');
    }
  }
  return null;
}

export function resolveLicenseTargets(options?: LicenseStoreOptions): LicenseMirrorTargets {
  const explicit = String(options?.explicitFile ?? process.env.ZS_LICENSE_FILE ?? '').trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    return { explicit: true, installPath: null, systemPaths: [resolved], allPaths: [resolved] };
  }

  const platform = options?.platform || process.platform;
  const installDir = resolveInstallLicenseDir(options);
  const installPath = installDir ? path.join(installDir, 'license.zslic') : null;
  const homeDir = options?.homeDir ?? os.homedir();

  let systemPaths: string[];
  if (platform === 'win32') {
    const programData = options?.programDataDir !== undefined ? options.programDataDir : process.env.PROGRAMDATA;
    const appData = options?.appDataDir !== undefined ? options.appDataDir : process.env.APPDATA;
    systemPaths = [
      programData ? path.join(programData, 'ZSystems', 'license.zslic') : '',
      appData ? path.join(appData, 'ZSystems', 'license.zslic') : '',
      homeDir ? path.join(homeDir, '.zsystems', 'license.zslic') : '',
    ].filter(Boolean);
  } else {
    systemPaths = [homeDir ? path.join(homeDir, '.zsystems', 'license.zslic') : ''].filter(Boolean);
  }

  const allPaths: string[] = [];
  for (const candidate of [installPath, ...systemPaths]) {
    if (!candidate) continue;
    if (allPaths.some((existing) => samePath(existing, candidate, platform))) continue;
    allPaths.push(candidate);
  }
  return { explicit: false, installPath, systemPaths, allPaths };
}

export function resolveLicenseFilePaths(options?: LicenseStoreOptions): string[] {
  return resolveLicenseTargets(options).allPaths;
}

function atomicWriteJson(targetPath: string, data: Record<string, unknown>): boolean {
  try {
    mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, targetPath);
    return true;
  } catch {
    return false;
  }
}

function readLicenseCodeFromFile(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Partial<StoredLicenseFile>;
      if (typeof parsed.activationCode === 'string' && parsed.activationCode.trim()) {
        return parsed.activationCode.trim();
      }
    } else if (SIGNED_CODE_REGEX.test(raw)) {
      return raw;
    }
  } catch {
    // Ignore unreadable or corrupted mirror so fallback mirrors can be tried.
  }
  return null;
}

/**
 * Returns every syntactically valid Ed25519/RSA signed license candidate found across
 * install-local (`runtime/license/license.zslic`) and OS-level (`%ProgramData%\ZSystems\license.zslic`)
 * mirrors in priority order. Callers should verify cryptographically before trusting.
 */
export function readPersistedLicenseCandidates(options?: LicenseStoreOptions): PersistedLicenseCandidate[] {
  const candidates: PersistedLicenseCandidate[] = [];
  for (const filePath of resolveLicenseFilePaths(options)) {
    const code = readLicenseCodeFromFile(filePath);
    if (code) candidates.push({ filePath, code });
  }
  return candidates;
}

/**
 * Reads the first persisted signed license code from disk (`runtime/license/license.zslic`,
 * `%ProgramData%\ZSystems\license.zslic`, or `%APPDATA%` fallback). Only the signed token is
 * persisted; never a raw HWID or unsigned flag.
 */
export function readPersistedLicenseCode(options?: LicenseStoreOptions): string | null {
  return readPersistedLicenseCandidates(options)[0]?.code ?? null;
}

/**
 * Writes the verified signed license token to BOTH the install-local mirror
 * (`runtime/license/license.zslic` — survives Windows C: reinstalls) AND the OS-level mirror
 * (`%ProgramData%\ZSystems\license.zslic` — survives app-folder replacements).
 */
export function writePersistedLicenseCode(activationCode: string, options?: LicenseStoreOptions): string | null {
  const trimmed = String(activationCode || '').trim();
  if (!trimmed) return null;
  const payload: StoredLicenseFile = {
    activationCode: trimmed,
    activatedAt: new Date().toISOString(),
  };
  const targets = resolveLicenseTargets(options);
  const platform = options?.platform || process.platform;
  if (targets.explicit) {
    return atomicWriteJson(targets.systemPaths[0], payload as unknown as Record<string, unknown>)
      ? targets.systemPaths[0]
      : null;
  }

  const written: string[] = [];
  if (targets.installPath && atomicWriteJson(targets.installPath, payload as unknown as Record<string, unknown>)) {
    written.push(targets.installPath);
  }
  for (const sysPath of targets.systemPaths) {
    if (targets.installPath && samePath(sysPath, targets.installPath, platform)) continue;
    if (atomicWriteJson(sysPath, payload as unknown as Record<string, unknown>)) {
      written.push(sysPath);
      break;
    }
  }
  return written[0] || null;
}

/**
 * Self-heals missing or stale license mirrors AFTER the license token has been
 * cryptographically and hardware-verified on the current machine.
 */
export function healPersistedLicenseMirrors(verifiedCode: string, options?: LicenseStoreOptions): string[] {
  const trimmed = String(verifiedCode || '').trim();
  if (!trimmed) return [];
  const targets = resolveLicenseTargets(options);
  if (targets.explicit) return [];
  const platform = options?.platform || process.platform;
  const payload: StoredLicenseFile = {
    activationCode: trimmed,
    activatedAt: new Date().toISOString(),
  };
  const healed: string[] = [];
  if (targets.installPath && readLicenseCodeFromFile(targets.installPath) !== trimmed) {
    if (atomicWriteJson(targets.installPath, payload as unknown as Record<string, unknown>)) {
      healed.push(targets.installPath);
    }
  }
  const primarySys = targets.systemPaths[0];
  if (primarySys && readLicenseCodeFromFile(primarySys) !== trimmed) {
    for (const sysPath of targets.systemPaths) {
      if (targets.installPath && samePath(sysPath, targets.installPath, platform)) continue;
      if (readLicenseCodeFromFile(sysPath) === trimmed) break;
      if (atomicWriteJson(sysPath, payload as unknown as Record<string, unknown>)) {
        healed.push(sysPath);
        break;
      }
    }
  }
  return healed;
}

export function readPersistedMonotonicMs(options?: LicenseStoreOptions): number {
  let highest = 0;
  for (const licensePath of resolveLicenseFilePaths(options)) {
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

export function writePersistedMonotonicIso(iso: string, options?: LicenseStoreOptions): void {
  const targets = resolveLicenseTargets(options);
  const platform = options?.platform || process.platform;
  if (targets.explicit) {
    const monoPath = path.join(path.dirname(targets.systemPaths[0]), 'monotonic.json');
    atomicWriteJson(monoPath, { lastSeenAt: iso });
    return;
  }
  if (targets.installPath) {
    atomicWriteJson(path.join(path.dirname(targets.installPath), 'monotonic.json'), { lastSeenAt: iso });
  }
  for (const sysPath of targets.systemPaths) {
    if (targets.installPath && samePath(sysPath, targets.installPath, platform)) continue;
    if (atomicWriteJson(path.join(path.dirname(sysPath), 'monotonic.json'), { lastSeenAt: iso })) {
      break;
    }
  }
}
