import type { Kysely } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import { BadRequestException } from '@nestjs/common';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { isDesktopRuntimeMode } from '../../../../config/app-mode';
import { getPortableRoot } from './offline-releases-portable-root';
import { verifyReleasePasscode } from './offline-releases-passcode';
import { assertRegistryRelease, offlineUpdateRepo } from './offline-releases-channel';
import { spawnDetachedApplyScript } from './offline-releases-process-launcher';
import {
  UPDATE_STAGE_LABELS_AR,
  UPDATE_STAGE_PERCENT,
  appendUpdaterLog,
  checkUpdateWritePermissions,
  mapUpdaterErrorToArabic,
  resolveUpdaterLogPath,
  resolveUpdaterLogsDir,
  type UpdateErrorCode,
  type UpdateStage,
  type UpdaterStatusRecord,
  writeUpdaterStatus,
} from './offline-releases-updater-diagnostics';

export const STRICT_VERSION_REGEX = /^\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.-]+)?$/;

/** Actual backend port written by Electron (runtime/run/.backend_port). */
export function resolveActualBackendPort(portableRoot: string): string {
  const candidates = [
    path.join(portableRoot, 'runtime', 'run', '.backend_port'),
    process.env.Z_DATA_DIR ? path.join(process.env.Z_DATA_DIR, '..', 'run', '.backend_port') : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const fromFile = fs.readFileSync(candidate, 'utf8').trim();
      if (/^\d{2,5}$/.test(fromFile)) return fromFile;
    } catch {
      // No port file yet; try next candidate.
    }
  }
  return process.env.APP_PORT ?? process.env.BACKEND_PORT ?? '3001';
}

function readInstalledVersion(portableRoot: string): string {
  const versionFile = path.join(portableRoot, 'runtime', 'run', '.app_version');
  try {
    if (fs.existsSync(versionFile)) {
      const ver = fs.readFileSync(versionFile, 'utf8').trim();
      if (ver) return ver;
    }
  } catch {
    /* ignore */
  }
  const pkgCandidates = [
    path.join(portableRoot, 'resources', 'app.asar.unpacked', 'electron', 'backend', 'package.json'),
    path.join(process.cwd(), 'package.json'),
  ];
  for (const pkgPath of pkgCandidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
        if (pkg?.version) return pkg.version;
      }
    } catch {
      /* ignore */
    }
  }
  return '0.0.0';
}

function recordPreflightFailure(
  portableRoot: string,
  params: {
    runId: string;
    fromVersion: string;
    targetVersion: string;
    stage: UpdateStage;
    errorCode: UpdateErrorCode;
    technicalError: string;
    messageOverride?: string;
    requiresElevation?: boolean;
  },
): BadRequestException {
  const now = new Date().toISOString();
  const logPath = appendUpdaterLog(portableRoot, params.stage, 'ERROR', params.technicalError, params.errorCode);
  const hasArabicOverride = Boolean(params.messageOverride && /[\u0600-\u06FF]/.test(params.messageOverride));
  const errorMessageAr = hasArabicOverride
    ? params.messageOverride!
    : mapUpdaterErrorToArabic(params.errorCode, params.stage, {
        technicalError: params.technicalError,
        requiresElevation: params.requiresElevation,
      });
  const record: UpdaterStatusRecord = {
    runId: params.runId,
    fromVersion: params.fromVersion,
    targetVersion: params.targetVersion,
    stage: params.stage,
    stageLabelAr: UPDATE_STAGE_LABELS_AR[params.stage],
    status: 'failed',
    percent: UPDATE_STAGE_PERCENT[params.stage],
    errorCode: params.errorCode,
    errorMessageAr,
    technicalError: params.technicalError,
    requiresElevation: Boolean(params.requiresElevation),
    rolledBack: false,
    logPath,
    startedAt: now,
    updatedAt: now,
    history: [
      {
        stage: params.stage,
        status: 'failed',
        at: now,
        message: params.technicalError,
        errorCode: params.errorCode,
      },
    ],
  };
  writeUpdaterStatus(portableRoot, record);
  return new BadRequestException({
    message: params.messageOverride || params.technicalError,
    code: params.errorCode,
    stage: params.stage,
    stageLabelAr: UPDATE_STAGE_LABELS_AR[params.stage],
    errorMessageAr,
    technicalDetails: params.technicalError,
    requiresElevation: Boolean(params.requiresElevation),
    logPath,
  });
}

export class OfflineReleasesApply {
  constructor(private readonly db: Kysely<Database>) {}

