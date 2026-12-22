import * as crypto from 'crypto';
import AdmZip from 'adm-zip';
import { AppError } from '../../../common/errors/app-error';
import { PLATFORM_TENANT_TABLES } from '../../../core/tenant-transfer/tenant-package';
import type { BackupManifest } from './settings-backup-export';
import { validateBackupPurchaseEntries } from '../../../core/uploads/tenant-purchase-files';

export type BackupTableName = string;
export interface BackupEnvelope {
  meta: { version: string; exportedAt: string; source: string; tenantId?: string; accountId?: string };
  tables: Partial<Record<string, unknown[]>>;
}

// Decompression caps (Prompt 2, SA9/C20): checked from ZIP headers
// BEFORE any entry is inflated, so a zip bomb never reaches RAM.
export const BACKUP_MAX_ENTRIES = 10_000;
export const BACKUP_MAX_ENTRY_BYTES = 512 * 1024 * 1024;
export const BACKUP_MAX_TOTAL_UNCOMPRESSED = 1024 * 1024 * 1024;
export const BACKUP_MAX_TOTAL_ROWS = 20_000_000;

export function isTenantBackupDataTable(name: string): boolean {
  return name !== 'tenants' && !PLATFORM_TENANT_TABLES.has(name);
}

/** Tenant folder name inside a backup archive (single source; the
 * desktop restore writer imports this so both sides agree). */
export function backupTenantFolder(tenantId: string): string {
  return String(tenantId || '').replace(/[^A-Za-z0-9_-]/g, '-');
}

/**
 * Zip-Slip gate (liquidation SA3): an archive entry name is data, never
 * a path the restore may follow. Absolute paths, drive letters,
 * backslashes (Windows separators), NUL bytes, empty/dot segments and
 * any `..` segment refuse the WHOLE restore with an explicit error —
 * silently skipping a crafted entry would let the database half of a
 * hostile archive restore while its file half was quietly dropped.
 */
