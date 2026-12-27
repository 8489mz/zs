import { promises as fs } from 'fs';
import * as path from 'path';

/**
 * A backup gets its final name only when it is complete. A run killed in
 * the middle (shutdown limit, power loss) leaves a temporary file behind,
 * which the next start removes and reports.
 */
const INTERRUPTED_ARCHIVE = /^ZERP-.*\.zip\.writing$/;
const TEMPORARY_PART = /^\.zs-backup-.*\.tmp$/;

export const INTERRUPTED_BACKUP_MESSAGE =
  'آخر نسخة احتياطية لم تكتمل لأن البرنامج أُغلق أثناء الحفظ. ستُعاد المحاولة تلقائياً، أو احفظ نسخة يدوياً الآن.';

export async function copyBackupAtomic(source: string, target: string): Promise<void> {
  const temporary = `${target}.writing`;
  try {
    await fs.copyFile(source, temporary);
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Removes leftovers older than this process; returns when the newest unfinished archive was written. */
export async function removeBackupLeftovers(folders: string[], startedBefore: number): Promise<number | null> {
  let interruptedAt: number | null = null;
  for (const folder of folders) {
    const names = await fs.readdir(folder).catch(() => [] as string[]);
    for (const name of names) {
      const archive = INTERRUPTED_ARCHIVE.test(name);
      if (!archive && !TEMPORARY_PART.test(name)) continue;
      const filePath = path.join(folder, name);
      const stat = await fs.stat(filePath).catch(() => null);
      if (!stat?.isFile() || stat.mtimeMs >= startedBefore) continue;
      await fs.unlink(filePath).catch(() => undefined);
      if (archive) interruptedAt = Math.max(interruptedAt ?? 0, stat.mtimeMs);
    }
  }
  return interruptedAt;
}
