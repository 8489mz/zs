import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { usePosUiCustomization } from './usePosUiCustomization';

const { updateMock } = vi.hoisted(() => ({ updateMock: vi.fn() }));

vi.mock('@/shared/api/settings.api', () => ({ settingsApi: { update: updateMock } }));
vi.mock('@/shared/hooks/use-catalog-queries', () => ({ useSettingsQuery: () => ({ data: undefined }) }));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

describe('usePosUiCustomization saving to the tenant', () => {
  beforeEach(() => {
    window.localStorage.clear();
    updateMock.mockReset();
  });

  it('sends a choice again after its first save failed, and only until it lands', async () => {
    const { result } = renderHook(() => usePosUiCustomization(), { wrapper });
    const draft = { ...result.current.customization, showQuickFilters: false };
    const saved: boolean[] = [];

    updateMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
    for (let press = 0; press < 3; press += 1) {
      await act(async () => {
        saved.push(await result.current.saveCustomization(draft));
      });
    }

    expect(saved).toEqual([false, true, true]);
    expect(updateMock.mock.calls).toEqual([[{ posShowQuickFilters: false }], [{ posShowQuickFilters: false }]]);
  });
});
