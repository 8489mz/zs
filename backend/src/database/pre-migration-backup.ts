import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * File handling of the desktop pre-migration dump: a dump gets its final
 * name only when pg_dump succeeded, old ones are rotated, and the first
 * dump of a failing upgrade is kept until an upgrade succeeds.
 */
const KEEP_NEWEST = 5;
const DUMP_NAME = /^pre-migration-.*\.dump$/;
const PARTIAL_NAME = /^pre-migration-.*\.dump\.partial$/;
const PROTECT_MARKER = 'pre-migration.protect';

function protectedDump(dir: string): string {
  try {
    return readFileSync(join(dir, PROTECT_MARKER), 'utf8').trim();
  } catch {
    return '';
  }
}

function rotate(dir: string): void {
  const keep = protectedDump(dir);
  // Names carry an ISO timestamp, so name order is age order.
  const names = readdirSync(dir)
    .filter((name) => DUMP_NAME.test(name))
    .sort()
    .reverse();
  const good = names.filter((name) => statSync(join(dir, name)).size > 0);
  const stale = [...names.filter((name) => !good.includes(name)), ...good.slice(KEEP_NEWEST)];
  for (const name of stale) {
    if (name !== keep) rmSync(join(dir, name), { force: true });
  }
}

export async function writePreMigrationDump(
  dir: string,
  dump: (outFile: string) => Promise<unknown>,
  now: Date = new Date(),
): Promise<string> {
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    if (PARTIAL_NAME.test(name)) rmSync(join(dir, name), { force: true });
  }
  const fileName = `pre-migration-${now.toISOString().replace(/[:.]/g, '-')}.dump`;
  const outFile = join(dir, fileName);
  const partial = `${outFile}.partial`;
  try {
    await dump(partial);
    if (!existsSync(partial) || statSync(partial).size === 0) {
      throw new Error('pg_dump produced an empty backup file');
    }
    renameSync(partial, outFile);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  const keep = protectedDump(dir);
  if (!keep || !existsSync(join(dir, keep))) writeFileSync(join(dir, PROTECT_MARKER), fileName, 'utf8');
  try {
    rotate(dir);
  } catch (error) {
    process.stdout.write(`[migrations] Old backup cleanup skipped: ${(error as Error).message}\n`);
  }
  return outFile;
}

/** The upgrade finished: the oldest dump of the streak may be rotated again. */
export function markUpgradeSucceeded(dir: string): void {
  rmSync(join(dir, PROTECT_MARKER), { force: true });
}
