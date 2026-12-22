import * as crypto from 'node:crypto';
import { Readable } from 'node:stream';
import * as zlib from 'node:zlib';

export const PACKAGE_FORMAT = 'ZSBAK1';
export const PACKAGE_FORMAT_V2 = 'ZSBAK2';
export const SUPPORTED_PACKAGE_FORMATS = new Set<string>([PACKAGE_FORMAT, PACKAGE_FORMAT_V2]);

const GCM_MAGIC = Buffer.from('ZSGCM1__', 'ascii'); // 8 bytes
const GCM_SALT_BYTES = 16;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const GCM_PBKDF2_ITERATIONS = 200_000;

/**
 * Decompression caps (Prompt 2, SA9/C20): a package upload is at most
 * 500MB compressed, but gzip expands ~1000x, so every reader bounds
 * decompressed bytes, line length/count, table count and declared
 * rows before allocating. Export chunks are <=4MB lines, so a 16MB
 * line cap never rejects a package this system produced.
 */
export const PACKAGE_MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const PACKAGE_MAX_LINE_BYTES = 16 * 1024 * 1024;
export const PACKAGE_MAX_LINES = 2_000_000;
export const PACKAGE_MAX_TABLES = 1_000;
export const PACKAGE_MAX_ROWS = 20_000_000;
export const PACKAGE_MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

export class TenantPackageError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TenantPackageError';
  }
}

export interface OfflineIdBlock {
  index: number;
  start: number;
  end: number;
}

export interface PackageTableMeta {
  rows: number;
  columns: string[];
  sha256?: string;
}

export const PURCHASE_FILES_CHUNK_TABLE = '__purchase_files__';

export interface PackagePurchaseFileMeta {
  name: string;
  bytes: number;
  sha256: string;
}

export interface PackageManifest {
  format: string;
  createdAt: string;
  source: string;
  tenant: {
    id: string;
    slug: string;
    businessName: string;
    ownerName: string;
    ownerPhone: string;
    ownerEmail: string;
    activityType: string | null;
    planId?: string | null;
    extraFeatures?: string[];
    countryCode?: string | null;
  };
  origin: { tenantId: string; slug: string } | null;
  migration: {
    latest: string;
    count: number;
    appliedMigrations?: string[];
  };
  offlineIdBlock: OfflineIdBlock | null;
  tables: Record<string, PackageTableMeta>;
  packageSha256?: string;
  /** SA3 closure: referenced purchase attachment files carried in the package. */
  purchaseFiles?: PackagePurchaseFileMeta[];
}

export interface PackageChunk {
  table: string;
  json: string;
}

export function isGcmEncrypted(buffer: Buffer): boolean {
  return (
    buffer.length > GCM_MAGIC.length + GCM_SALT_BYTES + GCM_IV_BYTES + GCM_TAG_BYTES &&
    buffer.subarray(0, GCM_MAGIC.length).equals(GCM_MAGIC)
  );
}

export function encryptPackageGcm(buffer: Buffer, passphrase: string): Buffer {
  if (!passphrase) throw new TenantPackageError('BACKUP_PASSPHRASE', 'Passphrase is required for encryption');
  const salt = crypto.randomBytes(GCM_SALT_BYTES);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const key = crypto.pbkdf2Sync(Buffer.from(passphrase, 'utf8'), salt, GCM_PBKDF2_ITERATIONS, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([GCM_MAGIC, salt, iv, tag, encrypted]);
}

export function decryptPackageGcm(buffer: Buffer, passphrase: string): Buffer {
  if (!isGcmEncrypted(buffer)) return buffer;
  if (!passphrase) {
    throw new TenantPackageError('BACKUP_PASSPHRASE', 'This package is encrypted: passphrase is required');
  }
  const saltStart = GCM_MAGIC.length;
  const ivStart = saltStart + GCM_SALT_BYTES;
  const tagStart = ivStart + GCM_IV_BYTES;
  const dataStart = tagStart + GCM_TAG_BYTES;
  const salt = buffer.subarray(saltStart, ivStart);
  const iv = buffer.subarray(ivStart, tagStart);
  const tag = buffer.subarray(tagStart, dataStart);
  const ciphertext = buffer.subarray(dataStart);
  const key = crypto.pbkdf2Sync(Buffer.from(passphrase, 'utf8'), salt, GCM_PBKDF2_ITERATIONS, 32, 'sha256');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new TenantPackageError('BACKUP_PASSPHRASE', 'Wrong backup passphrase, or the package is damaged');
  }
}

