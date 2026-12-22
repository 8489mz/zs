import * as fs from 'fs';
import * as path from 'path';

export const UPDATE_STAGES = [
  'checking',
  'downloading',
  'verifying_sha',
  'stopping_services',
  'extracting',
  'applying',
  'migrating',
  'restarting',
] as const;

export type UpdateStage = (typeof UPDATE_STAGES)[number];

export type UpdateRunState = 'in_progress' | 'succeeded' | 'failed' | 'rolled_back';

export type UpdateErrorCode =
  | 'UPDATE_PERMISSION_DENIED'
  | 'UPDATE_REGISTRY_INVALID'
  | 'UPDATE_PASSCODE_INVALID'
  | 'UPDATE_DOWNLOAD_INCOMPLETE'
  | 'UPDATE_SHA256_MISMATCH'
  | 'UPDATE_PROCESS_LOCKED'
  | 'UPDATE_FILE_LOCKED'
  | 'UPDATE_ZIP_SLIP'
  | 'UPDATE_INVALID_ARCHIVE'
  | 'UPDATE_BACKUP_FAILED'
  | 'UPDATE_MIGRATION_FAILED'
  | 'UPDATE_ROLLBACK_FAILED'
  | 'UPDATE_UNKNOWN';

export const UPDATE_STAGE_LABELS_AR: Record<UpdateStage, string> = {
  checking: 'التحقق من الإصدار وسجل الأمان والصلاحيات',
  downloading: 'تحميل حزمة التحديث والتحقق من اكتمال الحجم',
  verifying_sha: 'التحقق من بصمة الأمان الرقمية (SHA-256)',
  stopping_services: 'إيقاف الخدمات المحلية وتحرير قفل الملفات',
  extracting: 'فك ضغط الحزمة وفحص أمان المسارات في مجلد مؤقت',
  applying: 'إنشاء نسخة احتياطية وتبديل الملفات ذرياً',
  migrating: 'ترقية قاعدة البيانات المحلية وفحص الجاهزية',
  restarting: 'إعادة تشغيل المنظومة والتحقق من الإقلاع',
};

export const UPDATE_STAGE_PERCENT: Record<UpdateStage, number> = {
  checking: 10,
  downloading: 25,
  verifying_sha: 40,
  stopping_services: 52,
  extracting: 64,
  applying: 78,
  migrating: 90,
  restarting: 98,
};

export interface UpdaterStageEvent {
  stage: UpdateStage;
  status: 'started' | 'completed' | 'failed';
  at: string;
  message: string;
  errorCode?: UpdateErrorCode;
}

export interface UpdaterStatusRecord {
  runId: string;
  fromVersion: string;
  targetVersion: string;
  stage: UpdateStage;
  stageLabelAr: string;
  status: UpdateRunState;
  percent: number;
  errorCode?: UpdateErrorCode;
  errorMessageAr?: string;
  technicalError?: string;
  requiresElevation?: boolean;
  rolledBack: boolean;
  logPath: string;
  startedAt: string;
  updatedAt: string;
  dismissed?: boolean;
  history: UpdaterStageEvent[];
}

export interface UpdateWritePermissionCheck {
  writable: boolean;
  requiresElevation: boolean;
  unwritablePaths: Array<{ path: string; code: string; message: string }>;
  messageAr?: string;
}

export function resolveUpdaterLogsDir(portableRoot: string): string {
  const envDir = String(process.env.ZS_LOGS_DIR || '').trim();
  if (envDir) return envDir;
  return path.join(portableRoot, 'runtime', 'logs');
}

export function resolveUpdaterLogPath(portableRoot: string): string {
  return path.join(resolveUpdaterLogsDir(portableRoot), 'updater.log');
}

export function resolveUpdaterStatusPath(portableRoot: string): string {
  return path.join(resolveUpdaterLogsDir(portableRoot), 'updater-status.json');
}

export function isProtectedInstallPath(targetPath: string): boolean {
  const normalized = path.resolve(targetPath).replace(/\\/g, '/').toLowerCase();
  return (
    normalized.includes('/program files/') ||
    normalized.endsWith('/program files') ||
    normalized.includes('/program files (x86)/') ||
    normalized.endsWith('/program files (x86)') ||
    normalized.includes('/windows/') ||
    normalized.startsWith('/usr/') ||
    normalized.startsWith('/opt/')
  );
}

