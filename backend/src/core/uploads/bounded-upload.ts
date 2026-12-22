/**
 * Central bounded upload factory (Core Pack 1, axis 5).
 *
 * Audit finding C4-01: 10 of 13 FileInterceptor sites checked the file
 * size only AFTER multer had loaded the whole body into RAM
 * (ParseFilePipe MaxFileSizeValidator runs after the interceptor), so a
 * legitimate-looking 500 MB bundle — or a hostile one — was fully
 * buffered in the single Node process before any limit applied.
 *
 * Every upload route must go through `boundedFileInterceptor`:
 *  - `limits.fileSize` is enforced by multer/busboy WHILE receiving;
 *    an oversize file is rejected at reception, never fully buffered.
 *  - Large bundles land in a disk temp file (os.tmpdir()/zs-uploads),
 *    not RAM. The handler reads it via `withUploadedFileBuffer`, which
 *    guarantees the temp file is unlinked on success AND on error.
 *  - Declared extension allowlists run in multer's fileFilter, before
 *    the body is stored. Content (magic-byte) checks stay with the
 *    owning handler/service, which knows the real format.
 *
 * No raw `FileInterceptor(...)` without limits may be added outside
 * this file; the bounded-upload critical spec scans for it.
 */
import { BadRequestException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Tenant-transfer / activation / SaaS package / settings backup bundles. */
export const PACKAGE_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;
/** Offline release zip applied locally (pre-existing interceptor limit). */
export const OFFLINE_RELEASE_UPLOAD_MAX_BYTES = 128 * 1024 * 1024;
/** Public diagnostics bundle (pre-existing interceptor limit). */
export const DIAGNOSTICS_UPLOAD_MAX_BYTES = 30 * 1024 * 1024;
/** Purchase attachment (pre-existing ParseFilePipe limit). */
export const PURCHASE_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export const PACKAGE_UPLOAD_EXTENSIONS = ['.zsbak', '.zip', '.enc'] as const;
export const BACKUP_UPLOAD_EXTENSIONS = ['.zip', '.json'] as const;
export const ZIP_UPLOAD_EXTENSIONS = ['.zip'] as const;
export const PURCHASE_ATTACHMENT_EXTENSIONS = ['.pdf', '.png', '.jpg', '.jpeg', '.webp'] as const;

/**
 * Prompt 3 [C17]: the temp dir is a per-process mkdtemp directory
 * with mode 0700 — never the predictable shared os.tmpdir()/zs-uploads
 * path, where another local user could pre-plant a symlink and
 * redirect uploaded bundles. The created dir is lstat-verified
 * (real directory, not a symlink, owner-only) on every use; a
 * tampered dir is abandoned for a fresh one.
 */
let cachedUploadTempDir: string | null = null;

export function uploadTempDir(): string {
  if (cachedUploadTempDir) {
    try {
      const stat = fs.lstatSync(cachedUploadTempDir);
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(cachedUploadTempDir, 0o700);
        return cachedUploadTempDir;
      }
    } catch {
      // fall through and create a fresh private dir
    }
    cachedUploadTempDir = null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zs-uploads-'));
  fs.chmodSync(dir, 0o700);
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Upload temp directory failed symlink verification');
  }
  cachedUploadTempDir = dir;
  return dir;
}

/**
 * Prompt 3 [C17]: concurrency + total-space caps. Each in-flight
 * upload reserves its maxBytes against a process-wide budget, so N
 * parallel 500 MB bundles cannot fill the disk (or the RAM of the
 * buffer-based handlers) at once; free-space is checked before
 * reception starts. Slots release on discard/consume and, as a
 * backstop, when the response closes.
 */
export const UPLOAD_MAX_CONCURRENT = 4;
export const UPLOAD_TOTAL_RESERVED_MAX_BYTES = 1536 * 1024 * 1024;
let activeUploads = 0;
let reservedUploadBytes = 0;

export function uploadSlotSnapshot(): { active: number; reservedBytes: number } {
  return { active: activeUploads, reservedBytes: reservedUploadBytes };
}

export function acquireUploadSlot(maxBytes: number, dir: string): () => void {
  if (activeUploads >= UPLOAD_MAX_CONCURRENT) {
    throw new BadRequestException('يوجد عدد كبير من عمليات الرفع الجارية، يرجى المحاولة بعد قليل');
  }
  if (reservedUploadBytes + maxBytes > UPLOAD_TOTAL_RESERVED_MAX_BYTES) {
    throw new BadRequestException('مساحة الرفع المؤقتة ممتلئة حالياً، يرجى المحاولة بعد قليل');
  }
  try {
    const stats = fs.statfsSync(dir);
    const freeBytes = Number(stats.bavail) * Number(stats.bsize);
    if (freeBytes < maxBytes + 64 * 1024 * 1024) {
      throw new BadRequestException('لا توجد مساحة كافية على القرص لاستقبال الملف');
    }
  } catch (err) {
    if (err instanceof BadRequestException) throw err;
    // statfs unavailable on this platform: the reserved-bytes cap
    // above still bounds total in-flight space.
  }
  activeUploads += 1;
  reservedUploadBytes += maxBytes;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeUploads = Math.max(0, activeUploads - 1);
    reservedUploadBytes = Math.max(0, reservedUploadBytes - maxBytes);
  };
}

const UPLOAD_RELEASE = Symbol.for('zs.uploadRelease');

