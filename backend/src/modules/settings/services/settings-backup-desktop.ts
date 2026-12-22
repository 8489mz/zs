import { promises as fs } from 'fs';
import * as path from 'path';
import { Kysely } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { assertSafeBackupEntryName, backupTenantFolder } from './settings-backup-parse';

/**
 * Desktop backup helpers split out of SettingsBackupService (file-size cap):
 * unattended actor lookup and uploads/diagnostics file collection/restore.
 */

/** Internal actor for unattended/shutdown backups: super_admin preferred, then admin. */
export async function findUnattendedBackupActor(db: Kysely<Database>): Promise<AuthContext | null> {
  const tenantId = String(process.env.TENANT_ID || 'default');
  const accountId = String(process.env.ACCOUNT_ID || tenantId);
  const candidates = await db
    .selectFrom('users')
    .select(['id', 'username', 'role'])
    .where('tenant_id', '=', tenantId)
    .where('role', 'in', ['super_admin', 'admin'])
    .where('is_active', '=', true)
    .orderBy('id', 'asc')
    .execute();
  const admin = candidates.find((row) => row.role === 'super_admin') || candidates[0];
  if (!admin) return null;
  // Internal-only context; no permission or session is exposed to an HTTP caller.
  return {
    userId: Number(admin.id),
    username: String(admin.username),
    role: String(admin.role),
    permissions: ['canManageSettings', 'canManageBackups'],
    sessionId: 'system-backup',
    tenantId,
    accountId,
  };
}

export function backupUploadsDir(): string {
  return process.env.Z_DATA_DIR ? path.join(process.env.Z_DATA_DIR, 'uploads') : path.join(process.cwd(), 'uploads');
}

export interface BackupFilePath {
  name: string;
  filePath: string;
  size: number;
}

const safeTenantFolder = backupTenantFolder;

/**
 * Tenant-folder isolation for backup files (Prompt 2, SA3/SA7):
 * a backup may read ONLY the tenant's own uploads folder
 * (uploads/<tenantId>/**), purchase attachments proven to belong to
 * the tenant by its own purchase_attachments rows (referenced
 * basenames under the legacy shared uploads/purchases folder), and
 * the tenant's own log folder (logs/<tenantId>/*.log). Legacy global
 * logs ride along only on desktop, where the install serves exactly
 * one tenant. Another tenant's files are never read.
 */
export async function listBackupFilePaths(
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
  allowLegacyLogs: boolean,
): Promise<BackupFilePath[]> {
  const entries: BackupFilePath[] = [];
  const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
  const MAX_FILES = 10_000;
  let total = 0;
  const add = (name: string, filePath: string, size: number): void => {
    if (entries.length >= MAX_FILES || total + size > MAX_TOTAL_BYTES) return;
    total += size;
    entries.push({ name, filePath, size });
  };
  const tenantFolder = safeTenantFolder(tenantId);
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let items: import('fs').Dirent[];
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.isSymbolicLink()) continue;
      const full = path.join(dir, item.name);
      const entryName = `${prefix}/${item.name}`;
      if (item.isDirectory()) {
        await walk(full, entryName);
      } else if (item.isFile()) {
        const stat = await fs.stat(full).catch(() => null);
        if (stat) add(entryName, full, stat.size);
      }
    }
  };
  await walk(path.join(backupUploadsDir(), tenantFolder), `uploads/${tenantFolder}`);
  for (const fileName of referencedPurchaseFiles) {
    const base = path.basename(fileName);
    if (!base || base !== fileName) continue;
    const full = path.join(backupUploadsDir(), 'purchases', base);
    const stat = await fs.stat(full).catch(() => null);
    if (stat?.isFile()) add(`uploads/purchases/${base}`, full, stat.size);
  }
  const logsDir =
    process.env.ZS_LOGS_DIR || (process.env.Z_DATA_DIR ? path.resolve(process.env.Z_DATA_DIR, '..', 'logs') : '');
  if (logsDir) {
    const collectLogs = async (dir: string, prefix: string): Promise<void> => {
      try {
        for (const name of await fs.readdir(dir)) {
          if (!name.endsWith('.log')) continue;
          const full = path.join(dir, name);
          const stat = await fs.stat(full).catch(() => null);
          if (stat?.isFile() && stat.size <= 5 * 1024 * 1024) add(`${prefix}/${name}`, full, stat.size);
        }
      } catch {
        // No logs dir yet; diagnostics are best-effort.
      }
    };
    await collectLogs(path.join(logsDir, tenantFolder), `diagnostics/${tenantFolder}`);
    if (allowLegacyLogs) await collectLogs(logsDir, 'diagnostics');
  }
  return entries;
}

/** Buffer variant kept for callers that still need entry bytes. */
export async function collectBackupFiles(
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
  allowLegacyLogs: boolean,
): Promise<{ name: string; data: Buffer }[]> {
  const paths = await listBackupFilePaths(tenantId, referencedPurchaseFiles, allowLegacyLogs);
  const entries: { name: string; data: Buffer }[] = [];
  for (const entry of paths) {
    entries.push({ name: entry.name, data: await fs.readFile(entry.filePath) });
  }
  return entries;
}