// INV-CORE6-ASYNC-PBKDF2: 200k-iteration key derivation must not
// block the event loop on a live server; async variants run on the
// libuv threadpool. Sync variants remain for CLI/tools only.
function pbkdf2Async(passphrase: string, salt: Buffer, iterations: number, keylen: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.pbkdf2(Buffer.from(passphrase, 'utf8'), salt, iterations, keylen, 'sha256', (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
}

export async function encryptPackageGcmAsync(buffer: Buffer, passphrase: string): Promise<Buffer> {
  if (!passphrase) throw new TenantPackageError('BACKUP_PASSPHRASE', 'Passphrase is required for encryption');
  const salt = crypto.randomBytes(GCM_SALT_BYTES);
  const iv = crypto.randomBytes(GCM_IV_BYTES);
  const key = await pbkdf2Async(passphrase, salt, GCM_PBKDF2_ITERATIONS, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return Buffer.concat([GCM_MAGIC, salt, iv, cipher.getAuthTag(), encrypted]);
}

export async function decryptPackageGcmAsync(buffer: Buffer, passphrase: string): Promise<Buffer> {
  if (!isGcmEncrypted(buffer)) return buffer;
  if (!passphrase)
    throw new TenantPackageError('BACKUP_PASSPHRASE', 'This package is encrypted: passphrase is required');
  const saltStart = GCM_MAGIC.length;
  const ivStart = saltStart + GCM_SALT_BYTES;
  const tagStart = ivStart + GCM_IV_BYTES;
  const dataStart = tagStart + GCM_TAG_BYTES;
  const key = await pbkdf2Async(passphrase, buffer.subarray(saltStart, ivStart), GCM_PBKDF2_ITERATIONS, 32);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, buffer.subarray(ivStart, tagStart));
    decipher.setAuthTag(buffer.subarray(tagStart, dataStart));
    return Buffer.concat([decipher.update(buffer.subarray(dataStart)), decipher.final()]);
  } catch {
    throw new TenantPackageError('BACKUP_PASSPHRASE', 'Wrong backup passphrase, or the package is damaged');
  }
}

export function splitOnce(line: string): [string, string] {
  const at = line.indexOf('\t');
  return at < 0 ? [line, ''] : [line.slice(0, at), line.slice(at + 1)];
}

export function validateManifest(format: string, manifestJson: string): PackageManifest {
  if (!SUPPORTED_PACKAGE_FORMATS.has(format) || !manifestJson) {
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (bad header)');
  }
  let manifest: PackageManifest;
  try {
    manifest = JSON.parse(manifestJson) as PackageManifest;
  } catch {
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (invalid manifest JSON)');
  }
  if (
    !manifest ||
    !SUPPORTED_PACKAGE_FORMATS.has(manifest.format) ||
    manifest.format !== format ||
    !manifest.tables ||
    typeof manifest.tables !== 'object' ||
    Array.isArray(manifest.tables)
  ) {
    throw new TenantPackageError('PACKAGE_INVALID', 'Package manifest has no valid table inventory');
  }
  const tableEntries = Object.entries(manifest.tables);
  if (tableEntries.length > PACKAGE_MAX_TABLES) {
    throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package declares too many tables');
  }
  let declaredRows = 0;
  for (const [table, info] of tableEntries) {
    if (
      !/^[a-z][a-z0-9_]*$/.test(table) ||
      !info ||
      !Number.isSafeInteger(info.rows) ||
      info.rows < 0 ||
      !Array.isArray(info.columns)
    ) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Invalid table inventory: ' + table);
    }
    declaredRows += info.rows;
    if (declaredRows > PACKAGE_MAX_ROWS) {
      throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package declares too many rows');
    }
    if (!Array.isArray(info.columns) || info.columns.length > 500) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Invalid table inventory: ' + table);
    }
  }
  if (manifest.purchaseFiles !== undefined) {
    if (!Array.isArray(manifest.purchaseFiles) || manifest.purchaseFiles.length > 10_000) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Invalid purchase file inventory');
    }
    const seen = new Set<string>();
    for (const file of manifest.purchaseFiles) {
      if (
        !file ||
        typeof file.name !== 'string' ||
        !file.name ||
        file.name.includes('/') ||
        file.name.includes('\\') ||
        file.name.includes('..') ||
        seen.has(file.name) ||
        !Number.isSafeInteger(file.bytes) ||
        file.bytes < 0 ||
        file.bytes > 64 * 1024 * 1024 ||
        !/^[0-9a-f]{64}$/.test(String(file.sha256 || ''))
      ) {
        throw new TenantPackageError('PACKAGE_INVALID', 'Invalid purchase file inventory');
      }
      seen.add(file.name);
    }
  }
  return manifest;
}

