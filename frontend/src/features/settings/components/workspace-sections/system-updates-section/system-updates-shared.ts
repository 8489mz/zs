export const UPDATE_STAGES_ORDER = [
  'checking',
  'downloading',
  'verifying_sha',
  'stopping_services',
  'extracting',
  'applying',
  'migrating',
  'restarting',
] as const;

export type UpdateStage = (typeof UPDATE_STAGES_ORDER)[number];

export interface UpdateStageMeta {
  key: UpdateStage;
  shortLabelAr: string;
  titleAr: string;
  descriptionAr: string;
  percent: number;
}

export const UPDATE_STAGES_META: Record<UpdateStage, UpdateStageMeta> = {
  checking: {
    key: 'checking',
    shortLabelAr: 'الفحص والصلاحيات',
    titleAr: 'التحقق من الإصدار وسجل الأمان والصلاحيات...',
    descriptionAr: 'التحقق من سجل الإصدارات المعتمد (SA4) وصلاحية الكتابة على مجلد التطبيق',
    percent: 10,
  },
  downloading: {
    key: 'downloading',
    shortLabelAr: 'التحميل',
    titleAr: 'تحميل حزمة التحديث والتحقق من الحجم...',
    descriptionAr: 'تنزيل الحزمة والتحقق من تطابق حجم الملف الكامل (Content-Length)',
    percent: 25,
  },
  verifying_sha: {
    key: 'verifying_sha',
    shortLabelAr: 'بصمة SHA-256',
    titleAr: 'التحقق من بصمة الأمان الرقمية (SHA-256)...',
    descriptionAr: 'مطابقة التوقيع الرقمي لكل ملف قبل السماح بفك الضغط',
    percent: 40,
  },
  stopping_services: {
    key: 'stopping_services',
    shortLabelAr: 'إيقاف الخدمات',
    titleAr: 'إيقاف الخدمات المحلية وتحرير قفل الملفات...',
    descriptionAr: 'إغلاق العمليات الفرعية وقاعدة البيانات بأمان قبل التبديل',
    percent: 52,
  },
  extracting: {
    key: 'extracting',
    shortLabelAr: 'فك الضغط',
    titleAr: 'فك ضغط الحزمة في مجلد مؤقت آمن...',
    descriptionAr: 'فحص أمان المسارات (Zip Slip) واستخراج الملفات خارج المجلد الحي',
    percent: 64,
  },
  applying: {
    key: 'applying',
    shortLabelAr: 'التبديل الذري',
    titleAr: 'أخذ نسخة احتياطية وتبديل الملفات ذرياً...',
    descriptionAr: 'نسخ احتياطي للنظام والقاعدة ثم تبديل ذري مع استرجاع تلقائي عند أي خطأ',
    percent: 78,
  },
  migrating: {
    key: 'migrating',
    shortLabelAr: 'ترقية القاعدة',
    titleAr: 'تشغيل ترقيات قاعدة البيانات وفحص الجاهزية...',
    descriptionAr: 'تطبيق الهجرات المحلية بأمان والتحقق من جاهزية السيرفر قبل الاعتماد',
    percent: 90,
  },
  restarting: {
    key: 'restarting',
    shortLabelAr: 'إعادة التشغيل',
    titleAr: 'إعادة تشغيل المنظومة بالإصدار الجديد...',
    descriptionAr: 'تحديث رقم الإصدار وإقلاع البرنامج تلقائياً',
    percent: 98,
  },
};

export interface UpdaterStatusPayload {
  runId?: string;
  fromVersion?: string;
  targetVersion?: string;
  stage: UpdateStage;
  stageLabelAr?: string;
  status: 'in_progress' | 'succeeded' | 'failed' | 'rolled_back';
  percent?: number;
  errorCode?: string;
  errorMessageAr?: string;
  technicalError?: string;
  requiresElevation?: boolean;
  rolledBack?: boolean;
  logPath?: string;
  recentLog?: string;
  startedAt?: string;
  updatedAt?: string;
  dismissed?: boolean;
}

export interface UpdateFailureDetails {
  stage: UpdateStage;
  stageLabelAr: string;
  errorCode?: string;
  errorMessageAr: string;
  technicalError?: string;
  requiresElevation?: boolean;
  rolledBack?: boolean;
  logPath?: string;
  recentLog?: string;
  targetVersion?: string;
  fromVersion?: string;
  updatedAt?: string;
}

interface ElectronUpdaterBridge {
  getUpdaterStatus?: () => Promise<UpdaterStatusPayload | null>;
  dismissUpdaterStatus?: () => Promise<{ ok: boolean }>;
}

function getElectronUpdaterBridge(): ElectronUpdaterBridge | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as { electronRuntime?: ElectronUpdaterBridge };
  return win.electronRuntime ?? null;
}

