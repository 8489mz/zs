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

export function uploadTempDir(): string {
  const dir = path.join(os.tmpdir(), 'zs-uploads');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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
  destination?: string;
  /** Final filename generator for storage:'disk'. */
  filename?: (file: Express.Multer.File) => string;
}

export function boundedFileInterceptor(fieldName: string, options: BoundedUploadOptions) {
  const extensions = options.extensions?.map((e) => e.toLowerCase());
  return FileInterceptor(fieldName, {
    storage: diskStorage({
      destination: (_req, _file, cb) => {
        try {
          const dir =
            options.storage === 'disk' && options.destination ? path.resolve(options.destination) : uploadTempDir();
          fs.mkdirSync(dir, { recursive: true });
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
  if (file?.path) {
    await fs.promises.unlink(file.path).catch(() => undefined);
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
