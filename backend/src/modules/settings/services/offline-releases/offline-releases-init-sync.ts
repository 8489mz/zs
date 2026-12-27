import type { Kysely } from '../../../../database/kysely';
import type { Database } from '../../../../database/database.types';
import * as fs from 'fs';
import * as path from 'path';
import { compareSemver } from './offline-releases-semver';
import { isApprovedPatchUrl, isValidReleaseSha256, normalizeReleaseSha256 } from './offline-releases-channel';
import {
  PASSCODE_ALGO_SCRYPT_V1,
  isSupportedPasscodeAlgo,
  isValidPasscodeHash,
  isValidPasscodeSalt,
} from './offline-releases-passcode';
import { isPreflightBoot } from '../../../../common/utils/schedulers-disabled.util';

export class OfflineReleasesInitSync {
  constructor(private readonly db: Kysely<Database>) {}

  async onModuleInit() {
    if (isPreflightBoot()) return;
    await this.syncManifestsFromDisk().catch((err) => {
      console.warn('[OfflineReleasesService] Auto-sync manifests warning:', err?.message);
    });
  }

  /**
   * Automatically scans runtime/releases/ for manifest-*.json files
   * and ensures all released versions are in the offline_releases table,
   * activating the latest semver version automatically without manual SaaS entry!
   */
  async syncManifestsFromDisk() {
    const searchDirs = [
      path.resolve(process.cwd(), 'releases'),
      path.resolve(process.cwd(), '../releases'),
      path.resolve(process.cwd(), 'runtime/releases'),
      path.resolve(process.cwd(), 'backend/runtime/releases'),
      path.resolve(__dirname, '../../../../releases'),
      path.resolve(__dirname, '../../../../runtime/releases'),
      path.resolve(__dirname, '../../../../../releases'),
      path.resolve(__dirname, '../../../../../runtime/releases'),
      'D:/zn/releases',
      'D:/zn/backend/runtime/releases',
    ];

    const foundManifests: Array<{
      version: string;
      changelog: string;
      passcode?: string;
      passcodeHash?: string;
      passcodeSalt?: string;
      passcodeAlgo?: string;
      requiresPasscode?: boolean;
      generatedAt?: string;
      patchUrl?: string;
      sha256?: string;
    }> = [];

    for (const dir of searchDirs) {
      if (fs.existsSync(dir)) {
        const files = fs.readdirSync(dir).filter((f) => f.startsWith('manifest-') && f.endsWith('.json'));
        for (const file of files) {
          try {
            const raw = fs
              .readFileSync(path.join(dir, file), 'utf8')
              .trim()
              .replace(/^\uFEFF/, '');
            const content = JSON.parse(raw);
            if (content.version) {
              foundManifests.push(content);
            }
          } catch {
            // ignore bad json
          }
        }
      }
    }

    if (foundManifests.length === 0) return;

    // Deduplicate by version
    const uniqueByVersion = new Map<string, (typeof foundManifests)[0]>();
    for (const m of foundManifests) {
      uniqueByVersion.set(m.version, m);
    }

    const sortedManifests = Array.from(uniqueByVersion.values()).sort((a, b) => compareSemver(b.version, a.version));
    const latestVersion = sortedManifests[0]?.version;

    for (const m of sortedManifests) {
      const existing = await this.db
        .selectFrom('offline_releases')
        .selectAll()
        .where('version', '=', m.version)
        .executeTakeFirst();

      const isLatest = m.version === latestVersion;
      // A manifest may carry a passcode (old manifests do); one that does not
      // must never be invented here — a missing code stays null until an
      // admin provisions it, and a stored code is never overwritten with null.
      const passcode = m.passcode ?? null;
      const hasValidHash =
        isValidPasscodeHash(m.passcodeHash) &&
        isValidPasscodeSalt(m.passcodeSalt) &&
        isSupportedPasscodeAlgo(m.passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1);
      const passcodeHash = hasValidHash ? m.passcodeHash!.trim().toLowerCase() : null;
      const passcodeSalt = hasValidHash ? m.passcodeSalt!.trim().toLowerCase() : null;
      const passcodeAlgo = hasValidHash ? PASSCODE_ALGO_SCRYPT_V1 : null;
      const requiresPasscode = m.requiresPasscode ?? true;
      const patchUrl = m.patchUrl || `/downloads/updates/Z-ERP-Patch-v${m.version}.zip`;
      // Legacy manifests without an approved URL + SHA-256 register
      // as history only; they never auto-activate (SA4).
      const normalizedSha = normalizeReleaseSha256(m.sha256);
      const applyable = isApprovedPatchUrl(patchUrl) && normalizedSha !== null;
      const activate = isLatest && applyable;

      if (!existing) {
        if (activate) {
          await this.db
            .updateTable('offline_releases')
            .set({ is_active: false })
            .where('is_active', '=', true)
            .execute();
        }
        await this.db
          .insertInto('offline_releases')
          .values({
            version: m.version,
            changelog: m.changelog,
            patch_url: patchUrl.trim(),
            sha256: applyable ? normalizedSha : null,
            passcode: passcode,
            ...(passcodeHash && passcodeSalt
              ? {
                  passcode_hash: passcodeHash,
                  passcode_salt: passcodeSalt,
                  passcode_algo: passcodeAlgo,
                }
              : {}),
            requires_passcode: requiresPasscode,
            is_active: activate,
            promoted_by: '1',
            promoted_at: m.generatedAt ? new Date(m.generatedAt).toISOString() : new Date().toISOString(),
            created_at: new Date().toISOString(),
          })
          .execute();
      } else {
        const needsRepair =
          applyable &&
          (!isValidReleaseSha256(existing.sha256) ||
            !isApprovedPatchUrl(existing.patch_url) ||
            (passcodeHash && existing.passcode_hash !== passcodeHash) ||
            existing.requires_passcode !== requiresPasscode ||
            (activate && !existing.is_active));
        if (needsRepair && normalizedSha) {
          if (activate) {
            await this.db
              .updateTable('offline_releases')
              .set({ is_active: false })
              .where('is_active', '=', true)
              .where('id', '!=', existing.id)
              .execute();
          }

          const activationValues: {
            is_active: boolean;
            patch_url: string;
            sha256: string;
            requires_passcode: boolean;
            passcode?: string | null;
            passcode_hash?: string | null;
            passcode_salt?: string | null;
            passcode_algo?: string | null;
          } = {
            is_active: activate ? true : existing.is_active,
            patch_url: patchUrl.trim(),
            sha256: normalizedSha,
            requires_passcode: requiresPasscode,
          };
          if (m.passcode) activationValues.passcode = m.passcode;
          if (passcodeHash && passcodeSalt) {
            activationValues.passcode_hash = passcodeHash;
            activationValues.passcode_salt = passcodeSalt;
            activationValues.passcode_algo = passcodeAlgo;
          }
          await this.db.updateTable('offline_releases').set(activationValues).where('id', '=', existing.id).execute();
        }
      }
    }
  }
}