  /**
   * Writes .update_pending marker then spawns ApplyAndRestart.ps1 as a
   * detached process that will: download the patch, apply it, run migrations,
   * and restart the backend — all without any manual user intervention.
   */
  async triggerUpdate(auth: AuthContext) {
    if (!isDesktopRuntimeMode(process.env.APP_MODE)) {
      throw new BadRequestException('Cloud SaaS must never apply desktop updates');
    }
    const active = await this.db
      .selectFrom('offline_releases')
      .selectAll()
      .where('is_active', '=', true)
      .orderBy('promoted_at', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (!active) {
      throw new BadRequestException('لا يوجد إصدار مفعّل حالياً');
    }

    const portableRoot = getPortableRoot();
    const runId = `upd-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const fromVersion = readInstalledVersion(portableRoot);

    let registry: { patchUrl: string; sha256: string };
    try {
      registry = assertRegistryRelease(active);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: active.version,
        stage: 'checking',
        errorCode: 'UPDATE_REGISTRY_INVALID',
        technicalError: msg,
        messageOverride: msg,
      });
    }

    const perm = checkUpdateWritePermissions(portableRoot);
    if (!perm.writable) {
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: active.version,
        stage: 'checking',
        errorCode: 'UPDATE_PERMISSION_DENIED',
        technicalError: perm.unwritablePaths.map((u) => `${u.path} (${u.code})`).join('; '),
        messageOverride: perm.messageAr,
        requiresElevation: perm.requiresElevation,
      });
    }

    const runtimeRunDir = path.join(portableRoot, 'runtime', 'run');
    try {
      fs.mkdirSync(runtimeRunDir, { recursive: true });
    } catch {
      /* ignore */
    }

    const now = new Date().toISOString();
    const logPath = appendUpdaterLog(
      portableRoot,
      'checking',
      'INFO',
      `Approved triggerUpdate v${fromVersion} -> v${active.version} (${registry.patchUrl})`,
    );
    writeUpdaterStatus(portableRoot, {
      runId,
      fromVersion,
      targetVersion: active.version,
      stage: 'stopping_services',
      stageLabelAr: UPDATE_STAGE_LABELS_AR.stopping_services,
      status: 'in_progress',
      percent: UPDATE_STAGE_PERCENT.stopping_services,
      rolledBack: false,
      logPath,
      startedAt: now,
      updatedAt: now,
      history: [
        { stage: 'checking', status: 'completed', at: now, message: 'SA4 registry & write permissions verified' },
        {
          stage: 'stopping_services',
          status: 'started',
          at: now,
          message: 'Launching detached updater and exiting app',
        },
      ],
    });

    // Write the pending marker with all runtime info the restart script needs
    const pendingFile = path.join(runtimeRunDir, '.update_pending');
    const payload = {
      runId,
      fromVersion,
      version: active.version,
      patchUrl: registry.patchUrl,
      expectedSha256: registry.sha256,
      updateRepo: offlineUpdateRepo(),
      changelog: active.changelog,
      triggeredBy: auth.username ?? auth.role,
      triggeredAt: now,
      // Runtime context for ApplyAndRestart.ps1
      nodeExe: process.execPath,
      backendPid: process.pid,
      backendCwd: process.cwd(),
      backendEntry: process.argv[1] ?? 'dist/main.js',
      backendPort: resolveActualBackendPort(portableRoot),
      dataDir: process.env.Z_DATA_DIR || '',
      logsDir: resolveUpdaterLogsDir(portableRoot),
      electronExePath: process.env.ELECTRON_EXE_PATH || '',
      electronMainPid: Number(process.env.ELECTRON_MAIN_PID || '0'),
    };
    fs.writeFileSync(pendingFile, JSON.stringify(payload, null, 2), 'utf8');

    // Spawn ApplyAndRestart.ps1 detached so it survives backend exit and Electron shutdown.
    const applyScript = path.join(portableRoot, 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1');
    if (fs.existsSync(applyScript)) {
      try {
        const launched = spawnDetachedApplyScript(applyScript, portableRoot);
        appendUpdaterLog(
          portableRoot,
          'stopping_services',
          'INFO',
          `Detached ApplyAndRestart.ps1 started (pid=${launched.pid}, method=${launched.method}) for v${active.version}`,
        );
      } catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error);
        throw recordPreflightFailure(portableRoot, {
          runId,
          fromVersion,
          targetVersion: active.version,
          stage: 'stopping_services',
          errorCode: 'UPDATE_UNKNOWN',
          technicalError: errMsg,
          messageOverride: errMsg,
        });
      }
    }

    // Exit after the HTTP response is sent
    setTimeout(() => process.exit(0), 1500);

    return {
      ok: true,
      runId,
      stage: 'stopping_services' as UpdateStage,
      logPath,
      message: `جاري تطبيق الإصدار ${active.version} — سيتم إعادة تشغيل التطبيق تلقائياً خلال لحظات`,
      version: active.version,
    };
  }

  /**
   * Called by the local desktop client to apply an update downloaded from SaaS.
   */
  async applyLocalUpdate(body: {
    version: string;
    patchUrl?: string;
    changelog?: string;
    passcode?: string;
    requiresFullInstaller?: boolean;
  }) {
    if (!isDesktopRuntimeMode(process.env.APP_MODE)) {
      throw new BadRequestException('Updates can only be applied in Desktop/Offline mode');
    }

    if (!body.version) {
      throw new BadRequestException('version is required');
    }
    const cleanVersion = body.version.trim();
    if (!STRICT_VERSION_REGEX.test(cleanVersion)) {
      throw new BadRequestException('Invalid version format');
    }
    if (body.requiresFullInstaller) {
      return {
        ok: false,
        requiresFullInstaller: true,
        version: cleanVersion,
        message: 'هذا الإصدار يحتاج تثبيتاً كاملاً جديداً ولا يمكن تطبيقه كتحديث جزئي',
      };
    }

    const portableRoot = getPortableRoot();
    const runId = `upd-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const fromVersion = readInstalledVersion(portableRoot);

    // Registry-only (Prompt 2, SA4): the release row must exist with
    // an approved-channel URL and a SHA-256 pin. A caller-supplied
    // patchUrl is never used; when present as a URL it must match
    // the registry exactly.
    const release = await this.db
      .selectFrom('offline_releases')
      .selectAll()
      .where('version', '=', cleanVersion)
      .executeTakeFirst();
    let registry: { patchUrl: string; sha256: string };
    try {
      registry = assertRegistryRelease(release);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: cleanVersion,
        stage: 'checking',
        errorCode: 'UPDATE_REGISTRY_INVALID',
        technicalError: msg,
        messageOverride: msg,
      });
    }
    if (body.patchUrl && /^https?:\/\//i.test(body.patchUrl) && body.patchUrl.trim() !== registry.patchUrl) {
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: cleanVersion,
        stage: 'checking',
        errorCode: 'UPDATE_REGISTRY_INVALID',
        technicalError: 'patchUrl does not match the releases registry',
        messageOverride: 'patchUrl does not match the releases registry',
      });
    }

    // Fail closed when passcode is required: verify via scrypt-v1 passcode_hash + passcode_salt
    // (works even when plaintext passcode is NULL locally on OTA clients) or legacy plaintext.
    // Free/urgent hotfix releases with requires_passcode === false skip passcode verification.
    if (release?.requires_passcode !== false) {
      let verified = false;
      try {
        const res = verifyReleasePasscode(body.passcode, {
          passcode: release?.passcode,
          passcodeHash: release?.passcode_hash,
          passcodeSalt: release?.passcode_salt,
          passcodeAlgo: release?.passcode_algo,
          requiresPasscode: release?.requires_passcode,
        });
        verified = res.ok;
      } catch (error: unknown) {
        const msg = error instanceof Error ? error.message : 'لم يتم تخصيص كود تفعيل لهذا الإصدار بعد.';
        throw recordPreflightFailure(portableRoot, {
          runId,
          fromVersion,
          targetVersion: cleanVersion,
          stage: 'checking',
          errorCode: 'UPDATE_PASSCODE_INVALID',
          technicalError: msg,
          messageOverride: msg,
        });
      }
      if (!verified) {
        const msg = 'كود تفعيل التحديث غير صحيح. يرجى التواصل مع إدارة النظام للحصول على كود التفعيل المعتمد.';
        throw recordPreflightFailure(portableRoot, {
          runId,
          fromVersion,
          targetVersion: cleanVersion,
          stage: 'checking',
          errorCode: 'UPDATE_PASSCODE_INVALID',
          technicalError: 'Passcode verification failed',
          messageOverride: msg,
        });
      }
    }

    // Preflight write-permission check BEFORE closing the app or modifying files.
    const perm = checkUpdateWritePermissions(portableRoot);
    if (!perm.writable) {
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: cleanVersion,
        stage: 'checking',
        errorCode: 'UPDATE_PERMISSION_DENIED',
        technicalError: perm.unwritablePaths.map((u) => `${u.path} (${u.code})`).join('; '),
        messageOverride: perm.messageAr,
        requiresElevation: perm.requiresElevation,
      });
    }

    const runtimeRunDir = path.join(portableRoot, 'runtime', 'run');
    try {
      fs.mkdirSync(runtimeRunDir, { recursive: true });
    } catch {
      /* ignore */
    }

    let resolvedLocalPatchPath = '';
    const isOnlineUrl = /^https?:\/\//i.test(body.patchUrl || '');
    if (!isOnlineUrl) {
      const possibleLocalPatchPaths = [
        path.join(portableRoot, 'updates', `Z-ERP-Patch-v${cleanVersion}.zip`),
        path.join(portableRoot, '..', 'updates', `Z-ERP-Patch-v${cleanVersion}.zip`),
        path.join(portableRoot, 'runtime', 'run', 'update-staging', 'manual-patch.zip'),
      ];
      for (const p of possibleLocalPatchPaths) {
        if (fs.existsSync(p)) {
          resolvedLocalPatchPath = p;
          break;
        }
      }
    }

    const applyScript = path.join(portableRoot, 'tools', 'launcher', 'scripts', 'ApplyAndRestart.ps1');
    if (!fs.existsSync(applyScript)) {
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: cleanVersion,
        stage: 'checking',
        errorCode: 'UPDATE_UNKNOWN',
        technicalError: 'ApplyAndRestart.ps1 not found at: ' + applyScript,
        messageOverride: 'ApplyAndRestart.ps1 not found at: ' + applyScript,
      });
    }

    const now = new Date().toISOString();
    const logPath = resolveUpdaterLogPath(portableRoot);
    appendUpdaterLog(
      portableRoot,
      'checking',
      'INFO',
      `Preflight passed for v${fromVersion} -> v${cleanVersion} (sha256=${registry.sha256})`,
    );

    const pendingFile = path.join(runtimeRunDir, '.update_pending');
    const payload = {
      runId,
      fromVersion,
      version: cleanVersion,
      patchUrl: registry.patchUrl,
      expectedSha256: registry.sha256,
      updateRepo: offlineUpdateRepo(),
      localPatchPath: resolvedLocalPatchPath,
      changelog: body.changelog || '',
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
    };
    fs.writeFileSync(pendingFile, JSON.stringify(payload, null, 2), 'utf8');

    const logsDir = resolveUpdaterLogsDir(portableRoot);
    if (!fs.existsSync(logsDir)) fs.mkdirSync(logsDir, { recursive: true });
    const spawnLog = path.join(logsDir, 'update-spawn.log');

    writeUpdaterStatus(portableRoot, {
      runId,
      fromVersion,
      targetVersion: cleanVersion,
      stage: 'stopping_services',
      stageLabelAr: UPDATE_STAGE_LABELS_AR.stopping_services,
      status: 'in_progress',
      percent: UPDATE_STAGE_PERCENT.stopping_services,
      rolledBack: false,
      logPath,
      startedAt: now,
      updatedAt: now,
      history: [
        {
          stage: 'checking',
          status: 'completed',
          at: now,
          message: 'SA4 registry, passcode & write permissions verified',
        },
        {
          stage: 'stopping_services',
          status: 'started',
          at: now,
          message: 'Detached updater launched; shutting down app',
        },
      ],
    });
    appendUpdaterLog(portableRoot, 'stopping_services', 'INFO', `Spawning ApplyAndRestart.ps1 for v${cleanVersion}`);

    let launched: { pid: number; command: string; method: string };
    try {
      launched = spawnDetachedApplyScript(applyScript, portableRoot);
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      throw recordPreflightFailure(portableRoot, {
        runId,
        fromVersion,
        targetVersion: cleanVersion,
        stage: 'stopping_services',
        errorCode: 'UPDATE_UNKNOWN',
        technicalError: errMsg,
        messageOverride: errMsg,
      });
    }

    fs.writeFileSync(
      spawnLog,
      JSON.stringify(
        {
          runId,
          scriptPath: applyScript,
          pendingFilePath: pendingFile,
          localPatchPath: resolvedLocalPatchPath,
          patchUrl: registry.patchUrl,
          expectedSha256: registry.sha256,
          cwd: process.cwd(),
          detachedPid: launched.pid,
          launchMethod: launched.method,
          command: launched.command,
        },
        null,
        2,
      ),
      'utf8',
    );
    appendUpdaterLog(
      portableRoot,
      'stopping_services',
      'INFO',
      `Detached ApplyAndRestart.ps1 started (pid=${launched.pid}, method=${launched.method}) for v${cleanVersion}`,
    );

    setTimeout(() => {
      console.log('[OfflineReleasesService] Shutting down before patching any files...');
      process.exit(0);
    }, 1500);

    return {
      ok: true,
      runId,
      stage: 'stopping_services' as UpdateStage,
      logPath,
      message: `جاري تحميل وتطبيق الإصدار ${cleanVersion} — سيتم إعادة تشغيل التطبيق تلقائياً خلال لحظات`,
      version: cleanVersion,
    };
  }
}