export function releaseUploadSlot(file: Express.Multer.File | undefined | null): void {
  const release = (file as unknown as Record<symbol, unknown> | null)?.[UPLOAD_RELEASE];
  if (typeof release === 'function') (release as () => void)();
}

export interface BoundedUploadOptions {
  maxBytes: number;
  /** Declared-extension allowlist (lowercase, dot-prefixed). */
  extensions?: readonly string[];
  /**
   * 'disk-temp' (default): stream to a temp file the handler must
   * consume via withUploadedFileBuffer. 'disk': stream into a final
   * destination directory (the file is kept on success; the handler
   * owns unlinking it on rejection).
   */
  storage?: 'disk-temp' | 'disk';
  /** Final dir, or a per-request resolver (tenant-scoped destinations). */
  destination?: string | ((req: unknown) => string);
  /** When set, every existing component from this root to the destination must not be a symlink. */
  destinationRoot?: string;
  /** Final filename generator for storage:'disk'. */
  filename?: (file: Express.Multer.File) => string;
}

export function boundedFileInterceptor(fieldName: string, options: BoundedUploadOptions) {
  const extensions = options.extensions?.map((e) => e.toLowerCase());
  return FileInterceptor(fieldName, {
    storage: diskStorage({
      destination: (req, file, cb) => {
        try {
          const destination =
            typeof options.destination === 'function' ? options.destination(req) : options.destination;
          const dir = options.storage === 'disk' && destination ? path.resolve(destination) : uploadTempDir();
          if (options.storage === 'disk' && destination) {
            // Final destination: refuse a symlink at the destination
            // or at any existing component below the declared root,
            // before multer writes a single byte through it.
            const root = options.destinationRoot ? path.resolve(options.destinationRoot) : dir;
            if (dir !== root && !dir.startsWith(root + path.sep)) {
              throw new Error('Upload destination escapes its root');
            }
            let current = root;
            const parts = path.relative(root, dir).split(path.sep).filter(Boolean);
            for (const part of ['', ...parts]) {
              if (part) current = path.join(current, part);
              try {
                if (fs.lstatSync(current).isSymbolicLink()) {
                  throw new Error('Upload destination must not be a symlink');
                }
              } catch (err) {
                if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
                break;
              }
            }
            fs.mkdirSync(dir, { recursive: true });
            if (fs.lstatSync(dir).isSymbolicLink()) {
              throw new Error('Upload destination must not be a symlink');
            }
          }
          const release = acquireUploadSlot(options.maxBytes, dir);
          (file as unknown as Record<symbol, unknown>)[UPLOAD_RELEASE] = release;
          const res = (req as { res?: { once?: (event: string, fn: () => void) => void } }).res;
          res?.once?.('close', release);
          cb(null, dir);
        } catch (err) {
          cb(err as Error, '');
        }
      },
      filename: (_req, file, cb) => {
        // Server-generated name only; the client name never reaches disk.
        if (options.storage === 'disk' && options.filename) {
          cb(null, options.filename(file as Express.Multer.File));
          return;
        }
        cb(null, randomUUID());
      },
    }),
    limits: {
      fileSize: options.maxBytes,
      files: 1,
      fields: 32,
      fieldSize: 1024 * 1024,
      parts: 40,
    },
    fileFilter: (_req, file, cb) => {
      if (extensions?.length) {
        const ext = path.extname(file.originalname || '').toLowerCase();
        if (!extensions.includes(ext)) {
          cb(new BadRequestException('نوع الملف غير مسموح به'), false);
          return;
        }
      }
      cb(null, true);
    },
  });
}

/** Unlink an uploaded temp/final file if present; never throws. */
export async function discardUploadedFile(file: Express.Multer.File | undefined | null): Promise<void> {
  try {
    if (file?.path) {
      await fs.promises.unlink(file.path).catch(() => undefined);
    }
  } finally {
    releaseUploadSlot(file);
  }
}

/**
 * Read a disk-temp upload into memory for the existing buffer-based
 * services, then ALWAYS unlink the temp file (success or throw).
 * Reception is disk-bounded; only the owning service's parse step
 * holds the buffer, exactly as before, but an oversize or rejected
 * upload never reaches RAM at all.
 */
export async function withUploadedFileBuffer<T>(
  file: Express.Multer.File,
  fn: (buffer: Buffer) => Promise<T> | T,
): Promise<T> {
  try {
    const buffer = file.buffer?.length ? file.buffer : await fs.promises.readFile(file.path);
    return await fn(buffer);
  } finally {
    await discardUploadedFile(file);
  }
}

/** Magic-byte sniff for purchase attachments; null when unrecognised. */
export type AttachmentKind = 'pdf' | 'png' | 'jpeg' | 'webp';

export function sniffAttachmentKind(head: Buffer): AttachmentKind | null {
  if (head.length >= 4 && head.subarray(0, 4).toString('latin1') === '%PDF') return 'pdf';
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47 &&
    head[4] === 0x0d &&
    head[5] === 0x0a &&
    head[6] === 0x1a &&
    head[7] === 0x0a
  ) {
    return 'png';
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('latin1') === 'RIFF' &&
    head.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export const ATTACHMENT_KIND_EXTENSION: Record<AttachmentKind, string> = {
  pdf: '.pdf',
  png: '.png',
  jpeg: '.jpg',
  webp: '.webp',
};

export const ATTACHMENT_KIND_MIME: Record<AttachmentKind, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};
