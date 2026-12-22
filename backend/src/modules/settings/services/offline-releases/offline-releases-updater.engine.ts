import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import AdmZip from 'adm-zip';
import { isApprovedPatchUrl, normalizeReleaseSha256 } from './offline-releases-channel';
import {
  UPDATE_STAGE_LABELS_AR,
  UPDATE_STAGE_PERCENT,
  appendUpdaterLog,
  checkUpdateWritePermissions,
  mapUpdaterErrorToArabic,
  resolveUpdaterLogPath,
  type UpdateErrorCode,
  type UpdateStage,
  type UpdaterStageEvent,
  type UpdaterStatusRecord,
  writeUpdaterStatus,
} from './offline-releases-updater-diagnostics';

export const DEFAULT_MAX_ZIP_ENTRIES = 5000;
export const DEFAULT_MAX_EXPANDED_BYTES = 512 * 1024 * 1024;
export const DEFAULT_FILE_LOCK_BACKOFF_MS = [300, 600, 1200, 2000, 3000, 4000];
export const DEFAULT_DOWNLOAD_BACKOFF_MS = [1000, 2500, 5000];

const RETRYABLE_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EMFILE']);

export class UpdaterStepError extends Error {
  constructor(
    public readonly stage: UpdateStage,
    public readonly errorCode: UpdateErrorCode,
    public readonly technicalError: string,
    public readonly options?: { requiresElevation?: boolean; rolledBack?: boolean },
  ) {
    super(
      mapUpdaterErrorToArabic(errorCode, stage, {
        technicalError,
        requiresElevation: options?.requiresElevation,
        rolledBack: options?.rolledBack,
      }),
    );
    this.name = 'UpdaterStepError';
  }
}

export function isRetryableFsLockError(error: unknown): boolean {
  const err = error as NodeJS.ErrnoException | null;
  if (!err) return false;
  if (err.code && RETRYABLE_LOCK_CODES.has(String(err.code).toUpperCase())) return true;
  const msg = String(err.message || '');
  return /EBUSY|EPERM|sharing violation|being used by another process|access is denied/i.test(msg);
}

export async function withFileLockRetry<T>(
  operation: (attempt: number) => Promise<T> | T,
  options?: {
    backoffMs?: number[];
    sleep?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, delayMs: number, error: unknown) => void;
  },
): Promise<{ result: T; attempts: number }> {
  const backoff = options?.backoffMs ?? DEFAULT_FILE_LOCK_BACKOFF_MS;
  const sleepFn = options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let attempt = 0;

  while (true) {
    attempt += 1;
    try {
      const result = await operation(attempt);
      return { result, attempts: attempt };
    } catch (error) {
      if (!isRetryableFsLockError(error) || attempt > backoff.length) {
        throw error;
      }
      const delayMs = backoff[attempt - 1] ?? 1000;
      options?.onRetry?.(attempt, delayMs, error);
      await sleepFn(delayMs);
    }
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

export async function verifyFileSha256(filePath: string, expectedSha256: string): Promise<{ sha256: string }> {
  const expected = normalizeReleaseSha256(expectedSha256);
  if (!expected) {
    throw new UpdaterStepError('verifying_sha', 'UPDATE_REGISTRY_INVALID', 'Missing or invalid expected SHA-256 pin');
  }
  if (!fs.existsSync(filePath)) {
    throw new UpdaterStepError('verifying_sha', 'UPDATE_DOWNLOAD_INCOMPLETE', `Archive missing at ${filePath}`);
  }
  const actual = await computeFileSha256(filePath);
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new UpdaterStepError(
      'verifying_sha',
      'UPDATE_SHA256_MISMATCH',
      `SHA-256 mismatch: expected=${expected} actual=${actual}`,
    );
  }
  return { sha256: actual };
}

export interface DownloadArchiveOptions {
  url: string;
  destinationPath: string;
  expectedSizeBytes?: number;
  allowUnapprovedUrlForTest?: boolean;
  fetchImpl?: typeof fetch;
  backoffMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  onAttempt?: (attempt: number, message: string) => void;
}

export async function downloadArchiveWithIntegrity(
  options: DownloadArchiveOptions,
): Promise<{ bytesWritten: number; attempts: number }> {
  if (!options.allowUnapprovedUrlForTest && !isApprovedPatchUrl(options.url)) {
    throw new UpdaterStepError(
      'downloading',
      'UPDATE_REGISTRY_INVALID',
      `Patch URL is not on the approved update channel: ${options.url}`,
    );
  }

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const backoff = options.backoffMs ?? DEFAULT_DOWNLOAD_BACKOFF_MS;
  const sleepFn = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const partPath = `${options.destinationPath}.part`;

  fs.mkdirSync(path.dirname(options.destinationPath), { recursive: true });

  let lastError = 'Download failed';
  const maxAttempts = backoff.length + 1;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      options.onAttempt?.(attempt, `Downloading archive (attempt ${attempt}/${maxAttempts})`);
      const res = await fetchFn(options.url, {
        headers: { 'User-Agent': 'Z-ERP-Desktop-Updater' },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const contentType = String(res.headers.get('content-type') || '').toLowerCase();
      if (contentType.includes('text/html')) {
        throw new Error(`Unexpected HTML response (${contentType})`);
      }

      const contentLengthHeader = res.headers.get('content-length');
      const headerLength =
        contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim())
          ? Number(contentLengthHeader.trim())
          : null;

      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length === 0) {
        throw new Error('Downloaded archive is empty (0 bytes)');
      }
      if (headerLength !== null && headerLength > 0 && bytes.length !== headerLength) {
        throw new Error(`Incomplete download: received ${bytes.length} bytes, expected Content-Length ${headerLength}`);
      }
      if (
        typeof options.expectedSizeBytes === 'number' &&
        options.expectedSizeBytes > 0 &&
        bytes.length !== options.expectedSizeBytes
      ) {
        throw new Error(
          `Size mismatch: received ${bytes.length} bytes, expected manifest size ${options.expectedSizeBytes}`,
        );
      }

      fs.writeFileSync(partPath, bytes);
      if (fs.existsSync(options.destinationPath)) fs.unlinkSync(options.destinationPath);
      fs.renameSync(partPath, options.destinationPath);
      return { bytesWritten: bytes.length, attempts: attempt };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      try {
        if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
      } catch {
        /* ignore cleanup */
      }
      if (attempt < maxAttempts) {
        await sleepFn(backoff[attempt - 1] ?? 1000);
      }
    }
  }

  throw new UpdaterStepError('downloading', 'UPDATE_DOWNLOAD_INCOMPLETE', lastError);
}

