import { promises as fs } from 'fs';
import * as path from 'path';
import { Kysely, Transaction, sql } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { ACTIVATION_SETTING_KEYS } from '../../../core/tenant-transfer/protected-setting-keys';
import { assertSafeBackupEntryName } from './settings-backup-parse';
import {
  resolveTenantPurchaseFile,
  tenantUploadFolder,
  uploadsRootDir,
  validateBackupPurchaseEntries,
  writeTenantPurchaseFile,
} from '../../../core/uploads/tenant-purchase-files';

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
  return uploadsRootDir();
}

export interface BackupFilePath {
  name: string;
  filePath: string;
  size: number;
}

/**
 * SA3 closure: a backup carries ONLY the tenant's referenced purchase
 * attachments, read from uploads/<tenantFolder>/purchases (legacy
 * shared copy as the documented read-compat fallback for a row-owned
 * basename) and archived under the tenant purchases entry name. No
 * general tenant-folder walk, no diagnostics logs, no other tenant's
 * files. A symlink at any component refuses the export instead of
 * being followed or silently skipped; a referenced file that exists
 * nowhere is simply absent (the row restores without bytes, as
 * before), but an oversize referenced set fails closed rather than
 * silently truncating.
 */
export async function listBackupFilePaths(
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
  allowLegacyLogs: boolean,
): Promise<BackupFilePath[]> {
  void allowLegacyLogs;
  const entries: BackupFilePath[] = [];
  const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
  const MAX_FILES = 10_000;
  let total = 0;
  const tenantFolder = tenantUploadFolder(tenantId);
  for (const fileName of [...referencedPurchaseFiles].sort()) {
    const resolved = await resolveTenantPurchaseFile(tenantId, fileName);
    if (!resolved) continue;
    const stat = await fs.lstat(resolved.filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new AppError('مسار الملف غير صالح', 'PURCHASE_FILE_SYMLINK_REFUSED', 400);
    }
    if (entries.length >= MAX_FILES || total + stat.size > MAX_TOTAL_BYTES) {
      throw new AppError(
        'Referenced purchase attachments exceed the backup file cap; refusing a truncated backup',
        'BACKUP_TOO_LARGE',
        400,
      );
    }
    total += stat.size;
    entries.push({
      name: `uploads/${tenantFolder}/purchases/${fileName}`,
      filePath: resolved.filePath,
      size: stat.size,
    });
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
 * Pre-write gate for restore: validate every file entry against the
 * tenant's referenced purchase files BEFORE the database transaction
 * opens. Unknown, nested, duplicate, unreferenced, other-tenant or
 * diagnostics entries reject the whole restore here.
 */
export function validateBackupFilesBeforeRestore(
  files: { name: string; data: Buffer }[],
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
): void {
  for (const file of files) assertSafeBackupEntryName(file.name);
  validateBackupPurchaseEntries(files, tenantId, referencedPurchaseFiles);
}

/**
 * Restore purchase files into the tenant purchases folder only
 * (legacy shared entries map into it). Validation of the whole set
 * runs before the first write; symlink components refuse; a write
 * failure propagates — the caller must fail the restore response,
 * never swallow it.
 */
export async function restoreBackupFiles(
  files: { name: string; data: Buffer }[],
  tenantId: string,
  referencedPurchaseFiles: ReadonlySet<string>,
): Promise<number> {
  validateBackupFilesBeforeRestore(files, tenantId, referencedPurchaseFiles);
  const planned = validateBackupPurchaseEntries(files, tenantId, referencedPurchaseFiles);
  const byEntry = new Map(files.map((file) => [file.name, file.data]));
  let restored = 0;
  for (const entry of planned) {
    await writeTenantPurchaseFile(tenantId, entry.base, byEntry.get(entry.entryName) as Buffer);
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
/** Preserve machine-local activation settings across a destructive backup restore. */
export async function snapshotLocalActivationSettings(
  trx: Kysely<Database> | Transaction<Database>,
  tenantId: string,
): Promise<Array<{ key: string; value: string | null }>> {
  const exists = await sql<{ ok: boolean }>`
    select exists (
      select 1 from information_schema.columns
      where table_schema = 'public' and table_name = 'settings' and column_name = 'tenant_id'
    ) as ok
  `.execute(trx);
  if (!exists.rows[0]?.ok) return [];
  const saved = await sql<{ key: string; value: string | null }>`
    select key, value from settings
    where tenant_id = ${tenantId}
      and key in (${sql.join([...ACTIVATION_SETTING_KEYS].map((k) => sql`${k}`))})
  `.execute(trx);
  return saved.rows;
}

export async function restoreLocalActivationSettings(
  trx: Kysely<Database> | Transaction<Database>,
  rows: Array<{ key: string; value: string | null }>,
  scope: { tenantId: string; accountId: string },
): Promise<void> {
  if (!rows.length) return;
  for (const setting of rows) {
    await sql`
      insert into settings (key, value, tenant_id, account_id)
      values (${setting.key}, ${setting.value}, ${scope.tenantId}, ${scope.accountId})
      on conflict (tenant_id, key) do update set value = excluded.value, account_id = excluded.account_id
    `.execute(trx);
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
