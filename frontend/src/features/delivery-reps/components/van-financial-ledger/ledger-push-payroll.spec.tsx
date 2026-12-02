/*
 * New file: frontend/src/features/delivery-reps/components/van-financial-ledger/ledger-push-payroll.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-PAYROLL-PUSH-REPORTING, P2 — supervisor-sweep
 * bug 4, live trial emad 2026-12-02): the push-to-payroll handler
 * toasted success with processedCount even when it was 0, then closed
 * the modal and cleared the selection — a failed push (50 EGP bonus,
 * rep not linked to an HR employee) looked like a success ("تم ترحيل
 * 0 بند بنجاح") and the supervisor lost the failed items, the bonus
 * staying pending. The backend already returns per-item results
 * (success + message each); the handler now reports each failure
 * reason, keeps the modal open and keeps the selection so the
 * supervisor can fix and retry. Only a fully successful push closes
 * and clears.
 *
 * WHAT IS DRIVEN (real ledger mutations hook + real push-payroll
 * modal, mocked api): confirm the push with one selected item.
 * - Case 1: the backend refuses the item (no HR employee link) ->
 *   an error toast carries the per-item reason, NO success toast,
 *   the modal stays open and the selection stays (subtitle still
 *   shows 1 selected item).
 * - Case 2: the backend accepts the item -> a success toast fires,
 *   the modal closes and the selection clears.
 *
 * NOT DRIVEN: the backend push itself (pinned by
 * payroll-push-fail-closed.spec.ts, which this package does NOT
 * touch); the HR employee linking flow (the fix's guidance text
 * points at it, the link itself is out of scope).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerPushPayrollModal } from './ledger-push-payroll-modal';
import { useLedgerMutations } from './use-ledger-mutations';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockPushToPayroll, mockToastSuccess, mockToastError } = vi.hoisted(() => ({
  mockPushToPayroll: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

vi.mock('../../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      pushRepShortagesToPayroll: mockPushToPayroll,
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: mockToastSuccess, error: mockToastError, warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn().mockResolvedValue(true),
}));

const NO_LINK_REASON =
  'لم يتم الترحيل: المندوب محسن غير مرتبط بموظف في الموارد البشرية — اربط المندوب بموظف ثم أعد الترحيل';

function Harness() {
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(true);
  const [ids, setIds] = useState<number[]>([7]);
  const mutations = useLedgerMutations({
    queryClient,
    bonusType: 'bonus',
    linkingRep: null,
    setBonusAmount: (() => {}) as Dispatch<SetStateAction<string>>,
    setBonusNotes: (() => {}) as Dispatch<SetStateAction<string>>,
    setBonusRepId: (() => {}) as Dispatch<SetStateAction<string>>,
    setIsAddBonusOpen: (() => {}) as Dispatch<SetStateAction<boolean>>,
    setIsPushPayrollOpen: setIsOpen as Dispatch<SetStateAction<boolean>>,
    setLinkingRep: (() => {}) as Dispatch<SetStateAction<{ repId: number; repName: string; employeeId: number | null } | null>>,
    setSelectedIds: setIds as Dispatch<SetStateAction<number[]>>,
    setSettleModalItem: (() => {}) as Dispatch<SetStateAction<any>>,
    setSettleNotes: (() => {}) as Dispatch<SetStateAction<string>>,
    setSettlePin: (() => {}) as Dispatch<SetStateAction<string>>,
  });
  return (
    <LedgerPushPayrollModal
      isPushPayrollOpen={isOpen}
      payrollTargetMonth="2026-12"
      pushPayrollMutation={mutations.pushPayrollMutation}
      selectedIds={ids}
      setIsPushPayrollOpen={setIsOpen as Dispatch<SetStateAction<boolean>>}
      setPayrollTargetMonth={() => {}}
    />
  );
}

function renderHarness() {
  const queryClient = createTestQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <Harness />
    </QueryClientProvider>,
  );
}

describe('LedgerPushPayrollModal push reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports the per-item failure reason and keeps the modal open and the selection intact', async () => {
    mockPushToPayroll.mockResolvedValue({
      ok: true,
      targetMonth: '2026-12',
      processedCount: 0,
      results: [{ id: 7, repName: 'محسن', amount: 50, success: false, message: NO_LINK_REASON }],
    });
    renderHarness();
    fireEvent.click(screen.getByText('تأكيد الترحيل لمسير الرواتب'));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError.mock.calls[0][0]).toContain(NO_LINK_REASON);
    // The modal stays open and the selection stays: the subtitle
    // still shows 1 selected item.
    expect(screen.getByText('ترحيل العجوزات المحددة كاستقطاعات لمسير الرواتب')).toBeTruthy();
    expect(screen.getByText('تم تحديد 1 بند للتسوية والخصم الرسمي من راتب المندوب')).toBeTruthy();
  });

  it('closes the modal and clears the selection only on a fully successful push', async () => {
    mockPushToPayroll.mockResolvedValue({
      ok: true,
      targetMonth: '2026-12',
      processedCount: 1,
      results: [{ id: 7, repName: 'محسن', amount: 50, success: true, message: 'تم الترحيل بنجاح لملف الموظف في مسير شهر 2026-12' }],
    });
    renderHarness();
    fireEvent.click(screen.getByText('تأكيد الترحيل لمسير الرواتب'));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockToastSuccess.mock.calls[0][0]).toContain('تم ترحيل 1 بند بنجاح');
    await waitFor(() =>
      expect(screen.queryByText('ترحيل العجوزات المحددة كاستقطاعات لمسير الرواتب')).toBeNull(),
    );
  });
});