/**
 * Streaming gzip line-by-line reader (prevents V8 string limit / OOM on 500MB+ packages).
 * Verifies per-table and whole-package SHA-256 checksums for ZSBAK2 packages as chunks stream.
 */
export async function streamPackage(
  input: Buffer | Readable,
  handlers: {
    onManifest?: (manifest: PackageManifest) => Promise<void> | void;
    onChunk?: (chunk: PackageChunk) => Promise<void> | void;
    passphrase?: string;
    skipChecksumVerification?: boolean;
  },
): Promise<{ manifest: PackageManifest; tablesWithChunks: Set<string> }> {
  let sourceStream: Readable;
  if (Buffer.isBuffer(input)) {
    const plain = isGcmEncrypted(input) ? decryptPackageGcm(input, handlers.passphrase ?? '') : input;
    if (plain.length < 2 || plain[0] !== 0x1f || plain[1] !== 0x8b) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (gzip expected)');
    }
    sourceStream = Readable.from(plain);
  } else {
    sourceStream = input;
  }

  const gunzip = zlib.createGunzip();
  sourceStream.pipe(gunzip);

  let manifest: PackageManifest | null = null;
  const tablesWithChunks = new Set<string>();
  const tableHashers = new Map<string, crypto.Hash>();
  const packageHasher = crypto.createHash('sha256');

  let carry = Buffer.alloc(0);

  const processLine = async (line: string, isFirstLine: boolean): Promise<void> => {
    if (isFirstLine) {
      const [format, manifestJson] = splitOnce(line);
      manifest = validateManifest(format, manifestJson);
      if (handlers.onManifest) await handlers.onManifest(manifest);
      return;
    }
    if (!line) return;
    const [table, json] = splitOnce(line);
    if (!table || !json) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Corrupt tenant package line');
    }
    const isPurchaseFileChunk =
      table === PURCHASE_FILES_CHUNK_TABLE && (manifest?.purchaseFiles?.length ?? 0) > 0;
    if (!manifest || (!isPurchaseFileChunk && !Object.prototype.hasOwnProperty.call(manifest.tables, table))) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Undeclared package table: ' + table);
    }
    if (!isPurchaseFileChunk) tablesWithChunks.add(table);
    if (!handlers.skipChecksumVerification && manifest.format === PACKAGE_FORMAT_V2) {
      let tableHasher = tableHashers.get(table);
      if (!tableHasher) {
        tableHasher = crypto.createHash('sha256');
        tableHashers.set(table, tableHasher);
      }
      tableHasher.update(json, 'utf8');
      tableHasher.update('\n');
      packageHasher.update(table, 'utf8');
      packageHasher.update('\t');
      packageHasher.update(json, 'utf8');
      packageHasher.update('\n');
    }
    if (handlers.onChunk) {
      await handlers.onChunk({ table, json });
    }
  };

  let lineIndex = 0;
  let decompressedBytes = 0;
  try {
    for await (const rawChunk of gunzip) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      decompressedBytes += buf.length;
      if (decompressedBytes > PACKAGE_MAX_DECOMPRESSED_BYTES) {
        gunzip.destroy();
        throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package decompressed size exceeds the safety cap');
      }
      if (carry.length + buf.length > PACKAGE_MAX_LINE_BYTES && buf.indexOf(0x0a) < 0) {
        gunzip.destroy();
        throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package line exceeds the safety cap');
      }
      const combined = carry.length > 0 ? Buffer.concat([carry, buf]) : buf;
      let start = 0;
      for (;;) {
        const nl = combined.indexOf(0x0a, start);
        if (nl < 0) break;
        if (nl - start > PACKAGE_MAX_LINE_BYTES) {
          throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package line exceeds the safety cap');
        }
        if (lineIndex === 0 && nl - start > PACKAGE_MAX_MANIFEST_BYTES) {
          throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package manifest exceeds the safety cap');
        }
        const lineText = combined.subarray(start, nl).toString('utf8');
        await processLine(lineText, lineIndex === 0);
        lineIndex += 1;
        if (lineIndex > PACKAGE_MAX_LINES) {
          throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package has too many lines');
        }
        start = nl + 1;
      }
      carry = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    }
    if (carry.length > 0) {
      await processLine(carry.toString('utf8'), lineIndex === 0);
      lineIndex += 1;
    }
  } catch (err: any) {
    if (err instanceof TenantPackageError) throw err;
    if (
      err?.code === 'Z_DATA_ERROR' ||
      /incorrect header check|unexpected end of file|invalid/i.test(String(err?.message))
    ) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (gzip expected)');
    }
    throw err;
  }

  if (!manifest) {
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (empty stream)');
  }
  const finalManifest: PackageManifest = manifest;

  for (const [table, info] of Object.entries(finalManifest.tables)) {
    if (info.rows > 0 && !tablesWithChunks.has(table)) {
      throw new TenantPackageError('PACKAGE_INVALID', `Package is missing the rows of ${table}`);
    }
    if (!handlers.skipChecksumVerification && finalManifest.format === PACKAGE_FORMAT_V2 && info.sha256) {
      const actual = tableHashers.get(table)?.digest('hex') ?? crypto.createHash('sha256').digest('hex');
      if (actual !== info.sha256) {
        throw new TenantPackageError('PACKAGE_CORRUPT', `Checksum mismatch for table ${table}`);
      }
    }
  }

  if (!handlers.skipChecksumVerification && finalManifest.format === PACKAGE_FORMAT_V2 && finalManifest.packageSha256) {
    const actualPkgHash = packageHasher.digest('hex');
    if (actualPkgHash !== finalManifest.packageSha256) {
      throw new TenantPackageError('PACKAGE_CORRUPT', 'Package payload checksum mismatch');
    }
  }

  return { manifest: finalManifest, tablesWithChunks };
}

