import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildVersionedBridgeDownloadUrl,
  usePublicDownloads,
} from './usePublicDownloads';

describe('usePublicDownloads cache-busting contract', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('appends version and short SHA-256 fingerprint to bypass Cloudflare 4h binary cache', () => {
    expect(
      buildVersionedBridgeDownloadUrl(
        '/downloads/z-systems-bridge.exe',
        '1.3.0',
        '84ed6eec1166177bc76386d906c75f258a1298cc44e34197926a25fef4db3a10',
      ),
    ).toBe('/downloads/z-systems-bridge.exe?v=1.3.0&sha=84ed6eec1166');

    expect(
      buildVersionedBridgeDownloadUrl('/downloads/z-systems-bridge.zip', '1.3.0', ''),
    ).toBe('/downloads/z-systems-bridge.zip?v=1.3.0');

    expect(
      buildVersionedBridgeDownloadUrl('/downloads/z-systems-bridge.exe?v=1.2.0&foo=1', '1.3.0', 'abcdef1234567890'),
    ).toBe('/downloads/z-systems-bridge.exe?v=1.3.0&foo=1&sha=abcdef123456');
  });

  it('fetches bridge-manifest.json with cache-busting query and exposes versioned download URLs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('/downloads/bridge-manifest.json')) {
        return {
          ok: true,
          json: async () => ({
            version: '1.3.0',
            updatedAt: '2026-12-07T18:42:16.387Z',
            exeFile: 'z-systems-bridge.exe',
            exeUrl: '/downloads/z-systems-bridge.exe',
            exeSizeBytes: 84992,
            exeSha256: '84ed6eec1166177bc76386d906c75f258a1298cc44e34197926a25fef4db3a10',
            zipFile: 'z-systems-bridge.zip',
            zipUrl: '/downloads/z-systems-bridge.zip',
            zipSizeBytes: 31460,
            zipSha256: '35c8f06dbf0ef1b3f8ea848a700cb0954a2e415b085e0fbb2b426e5869f7adce',
          }),
        } as Response;
      }
      return { ok: false } as Response;
    });

    const { result } = renderHook(() => usePublicDownloads());

    await waitFor(() => {
      expect(result.current.exeDownloadUrl).toBe(
        '/downloads/z-systems-bridge.exe?v=1.3.0&sha=84ed6eec1166',
      );
    });
    expect(result.current.zipDownloadUrl).toBe(
      '/downloads/z-systems-bridge.zip?v=1.3.0&sha=35c8f06dbf0e',
    );
    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^\/downloads\/bridge-manifest\.json\?t=\d+$/),
      expect.objectContaining({ cache: 'no-store' }),
    );
  });
});
