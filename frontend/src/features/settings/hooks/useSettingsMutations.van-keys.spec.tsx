import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/app/query-keys';
import { useSettingsUpdateMutation } from '@/features/settings/hooks/useSettingsMutations';
import type { AppSettings } from '@/types/domain';

const { updateMock } = vi.hoisted(() => ({ updateMock: vi.fn() }));

vi.mock('@/features/settings/api/settings.api', () => ({ settingsApi: { update: updateMock } }));
vi.mock('@/shared/api/auth', () => ({ authApi: { me: () => Promise.resolve({}) } }));
vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

describe('useSettingsUpdateMutation and the van settings', () => {
  it('does not write the stale copy of a van key, and refreshes the three settings caches', async () => {
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    updateMock.mockResolvedValueOnce({ storeName: 'متجر' });
    const stale = { storeName: 'متجر', phone: '0100', vanBogoEnabled: false } as unknown as AppSettings;
    const wrapper = ({ children }: PropsWithChildren) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useSettingsUpdateMutation(stale), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ phone: '0111' } as never);
    });

    const sent = updateMock.mock.calls[0][0].settings;
    expect(sent.phone).toBe('0111');
    expect(sent).not.toHaveProperty('vanBogoEnabled');
    for (const queryKey of [queryKeys.settings, queryKeys.posSettings, ['van-settlement-settings']]) {
      expect(invalidate).toHaveBeenCalledWith({ queryKey });
    }
  });
});
