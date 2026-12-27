/**
 * Startup failures of a desktop upgrade that the shop owner must read:
 * the message travels to the Electron shell instead of a stack trace.
 */
export class DesktopUpgradeError extends Error {
  constructor(
    readonly userMessage: string,
    cause?: unknown,
  ) {
    super(userMessage, { cause });
    this.name = 'DesktopUpgradeError';
  }
}

/** Applied migrations this build has never heard of and that sort after its own last one. */
export function findNewerMigrations(applied: string[], known: string[]): string[] {
  const last = [...known].sort().pop() ?? '';
  return applied.filter((name) => !known.includes(name) && name > last);
}

export function newerDatabaseError(): DesktopUpgradeError {
  return new DesktopUpgradeError(
    'إصدار البرنامج المثبّت أقدم من قاعدة البيانات الموجودة على هذا الجهاز.\n' +
      'لم يتم تغيير أي بيانات. ثبّت أحدث إصدار من البرنامج ثم أعد التشغيل.',
  );
}

export function upgradeFailedError(cause: unknown, backupFile: string | null): DesktopUpgradeError {
  const backup = backupFile
    ? `النسخة الاحتياطية المأخوذة قبل التحديث:\n${backupFile}`
    : 'لم تؤخذ نسخة احتياطية تلقائية في هذه المحاولة.';
  return new DesktopUpgradeError(
    'تعذر تحديث قاعدة البيانات، لذلك لن يفتح البرنامج.\n' +
      `${backup}\n` +
      'لا تحذف أي ملفات. أرسل ملف backend.log من مجلد logs إلى الدعم الفني.',
    cause,
  );
}

/** Hand the readable message to the Electron shell before the process exits. */
export async function reportDesktopStartupFailure(error: unknown): Promise<void> {
  if (!(error instanceof DesktopUpgradeError) || typeof process.send !== 'function') return;
  await new Promise<void>((resolve) => {
    process.send?.({ type: 'zs-startup-failure', message: error.userMessage }, undefined, undefined, () => resolve());
  });
}
