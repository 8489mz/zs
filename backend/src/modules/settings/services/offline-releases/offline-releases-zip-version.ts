/// <reference types="multer" />
import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { spawn } from 'child_process';
import AdmZip from 'adm-zip';
import { isDesktopRuntimeMode } from '../../../../config/app-mode';
import { getPortableRoot } from './offline-releases-portable-root';
import { assertTrustedOfflineUpdatePackage, verifyReleasePasscode } from './offline-releases-passcode';
import { normalizeReleaseSha256, offlineUpdateRepo } from './offline-releases-channel';
import { resolveActualBackendPort } from './offline-releases-apply';
import {
  UPDATE_STAGE_LABELS_AR,
  UPDATE_STAGE_PERCENT,
  appendUpdaterLog,
  checkUpdateWritePermissions,
  mapUpdaterErrorToArabic,
  readUpdaterStatus,
  resolveUpdaterLogPath,
  resolveUpdaterLogsDir,
  type UpdateErrorCode,
  type UpdateStage,
  type UpdaterStatusRecord,
  writeUpdaterStatus,
} from './offline-releases-updater-diagnostics';

export class OfflineReleasesZipVersion {
  constructor() {}

  async applyLocalZipUpdate(file: Express.Multer.File, passcode?: string) {
    if (!isDesktopRuntimeMode(process.env.APP_MODE)) {
      throw new BadRequestException('تطبيق التحديثات المباشرة متاح فقط في تطبيق سطح المكتب (Desktop App).');
    }

    if (!file || !file.buffer) {
      throw new BadRequestException('ملف التحديث غير موجود');
    }

    const portableRoot = getPortableRoot();
    const runId = `upd-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const fromVersion = this.getCurrentVersion().version;
    const logPath = resolveUpdaterLogPath(portableRoot);

    const failZip = (
      stage: UpdateStage,
      errorCode: UpdateErrorCode,
      technicalError: string,
      messageOverride?: string,
      requiresElevation?: boolean,
    ): BadRequestException => {
      const now = new Date().toISOString();
      appendUpdaterLog(portableRoot, stage, 'ERROR', technicalError, errorCode);
      const errorMessageAr =
        messageOverride || mapUpdaterErrorToArabic(errorCode, stage, { technicalError, requiresElevation });
      writeUpdaterStatus(portableRoot, {
        runId,
        fromVersion,
        targetVersion: 'manual',
        stage,
        stageLabelAr: UPDATE_STAGE_LABELS_AR[stage],
        status: 'failed',
        percent: UPDATE_STAGE_PERCENT[stage],
        errorCode,
        errorMessageAr,
        technicalError,
        requiresElevation: Boolean(requiresElevation),
        rolledBack: false,
        logPath,
        startedAt: now,
        updatedAt: now,
        history: [{ stage, status: 'failed', at: now, message: technicalError, errorCode }],
      });
      return new BadRequestException({
        message: messageOverride || technicalError,
        code: errorCode,
        stage,
        stageLabelAr: UPDATE_STAGE_LABELS_AR[stage],
        errorMessageAr,
        technicalDetails: technicalError,
        requiresElevation: Boolean(requiresElevation),
        logPath,
      });
    };

    try {
      assertTrustedOfflineUpdatePackage(file.buffer, process.env.ZS_TRUSTED_OFFLINE_UPDATE_SHA256);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'فشل التحقق من بصمة حزمة التحديث';
      throw failZip('verifying_sha', 'UPDATE_SHA256_MISMATCH', msg, msg);
    }

    // Verify zip structure and security
    let version = 'manual';
    let manifestChangelog = '';
    try {
      const zip = new AdmZip(file.buffer);
      const entries = zip.getEntries();
      if (entries.length > 5000) throw new BadRequestException('Update archive contains too many entries');
      let totalExpanded = 0;

      let manifestEntry = null;

      for (const entry of entries) {
        const name = entry.entryName.replace(/\\/g, '/');
        // Apply a strict path policy before downstream PowerShell extracts the archive.
        if (
          !name ||
          name.startsWith('/') ||
          /^[a-zA-Z]:/.test(name) ||
          name.split('/').some((part) => part === '..' || part === '.') ||
          name.includes('\0') ||
          name.includes('//')
        ) {
          throw failZip(
            'extracting',
            'UPDATE_ZIP_SLIP',
            `Path traversal in entry: ${name}`,
            'مسار غير آمن في الملف (Path Traversal)',
          );
        }
        const size = Number(entry.header?.size || 0);
        if (!Number.isFinite(size) || size < 0) throw new Error('Invalid ZIP entry size');
        totalExpanded += size;
        if (totalExpanded > 512 * 1024 * 1024) throw new Error('ZIP exceeds maximum expanded size');

        if (name === 'update-manifest.json') manifestEntry = entry;
      }

      if (manifestEntry) {
        const manifestStr = manifestEntry
          .getData()
          .toString('utf8')
          .replace(/^\uFEFF/, '');
        const manifest = JSON.parse(manifestStr) as {
          version?: string;
          changelog?: string;
          requiresPasscode?: boolean;
          passcode?: string;
          passcodeHash?: string;
          passcodeSalt?: string;
          passcodeAlgo?: string;
          files?: Array<{ path: string; sha256: string }>;
          expectedFolders?: string[];
        };

        if (!manifest.version) {
          throw new Error('ملف التحديث يحتوي على manifest غير صالح');
        }

        version = manifest.version.trim();
        manifestChangelog = String(manifest.changelog || '').trim();

        // Passcode validation for ZIP package (supports scrypt-v1 hash or legacy plaintext;
        // respects requiresPasscode: false for free/urgent hotfix packages).
        if (
          manifest.requiresPasscode !== false &&
          (manifest.requiresPasscode === true || manifest.passcodeHash || manifest.passcode)
        ) {
          let verified = false;
          try {
            const res = verifyReleasePasscode(passcode, {
              passcode: manifest.passcode ?? null,
              passcodeHash: manifest.passcodeHash ?? null,
              passcodeSalt: manifest.passcodeSalt ?? null,
              passcodeAlgo: manifest.passcodeAlgo ?? null,
              requiresPasscode: manifest.requiresPasscode ?? true,
            });
            verified = res.ok;
          } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : 'لم يتم تخصيص كود تفعيل لهذا الإصدار بعد.';
            throw failZip('checking', 'UPDATE_PASSCODE_INVALID', msg, msg);
          }
          if (!verified) {
            throw failZip(
              'checking',
              'UPDATE_PASSCODE_INVALID',
              'Local ZIP passcode mismatch',
              'كود تفعيل التحديث غير صحيح. يرجى التواصل مع إدارة النظام للحصول على كود التفعيل المعتمد.',
            );
          }
        }

        // 2. Checksum validation (strictly normalized lowercase 64-hex)
        for (const f of manifest.files || []) {
          const fileEntry = zip.getEntry(f.path) || zip.getEntry(f.path.replace(/\//g, '\\'));
          if (!fileEntry) throw new Error(`الملف المذكور في manifest غير موجود: ${f.path}`);

          const expectedHash = normalizeReleaseSha256(f.sha256);
          const hash = crypto.createHash('sha256').update(fileEntry.getData()).digest('hex').toLowerCase();
          if (!expectedHash || hash !== expectedHash) {
            throw failZip(
              'verifying_sha',
              'UPDATE_SHA256_MISMATCH',
              `Checksum mismatch for ${f.path}`,
              `الملف ${f.path} تالف أو تم التلاعب به (Checksum Mismatch)`,
            );
          }
        }

        // 3. Expected structure validation
        for (const folder of manifest.expectedFolders || []) {
          let found = false;
          for (const entry of entries) {
            const name = entry.entryName.replace(/\\/g, '/');
            if (name.startsWith(folder + '/') || name === folder) {
              found = true;
              break;
            }
          }
          if (!found) throw new Error(`المجلد المطلوب ${folder} غير موجود في ملف التحديث`);
        }
      } else {
        // Fallback for zip packages without update-manifest.json
        const pkgEntry = zip.getEntry('backend/package.json') || zip.getEntry('backend\\package.json');
        if (pkgEntry) {
          try {
            const pkgData = JSON.parse(pkgEntry.getData().toString('utf8')) as { version?: string };
            version = pkgData.version || 'manual';
          } catch {
            version = 'manual';
          }
        }
      }
    } catch (e: unknown) {
      if (e instanceof BadRequestException) throw e;
      const msg = e instanceof Error ? e.message : 'ملف التحديث غير صالح.';
      throw failZip('extracting', 'UPDATE_INVALID_ARCHIVE', msg, msg);
    }

    const perm = checkUpdateWritePermissions(portableRoot);
    if (!perm.writable) {
      throw failZip(
        'checking',
        'UPDATE_PERMISSION_DENIED',
        perm.unwritablePaths.map((u) => `${u.path} (${u.code})`).join('; '),
        perm.messageAr,
        perm.requiresElevation,
      );
    }

    const stagingDir = path.join(portableRoot, 'runtime', 'run', 'update-staging');
    try {
      fs.mkdirSync(stagingDir, { recursive: true });
    } catch {
      /* ignore */
    }

    const patchPath = path.join(stagingDir, 'manual-patch.zip');
    fs.writeFileSync(patchPath, file.buffer);

    const runtimeRunDir = path.join(portableRoot, 'runtime', 'run');
    const pendingFile = path.join(runtimeRunDir, '.update_pending');
    const normalizedExpectedSha =
      normalizeReleaseSha256(process.env.ZS_TRUSTED_OFFLINE_UPDATE_SHA256) ||
      crypto.createHash('sha256').update(file.buffer).digest('hex').toLowerCase();
    const now = new Date().toISOString();

    const payload = {
      runId,
      fromVersion,
      version,
      patchUrl: '',
      localPatchPath: patchPath,
      updateRepo: offlineUpdateRepo(),
      changelog: manifestChangelog || `تحديث محلي يدوي للإصدار ${version}`,
      triggeredBy: 'Local User',
      triggeredAt: now,
      nodeExe: process.execPath,
      backendPid: process.pid,
      backendCwd: process.cwd(),
      backendEntry: process.argv[1] ?? 'dist/main.js',
      backendPort: resolveActualBackendPort(portableRoot),
      dataDir: process.env.Z_DATA_DIR || '',
      logsDir: resolveUpdaterLogsDir(portableRoot),
      electronExePath: process.env.ELECTRON_EXE_PATH || '',
      electronMainPid: Number(process.env.ELECTRON_MAIN_PID || '0'),
      expectedSha256: normalizedExpectedSha,
    };
    fs.writeFileSync(pendingFile, JSON.stringify(payload, null, 2), 'utf8');

    const applyScript = path.join(portableRoot, 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1');
    if (!fs.existsSync(applyScript)) {
      if (process.env.APP_MODE !== 'SELF_CONTAINED' || process.env.NODE_ENV !== 'production') {
        return {
          ok: true,
          runId,
          message: `تم فحص وتأكيد حزمة التحديث (الإصدار v${version}) بنجاح!`,
          version,
        };
      }
      throw failZip(
        'checking',
        'UPDATE_UNKNOWN',
        'ApplyAndRestart.ps1 not found at: ' + applyScript,
        'ApplyAndRestart.ps1 not found at: ' + applyScript,
      );
    }

    if (process.env.NODE_ENV === 'test') {
      return { ok: true, runId, version };
    }

    const logsDir = resolveUpdaterLogsDir(portableRoot);
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
    const spawnLog = path.join(logsDir, 'update-spawn.log');

    // Spawn the detached updater directly. cmd.exe /c start can silently fail
    // due to quoting of Windows paths and is not a reliable handoff for production.
    const psCommand = 'powershell.exe';
    const psArgs = [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-File',
      applyScript,
      '-PortableRoot',
      portableRoot,
    ];

    fs.writeFileSync(
      spawnLog,
      JSON.stringify(
        {
          runId,
          scriptPath: applyScript,
          pendingFilePath: pendingFile,
          localPatchPath: patchPath,
          expectedSha256: normalizedExpectedSha,
          cwd: process.cwd(),
          command: psCommand + ' ' + psArgs.join(' '),
        },
        null,
        2,
      ),
      'utf8',
    );

    writeUpdaterStatus(portableRoot, {
      runId,
      fromVersion,
      targetVersion: version,
      stage: 'stopping_services',
      stageLabelAr: UPDATE_STAGE_LABELS_AR.stopping_services,
      status: 'in_progress',
      percent: UPDATE_STAGE_PERCENT.stopping_services,
      rolledBack: false,
      logPath,
      startedAt: now,
      updatedAt: now,
      history: [
        { stage: 'checking', status: 'completed', at: now, message: 'Manual ZIP preflight & permissions verified' },
        { stage: 'verifying_sha', status: 'completed', at: now, message: 'Manual ZIP SHA-256 and manifest verified' },
        {
          stage: 'stopping_services',
          status: 'started',
          at: now,
          message: 'Detached updater launched; shutting down app',
        },
      ],
    });
    appendUpdaterLog(
      portableRoot,
      'stopping_services',
      'INFO',
      `Spawning ApplyAndRestart.ps1 for manual ZIP v${version}`,
    );

    const ps = spawn(psCommand, psArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: portableRoot,
    });
    if (!ps.pid) {
      throw failZip(
        'stopping_services',
        'UPDATE_UNKNOWN',
        'Could not launch the offline updater process',
        'Could not launch the offline updater process',
      );
    }
    ps.on('error', (error) => console.error('[OfflineUpdate] Updater process launch failed:', error));
    ps.unref();

    setTimeout(() => {
      console.log('[OfflineReleasesService] Shutting down before applying verified ZIP...');
      process.exit(0);
    }, 1500);

    return {
      ok: true,
      runId,
      stage: 'stopping_services' as UpdateStage,
      logPath,
      message: `جاري تطبيق التحديث المحلي (الإصدار ${version}) — سيتم إغلاق التطبيق لتطبيق التحديث`,
      version,
    };
  }

  /**
   * Returns the currently running app version using this priority:
   *
   *  1. runtime/run/.app_version  → written by ApplyAndRestart.ps1 after each auto-update
   *  2. process.cwd()/package.json → the backend's own package.json (always present, no
   *     manual configuration needed — just bump the version before building each release)
   *  3. '0.0.0' as an absolute last resort
   *
   * In desktop mode, also returns `lastUpdateStatus` from runtime/logs/updater-status.json
   * so the UI can display live phases or post-rollback failure diagnostics without adding routes.
   */
  getCurrentVersion(): { version: string; lastUpdateStatus?: UpdaterStatusRecord | null } {
    const portableRoot = getPortableRoot();
    const lastUpdateStatus = isDesktopRuntimeMode(process.env.APP_MODE) ? readUpdaterStatus(portableRoot) : null;

    // 1. Written by the auto-update script on success
    const versionFile = path.join(portableRoot, 'runtime', 'run', '.app_version');
    try {
      if (fs.existsSync(versionFile)) {
        const ver = fs.readFileSync(versionFile, 'utf8').trim();
        if (ver) return lastUpdateStatus ? { version: ver, lastUpdateStatus } : { version: ver };
      }
    } catch {
      /* ignore */
    }

    // 2. Read the backend's own package.json (baked in at build time, always accurate)
    try {
      const pkgPath = path.join(portableRoot, 'resources', 'app.asar.unpacked', 'electron', 'backend', 'package.json');
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (pkg?.version)
          return lastUpdateStatus ? { version: pkg.version, lastUpdateStatus } : { version: pkg.version };
      }
    } catch {
      /* ignore */
    }

    // Fallback for local development if not in portable structure
    try {
      const devPkgPath = path.join(process.cwd(), 'package.json');
      if (fs.existsSync(devPkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(devPkgPath, 'utf8')) as { version?: string };
        if (pkg?.version)
          return lastUpdateStatus ? { version: pkg.version, lastUpdateStatus } : { version: pkg.version };
      }
    } catch {
      /* ignore */
    }

    // 3. Absolute fallback
    return lastUpdateStatus ? { version: '0.0.0', lastUpdateStatus } : { version: '0.0.0' };
  }
}
