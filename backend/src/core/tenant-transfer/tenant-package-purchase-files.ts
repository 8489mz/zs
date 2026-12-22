import * as crypto from 'node:crypto';
import { promises as fsPromises } from 'node:fs';
import { sql, type Kysely } from 'kysely';
import { resolveTenantPurchaseFile } from '../uploads/tenant-purchase-files';
import {
  PURCHASE_FILES_CHUNK_TABLE,
  TenantPackageError,
  type PackageChunk,
  type PackageManifest,
} from './transfer-package-codec';

/**
 * SA3 closure — purchase attachment files inside a tenant package.
 * Export: referenced files ride in the bundle (tenant folder first,
 * legacy shared read-compat), so a transfer never silently drops
 * them; symlinks refuse inside resolveTenantPurchaseFile.
 * Import: the bundle's files are validated whole before the import
 * transaction — inventory match, referenced by the package's own
 * purchase_attachments rows, bytes + sha256 exact. An unreferenced,
 * duplicate, missing or corrupt file rejects the import; nothing is
 * silently dropped.
 */

export async function collectPackagePurchaseFiles(params: {
  trx: Kysely<any>;
  tenantId: string;
  hasPurchaseAttachments: boolean;
  manifest: PackageManifest;
  lines: string[];
  packageHasher: crypto.Hash;
}): Promise<void> {
  const { trx, tenantId, manifest, lines, packageHasher } = params;
  manifest.purchaseFiles = [];
  if (!params.hasPurchaseAttachments) return;
  const attachmentRows = await sql<{ file_url: string | null }>`
    select distinct file_url from purchase_attachments where tenant_id = ${tenantId}
  `.execute(trx);
  const names = [
    ...new Set(
      attachmentRows.rows
        .map((row) => String(row.file_url || '').trim())
        .filter((name) => name && !name.includes('/') && !name.includes('\\')),
    ),
  ].sort();
  for (const name of names) {
    const resolved = await resolveTenantPurchaseFile(tenantId, name);
    if (!resolved) continue;
    const data = await fsPromises.readFile(resolved.filePath);
    manifest.purchaseFiles.push({
      name,
      bytes: data.length,
      sha256: crypto.createHash('sha256').update(data).digest('hex'),
    });
    const line = `${PURCHASE_FILES_CHUNK_TABLE}\t${JSON.stringify({ name, dataBase64: data.toString('base64') })}`;
    lines.push(line);
    packageHasher.update(line, 'utf8');
    packageHasher.update('\n');
  }
}

export function validatePackagePurchaseFiles(params: {
  manifest: PackageManifest;
  chunks: PackageChunk[];
  purchaseFileChunks: PackageChunk[];
}): { name: string; data: Buffer }[] {
  const { manifest, chunks, purchaseFileChunks } = params;
  const referencedPurchaseFiles = new Set<string>();
  for (const chunk of chunks) {
    if (chunk.table !== 'purchase_attachments') continue;
    const rows = JSON.parse(chunk.json) as Array<Record<string, unknown>>;
    for (const row of Array.isArray(rows) ? rows : [rows]) {
      const name = String(row?.file_url || '').trim();
      if (name && !name.includes('/') && !name.includes('\\')) referencedPurchaseFiles.add(name);
    }
  }
  const purchaseFilesToRestore: { name: string; data: Buffer }[] = [];
  const inventory = new Map((manifest.purchaseFiles ?? []).map((file) => [file.name, file]));
  const seen = new Set<string>();
  for (const chunk of purchaseFileChunks) {
    const parsed = JSON.parse(chunk.json) as { name?: unknown; dataBase64?: unknown };
    const name = String(parsed?.name || '');
    const meta = inventory.get(name);
    if (!meta || seen.has(name) || !referencedPurchaseFiles.has(name)) {
      throw new TenantPackageError(
        'PACKAGE_INVALID',
        `Package purchase file is undeclared, duplicate or unreferenced: ${name || '(empty)'}`,
      );
    }
    seen.add(name);
    const data = Buffer.from(String(parsed.dataBase64 || ''), 'base64');
    if (data.length !== meta.bytes || crypto.createHash('sha256').update(data).digest('hex') !== meta.sha256) {
      throw new TenantPackageError('PACKAGE_CORRUPT', `Package purchase file is corrupt: ${name}`);
    }
    purchaseFilesToRestore.push({ name, data });
  }
  if (seen.size !== inventory.size) {
    throw new TenantPackageError('PACKAGE_INVALID', 'Package is missing declared purchase files');
  }
  return purchaseFilesToRestore;
}
