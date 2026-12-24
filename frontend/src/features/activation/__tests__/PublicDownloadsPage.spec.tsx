import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { PublicDownloadsPage } from '../pages/PublicDownloadsPage';

vi.mock('@/features/activation/hooks/usePublicDownloads', () => ({
  usePublicDownloads: () => ({
    manifest: {
      version: '1.3.0',
      exeFile: 'z-systems-bridge.exe',
      exeSizeBytes: 0,
      exeSha256: '',
      zipFile: 'z-systems-bridge.zip',
      zipSizeBytes: 0,
    },
    exeDownloadUrl: '/downloads/z-systems-bridge.exe',
    zipDownloadUrl: '/downloads/z-systems-bridge.zip',
    bridgeState: { status: 'offline' },
    checkBridgeStatus: vi.fn(async () => false),
  }),
}));

describe('PublicDownloadsPage van rep card', () => {
  it('shows the van rep Android card beside the bridge with the stable APK link', () => {
    render(
      <MemoryRouter>
        <PublicDownloadsPage />
      </MemoryRouter>,
    );

    expect(screen.getByText('تطبيق مناديب الفان (Android)')).toBeTruthy();
    expect(screen.getByText(/نسخة مخصصة لموزعين ومناديب الفان/)).toBeTruthy();
    const link = screen.getByText('تحميل تطبيق المندوب (APK)').closest('a');
    expect(link?.getAttribute('href')).toBe('/downloads/zsystems-van-rep.apk');
    // Bridge card still present, unchanged.
    expect(screen.getByText(/Z-Systems Bridge/)).toBeTruthy();
  });
});