export function mapUpdaterErrorToArabic(
  code: UpdateErrorCode,
  stage: UpdateStage,
  extra?: { technicalError?: string; rolledBack?: boolean; requiresElevation?: boolean },
): string {
  const stageAr = UPDATE_STAGE_LABELS_AR[stage] || stage;
  const rollbackSuffix = extra?.rolledBack ? ' تم استرجاع النسخة السابقة تلقائياً والحفاظ على بياناتك سليمة.' : '';

  switch (code) {
    case 'UPDATE_PERMISSION_DENIED':
      return `فشل التحديث في مرحلة (${stageAr}): لا توجد صلاحية كتابة على مجلد التطبيق.${
        extra?.requiresElevation
          ? ' إذا كان البرنامج مثبتاً داخل Program Files، يرجى إغلاق البرنامج وتشغيله "كمسؤول" (Run as Administrator) ثم إعادة المحاولة.'
          : ' يرجى التأكد من صلاحيات المجلد أو تشغيل البرنامج كمسؤول.'
      }`;
    case 'UPDATE_SHA256_MISMATCH':
      return `فشل التحديث في مرحلة (${stageAr}): تعذر التحقق من بصمة الأمان (SHA-256) لحزمة التحديث، وتم إيقاف التثبيت لحماية النظام وبقيت النسخة الحالية سليمة بدون تغيير.`;
    case 'UPDATE_DOWNLOAD_INCOMPLETE':
      return `فشل التحديث في مرحلة (${stageAr}): لم يكتمل تحميل حزمة التحديث بسبب تقطع الشبكة أو عدم تطابق حجم الملف (Content-Length). يرجى التحقق من الإنترنت وإعادة المحاولة.`;
    case 'UPDATE_PROCESS_LOCKED':
      return `فشل التحديث في مرحلة (${stageAr}): ما زالت إحدى عمليات البرنامج أو قاعدة البيانات تعمل وتقفل الملفات. يرجى إغلاق جميع نوافذ النظام وإعادة المحاولة.`;
    case 'UPDATE_FILE_LOCKED':
      return `فشل التحديث في مرحلة (${stageAr}): أحد ملفات البرنامج مقفول حالياً من النظام أو برنامج الحماية (Windows Defender).${rollbackSuffix} يُنصح باستثناء مجلد البرنامج من الحماية وإعادة المحاولة.`;
    case 'UPDATE_ZIP_SLIP':
      return `فشل التحديث في مرحلة (${stageAr}): تم رفض حزمة التحديث لاحتوائها على مسارات غير آمنة (Zip Slip / Path Traversal).`;
    case 'UPDATE_INVALID_ARCHIVE':
      return `فشل التحديث في مرحلة (${stageAr}): ملف حزمة التحديث تالف أو غير مكتمل أو يفتقد الملفات الأساسية المطلوبة.`;
    case 'UPDATE_BACKUP_FAILED':
      return `فشل التحديث في مرحلة (${stageAr}): تعذر إنشاء نسخة احتياطية آمنة قبل التحديث، وتم إيقاف العملية دون تعديل ملفات النظام.`;
    case 'UPDATE_MIGRATION_FAILED':
      return `فشل التحديث في مرحلة (${stageAr}): تعذر إكمال ترقية قاعدة البيانات المحلية أو إقلاع الإصدار الجديد.${rollbackSuffix}`;
    case 'UPDATE_ROLLBACK_FAILED':
      return `فشل التحديث في مرحلة (${stageAr}) وتعذر إكمال الاسترجاع التلقائي بالكامل. يرجى التواصل مع الدعم الفني مع نسخ تفاصيل الخطأ أدناه.`;
    case 'UPDATE_REGISTRY_INVALID':
      return `فشل التحديث في مرحلة (${stageAr}): بيانات الإصدار في سجل التحديثات غير مكتملة أو غير مطابقة لقناة التحديث المعتمدة (SA4).`;
    case 'UPDATE_PASSCODE_INVALID':
      return `فشل التحديث في مرحلة (${stageAr}): كود تفعيل التحديث غير صحيح أو غير مخصص لهذا الإصدار.`;
    default:
      return `فشل التحديث في مرحلة (${stageAr}): حدث خطأ غير متوقع أثناء التحديث.${rollbackSuffix}`;
  }
}

