import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/app/query-keys';
import { AdminSettingsDialog } from '@/features/delivery-reps/pages/van-admin/admin-settings-dialog';

const { settingsMock, updateMock } = vi.hoisted(() => ({ settingsMock: vi.fn(), updateMock: vi.fn() }));

vi.mock('@/features/settings/api/settings.api', () => ({
  settingsApi: { settings: settingsMock, update: updateMock },
}));
vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

async function openDialog(discountCapDraft = 7) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const close = vi.fn();
  render(
    <QueryClientProvider client={queryClient}>
      <AdminSettingsDialog
        discountCapDraft={discountCapDraft}
        isSavingSettings={false}
        isSettingsModalOpen
        setDiscountCapDraft={vi.fn()}
        setIsSavingSettings={vi.fn()}
        setIsSettingsModalOpen={close}
      />
    </QueryClientProvider>,
  );
  const save = screen.getByText('حفظ الإعدادات').closest('button') as HTMLButtonElement;
  await waitFor(() => expect(save.disabled).toBe(false));
  return { save, close, invalidate, boxes: screen.getAllByRole('checkbox') as HTMLInputElement[] };
}

describe('AdminSettingsDialog save', () => {
  beforeEach(() => {
    updateMock.mockReset().mockResolvedValue({});
    settingsMock.mockReset().mockResolvedValue({ vanRepDiscountCapPercent: 7, vanBogoEnabled: false });
  });

  it('closes without calling the server when nothing changed', async () => {
    const { save, close } = await openDialog();
    fireEvent.click(save);
    expect(close).toHaveBeenCalledWith(false);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('sends the one edited key alone and refreshes the general settings caches', async () => {
    const { save, invalidate, boxes } = await openDialog();
    fireEvent.click(boxes[4]); // BOGO
    fireEvent.click(save);
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.posSettings }));
    expect(updateMock).toHaveBeenCalledWith({ vanBogoEnabled: true });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: queryKeys.settings });
  });

  it('sends an edited cap alone', async () => {
    const { save } = await openDialog(12);
    fireEvent.click(save);
    await waitFor(() => expect(updateMock).toHaveBeenCalledWith({ vanRepDiscountCapPercent: 12 }));
  });

  it('sends the three blind keys together', async () => {
    const { save, boxes } = await openDialog();
    fireEvent.click(boxes[0]); // blind count
    fireEvent.click(save);
    await waitFor(() =>
      expect(updateMock).toHaveBeenCalledWith({
        vanBlindCountMode: true,
        vanBlindCashMode: false,
        vanSettlementBlindMode: false,
      }),
    );
  });
});
