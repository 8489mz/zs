import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as browserLib from '@/lib/browser';
import { settingsApi } from '../api/settings.api';
import { TenantTransferCard } from '../components/workspace-sections/TenantTransferCard';

vi.mock('@/lib/browser', () => ({
  triggerDownload: vi.fn(),
  downloadJsonFile: vi.fn(),
}));

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({ user: { username: 'owner', role: 'admin', tenantId: 'shop-1' } }),
  ),
}));

vi.mock('../api/settings.api', () => ({
  settingsApi: {
    tenantTransferInfo: vi.fn(),
    tenantTransferExportUrl: vi.fn().mockReturnValue('/api/tenant-transfer/export'),
    previewTenantPackage: vi.fn(),
    importTenantPackage: vi.fn(),
  },
}));

function renderCard(canManage = true) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TenantTransferCard canManage={canManage} />
    </QueryClientProvider>,
  );
}

describe('TenantTransferCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(settingsApi.tenantTransferInfo).mockResolvedValue({
      mode: 'cloud',
    });
  });

  it('exports unencrypted via GET and AES-256-GCM encrypted via POST with passphrase', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-disposition': 'attachment; filename="shop-1.zsbak"' }),
      blob: vi.fn().mockResolvedValue(new Blob(['zsbak-bytes'])),
      text: vi.fn().mockResolvedValue(''),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderCard();

    const downloadBtn = await screen.findByRole('button', { name: /تنزيل حزمة البيانات/ });
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tenant-transfer/export',
        expect.objectContaining({ method: 'GET' }),
      );
      expect(browserLib.triggerDownload).toHaveBeenCalledWith(expect.any(Blob), 'shop-1.zsbak');
    });

    const encryptCheckbox = screen.getByRole('checkbox');
    fireEvent.click(encryptCheckbox);

    const passInput = screen.getByPlaceholderText(/أدخل كلمة سر لتشفير ملف/);
    fireEvent.change(passInput, { target: { value: 'StrongPass#2026' } });
    fireEvent.click(downloadBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/tenant-transfer/export',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ passphrase: 'StrongPass#2026' }),
        }),
      );
    });
  });

  it('runs Dry-Run preview on file selection and blocks submit on sensitive unique conflicts', async () => {
    vi.mocked(settingsApi.previewTenantPackage).mockResolvedValue({
      ok: true,
      preview: {
        format: 'ZSBAK2',
        createdAt: '2026-12-11T12:00:00.000Z',
        source: 'desktop',
        targetTenantId: 'shop-1',
        mode: 'cloud',
        canImport: false,
        sourceTenant: { id: 'el-1', slug: 'electron-shop', businessName: 'محل الأمل' },
        rows: 420,
        tables: 31,
        recommendedStrategy: 'remap',
        collidingTables: ['sales', 'customers'],
        sensitiveConflicts: [
          {
            table: 'zatca_egs_units',
            column: 'device_uuid',
            conflictingValues: ['ZATCA-DEV-001'],
          },
        ],
        migration: {
          status: 'exact',
          packageLatest: '2040000000456',
          packageCount: 456,
          targetLatest: '2040000000456',
          targetCount: 456,
        },
        warnings: ['سيتم إعادة ترقيم المعرفات تلقائياً لوجود تقاطع في الجداول.'],
      },
    });

    renderCard();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pkgFile = new File(['dummy'], 'electron-shop.zsbak', { type: 'application/octet-stream' });

    fireEvent.change(input, { target: { files: [pkgFile] } });

    await waitFor(() => {
      expect(settingsApi.previewTenantPackage).toHaveBeenCalledWith(pkgFile, {
        passphrase: undefined,
        pick: undefined,
      });
    });

    expect(await screen.findByText('محل الأمل')).toBeTruthy();
    expect(screen.getByText('إعادة ترقيم ذكي (Remap)')).toBeTruthy();
    expect(screen.getByText('zatca_egs_units.device_uuid')).toBeTruthy();

    // Even after typing exact confirmation phrase, sensitive conflict keeps submit disabled
    const confirmInput = document.querySelector('input[autocomplete="off"]:not([type="password"])') as HTMLInputElement;
    fireEvent.change(confirmInput, { target: { value: 'IMPORT TENANT' } });

    const submitBtn = screen.getByRole('button', { name: /استبدال البيانات والتحقق المحاسبي/ }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);
  });

  it('executes import when preview passes and renders post-import 0-drifts & tamper-chain banner', async () => {
    vi.mocked(settingsApi.previewTenantPackage).mockResolvedValue({
      ok: true,
      preview: {
        format: 'ZSBAK2',
        createdAt: '2026-12-11T12:00:00.000Z',
        source: 'desktop',
        targetTenantId: 'shop-1',
        mode: 'cloud',
        canImport: true,
        sourceTenant: { id: 'el-1', slug: 'electron-shop', businessName: 'شركة النور' },
        rows: 512,
        tables: 28,
        recommendedStrategy: 'remap',
        collidingTables: ['sales'],
        sensitiveConflicts: [],
        migration: {
          status: 'exact',
          packageLatest: '2040000000456',
          packageCount: 456,
          targetLatest: '2040000000456',
          targetCount: 456,
        },
        warnings: [],
      },
    });
    vi.mocked(settingsApi.importTenantPackage).mockResolvedValue({
      ok: true,
      sourceTenant: { id: 'el-1', slug: 'electron-shop', businessName: 'شركة النور' },
      tables: 28,
      rows: 512,
      warnings: [],
      strategyUsed: 'remap',
      integrity: {
        checked: true,
        passed: true,
        drifts: 0,
        checksCount: 25,
        failedChecks: [],
        tamperChain: { isValid: true, totalRecords: 88, violationReason: null },
      },
    });

    renderCard();
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pkgFile = new File(['dummy'], 'noor.zsbak', { type: 'application/octet-stream' });

    fireEvent.change(input, { target: { files: [pkgFile] } });
    await screen.findByText('شركة النور');

    const confirmInput = document.querySelector('input[autocomplete="off"]:not([type="password"])') as HTMLInputElement;
    fireEvent.change(confirmInput, { target: { value: 'IMPORT TENANT' } });

    const submitBtn = screen.getByRole('button', { name: /استبدال البيانات والتحقق المحاسبي/ }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(settingsApi.importTenantPackage).toHaveBeenCalledWith(pkgFile, {
        confirmation: 'IMPORT TENANT',
        passphrase: undefined,
        pick: undefined,
      });
    });

    expect(await screen.findByText(/فحص السلامة المحاسبية: سليم 100% — 0 انحرافات \(25 فحصاً\)/)).toBeTruthy();
    expect(screen.getByText(/سلسلة التدقيق الجنائي: سليمة \(88 سجل\)/)).toBeTruthy();
  });
});
