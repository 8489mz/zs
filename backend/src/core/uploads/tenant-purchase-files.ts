import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { AppError } from '../../common/errors/app-error';

/**
 * SA3 closure — purchase attachments are tenant files, never shared.
 *
 * One root for every reader/writer (upload, download, backup export,
 * backup restore, tenant-package transfer, tenant purge): the desktop
 * data dir when Z_DATA_DIR is set, else the process working directory.
 * New files land under uploads/<tenantFolder>/purchases/<basename>.
 * The tenant folder is collision-safe: a sanitized prefix plus a hash
 * of the exact tenant id, so two tenant ids that sanitize to the same
 * string can never share a folder. (The backup archive keeps its own
 * historical folder spelling for entry names; on disk this module is
 * the only spelling.)
 *
 * Legacy read-compat (documented, read-only): a file_url row owned by
 * the tenant whose basename exists only in the old shared
 * uploads/purchases folder may still be downloaded / exported /
 * packaged, and a legacy backup entry uploads/purchases/<base> that
 * the tenant's rows reference is restored INTO the tenant folder.
 * Nothing ever writes to the shared folder again.
 *
 * Symlinks are refused everywhere: every existing path component and
 * the final target are lstat-checked before a read, write or unlink,
 * so a planted link can never redirect a tenant file outside its root.
 */

export function uploadsRootDir(): string {
  return process.env.Z_DATA_DIR
    ? path.join(process.env.Z_DATA_DIR, 'uploads')
    : path.join(process.cwd(), 'uploads');
}

export function tenantUploadFolder(tenantId: string): string {
  const raw = String(tenantId || '');
  const sanitized = raw.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 48) || 'tenant';
  const digest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
  return `${sanitized}-${digest}`;
}

export function tenantPurchasesDir(tenantId: string): string {
  return path.join(uploadsRootDir(), tenantUploadFolder(tenantId), 'purchases');
}

export function legacySharedPurchasesDir(): string {
  return path.join(uploadsRootDir(), 'purchases');
}

/** A stored file_url is only ever a plain basename. */
export function assertPurchaseFileBasename(fileUrl: unknown): string {
  const base = String(fileUrl || '').trim();
  if (
    !base ||
    base !== path.basename(base) ||
    base.includes('/') ||
    base.includes('\\') ||
    base.includes('..') ||
    base.includes('\0')
  ) {
    throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_PATH_INVALID', 400);
  }
  return base;
}

async function lstatOrNull(target: string): Promise<import('fs').Stats | null> {
  try {
    return await fs.lstat(target);
  } catch {
    return null;
  }
}

/**
 * Refuse a symlink at any existing component of `target` below (and
 * including) `root`. Missing components are fine (they will be created
 * as real directories); an existing non-directory component is refused.
 */
export async function assertNoSymlinkComponents(root: string, target: string): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    throw new AppError('مسار الملف خارج مجلد المنشأة', 'PURCHASE_FILE_PATH_INVALID', 400);
  }
  const relative = path.relative(resolvedRoot, resolvedTarget);
  const parts = relative ? relative.split(path.sep) : [];
  let current = resolvedRoot;
  const rootStat = await lstatOrNull(current);
  if (rootStat?.isSymbolicLink()) {
    throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_SYMLINK_REFUSED', 400);
  }
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]);
    const stat = await lstatOrNull(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_SYMLINK_REFUSED', 400);
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_PATH_INVALID', 400);
    }
  }
}

/** Ensure the tenant purchases dir exists as real directories. */
export async function ensureTenantPurchasesDir(tenantId: string): Promise<string> {
  const dir = tenantPurchasesDir(tenantId);
  await assertNoSymlinkComponents(uploadsRootDir(), dir);
  await fs.mkdir(dir, { recursive: true });
  await assertNoSymlinkComponents(uploadsRootDir(), dir);
  return dir;
}

/**
 * Resolve a row-owned basename for reading: the tenant folder first,
 * the legacy shared folder only as the documented read-compat
 * fallback when the tenant file is absent. Symlink anywhere refuses.
 * Returns null when neither copy exists.
 */
export async function resolveTenantPurchaseFile(
  tenantId: string,
  fileUrl: unknown,
): Promise<{ filePath: string; legacy: boolean } | null> {
  const base = assertPurchaseFileBasename(fileUrl);
  const tenantPath = path.join(tenantPurchasesDir(tenantId), base);
  await assertNoSymlinkComponents(uploadsRootDir(), tenantPath);
  const tenantStat = await lstatOrNull(tenantPath);
  if (tenantStat) {
    if (!tenantStat.isFile()) {
      throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_PATH_INVALID', 400);
    }
    return { filePath: tenantPath, legacy: false };
  }
  const legacyPath = path.join(legacySharedPurchasesDir(), base);
  await assertNoSymlinkComponents(uploadsRootDir(), legacyPath);
  const legacyStat = await lstatOrNull(legacyPath);
  if (legacyStat) {
    if (!legacyStat.isFile()) {
      throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_PATH_INVALID', 400);
    }
    return { filePath: legacyPath, legacy: true };
  }
  return null;
}

