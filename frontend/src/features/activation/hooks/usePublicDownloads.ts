import { useCallback, useEffect, useState } from 'react';

export interface BridgeManifest {
  version: string;
  updatedAt: string;
  exeFile: string;
  exeUrl: string;
  exeSizeBytes: number;
  exeSha256: string;
  zipFile: string;
  zipUrl: string;
  zipSizeBytes: number;
  zipSha256: string;
}

export interface VanApkMeta {
  buildNumber: number;
  commitSha: string;
  builtAt: string;
  sizeBytes: number;
  sha256: string;
}

export type BridgeLiveStatus = 'checking' | 'online' | 'offline';

export interface BridgeProbeState {
  status: BridgeLiveStatus;
  version?: string;
  runtime?: string;
}

const DEFAULT_MANIFEST: BridgeManifest = {
  version: '1.3.0',
  updatedAt: '',
  exeFile: 'z-systems-bridge.exe',
  exeUrl: '/downloads/z-systems-bridge.exe',
  exeSizeBytes: 0,
  exeSha256: '',
  zipFile: 'z-systems-bridge.zip',
  zipUrl: '/downloads/z-systems-bridge.zip',
  zipSizeBytes: 0,
  zipSha256: '',
};

/**
 * Appends version + SHA-256 prefix query params to static `/downloads/z-systems-bridge.*`
 * URLs so Cloudflare Edge (which caches `.exe`/`.zip` for 4h by default) and browser caches
 * always fetch the exact freshly deployed binary without changing the public filename.
 */
export function buildVersionedBridgeDownloadUrl(
  rawUrl: string,
  version?: string,
  sha256?: string,
): string {
  const cleanUrl = String(rawUrl || '').trim();
  if (!cleanUrl) return '';
  const cleanVersion = String(version || '').trim();
  const cleanSha = String(sha256 || '').trim().slice(0, 12);
  if (!cleanVersion && !cleanSha) return cleanUrl;

  const [basePath, existingQuery = ''] = cleanUrl.split('?');
  const params = new URLSearchParams(existingQuery);
  if (cleanVersion) params.set('v', cleanVersion);
  if (cleanSha) params.set('sha', cleanSha);
  const qs = params.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

export function usePublicDownloads() {
  const [manifest, setManifest] = useState<BridgeManifest>(DEFAULT_MANIFEST);
  const [bridgeState, setBridgeState] = useState<BridgeProbeState>({ status: 'checking' });
  const [vanApkMeta, setVanApkMeta] = useState<VanApkMeta | null>(null);

  const checkBridgeStatus = useCallback(async () => {
    setBridgeState({ status: 'checking' });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1600);
    try {
      const response = await fetch('http://127.0.0.1:18181/health', {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        signal: controller.signal,
      });
      if (!response.ok) {
        setBridgeState({ status: 'offline' });
        return false;
      }
      const data = await response.json().catch(() => ({}));
      if (data?.status === 'ONLINE') {
        setBridgeState({
          status: 'online',
          version: typeof data?.version === 'string' ? data.version : undefined,
          runtime: typeof data?.runtime === 'string' ? data.runtime : undefined,
        });
        return true;
      }
      setBridgeState({ status: 'offline' });
      return false;
    } catch {
      setBridgeState({ status: 'offline' });
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    let active = true;
    fetch(`/downloads/bridge-manifest.json?t=${Date.now()}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data && typeof data.exeUrl === 'string') {
          setManifest({ ...DEFAULT_MANIFEST, ...data });
        }
      })
      .catch(() => {});

    fetch(`/downloads/zsystems-van-rep.meta.json?t=${Date.now()}`, { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data && typeof data.sha256 === 'string' && data.sha256) {
          setVanApkMeta({
            buildNumber: Number(data.buildNumber) || 0,
            commitSha: String(data.commitSha || ''),
            builtAt: String(data.builtAt || ''),
            sizeBytes: Number(data.sizeBytes) || 0,
            sha256: data.sha256,
          });
        }
      })
      .catch(() => {});

    void checkBridgeStatus();
    return () => {
      active = false;
    };
  }, [checkBridgeStatus]);

  const exeDownloadUrl = buildVersionedBridgeDownloadUrl(
    manifest.exeUrl,
    manifest.version,
    manifest.exeSha256,
  );
  const zipDownloadUrl = buildVersionedBridgeDownloadUrl(
    manifest.zipUrl,
    manifest.version,
    manifest.zipSha256,
  );

  return {
    manifest,
    exeDownloadUrl,
    zipDownloadUrl,
    bridgeState,
    checkBridgeStatus,
    vanApkMeta,
  };
}