/**
 * Reads only the manifest header from a package without buffering any data chunks.
 */
export async function readPackageManifest(buffer: Buffer, passphrase?: string): Promise<PackageManifest> {
  const plain = isGcmEncrypted(buffer) ? decryptPackageGcm(buffer, passphrase ?? '') : buffer;
  if (plain.length < 2 || plain[0] !== 0x1f || plain[1] !== 0x8b) {
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (gzip expected)');
  }
  const source = Readable.from(plain);
  const gunzip = zlib.createGunzip();
  source.pipe(gunzip);
  let carry = Buffer.alloc(0);
  try {
    for await (const rawChunk of gunzip) {
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      const combined = carry.length > 0 ? Buffer.concat([carry, buf]) : buf;
      const nl = combined.indexOf(0x0a);
      if (nl >= 0) {
        const firstLine = combined.subarray(0, nl).toString('utf8');
        gunzip.destroy();
        source.destroy();
        const [format, manifestJson] = splitOnce(firstLine);
        return validateManifest(format, manifestJson);
      }
      if (combined.length > PACKAGE_MAX_MANIFEST_BYTES) {
        gunzip.destroy();
        source.destroy();
        throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package manifest exceeds the safety cap');
      }
      carry = Buffer.from(combined);
    }
    if (carry.length > 0) {
      const [format, manifestJson] = splitOnce(carry.toString('utf8'));
      return validateManifest(format, manifestJson);
    }
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (empty stream)');
  } catch (err: any) {
    if (err instanceof TenantPackageError) throw err;
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (gzip expected)');
  }
}

/**
 * Synchronous reader kept for backward compatibility with unit tests and small fixtures.
 * Production imports and previews use `streamPackage()` to avoid V8 string limits.
 */
