import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsMainForm } from '@/features/settings/components/forms/SettingsMainForm';
import type { AppSettings } from '@/types/domain';

const { updateMock, toastInfo } = vi.hoisted(() => ({ updateMock: vi.fn(), toastInfo: vi.fn() }));

vi.mock('@/features/settings/api/settings.api', () => ({ settingsApi: { update: updateMock } }));
vi.mock('@/shared/api/auth', () => ({ authApi: { me: () => Promise.resolve({}) } }));
vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: toastInfo },
}));

const stored = {
  storeName: 'متجر',
  phone: '0100',
  address: 'قديم',
  currency: 'EGP',
  activityType: 'retail_general',
  businessIndustry: 'general',
  currentBranchId: '1',
  currentLocationId: '2',
  week_start_day: 'monday',
  paperSize: 'receipt',
  dateFormat: 'dd/MM/yyyy',
  timeFormat: '12h',
  lowStockThreshold: 5,
  posTerminals: [{ id: 'term-1', name: 'ماكينة', provider: 'fawry', ip: '10.0.0.1', port: 8080, enabled: false, isDefault: true }],
} as unknown as AppSettings;

const branches = [{ id: '1', name: 'الرئيسي', defaultStockLocationId: '2' }] as never;
const locations = [{ id: '2', name: 'المخزن' }] as never;

function mount(settings: AppSettings) {
  const client = new QueryClient();
  const tree = (next: AppSettings) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsMainForm settings={next} branches={branches} locations={locations} canManageSettings />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(tree(settings));
  const field = (name: string) => view.container.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
  return {
    field,
    refresh: (next: AppSettings) => view.rerender(tree(next)),
    save: () => fireEvent.submit(view.container.querySelector('#settings-main-form')!),
  };
}

describe('the settings form after another screen saves', () => {
  beforeEach(() => {
    updateMock.mockReset();
    updateMock.mockResolvedValue({ storeName: 'متجر' });
    toastInfo.mockClear();
  });

  it('writes nothing when nothing was edited, and says so', async () => {
    const form = mount(stored);
    form.save();
    await waitFor(() => expect(toastInfo).toHaveBeenCalled());
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('takes the new values while clean', async () => {
    const form = mount(stored);
    form.refresh({ ...stored, phone: '0999' });
    await waitFor(() => expect(form.field('phone').value).toBe('0999'));
  });

  it('keeps the edited field and does not send the older copy of the others', async () => {
    const form = mount(stored);
    fireEvent.input(form.field('storeName'), { target: { value: 'اسم جديد' } });
    form.refresh({ ...stored, phone: '0999', address: 'من شاشة أخرى' });
    await waitFor(() => expect(form.field('phone').value).toBe('0999'));
    expect(form.field('storeName').value).toBe('اسم جديد');

    form.save();
    await waitFor(() => expect(updateMock).toHaveBeenCalled());
    expect(updateMock.mock.calls[0][0].settings).toEqual({ storeName: 'اسم جديد' });
  });
});
