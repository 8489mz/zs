import { safeFetch } from '../../../../common/utils/safe-fetch.util';
import {
  isApprovedPatchUrl,
  normalizeReleaseSha256,
  offlineUpdateManifestUrl,
  offlineUpdateReleasesApiUrl,
  offlineUpdateReleaseDownloadUrl,
} from './offline-releases-channel';

import {
  PASSCODE_ALGO_SCRYPT_V1,
  isSupportedPasscodeAlgo,
  isValidPasscodeHash,
  isValidPasscodeSalt,
} from './offline-releases-passcode';

export class OfflineReleasesGitHub {
  constructor() {}

  // ─── GitHub Cloud Updates ──────────────────────────────────────────────────

  async fetchGitHubLatestRelease(): Promise<{
    version: string;
    changelog: string;
    patchUrl: string;
    sha256: string;
    sizeBytes?: number;
    requiresPasscode?: boolean;
    passcode?: string;
    passcodeHash?: string | null;
    passcodeSalt?: string | null;
    passcodeAlgo?: string | null;
  } | null> {
    try {
      // 1. Try raw manifest-latest.json from the update-channel repo
      const rawUrl = offlineUpdateManifestUrl();
      const rawRes = await safeFetch(rawUrl, {
        headers: { 'User-Agent': 'Z-ERP-Desktop-Client', Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });

      if (rawRes.ok) {
        const rawText = (await rawRes.text()).replace(/^\uFEFF/, '').trim();
        if (rawText.startsWith('{')) {
          const manifest = JSON.parse(rawText) as {
            version?: string;
            changelog?: string;
            patchUrl?: string;
            sha256?: string;
            sizeBytes?: number;
            requiresPasscode?: boolean;
            passcode?: string;
            passcodeHash?: string;
            passcodeSalt?: string;
            passcodeAlgo?: string;
          };
          if (manifest?.version && manifest.version !== '0.0.0') {
            const cleanVersion = manifest.version.trim();
            const patchUrl = (
              manifest.patchUrl || offlineUpdateReleaseDownloadUrl(cleanVersion, `Z-ERP-Patch-v${cleanVersion}.zip`)
            ).trim();
            const normalizedSha = normalizeReleaseSha256(manifest.sha256);
            // Registry pinning: a manifest without an approved URL
            // and SHA-256 is not an applyable release (SA4).
            if (!isApprovedPatchUrl(patchUrl) || !normalizedSha) return null;
            const validHash = isValidPasscodeHash(manifest.passcodeHash) && isValidPasscodeSalt(manifest.passcodeSalt);
            const algoCandidate = manifest.passcodeAlgo || PASSCODE_ALGO_SCRYPT_V1;
            const safeHash = validHash && isSupportedPasscodeAlgo(algoCandidate);
            return {
              version: cleanVersion,
              changelog: manifest.changelog || 'تحديث شامل للنظام متوفر على GitHub.',
              patchUrl,
              sha256: normalizedSha,
              sizeBytes:
                typeof manifest.sizeBytes === 'number' && manifest.sizeBytes > 0 ? manifest.sizeBytes : undefined,
              requiresPasscode: typeof manifest.requiresPasscode === 'boolean' ? manifest.requiresPasscode : true,
              passcode: manifest.passcode,
              passcodeHash: safeHash ? manifest.passcodeHash!.trim().toLowerCase() : null,
              passcodeSalt: safeHash ? manifest.passcodeSalt!.trim().toLowerCase() : null,
              passcodeAlgo: safeHash ? PASSCODE_ALGO_SCRYPT_V1 : null,
            };
          }
        }
      }
    } catch {
      // Offline or GitHub raw unreachable
    }

    try {
      // 2. Fallback to GitHub Releases API
      const apiUrl = offlineUpdateReleasesApiUrl();
      const apiRes = await safeFetch(apiUrl, {
        headers: {
          Accept: 'application/vnd.github.v3+json',
          'User-Agent': 'Z-ERP-Desktop-Client',
        },
        signal: AbortSignal.timeout(2500),
      });

      if (apiRes.ok) {
        const apiText = (await apiRes.text()).replace(/^\uFEFF/, '').trim();
        if (apiText.startsWith('{')) {
          const data = JSON.parse(apiText) as {
            tag_name?: string;
            body?: string;
            assets?: Array<{ name?: string; browser_download_url?: string; digest?: string; size?: number }>;
          };
          const tag = (data.tag_name || '').replace(/^v/, '').trim();
          if (tag) {
            const zipAsset = (data.assets || []).find((a) => a.name?.endsWith('.zip'));
            const patchUrl = (
              zipAsset?.browser_download_url || offlineUpdateReleaseDownloadUrl(tag, `Z-ERP-Patch-v${tag}.zip`)
            ).trim();
            const normalizedSha = normalizeReleaseSha256(zipAsset?.digest);
            if (!isApprovedPatchUrl(patchUrl) || !normalizedSha) return null;
            return {
              version: tag,
              changelog: data.body || 'تحديث جديد عبر GitHub Releases.',
              patchUrl,
              sha256: normalizedSha,
              sizeBytes: typeof zipAsset?.size === 'number' && zipAsset.size > 0 ? zipAsset.size : undefined,
            };
          }
        }
      }
    } catch {
      // Fallback silently
    }

    return null;
  }
}
