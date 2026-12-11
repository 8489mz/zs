import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { activationApi } from '@/shared/api/activation';
import { FirstRunImportPackageDialog } from '../components/onboarding/FirstRunImportPackageDialog';

vi.mock('@/shared/api/activation', () => ({
  activationApi: {
    previewPackage: vi.fn(),
    importPackage: vi.fn(),
  },
}));

describe('FirstRunImportPackageDialog (Electron First-Run)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('previews .zsbak, imports tenant while keeping license intact, and triggers onImportCompleted', async () => {
    vi.mocked(activationApi.previewPackage).mockResolvedValue({
      ok: true,
      preview: {
        format: 'ZSBAK2',
        createdAt: '2026-12-11T12:00:00.000Z',
        source: 'cloud',
        targetTenantId: 'default',
        mode: 'desktop',
        canImport: true,
        sourceTenant: { id: 'cloud-1', slug: 'cloud-shop', businessName: 'شركة السحابة' },
        rows: 310,
        tables: 24,
        recommendedStrategy: 'preserve',
        collidingTables: [],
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
    vi.mocked(activationApi.importPackage).mockResolvedValue({
      ok: true,
      report: {
        ok: true,
        sourceTenant: { id: 'cloud-1', slug: 'cloud-shop', businessName: 'شركة السحابة' },
        tables: 24,
        rows: 310,
        warnings: [],
        strategyUsed: 'preserve',
        integrity: { checked: true, passed: true, drifts: 0, checksCount: 25, failedChecks: [] },
      },
      status: {
        deploymentMode: 'desktop',
        activationRequired: false,
        activated: true,
        setupRequired: false,
        machineId: 'M-1',
        customerName: 'شركة السحابة',
        activatedAt: '2026-12-11T00:00:00.000Z',
        expiresAt: null,
      },
    });

    const onImportCompleted = vi.fn();
    render(<FirstRunImportPackageDialog open onClose={vi.fn()} onImportCompleted={onImportCompleted} />);

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const pkgFile = new File(['zsbak'], 'cloud-shop.zsbak', { type: 'application/octet-stream' });
    fireEvent.change(fileInput, { target: { files: [pkgFile] } });

    await screen.findByText('شركة السحابة');
    expect(screen.getByText('حفظ المعرفات الأصلية (Preserve)')).toBeTruthy();

    fireEvent.change(screen.getByPlaceholderText('IMPORT TENANT'), { target: { value: 'IMPORT TENANT' } });
    fireEvent.click(screen.getByRole('button', { name: /استيراد المنشأة والبدء فوراً/ }));

    await waitFor(() => {
      expect(activationApi.importPackage).toHaveBeenCalledWith(pkgFile, {
        confirmation: 'IMPORT TENANT',
        passphrase: undefined,
        pick: undefined,
      });
    });

    const goLoginBtn = await screen.findByRole('button', { name: /الانتقال لتسجيل الدخول/ });
    fireEvent.click(goLoginBtn);
    expect(onImportCompleted).toHaveBeenCalledTimes(1);
  });
});
