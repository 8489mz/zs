import { createWriteStream } from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { isBlockedSettingWriteKey } from '../../../core/tenant-transfer/protected-setting-keys';
import { isDesktopRuntimeMode } from '../../../config/app-mode';
import { listBackupFilePaths } from './settings-backup-desktop';
import { backupTempPath, removeQuietly, writeZipFile } from './settings-backup-stream';

export interface BackupManifest {
  formatVersion: string;
  appVersion: string;
  createdAt: string;
  backupType: string;
  includesDatabase: boolean;
  includesFiles: boolean;
  databaseChecksumSha256: string;
  backupSchemaVersion?: string;
  legacyFormat?: boolean;
  files?: string[];
}

export interface BackupExportDeps {
  db: Kysely<Database>;
  scope: { tenantId: string; accountId: string };
  getAllTenantBackupTables: (db: Kysely<Database>) => Promise<string[]>;
  tableExists: (table: string, db: Kysely<Database>) => Promise<boolean>;
  tableHasColumn: (table: string, column: string, db: Kysely<Database>) => Promise<boolean>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function referencedPurchaseFilesFromRows(rows: unknown[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    if (!isObjectRecord(row)) continue;
    const fileUrl = String(row.file_url || '').trim();
    if (fileUrl && fileUrl === path.basename(fileUrl)) out.add(fileUrl);
  }
  return out;
}

/**
 * Streaming export (Prompt 2, 6-1): database.json is written table
 * by table (id-paginated) to a temp file while hashing, then the
 * ZIP is deflated from disk entry by entry. The whole archive is
 * never built in RAM; the controller streams the file to the client.
 */
export async function exportBackupToFile(
  deps: BackupExportDeps,
  targetPath: string,
): Promise<{ manifest: BackupManifest; filePath: string }> {
  const scope = deps.scope;
  const dbJsonPath = backupTempPath(path.dirname(targetPath), 'dbjson');
  const hash = crypto.createHash('sha256');
  const referencedPurchaseFiles = new Set<string>();
  try {
    const out = createWriteStream(dbJsonPath, { flags: 'wx', mode: 0o600 });
    const write = async (text: string): Promise<void> => {
      hash.update(text, 'utf8');
      if (!out.write(text, 'utf8')) {
        await new Promise<void>((resolve, reject) => {
          out.once('drain', resolve);
          out.once('error', reject);
        });
      }
    };
    try {
      const meta = {
        version: '1.2.0',
        exportedAt: new Date().toISOString(),
        source: 'manual-export',
        tenantId: scope.tenantId,
        accountId: scope.accountId,
      };
      await write(`{"meta":${JSON.stringify(meta)},"tables":{`);
      // Every table must be read from one consistent PostgreSQL
      // snapshot. Without REPEATABLE READ, a sale may appear in
      // one table without its journal/items.
      await deps.db
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (trx) => {
          await sql`set transaction read only`.execute(trx);
          let firstTable = true;
          for (const table of await deps.getAllTenantBackupTables(trx)) {
            const name = String(table);
            if (!(await deps.tableExists(name, trx)) || !(await deps.tableHasColumn(name, 'tenant_id', trx))) continue;
            await write(`${firstTable ? '' : ','}${JSON.stringify(name)}:[`);
            firstTable = false;
            const hasId = await deps.tableHasColumn(name, 'id', trx);
            let firstRow = true;
            const emit = async (rows: unknown[]): Promise<void> => {
              for (const row of rows) {
                if (name === 'settings' && isObjectRecord(row) && isBlockedSettingWriteKey(row.key)) continue;
                if (name === 'purchase_attachments') {
                  for (const f of referencedPurchaseFilesFromRows([row])) referencedPurchaseFiles.add(f);
                }
                await write(`${firstRow ? '' : ','}${JSON.stringify(row)}`);
                firstRow = false;
              }
            };
            if (hasId) {
              const PAGE = 1000;
              for (let offset = 0; ; offset += PAGE) {
                const rows = await (trx as Kysely<any>)
                  .selectFrom(name)
                  .selectAll()
                  .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
                  .orderBy('id', 'asc')
                  .limit(PAGE)
                  .offset(offset)
                  .execute();
                await emit(rows);
                if (rows.length < PAGE) break;
              }
            } else {
              const rows = await (trx as Kysely<any>)
                .selectFrom(name)
                .selectAll()
                .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
                .execute();
              await emit(rows);
            }
            await write(']');
          }
        });
      await write('}}');
    } finally {
      out.end();
      await new Promise<void>((resolve, reject) => {
        out.once('finish', resolve);
        out.once('error', reject);
      });
    }
    // Uploads/logs ride inside the same ZIP, tenant-folder isolated.
    const fileEntries = await listBackupFilePaths(
      scope.tenantId,
      referencedPurchaseFiles,
      isDesktopRuntimeMode(process.env.APP_MODE),
    );
    const manifest: BackupManifest = {
      formatVersion: '1.0',
      appVersion: process.env.npm_package_version || '1.0.0',
      createdAt: new Date().toISOString(),
      backupType: 'full',
      includesDatabase: true,
      includesFiles: fileEntries.length > 0,
      databaseChecksumSha256: hash.digest('hex'),
      backupSchemaVersion: '1.2.0',
      files: fileEntries.map((entry) => entry.name),
    };
    await writeZipFile(targetPath, [
      { name: 'database.json', filePath: dbJsonPath },
      ...fileEntries.map((entry) => ({ name: entry.name, filePath: entry.filePath })),
      { name: 'backup-manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    ]);
    return { manifest, filePath: targetPath };
  } finally {
    await removeQuietly(dbJsonPath);
  }
}
