import { safeFetch } from '../../../../common/utils/safe-fetch.util';
import {
  offlineUpdateManifestUrl,
  offlineUpdateReleasesApiUrl,
  offlineUpdateReleaseDownloadUrl,
} from './offline-releases-channel';

export class OfflineReleasesGitHub {
  constructor() {}

  // ─── GitHub Cloud Updates ──────────────────────────────────────────────────

  async fetchGitHubLatestRelease(): Promise<{
    version: string;
    changelog: string;
    patchUrl: string;
    passcode?: string;
  } | null> {
    try {
      // 1. Try raw manifest-latest.json from the update-channel repo
      const rawUrl = offlineUpdateManifestUrl();
      const rawRes = await safeFetch(rawUrl, {
        headers: { 'User-Agent': 'Z-ERP-Desktop-Client', Accept: 'application/json' },
        signal: AbortSignal.timeout(2500),
      });

      if (rawRes.ok) {
        const rawText = (await rawRes.text()).trim();
        if (rawText.startsWith('{')) {
          const manifest = JSON.parse(rawText);
          if (manifest?.version && manifest.version !== '0.0.0') {
            return {
              version: manifest.version,
              changelog: manifest.changelog || 'تحديث شامل للنظام متوفر على GitHub.',
              patchUrl:
                manifest.patchUrl ||
                offlineUpdateReleaseDownloadUrl(manifest.version, `Z-ERP-Patch-v${manifest.version}.zip`),
              passcode: manifest.passcode,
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
        const apiText = (await apiRes.text()).trim();
        if (apiText.startsWith('{')) {
          const data = JSON.parse(apiText);
          const tag = (data.tag_name || '').replace(/^v/, '').trim();
          if (tag) {
            const zipAsset = (data.assets || []).find((a: any) => a.name?.endsWith('.zip'));
            return {
              version: tag,
              changelog: data.body || 'تحديث جديد عبر GitHub Releases.',
              patchUrl: zipAsset?.browser_download_url || offlineUpdateReleaseDownloadUrl(tag, `patch-${tag}.zip`),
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