export function appendUpdaterLog(
  portableRoot: string,
  stage: UpdateStage,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string,
  errorCode?: UpdateErrorCode,
): string {
  const logPath = resolveUpdaterLogPath(portableRoot);
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const codePart = errorCode ? ` [CODE:${errorCode}]` : '';
    const line = `[${new Date().toISOString()}] [STAGE:${stage}] [${level}]${codePart} ${message}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // Non-fatal: logging must not mask the primary preflight or permission error.
  }
  return logPath;
}

export function writeUpdaterStatus(portableRoot: string, status: UpdaterStatusRecord): void {
  const statusPath = resolveUpdaterStatusPath(portableRoot);
  try {
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    const tmpPath = `${statusPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(status, null, 2), 'utf8');
    fs.renameSync(tmpPath, statusPath);
  } catch {
    // Non-fatal when directory is read-only (permission-denied error is already returned directly).
  }
}

export function readUpdaterStatus(portableRoot: string): UpdaterStatusRecord | null {
  const statusPath = resolveUpdaterStatusPath(portableRoot);
  try {
    if (!fs.existsSync(statusPath)) return null;
    const raw = fs
      .readFileSync(statusPath, 'utf8')
      .replace(/^\uFEFF/, '')
      .trim();
    if (!raw.startsWith('{')) return null;
    const parsed = JSON.parse(raw) as Partial<UpdaterStatusRecord>;
    if (!parsed || typeof parsed.stage !== 'string' || typeof parsed.status !== 'string') return null;
    return parsed as UpdaterStatusRecord;
  } catch {
    return null;
  }
}

function findNearestExistingDir(targetPath: string): string {
  let cursor = path.resolve(targetPath);
  while (cursor && cursor !== path.dirname(cursor)) {
    if (fs.existsSync(cursor)) {
      try {
        return fs.statSync(cursor).isDirectory() ? cursor : path.dirname(cursor);
      } catch {
        return path.dirname(cursor);
      }
    }
    cursor = path.dirname(cursor);
  }
  return cursor;
}

function probeDirectoryWritable(dirPath: string): { ok: true } | { ok: false; code: string; message: string } {
  const probeTarget = findNearestExistingDir(dirPath);
  const probeFile = path.join(probeTarget, `.zs-update-write-probe-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    return { ok: true };
  } catch (err: unknown) {
    try {
      if (fs.existsSync(probeFile)) fs.unlinkSync(probeFile);
    } catch {
      /* ignore cleanup */
    }
    const e = err as NodeJS.ErrnoException;
    return {
      ok: false,
      code: String(e?.code || 'EACCES'),
      message: String(e?.message || err),
    };
  }
}

export function checkUpdateWritePermissions(
  portableRoot: string,
  options?: {
    isElectronMode?: boolean;
    extraPaths?: string[];
  },
): UpdateWritePermissionCheck {
  const isElectronMode = options?.isElectronMode ?? Boolean(process.env.ELECTRON_EXE_PATH);
  const candidates = [
    portableRoot,
    path.join(portableRoot, 'runtime', 'run'),
    path.join(portableRoot, 'runtime', 'logs'),
    path.join(portableRoot, 'runtime', 'backups'),
    ...(isElectronMode
      ? [
          path.join(portableRoot, 'resources', 'app.asar.unpacked', 'electron', 'backend'),
          path.join(portableRoot, 'resources', 'app.asar.unpacked', 'dist'),
        ]
      : [path.join(portableRoot, 'app', 'backend'), path.join(portableRoot, 'app', 'frontend')]),
    ...(options?.extraPaths || []),
  ];

  const seenDirs = new Set<string>();
  const unwritablePaths: Array<{ path: string; code: string; message: string }> = [];

  for (const candidate of candidates) {
    const resolved = findNearestExistingDir(candidate);
    const key = resolved.toLowerCase();
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);

    const probe = probeDirectoryWritable(candidate);
    if (!probe.ok) {
      unwritablePaths.push({ path: candidate, code: probe.code, message: probe.message });
    }
  }

  if (unwritablePaths.length === 0) {
    return { writable: true, requiresElevation: false, unwritablePaths: [] };
  }

  const requiresElevation =
    isProtectedInstallPath(portableRoot) ||
    unwritablePaths.some(
      (entry) =>
        isProtectedInstallPath(entry.path) ||
        entry.code === 'EACCES' ||
        entry.code === 'EPERM' ||
        entry.code === 'EROFS',
    );

  return {
    writable: false,
    requiresElevation,
    unwritablePaths,
    messageAr: mapUpdaterErrorToArabic('UPDATE_PERMISSION_DENIED', 'checking', { requiresElevation }),
  };
}
