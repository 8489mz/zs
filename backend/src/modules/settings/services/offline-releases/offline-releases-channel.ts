/**
 * Update channel (INV-OFFLINE-UPDATE-CHANNEL-ZSUPDATES): desktop
 * clients read the PUBLIC releases-only repository 8489mz/zsupdates,
 * keeping public ZIP/manifest distribution permanently decoupled from
 * the zs source repository (which can be set private at any time).
 * Every channel URL is built from the single repo value below so a
 * future channel move touches one place. Operators may re-point the
 * channel with ZS_OFFLINE_UPDATE_REPO; the SHA-256 pin is unaffected.
 * The manifest is published on the `main` branch of the channel repo.
 */
export const OFFLINE_UPDATE_REPO_DEFAULT = '8489mz/zsupdates';

export function offlineUpdateRepo(): string {
  const override = String(process.env.ZS_OFFLINE_UPDATE_REPO || '').trim();
  return override || OFFLINE_UPDATE_REPO_DEFAULT;
}

export function offlineUpdateManifestUrl(): string {
  return `https://raw.githubusercontent.com/${offlineUpdateRepo()}/main/releases/manifest-latest.json`;
}

export function offlineUpdateReleasesApiUrl(): string {
  return `https://api.github.com/repos/${offlineUpdateRepo()}/releases/latest`;
}

export function offlineUpdateReleaseDownloadUrl(version: string, fileName: string): string {
  const clean = String(version || '').replace(/^v/, '');
  return `https://github.com/${offlineUpdateRepo()}/releases/download/v${clean}/${fileName}`;
}

/** Registry pinning (Prompt 2, SA4): only approved-channel URLs with a SHA-256 may apply. */
export function normalizeReleaseSha256(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^sha256:/i, '')
    .trim()
    .toLowerCase();
  return /^[a-f0-9]{64}$/.test(cleaned) ? cleaned : null;
}

export function isValidReleaseSha256(value: unknown): value is string {
  return normalizeReleaseSha256(value) !== null;
}

export function isApprovedPatchUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value.trim());
    return (
      url.protocol === 'https:' &&
      url.hostname === 'github.com' &&
      url.pathname.startsWith(`/${offlineUpdateRepo()}/releases/download/`)
    );
  } catch {
    return false;
  }
}

export function assertRegistryRelease(
  release:
    | {
        patch_url?: string | null;
        sha256?: string | null;
      }
    | null
    | undefined,
): { patchUrl: string; sha256: string } {
  if (!release) {
    throw new Error('Release is not in the offline releases registry');
  }
  if (!isApprovedPatchUrl(release.patch_url)) {
    throw new Error('Registry patch URL is not on the approved update channel');
  }
  const normalizedSha = normalizeReleaseSha256(release.sha256);
  if (!normalizedSha) {
    throw new Error('Registry release has no valid SHA-256 pin');
  }
  return { patchUrl: String(release.patch_url).trim(), sha256: normalizedSha };
}
