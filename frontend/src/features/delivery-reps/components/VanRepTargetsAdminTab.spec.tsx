/*
 * New file: frontend/src/features/delivery-reps/components/VanRepTargetsAdminTab.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-TARGET-DEFAULTS, P4 — supervisor-sweep
 * bug 6, live trial emad 2026-12-02): the set-target dialog shows
 * 50000 / 40000 / 150 as placeholders, but the inputs opened EMPTY
 * for a rep with no saved target, so save rejected its own defaults
 * (parseFloat('') is NaN -> "يرجى إدخال قيمة مستهدف مبيعات صحيحة")
 * and the supervisor had to retype the same numbers. The dialog now
 * prefills the defaults when the rep has no saved value for that
 * field; a saved value still wins.
 *
 * WHAT IS DRIVEN (real admin tab, mocked api): open the set-target
 * dialog for two reps.
 * - Case 1: a rep with no saved target -> the three inputs hold
 *   50000 / 40000 / 150.
 * - Case 2: a rep with saved targets -> the three inputs hold the
 *   saved values, not the defaults.
 *
 * NOT DRIVEN: the set-target save itself (proven by the existing
 * target specs); the commission-rate defaults (unchanged: 1 / 0.5 /
 * 1, already prefilled before this package).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanRepTargetsAdminTab } from './VanRepTargetsAdminTab';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockListTargets } = vi.hoisted(() => ({
  mockListTargets: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      listRepTargets: mockListTargets,
      setRepTarget: vi.fn(),
      getCommissionConfig: vi.fn().mockResolvedValue({ defaultSalesRate: 1, defaultCollectionRate: 0.5, defaultTargetBonusRate: 1, repRates: {} }),
      settleRepCommission: vi.fn(),
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn().mockResolvedValue(true),
}));

const repWithoutTarget: any = {
  repId: 3,
  repName: 'محسن',
  phone: '01244115522',
  vehiclePlate: '',
  repType: 'van',
  targetAmount: 0,
  actualSales: 0,
  achievementRate: 0,
  remainingTarget: 0,
  remainingWorkingDays: 20,
  requiredDailyTarget: 0,
  isTargetAchieved: false,
  collectionTarget: null,
  actualCollections: 0,
  visitsTarget: null,
  actualVisits: 0,
  salesCommissionRate: 1,
  collectionCommissionRate: 0.5,
  targetBonusRate: 1,
  totalCommissionEarned: 0,
  targetBonusEarned: 0,
  isCommissionSettled: false,
  remainingCommissionPayable: 0,
};

const repWithTarget: any = {
  ...repWithoutTarget,
  repId: 4,
  repName: 'مندوب قديم',
  targetAmount: 80000,
  actualSales: 10000,
  collectionTarget: 60000,
  actualCollections: 5000,
  visitsTarget: 200,
  actualVisits: 40,
};

function renderTab() {
  const queryClient = createTestQueryClient();
  mockListTargets.mockResolvedValue([repWithoutTarget, repWithTarget]);
  render(
    <QueryClientProvider client={queryClient}>
      <VanRepTargetsAdminTab />
    </QueryClientProvider>,
  );
}

describe('VanRepTargetsAdminTab set-target defaults', () => {
  it('prefills 50000/40000/150 for a rep with no saved target', async () => {
    renderTab();
    await waitFor(() => expect(screen.getAllByText('ضبط التارجت')).toHaveLength(2));
    fireEvent.click(screen.getAllByText('ضبط التارجت')[0]);
    await waitFor(() => expect((screen.getByPlaceholderText('50000') as HTMLInputElement).value).toBe('50000'));
    expect((screen.getByPlaceholderText('40000') as HTMLInputElement).value).toBe('40000');
    expect((screen.getByPlaceholderText('150') as HTMLInputElement).value).toBe('150');
  });

  it('keeps the saved values for a rep that already has targets', async () => {
    renderTab();
    await waitFor(() => expect(screen.getAllByText('ضبط التارجت')).toHaveLength(2));
    fireEvent.click(screen.getAllByText('ضبط التارجت')[1]);
    await waitFor(() => expect((screen.getByPlaceholderText('50000') as HTMLInputElement).value).toBe('80000'));
    expect((screen.getByPlaceholderText('40000') as HTMLInputElement).value).toBe('60000');
    expect((screen.getByPlaceholderText('150') as HTMLInputElement).value).toBe('200');
  });
});
