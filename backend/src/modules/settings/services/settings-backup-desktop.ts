import { promises as fs } from 'fs';
import * as path from 'path';
import { Kysely } from '../../../database/kysely';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';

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

/** Uploads (Z_DATA_DIR/uploads) + diagnostics logs for the backup ZIP. */
export async function collectBackupFiles(): Promise<{ name: string; data: Buffer }[]> {
  const entries: { name: string; data: Buffer }[] = [];
  const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
  let total = 0;
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let items: import('fs').Dirent[];
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      const entryName = `${prefix}/${item.name}`;
      if (item.isDirectory()) {
        await walk(full, entryName);
      } else if (item.isFile()) {
        const stat = await fs.stat(full).catch(() => null);
        if (!stat || total + stat.size > MAX_TOTAL_BYTES) continue;
        total += stat.size;
        entries.push({ name: entryName, data: await fs.readFile(full) });
      }
    }
  };
  await walk(backupUploadsDir(), 'uploads');
  const logsDir =
    process.env.ZS_LOGS_DIR || (process.env.Z_DATA_DIR ? path.resolve(process.env.Z_DATA_DIR, '..', 'logs') : '');
  if (logsDir) {
    try {
      for (const name of await fs.readdir(logsDir)) {
        if (!name.endsWith('.log')) continue;
        const full = path.join(logsDir, name);
        const stat = await fs.stat(full).catch(() => null);
        if (!stat?.isFile() || stat.size > 5 * 1024 * 1024 || total + stat.size > MAX_TOTAL_BYTES) continue;
        total += stat.size;
        entries.push({ name: `diagnostics/${name}`, data: await fs.readFile(full) });
      }
    } catch {
      // No logs dir yet; diagnostics are best-effort.
    }
  }
  return entries;
}

/** Restore uploads/* entries under Z_DATA_DIR/uploads; traversal-proof. */
export async function restoreBackupFiles(files: { name: string; data: Buffer }[]): Promise<number> {
  const uploadsRoot = path.resolve(backupUploadsDir());
  let restored = 0;
  for (const file of files) {
    if (!file.name.startsWith('uploads/')) continue; // diagnostics stay evidence-only
    const relative = file.name.slice('uploads/'.length);
    const target = path.resolve(uploadsRoot, relative);
    if (target !== uploadsRoot && !target.startsWith(uploadsRoot + path.sep)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.data);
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