export async function readElectronUpdaterStatus(): Promise<UpdaterStatusPayload | null> {
  const bridge = getElectronUpdaterBridge();
  if (!bridge?.getUpdaterStatus) return null;
  try {
    const res = await bridge.getUpdaterStatus();
    if (res && typeof res === 'object' && typeof res.stage === 'string') {
      return res;
    }
    return null;
  } catch {
    return null;
  }
}

export async function dismissElectronUpdaterStatus(): Promise<void> {
  const bridge = getElectronUpdaterBridge();
  if (!bridge?.dismissUpdaterStatus) return;
  try {
    await bridge.dismissUpdaterStatus();
  } catch {
    // Non-fatal
  }
}

export function isUpdateStage(value: unknown): value is UpdateStage {
  return typeof value === 'string' && (UPDATE_STAGES_ORDER as readonly string[]).includes(value);
}

export function parseUpdateApiError(
  err: unknown,
  fallbackStage: UpdateStage,
  context?: { fromVersion?: string; targetVersion?: string },
): UpdateFailureDetails {
  const e = err as {
    message?: string;
    code?: string;
    details?: Record<string, unknown>;
    data?: Record<string, unknown>;
    response?: { data?: Record<string, unknown> };
  } | null;
  const outer = (
    (e?.details && typeof e.details === 'object' ? e.details : null) ??
    (e?.data && typeof e.data === 'object' ? e.data : null) ??
    (e?.response?.data && typeof e.response.data === 'object' ? e.response.data : null) ??
    {}
  ) as Record<string, unknown>;
  const inner =
    outer.error && typeof outer.error === 'object' ? (outer.error as Record<string, unknown>) : {};
  const payload: Record<string, unknown> = { ...outer, ...inner };
  const stage: UpdateStage = isUpdateStage(payload.stage) ? payload.stage : fallbackStage;
  const stageMeta = UPDATE_STAGES_META[stage];
  const rawMessage =
    (typeof payload.errorMessageAr === 'string' && payload.errorMessageAr.trim()) ||
    (typeof payload.message === 'string' && payload.message.trim()) ||
    (typeof e?.message === 'string' && e.message.trim()) ||
    'تعذر استكمال عملية التحديث. يرجى مراجعة تفاصيل الخطأ أو إعادة المحاولة.';
  const technicalError =
    (typeof payload.technicalDetails === 'string' && payload.technicalDetails.trim()) ||
    (typeof payload.technicalError === 'string' && payload.technicalError.trim()) ||
    (typeof payload.message === 'string' && payload.message !== rawMessage ? payload.message : undefined);
  const errorCode =
    (typeof payload.code === 'string' && payload.code.trim()) ||
    (typeof e?.code === 'string' && e.code.trim()) ||
    undefined;

  return {
    stage,
    stageLabelAr: (typeof payload.stageLabelAr === 'string' && payload.stageLabelAr) || stageMeta.shortLabelAr,
    errorCode,
    errorMessageAr: rawMessage,
    technicalError,
    requiresElevation: Boolean(payload.requiresElevation),
    rolledBack: Boolean(payload.rolledBack),
    logPath: typeof payload.logPath === 'string' ? payload.logPath : undefined,
    fromVersion: context?.fromVersion,
    targetVersion: context?.targetVersion,
    updatedAt: new Date().toISOString(),
  };
}

export function formatUpdaterSupportReport(details: UpdateFailureDetails): string {
  const lines = [
    '=== تقرير تشخيص خطأ تحديث Z-ERP ===',
    `الوقت: ${details.updatedAt || new Date().toISOString()}`,
    `الإصدار الحالي: ${details.fromVersion || 'غير محدد'}`,
    `الإصدار المستهدف: ${details.targetVersion || 'غير محدد'}`,
    `المرحلة: ${details.stageLabelAr} (${details.stage})`,
    `كود الخطأ: ${details.errorCode || 'UPDATE_UNKNOWN'}`,
    `الاسترجاع التلقائي: ${details.rolledBack ? 'نعم (تم استعادة النسخة السابقة)' : 'لا (لم يتم تعديل الملفات أو لم يكتمل الاسترجاع)'}`,
    `يتطلب تشغيل كمسؤول: ${details.requiresElevation ? 'نعم' : 'لا'}`,
    `رسالة الخطأ: ${details.errorMessageAr}`,
  ];
  if (details.technicalError) {
    lines.push(`التفاصيل التقنية: ${details.technicalError}`);
  }
  if (details.logPath) {
    lines.push(`ملف السجل: ${details.logPath}`);
  }
  if (details.recentLog) {
    lines.push('--- آخر سطور updater.log ---', details.recentLog);
  }
  return lines.join('\n');
}

export async function copyDiagnosticText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    }
  } catch {
    return false;
  }
  return false;
}

export function formatGregorianDate(dateInput?: string | number | Date | null, withTime = false): string {
  if (!dateInput) return 'غير محدد';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return 'غير محدد';
  return new Intl.DateTimeFormat('ar-EG', {
    calendar: 'gregory',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hour12: true } : {}),
  }).format(d);
}