export function readPackage(
  buffer: Buffer,
  passphrase?: string,
): { manifest: PackageManifest; chunks: PackageChunk[] } {
  const plain = isGcmEncrypted(buffer) ? decryptPackageGcm(buffer, passphrase ?? '') : buffer;
  let text: string;
  try {
    text = zlib.gunzipSync(plain, { maxOutputLength: PACKAGE_MAX_DECOMPRESSED_BYTES }).toString('utf8');
  } catch (error: any) {
    if (error?.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large/i.test(String(error?.message))) {
      throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package decompressed size exceeds the safety cap');
    }
    throw new TenantPackageError('PACKAGE_INVALID', 'Not a tenant package (gzip expected)');
  }
  const lines = text.split('\n');
  if (lines.length > PACKAGE_MAX_LINES) {
    throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package has too many lines');
  }
  if ((lines[0]?.length ?? 0) > PACKAGE_MAX_MANIFEST_BYTES) {
    throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package manifest exceeds the safety cap');
  }
  const [format, manifestJson] = splitOnce(lines[0] ?? '');
  const manifest = validateManifest(format, manifestJson);

  const chunks: PackageChunk[] = [];
  const tableHashers = new Map<string, crypto.Hash>();
  const packageHasher = crypto.createHash('sha256');
  const tablesWithChunks = new Set<string>();

  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (line.length > PACKAGE_MAX_LINE_BYTES) {
      throw new TenantPackageError('PACKAGE_TOO_LARGE', 'Package line exceeds the safety cap');
    }
    const [table, json] = splitOnce(line);
    if (!table || !json) throw new TenantPackageError('PACKAGE_INVALID', 'Corrupt tenant package line');
    const isPurchaseFileChunk =
      table === PURCHASE_FILES_CHUNK_TABLE && (manifest.purchaseFiles?.length ?? 0) > 0;
    if (!isPurchaseFileChunk && !Object.prototype.hasOwnProperty.call(manifest.tables, table)) {
      throw new TenantPackageError('PACKAGE_INVALID', 'Undeclared package table: ' + table);
    }
    if (!isPurchaseFileChunk) tablesWithChunks.add(table);
    if (manifest.format === PACKAGE_FORMAT_V2) {
      let tableHasher = tableHashers.get(table);
      if (!tableHasher) {
        tableHasher = crypto.createHash('sha256');
        tableHashers.set(table, tableHasher);
      }
      tableHasher.update(json, 'utf8');
      tableHasher.update('\n');
      packageHasher.update(table, 'utf8');
      packageHasher.update('\t');
      packageHasher.update(json, 'utf8');
      packageHasher.update('\n');
    }
    chunks.push({ table, json });
  }

  for (const [table, info] of Object.entries(manifest.tables)) {
    if (info.rows > 0 && !tablesWithChunks.has(table)) {
      throw new TenantPackageError('PACKAGE_INVALID', `Package is missing the rows of ${table}`);
    }
    if (manifest.format === PACKAGE_FORMAT_V2 && info.sha256) {
      const actual = tableHashers.get(table)?.digest('hex') ?? crypto.createHash('sha256').digest('hex');
      if (actual !== info.sha256) {
        throw new TenantPackageError('PACKAGE_CORRUPT', `Checksum mismatch for table ${table}`);
      }
    }
  }
  if (manifest.format === PACKAGE_FORMAT_V2 && manifest.packageSha256) {
    if (packageHasher.digest('hex') !== manifest.packageSha256) {
      throw new TenantPackageError('PACKAGE_CORRUPT', 'Package payload checksum mismatch');
    }
  }

  return { manifest, chunks };
}

export async function gzipLines(lines: string[]): Promise<Buffer> {
  const gzip = zlib.createGzip();
  const parts: Buffer[] = [];
  let streamError: Error | null = null;
  const done = new Promise<Buffer>((resolve, reject) => {
    gzip.on('data', (chunk: Buffer) => parts.push(chunk));
    gzip.on('end', () => resolve(Buffer.concat(parts)));
    gzip.on('error', (err) => {
      streamError = err;
      reject(err);
    });
  });
  for (let i = 0; i < lines.length; i += 1) {
    if (streamError) break;
    const payload = i > 0 ? `\n${lines[i]}` : lines[i];
    if (!gzip.write(payload, 'utf8')) {
      await new Promise<void>((resolve) => {
        const onDone = () => {
          gzip.off('drain', onDone);
          gzip.off('error', onDone);
          resolve();
        };
        gzip.once('drain', onDone);
        gzip.once('error', onDone);
      });
    }
  }
  if (!streamError) gzip.end();
  return done;
}