export function validateZipEntryPath(entryName: string, stagingRoot: string): string {
  const normalized = String(entryName || '').replace(/\\/g, '/');
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.includes('\0') ||
    normalized.includes('//')
  ) {
    throw new UpdaterStepError('extracting', 'UPDATE_ZIP_SLIP', `Unsafe ZIP entry path: ${entryName}`);
  }
  const segments = normalized.split('/').filter((segment, index, arr) => !(index === arr.length - 1 && segment === ''));
  if (segments.length === 0 || segments.some((part) => part === '..' || part === '.')) {
    throw new UpdaterStepError('extracting', 'UPDATE_ZIP_SLIP', `Path traversal segment in ZIP entry: ${entryName}`);
  }
  const safeRoot = path.resolve(stagingRoot) + path.sep;
  const resolvedDest = path.resolve(stagingRoot, ...segments);
  if (!resolvedDest.startsWith(safeRoot) && resolvedDest !== path.resolve(stagingRoot)) {
    throw new UpdaterStepError('extracting', 'UPDATE_ZIP_SLIP', `ZIP entry escapes staging directory: ${entryName}`);
  }
  return resolvedDest;
}

export interface VerifiedExtractedUpdate {
  version: string;
  extractDir: string;
  filesVerified: number;
}

export function extractAndVerifyArchiveToStaging(
  zipPath: string,
  extractDir: string,
  expectedVersion: string,
): VerifiedExtractedUpdate {
  let zip: AdmZip;
  try {
    zip = new AdmZip(zipPath);
  } catch (error) {
    throw new UpdaterStepError(
      'extracting',
      'UPDATE_INVALID_ARCHIVE',
      `Failed to open ZIP archive: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const entries = zip.getEntries();
  if (entries.length === 0 || entries.length > DEFAULT_MAX_ZIP_ENTRIES) {
    throw new UpdaterStepError(
      'extracting',
      'UPDATE_INVALID_ARCHIVE',
      `Archive entry count out of bounds: ${entries.length}`,
    );
  }

  let totalExpanded = 0;
  for (const entry of entries) {
    validateZipEntryPath(entry.entryName, extractDir);
    const size = Number(entry.header?.size || 0);
    if (!Number.isFinite(size) || size < 0) {
      throw new UpdaterStepError('extracting', 'UPDATE_INVALID_ARCHIVE', `Invalid entry size for ${entry.entryName}`);
    }
    totalExpanded += size;
    if (totalExpanded > DEFAULT_MAX_EXPANDED_BYTES) {
      throw new UpdaterStepError('extracting', 'UPDATE_INVALID_ARCHIVE', 'Archive exceeds maximum expanded size');
    }
  }

  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  for (const entry of entries) {
    const dest = validateZipEntryPath(entry.entryName, extractDir);
    if (entry.isDirectory) {
      fs.mkdirSync(dest, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, entry.getData());
    }
  }

  const manifestPath = path.join(extractDir, 'update-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new UpdaterStepError('extracting', 'UPDATE_INVALID_ARCHIVE', 'update-manifest.json missing from archive');
  }
  let manifest: { version?: string; files?: Array<{ path: string; sha256: string }> };
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '');
    manifest = JSON.parse(raw) as { version?: string; files?: Array<{ path: string; sha256: string }> };
  } catch (error) {
    throw new UpdaterStepError(
      'extracting',
      'UPDATE_INVALID_ARCHIVE',
      `Invalid update-manifest.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (String(manifest.version || '').trim() !== String(expectedVersion).trim()) {
    throw new UpdaterStepError(
      'extracting',
      'UPDATE_INVALID_ARCHIVE',
      `Manifest version (${manifest.version}) differs from expected (${expectedVersion})`,
    );
  }
  if (!Array.isArray(manifest.files) || manifest.files.length < 3) {
    throw new UpdaterStepError('extracting', 'UPDATE_INVALID_ARCHIVE', 'Manifest contains insufficient file hashes');
  }

  for (const fileItem of manifest.files) {
    const targetPath = validateZipEntryPath(fileItem.path, extractDir);
    if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
      throw new UpdaterStepError('extracting', 'UPDATE_INVALID_ARCHIVE', `Missing manifest file: ${fileItem.path}`);
    }
    const expectedHash = normalizeReleaseSha256(fileItem.sha256);
    if (!expectedHash) {
      throw new UpdaterStepError('extracting', 'UPDATE_SHA256_MISMATCH', `Invalid SHA-256 entry for ${fileItem.path}`);
    }
    const actualHash = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex').toLowerCase();
    if (actualHash !== expectedHash) {
      throw new UpdaterStepError(
        'extracting',
        'UPDATE_SHA256_MISMATCH',
        `Manifest file checksum mismatch for ${fileItem.path}`,
      );
    }
  }

  for (const reqFile of ['backend/dist/main.js', 'frontend/dist/index.html', 'backend/package.json']) {
    if (!fs.existsSync(path.join(extractDir, reqFile))) {
      throw new UpdaterStepError('extracting', 'UPDATE_INVALID_ARCHIVE', `Missing required artifact: ${reqFile}`);
    }
  }

  return { version: expectedVersion, extractDir, filesVerified: manifest.files.length };
}

export interface AtomicUpdateRunOptions {
  portableRoot: string;
  fromVersion: string;
  targetVersion: string;
  expectedSha256: string;
  patchUrl?: string;
  localPatchPath?: string;
  expectedSizeBytes?: number;
  isElectronMode?: boolean;
  allowUnapprovedUrlForTest?: boolean;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  fileLockBackoffMs?: number[];
  downloadBackoffMs?: number[];
  renameImpl?: (from: string, to: string) => void;
  stopServices?: () => Promise<void>;
  backupDatabase?: (backupDir: string) => Promise<void>;
  restoreDatabase?: (backupDir: string) => Promise<void>;
  runMigrationsAndHealthCheck?: () => Promise<void>;
  restartApplication?: () => Promise<void>;
}

export interface AtomicUpdateRunResult {
  ok: boolean;
  status: UpdaterStatusRecord;
  attempts: {
    download: number;
    swapRetries: number;
  };
}

export async function runAtomicOfflineUpdate(options: AtomicUpdateRunOptions): Promise<AtomicUpdateRunResult> {
  const isElectronMode = options.isElectronMode ?? true;
  const runId = `upd-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const startedAt = new Date().toISOString();
  const logPath = resolveUpdaterLogPath(options.portableRoot);
  const renameFn = options.renameImpl ?? ((from: string, to: string) => fs.renameSync(from, to));

  const appBackendDir = isElectronMode
    ? path.join(options.portableRoot, 'resources', 'app.asar.unpacked', 'electron', 'backend')
    : path.join(options.portableRoot, 'app', 'backend');
  const appFrontendDir = isElectronMode
    ? path.join(options.portableRoot, 'resources', 'app.asar.unpacked', 'dist')
    : path.join(options.portableRoot, 'app', 'frontend');
  const runtimeRunDir = path.join(options.portableRoot, 'runtime', 'run');
  const stagingDir = path.join(runtimeRunDir, 'update-staging', runId);
  const zipPath = path.join(stagingDir, 'patch.zip');
  const extractDir = path.join(stagingDir, 'extracted');
  const backupDir = path.join(
    options.portableRoot,
    'runtime',
    'backups',
    `pre-update-v${options.targetVersion}-${Date.now()}`,
  );

  const history: UpdaterStageEvent[] = [];
  const statusRecord: UpdaterStatusRecord = {
    runId,
    fromVersion: options.fromVersion,
    targetVersion: options.targetVersion,
    stage: 'checking',
    stageLabelAr: UPDATE_STAGE_LABELS_AR.checking,
    status: 'in_progress',
    percent: UPDATE_STAGE_PERCENT.checking,
    rolledBack: false,
    logPath,
    startedAt,
    updatedAt: startedAt,
    history,
  };

  let downloadAttempts = 0;
  let swapRetries = 0;
  let dbBackedUp = false;

  const swappedPairs: Array<{ livePath: string; prevPath: string; newPath: string }> = [];

  const transition = (stage: UpdateStage, message: string, eventStatus: 'started' | 'completed' = 'started') => {
    const now = new Date().toISOString();
    statusRecord.stage = stage;
    statusRecord.stageLabelAr = UPDATE_STAGE_LABELS_AR[stage];
    statusRecord.percent = UPDATE_STAGE_PERCENT[stage];
    statusRecord.updatedAt = now;
    history.push({ stage, status: eventStatus, at: now, message });
    appendUpdaterLog(options.portableRoot, stage, 'INFO', message);
    writeUpdaterStatus(options.portableRoot, statusRecord);
  };

  const rollbackSwapped = async () => {
    for (const pair of [...swappedPairs].reverse()) {
      const failedPath = `${pair.livePath}.__update_failed__`;
      if (fs.existsSync(failedPath)) fs.rmSync(failedPath, { recursive: true, force: true });
      if (fs.existsSync(pair.livePath)) {
        await withFileLockRetry(() => renameFn(pair.livePath, failedPath), {
          backoffMs: options.fileLockBackoffMs,
          sleep: options.sleep,
        });
      }
      if (fs.existsSync(pair.prevPath)) {
        await withFileLockRetry(() => renameFn(pair.prevPath, pair.livePath), {
          backoffMs: options.fileLockBackoffMs,
          sleep: options.sleep,
        });
      }
      if (fs.existsSync(failedPath)) fs.rmSync(failedPath, { recursive: true, force: true });
    }
    if (dbBackedUp && options.restoreDatabase) {
      await options.restoreDatabase(backupDir);
    }
  };

  try {
    // 1. checking
    transition('checking', `Checking release v${options.targetVersion} permissions and SA4 SHA-256 pin`);
    const normalizedExpected = normalizeReleaseSha256(options.expectedSha256);
    if (!normalizedExpected) {
      throw new UpdaterStepError('checking', 'UPDATE_REGISTRY_INVALID', 'Missing valid 64-hex SHA-256 pin');
    }
    const perm = checkUpdateWritePermissions(options.portableRoot, { isElectronMode });
    if (!perm.writable) {
      throw new UpdaterStepError(
        'checking',
        'UPDATE_PERMISSION_DENIED',
        perm.unwritablePaths.map((u) => `${u.path} (${u.code})`).join('; '),
        { requiresElevation: perm.requiresElevation },
      );
    }
    transition('checking', 'Preflight checks passed', 'completed');

    // 2. downloading
    transition(
      'downloading',
      options.localPatchPath ? 'Staging local update archive' : `Downloading ${options.patchUrl}`,
    );
    fs.mkdirSync(stagingDir, { recursive: true });
    if (options.localPatchPath) {
      if (!fs.existsSync(options.localPatchPath)) {
        throw new UpdaterStepError(
          'downloading',
          'UPDATE_DOWNLOAD_INCOMPLETE',
          `Local archive not found: ${options.localPatchPath}`,
        );
      }
      fs.copyFileSync(options.localPatchPath, zipPath);
      downloadAttempts = 1;
    } else if (options.patchUrl) {
      const dl = await downloadArchiveWithIntegrity({
        url: options.patchUrl,
        destinationPath: zipPath,
        expectedSizeBytes: options.expectedSizeBytes,
        allowUnapprovedUrlForTest: options.allowUnapprovedUrlForTest,
        fetchImpl: options.fetchImpl,
        backoffMs: options.downloadBackoffMs,
        sleep: options.sleep,
      });
      downloadAttempts = dl.attempts;
    } else {
      throw new UpdaterStepError('downloading', 'UPDATE_REGISTRY_INVALID', 'No patchUrl or localPatchPath provided');
    }
    transition('downloading', `Archive ready after ${downloadAttempts} attempt(s)`, 'completed');

    // 3. verifying_sha
    transition('verifying_sha', 'Verifying downloaded archive SHA-256 digest');
    await verifyFileSha256(zipPath, normalizedExpected);
    transition('verifying_sha', 'SHA-256 digest verified', 'completed');

    // 4. stopping_services
    transition('stopping_services', 'Stopping background services and waiting for file handles to release');
    if (options.stopServices) {
      await options.stopServices();
    }
    transition('stopping_services', 'Services stopped cleanly', 'completed');

    // 5. extracting
    transition('extracting', 'Validating ZIP entries against Zip Slip and extracting to staging');
    const extracted = extractAndVerifyArchiveToStaging(zipPath, extractDir, options.targetVersion);
    transition('extracting', `Extracted and verified ${extracted.filesVerified} files in staging`, 'completed');

    // 6. applying
    transition('applying', 'Backing up current version and performing atomic directory swap');
    fs.mkdirSync(backupDir, { recursive: true });
    if (options.backupDatabase) {
      await options.backupDatabase(backupDir);
      dbBackedUp = true;
    }

    const targets = [
      {
        srcPath: path.join(extractDir, 'backend', 'dist'),
        livePath: path.join(appBackendDir, 'dist'),
        isDir: true,
      },
      {
        srcPath: path.join(extractDir, 'backend', 'package.json'),
        livePath: path.join(appBackendDir, 'package.json'),
        isDir: false,
      },
      {
        srcPath: path.join(extractDir, 'frontend', 'dist'),
        livePath: appFrontendDir,
        isDir: true,
      },
    ];

    for (const target of targets) {
      const newPath = `${target.livePath}.__update_new__`;
      const prevPath = `${target.livePath}.__update_prev__`;
      fs.mkdirSync(path.dirname(target.livePath), { recursive: true });
      fs.rmSync(newPath, { recursive: true, force: true });
      fs.rmSync(prevPath, { recursive: true, force: true });
      if (target.isDir) {
        fs.cpSync(target.srcPath, newPath, { recursive: true });
      } else {
        fs.copyFileSync(target.srcPath, newPath);
      }

      if (fs.existsSync(target.livePath)) {
        const moveOld = await withFileLockRetry(() => renameFn(target.livePath, prevPath), {
          backoffMs: options.fileLockBackoffMs,
          sleep: options.sleep,
          onRetry: (attempt, delayMs) => {
            swapRetries += 1;
            appendUpdaterLog(
              options.portableRoot,
              'applying',
              'WARN',
              `File lock retry #${attempt} (${delayMs}ms) moving ${target.livePath}`,
            );
          },
        });
        if (moveOld.attempts > 1) {
          appendUpdaterLog(
            options.portableRoot,
            'applying',
            'INFO',
            `Moved ${target.livePath} after ${moveOld.attempts} attempt(s)`,
          );
        }
      }

      try {
        await withFileLockRetry(() => renameFn(newPath, target.livePath), {
          backoffMs: options.fileLockBackoffMs,
          sleep: options.sleep,
          onRetry: (attempt, delayMs) => {
            swapRetries += 1;
            appendUpdaterLog(
              options.portableRoot,
              'applying',
              'WARN',
              `File lock retry #${attempt} (${delayMs}ms) activating ${target.livePath}`,
            );
          },
        });
      } catch (swapErr) {
        // Restore this target immediately if new->live failed after live->prev succeeded.
        if (!fs.existsSync(target.livePath) && fs.existsSync(prevPath)) {
          await withFileLockRetry(() => renameFn(prevPath, target.livePath), {
            backoffMs: options.fileLockBackoffMs,
            sleep: options.sleep,
          }).catch(() => {});
        }
        throw swapErr;
      }

      swappedPairs.push({ livePath: target.livePath, prevPath, newPath });
    }
    transition('applying', 'Atomic swap succeeded', 'completed');

    // 7. migrating
    transition('migrating', 'Running local database migrations and verifying readiness');
    if (options.runMigrationsAndHealthCheck) {
      await options.runMigrationsAndHealthCheck();
    }
    transition('migrating', 'Migrations and readiness checks succeeded', 'completed');

    // 8. restarting
    transition('restarting', 'Writing version marker and finalizing restart');
    fs.mkdirSync(runtimeRunDir, { recursive: true });
    fs.writeFileSync(path.join(runtimeRunDir, '.app_version'), options.targetVersion, 'ascii');
    if (options.restartApplication) {
      await options.restartApplication();
    }
    for (const pair of swappedPairs) {
      fs.rmSync(pair.prevPath, { recursive: true, force: true });
      fs.rmSync(pair.newPath, { recursive: true, force: true });
    }
    fs.rmSync(stagingDir, { recursive: true, force: true });

    const doneAt = new Date().toISOString();
    statusRecord.status = 'succeeded';
    statusRecord.percent = 100;
    statusRecord.updatedAt = doneAt;
    history.push({
      stage: 'restarting',
      status: 'completed',
      at: doneAt,
      message: `Updated to v${options.targetVersion}`,
    });
    appendUpdaterLog(
      options.portableRoot,
      'restarting',
      'INFO',
      `Update to v${options.targetVersion} completed successfully`,
    );
    writeUpdaterStatus(options.portableRoot, statusRecord);

    return { ok: true, status: statusRecord, attempts: { download: downloadAttempts, swapRetries } };
  } catch (error) {
    const failedStage: UpdateStage = error instanceof UpdaterStepError ? error.stage : statusRecord.stage;
    const errorCode: UpdateErrorCode =
      error instanceof UpdaterStepError
        ? error.errorCode
        : isRetryableFsLockError(error)
          ? 'UPDATE_FILE_LOCKED'
          : failedStage === 'migrating'
            ? 'UPDATE_MIGRATION_FAILED'
            : 'UPDATE_UNKNOWN';
    const technicalError =
      error instanceof UpdaterStepError ? error.technicalError : error instanceof Error ? error.message : String(error);

    let rolledBack = false;
    let finalErrorCode: UpdateErrorCode = errorCode;
    if (swappedPairs.length > 0 || dbBackedUp) {
      try {
        appendUpdaterLog(
          options.portableRoot,
          failedStage,
          'WARN',
          `Initiating automatic rollback (${technicalError})`,
        );
        await rollbackSwapped();
        rolledBack = true;
        appendUpdaterLog(
          options.portableRoot,
          failedStage,
          'INFO',
          'Automatic rollback restored previous version cleanly',
        );
      } catch (rbErr) {
        finalErrorCode = 'UPDATE_ROLLBACK_FAILED';
        appendUpdaterLog(
          options.portableRoot,
          failedStage,
          'ERROR',
          `Rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
          'UPDATE_ROLLBACK_FAILED',
        );
      }
    }

    // Clean up partial staging files after failure/rollback.
    try {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup */
    }

    const now = new Date().toISOString();
    const requiresElevation =
      (error instanceof UpdaterStepError && Boolean(error.options?.requiresElevation)) ||
      finalErrorCode === 'UPDATE_PERMISSION_DENIED';
    const errorMessageAr = mapUpdaterErrorToArabic(finalErrorCode, failedStage, {
      technicalError,
      rolledBack,
      requiresElevation,
    });

    statusRecord.stage = failedStage;
    statusRecord.stageLabelAr = UPDATE_STAGE_LABELS_AR[failedStage];
    statusRecord.status = rolledBack ? 'rolled_back' : 'failed';
    statusRecord.errorCode = finalErrorCode;
    statusRecord.errorMessageAr = errorMessageAr;
    statusRecord.technicalError = technicalError;
    statusRecord.requiresElevation = requiresElevation;
    statusRecord.rolledBack = rolledBack;
    statusRecord.updatedAt = now;
    history.push({ stage: failedStage, status: 'failed', at: now, message: technicalError, errorCode: finalErrorCode });
    appendUpdaterLog(options.portableRoot, failedStage, 'ERROR', technicalError, finalErrorCode);
    writeUpdaterStatus(options.portableRoot, statusRecord);

    return { ok: false, status: statusRecord, attempts: { download: downloadAttempts, swapRetries } };
  }
}