export function assertSafeBackupEntryName(entryName: string): void {
  const name = String(entryName || '');
  const unsafe =
    !name ||
    name.includes('\\') ||
    name.includes('\0') ||
    name.startsWith('/') ||
    /^[A-Za-z]:/.test(name) ||
    name.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');
  if (unsafe) {
    throw new AppError(
      `Backup archive entry path is unsafe and the restore is refused: ${name || '(empty)'}`,
      'BACKUP_UNSAFE_ENTRY_PATH',
      400,
    );
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeBackupEnvelope(payload: unknown): BackupEnvelope {
  if (!isObjectRecord(payload)) throw new AppError('Backup payload must be an object', 'BACKUP_INVALID', 400);
  const meta = isObjectRecord(payload.meta)
    ? {
        version: String(payload.meta.version || '1.0.0'),
        exportedAt: String(payload.meta.exportedAt || payload.meta.exported_at || ''),
        source: String(payload.meta.source || 'manual'),
        tenantId: String(payload.meta.tenantId || ''),
        accountId: String(payload.meta.accountId || ''),
      }
    : { version: '1.0.0', exportedAt: '', source: 'manual' };
  if (!isObjectRecord(payload.tables)) {
    throw new AppError('Backup has no tables object', 'BACKUP_INVALID_TABLES', 400);
  }
  const raw = payload.tables;
  const tables: Partial<Record<BackupTableName, unknown[]>> = {};
  let totalRows = 0;
  for (const [name, rows] of Object.entries(raw)) {
    if (Array.isArray(rows)) {
      totalRows += rows.length;
      if (totalRows > BACKUP_MAX_TOTAL_ROWS) {
        throw new AppError('Backup declares too many rows', 'BACKUP_TOO_LARGE', 400);
      }
    }
    // Old backups may contain billing/session tables. Ignore them for compatibility,
    // but never allow their contents to cross the restore boundary.
    if (isTenantBackupDataTable(name) && /^[a-z][a-z0-9_]*$/.test(name) && Array.isArray(rows)) tables[name] = rows;
  }
  // Never synthesize missing tables as empty arrays: an incomplete/legacy file
  // must not masquerade as a full backup and silently clear absent tables.
  if (!Object.keys(tables).length) {
    throw new AppError('Backup has no restorable tenant tables', 'BACKUP_NO_TENANT_DATA', 400);
  }
  return { meta, tables };
}

export async function parseAndVerifyBackupPayload(
  fileOrPayload: unknown,
): Promise<{ envelope: BackupEnvelope; manifest: BackupManifest; files: { name: string; data: Buffer }[] }> {
  let rawEnvelope: unknown;
  let manifest: BackupManifest;

  if (Buffer.isBuffer(fileOrPayload) || (fileOrPayload && typeof (fileOrPayload as any).buffer !== 'undefined')) {
    const buffer = Buffer.isBuffer(fileOrPayload) ? fileOrPayload : (fileOrPayload as any).buffer;

    let zip;
    try {
      zip = new AdmZip(buffer);
      if (zip.getEntries().length === 0) throw new Error('Not a zip');
    } catch (e) {
      return parseAndVerifyBackupPayload(JSON.parse(buffer.toString('utf8')));
    }

    // Zip-bomb caps from central-directory headers BEFORE inflating
    // any entry (Prompt 2, SA9/C20).
    const entries = zip.getEntries();
    if (entries.length > BACKUP_MAX_ENTRIES) {
      throw new AppError('Backup archive has too many files', 'BACKUP_TOO_LARGE', 400);
    }
    let totalUncompressed = 0;
    for (const entry of entries) {
      // Zip-Slip gate before any entry is inflated (SA3): a crafted
      // path refuses the restore here, before the database is touched.
      assertSafeBackupEntryName(entry.entryName.replace(/\/$/, ''));
      const size = Number((entry as any).header?.size ?? 0);
      if (!Number.isFinite(size) || size < 0 || size > BACKUP_MAX_ENTRY_BYTES) {
        throw new AppError('Backup archive entry exceeds the safety cap', 'BACKUP_TOO_LARGE', 400);
      }
      totalUncompressed += size;
      if (totalUncompressed > BACKUP_MAX_TOTAL_UNCOMPRESSED) {
        throw new AppError('Backup archive decompressed size exceeds the safety cap', 'BACKUP_TOO_LARGE', 400);
      }
    }
    const manifestEntry = zip.getEntry('backup-manifest.json');
    const dbEntry = zip.getEntry('database.json');

    if (!manifestEntry || !dbEntry) {
      throw new AppError('ملف النسخة الاحتياطية غير صالح (ينقصه manifest أو database)', 'BACKUP_INVALID_ZIP', 400);
    }

    const manifestContent = manifestEntry.getData().toString('utf8');
    manifest = JSON.parse(manifestContent);

    const dbContent = dbEntry.getData().toString('utf8');
    const hash = crypto.createHash('sha256').update(dbContent).digest('hex');

    if (hash !== manifest.databaseChecksumSha256) {
      throw new AppError('النسخة الاحتياطية تالفة (Checksum mismatch)', 'BACKUP_CORRUPTED', 400);
    }

    rawEnvelope = JSON.parse(dbContent);
    const envelope = normalizeBackupEnvelope(rawEnvelope);
    // SA3 closure: every archive entry is accounted for. Besides the
    // manifest and database, the only entries a restore accepts are
    // flat purchase files referenced by the envelope's own
    // purchase_attachments rows, under the tenant purchases folder
    // (or the legacy shared purchases folder, mapped into the tenant
    // folder on write). Unknown, nested, duplicate, unreferenced,
    // other-tenant and diagnostics entries reject the whole restore
    // here, before any row or file is written.
    const files: { name: string; data: Buffer }[] = [];
    for (const entry of zip.getEntries()) {
      if (entry.entryName === 'backup-manifest.json' || entry.entryName === 'database.json') continue;
      if (entry.isDirectory) {
        throw new AppError(
          `Backup archive entry is not a referenced tenant purchase file and the restore is refused: ${entry.entryName}`,
          'BACKUP_UNSAFE_ENTRY_PATH',
          400,
        );
      }
      files.push({ name: entry.entryName, data: entry.getData() });
    }
    const referenced = new Set<string>();
    const attachmentRows = Array.isArray(envelope.tables.purchase_attachments)
      ? envelope.tables.purchase_attachments
      : [];
    for (const row of attachmentRows) {
      if (!isObjectRecord(row)) continue;
      const fileUrl = String(row.file_url || '').trim();
      if (fileUrl && !fileUrl.includes('/') && !fileUrl.includes('\\')) referenced.add(fileUrl);
    }
    validateBackupPurchaseEntries(files, String(envelope.meta.tenantId || ''), referenced);
    return { envelope, manifest, files };
  } else {
    const payloadStr = typeof fileOrPayload === 'string' ? fileOrPayload : JSON.stringify(fileOrPayload);
    try {
      rawEnvelope = typeof fileOrPayload === 'string' ? JSON.parse(payloadStr) : fileOrPayload;
    } catch (e) {
      throw new AppError(
        'صيغة النسخة الاحتياطية غير مدعومة (يجب أن تكون ZIP صالحة أو JSON قديم صالح)',
        'BACKUP_INVALID_FORMAT',
        400,
      );
    }

    manifest = {
      formatVersion: 'legacy',
      appVersion: 'unknown',
      createdAt: 'unknown',
      backupType: 'full',
      includesDatabase: true,
      includesFiles: false,
      databaseChecksumSha256: '',
      legacyFormat: true,
    };
  }

  return { envelope: normalizeBackupEnvelope(rawEnvelope), manifest, files: [] };
}