/**
 * Restore uploads entries into the tenant's own folder only: the
 * tenant-folder subtree, plus referenced purchase attachments back
 * into the legacy purchases folder. Zip-Slip gate (liquidation SA3):
 * EVERY entry is validated before ANY file is written — a `..`,
 * absolute, backslash or other-tenant path throws
 * BACKUP_UNSAFE_ENTRY_PATH and refuses the file restore outright
 * instead of silently skipping the crafted entry. The resolved
 * target must stay inside the tenant root (or, for a referenced
 * purchase attachment, inside the legacy purchases folder).
 * Diagnostics entries stay evidence-only and are never written; an
 * unreferenced purchases entry is skipped, never written.
 */
export async function restoreBackupFiles(
  files: { name: string; data: Buffer }[],
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
): Promise<number> {
  const uploadsRoot = path.resolve(backupUploadsDir());
  const tenantFolder = safeTenantFolder(tenantId);
  const tenantRoot = path.resolve(uploadsRoot, tenantFolder);
  const purchasesRoot = path.resolve(uploadsRoot, 'purchases');
  const planned: { target: string; data: Buffer }[] = [];
  for (const file of files) {
    assertSafeBackupEntryName(file.name);
    if (!file.name.startsWith('uploads/')) continue; // diagnostics stay evidence-only
    const relative = file.name.slice('uploads/'.length);
    const isTenantFolder = relative.startsWith(`${tenantFolder}/`);
    const purchaseBase = relative.startsWith('purchases/') ? relative.slice('purchases/'.length) : null;
    const isReferencedPurchase =
      purchaseBase !== null &&
      purchaseBase === path.basename(purchaseBase) &&
      referencedPurchaseFiles.has(purchaseBase);
    if (purchaseBase !== null && !isReferencedPurchase) continue;
    if (!isTenantFolder && !isReferencedPurchase) {
      throw new AppError(
        `Backup archive entry escapes the tenant uploads folder and the restore is refused: ${file.name}`,
        'BACKUP_UNSAFE_ENTRY_PATH',
        400,
      );
    }
    const allowedRoot = isTenantFolder ? tenantRoot : purchasesRoot;
    const target = path.resolve(uploadsRoot, relative);
    if (!target.startsWith(allowedRoot + path.sep)) {
      throw new AppError(
        `Backup archive entry escapes the tenant uploads folder and the restore is refused: ${file.name}`,
        'BACKUP_UNSAFE_ENTRY_PATH',
        400,
      );
    }
    planned.push({ target, data: file.data });
  }
  let restored = 0;
  for (const entry of planned) {
    await fs.mkdir(path.dirname(entry.target), { recursive: true });
    await fs.writeFile(entry.target, entry.data);
    restored += 1;
  }
  return restored;
}

export async function isMissingWindowsDriveRoot(folderPath: string): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const match = folderPath.match(/^([A-Za-z]):[\\/]/);
  if (!match) return null;
  const driveLetter = match[1].toUpperCase();
  try {
    await fs.access(`${driveLetter}:\\`);
    return null;
  } catch {
    return driveLetter;
  }
}
export async function resolveAutomatedBackupFolder(
  folderPath: string,
  normalize: (v: unknown) => string,
  defaultFolder: string,
): Promise<string> {
  const normalized = normalize(folderPath);
  const missingDrive = await isMissingWindowsDriveRoot(normalized);
  if (missingDrive) {
    return defaultFolder;
  }
  return normalized;
}
export async function ensureWritableFolder(folderPath: string, defaultFolder: string): Promise<void> {
  const raw = String(folderPath || '').trim();
  if (!raw || raw === '\\\\?' || raw === '\\?' || /[?*<>"|]/.test(raw)) {
    throw new AppError('مسار المجلد غير صالح أو يحتوي على رموز غير مسموحة', 'INVALID_BACKUP_PATH', 400);
  }
  const missingDrive = await isMissingWindowsDriveRoot(raw);
  if (missingDrive) {
    throw new AppError(
      `القرص المحدد (${missingDrive}:) غير موجود على هذا الجهاز. يرجى اختيار مجلد على قرص متاح مثل ${defaultFolder}`,
      'BACKUP_DRIVE_NOT_FOUND',
      400,
    );
  }
  try {
    await fs.mkdir(raw, { recursive: true });
    const probeFile = path.join(raw, `.zs-write-test-${Date.now()}.tmp`);
    await fs.writeFile(probeFile, 'ok', 'utf8');
    await fs.unlink(probeFile);
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    throw new AppError(
      `تعذر الوصول أو الكتابة في المجلد المحدد (${folderPath}): ${err?.message || 'تأكد من صحة المسار وصلاحيات الكتابة'}`,
      'BACKUP_FOLDER_NOT_WRITABLE',
      400,
    );
  }
}
export async function rotateOldBackups(folderPath: string, maxRetention: number = 30): Promise<void> {
  try {
    const files = await fs.readdir(folderPath);
    const backupFiles: { fullPath: string; mtime: number }[] = [];
    for (const file of files) {
      if (file.startsWith('ZERP-') && file.endsWith('.zip')) {
        const fullPath = path.join(folderPath, file);
        const stat = await fs.stat(fullPath);
        backupFiles.push({ fullPath, mtime: stat.mtimeMs });
      }
    }
    if (backupFiles.length > maxRetention) {
      backupFiles.sort((a, b) => b.mtime - a.mtime);
      const toDelete = backupFiles.slice(maxRetention);
      for (const item of toDelete) {
        await fs.unlink(item.fullPath).catch(() => undefined);
      }
    }
  } catch {
    // Rotation failures should not interrupt the backup process
  }
}