/**
 * file_url claim gate: a client may only attach a basename that
 * already exists as a real file in the CALLER tenant's purchases
 * folder (the upload endpoint put it there). Another tenant's file,
 * a legacy shared file, or an invented name is refused.
 */
export async function assertTenantPurchaseFileClaimable(tenantId: string, fileUrl: unknown): Promise<string> {
  const base = assertPurchaseFileBasename(fileUrl);
  const target = path.join(tenantPurchasesDir(tenantId), base);
  await assertNoSymlinkComponents(uploadsRootDir(), target);
  const stat = await lstatOrNull(target);
  if (!stat || !stat.isFile()) {
    throw new AppError(
      'ملف المرفق غير موجود في مجلد المنشأة؛ ارفع الملف أولاً',
      'PURCHASE_ATTACHMENT_FILE_NOT_OWNED',
      400,
    );
  }
  return base;
}

/** Write one restored/packaged file into the tenant folder only. */
export async function writeTenantPurchaseFile(
  tenantId: string,
  fileUrl: unknown,
  data: Buffer,
): Promise<string> {
  const base = assertPurchaseFileBasename(fileUrl);
  const dir = await ensureTenantPurchasesDir(tenantId);
  const target = path.join(dir, base);
  await assertNoSymlinkComponents(uploadsRootDir(), target);
  const existing = await lstatOrNull(target);
  if (existing && !existing.isFile()) {
    throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_PATH_INVALID', 400);
  }
  await fs.writeFile(target, data);
  return target;
}

/**
 * Purge: unlink the tenant copy always; unlink the legacy shared copy
 * only when the caller proved no other tenant row references the
 * basename. Symlinked targets are refused (never followed).
 */
export async function unlinkTenantPurchaseFiles(
  tenantId: string,
  fileUrl: unknown,
  legacyUnreferenced: boolean,
): Promise<void> {
  const base = assertPurchaseFileBasename(fileUrl);
  const targets = [path.join(tenantPurchasesDir(tenantId), base)];
  if (legacyUnreferenced) targets.push(path.join(legacySharedPurchasesDir(), base));
  for (const target of targets) {
    await assertNoSymlinkComponents(uploadsRootDir(), target);
    const stat = await lstatOrNull(target);
    if (!stat) continue;
    if (!stat.isFile()) {
      throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_PATH_INVALID', 400);
    }
    await fs.unlink(target);
  }
}

/** Historical backup-archive tenant folder spelling (pre-closure). */
export function legacyBackupTenantFolder(tenantId: string): string {
  return String(tenantId || '').replace(/[^A-Za-z0-9_-]/g, '-');
}

export interface PlannedPurchaseFileRestore {
  base: string;
  entryName: string;
}

/**
 * Whole-archive file gate, run BEFORE any database or file write.
 * The only file entries a restore accepts are flat, referenced
 * purchase attachments under the tenant purchases folder (current or
 * historical archive spelling) or the legacy shared purchases folder
 * (mapped into the tenant folder on write). Anything else — another
 * tenant's folder, an unreferenced file, a nested path, a duplicate,
 * a diagnostics entry, an unknown entry — rejects the whole restore.
 */
export function validateBackupPurchaseEntries(
  files: ReadonlyArray<{ name: string }>,
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
): PlannedPurchaseFileRestore[] {
  const tenantPrefixes = new Set([
    `uploads/${tenantUploadFolder(tenantId)}/purchases/`,
    `uploads/${legacyBackupTenantFolder(tenantId)}/purchases/`,
  ]);
  const planned: PlannedPurchaseFileRestore[] = [];
  const seenBases = new Set<string>();
  const seenNames = new Set<string>();
  for (const file of files) {
    const name = String(file?.name || '');
    const reject = (): never => {
      throw new AppError(
        `Backup archive entry is not a referenced tenant purchase file and the restore is refused: ${name || '(empty)'}`,
        'BACKUP_UNSAFE_ENTRY_PATH',
        400,
      );
    };
    if (!name || seenNames.has(name)) reject();
    seenNames.add(name);
    let base: string | null = null;
    for (const prefix of tenantPrefixes) {
      if (name.startsWith(prefix)) base = name.slice(prefix.length);
    }
    if (base === null && name.startsWith('uploads/purchases/')) {
      base = name.slice('uploads/purchases/'.length);
    }
    if (base === null || !base || base.includes('/') || base.includes('\\')) reject();
    if (base !== path.basename(base as string) || (base as string).includes('..')) reject();
    if (!referencedPurchaseFiles.has(base as string)) reject();
    if (seenBases.has(base as string)) reject();
    seenBases.add(base as string);
    planned.push({ base: base as string, entryName: name });
  }
  return planned;
}
