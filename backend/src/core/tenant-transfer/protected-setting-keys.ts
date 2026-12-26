/**
 * Platform-owned settings keys (Prompt 2 archive/license lock).
 *
 * `tenantArchiveRetention` is written only by the SaaS-admin archive
 * flow and trusted by the purge engine; `activation.license` is
 * written only by the signed activation flow. Neither may ever be
 * written by a backup restore, a tenant-package import, or a generic
 * settings save — a crafted value would fake an archive/purge state
 * or plant an unsigned license. Snake-case spellings are the names a
 * crafted payload would use, so they are locked too.
 */
export const ARCHIVE_RETENTION_SETTING_KEYS: ReadonlySet<string> = new Set([
  'tenantArchiveRetention',
  'archiveRetention',
  'archived_at',
  'archive_purge_after',
  'archive_backup_file',
]);

export const ACTIVATION_SETTING_KEYS: ReadonlySet<string> = new Set([
  'activation.license',
  'activation_license',
  'activationLicense',
  'activation.monotonicLastSeenAt',
  'activation.legacyOrigin',
  'activation.legacyGraceStartedAt',
]);

/** Keys no restore/import/settings-save may write, for any role. */
export const BLOCKED_SETTING_WRITE_KEYS: ReadonlySet<string> = new Set([
  ...ARCHIVE_RETENTION_SETTING_KEYS,
  ...ACTIVATION_SETTING_KEYS,
]);

export function isBlockedSettingWriteKey(key: unknown): boolean {
  return BLOCKED_SETTING_WRITE_KEYS.has(String(key ?? '').trim());
}
