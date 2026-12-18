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
 * WHAT THIS ALSO PINS (INV-PAYROLL-MODAL-KIND-WORDING, round 4
 * package 4, live trial emad 2026-12-03): the same modal hardcoded
 * deduction wording for ANY selection, so selecting the +50 bonus
 * "بونص اختبار ترحيل للمرتبات" showed the title "ترحيل العجوزات
 * المحددة كاستقطاعات لمسير الرواتب" and a body describing a formal
 * deduction — while the backend push writes a bonus as an HR
 * allowance, never a deduction. The modal now receives the selected
 * items and words itself by composition, mirroring the backend push
 * slice exactly (only cash_shortage / stock_shortage -> deduction,
 * everything else -> allowance): all bonuses/commissions -> bonus
 * wording, all shortages -> the old deduction wording, mixed ->
 * combined wording. The mutation payload (settlementIds +
 * targetMonth) is unchanged — display-only fix.
 *
 * WHAT IS DRIVEN (real ledger mutations hook + real push-payroll
 * modal, mocked api): confirm the push with one selected item.
 * - Case 1: the backend refuses the item (no HR employee link) ->
 *   an error toast carries the per-item reason, NO success toast,
 *   the modal stays open and the selection stays (subtitle still
 *   shows 1 selected item — now in BONUS wording, the item is the
 *   50 EGP bonus).
 * - Case 2: the backend accepts the item -> a success toast fires,
 *   the modal closes and the selection clears.
 * - Case 3: a shortage-only selection keeps the deduction title,
 *   subtitle and body, and shows NO bonus wording.
 * - Case 4: a mixed selection (bonus + shortage) shows the combined
 *   title, subtitle and body, and NEITHER pure wording.
 * - Case 5 (unit): getPayrollPushKind maps bonus / commission /
 *   cash_overage / cash_reimbursement / unknown -> allowance,
 *   cash_shortage / stock_shortage -> deduction, both kinds ->
 *   mixed, empty -> deduction (the pre-fix default).
 * - Case 6: a bonus-only successful push toasts the push as a bonus
 *   ("كمكافأة / عمولة") and never as a deduction.
 * - Case 7: a shortage-only successful push keeps the deduction toast.
 * - Case 8: a mixed successful push toasts both kinds together.
 *
 * WHAT THIS ALSO PINS (INV-PAYROLL-PUSH-RESULT-KIND-WORDING, round 7,
 * live trial emad 2026-12-03): the dialog was fixed in round 4, but
 * the success toast still hardcoded deduction wording, so pushing the
 * +50 bonus toasted "تم ترحيل 1 بند بنجاح كاستقطاع ..." although the
 * backend wrote it as an allowance. The modal now passes the kind it
 * already computed for the dialog into the mutation, and the toast
 * words itself by that kind; the row note is pinned by
 * payroll-push-fail-closed.spec.ts case (e), which drives the real
 * backend push.
 *
 * RED-PROOF (static — frontend vitest is CI-only): with the toast
 * fix reverted, the toast is the hardcoded deduction string for
 * every selection, so the bonus "كمكافأة / عمولة" assertion in case
 * 6 and the mixed "(استقطاعات ومكافآت)" assertion in case 8 fail
 * (those strings appear nowhere in the old handler).
 *
 * RED-PROOF (static — frontend vitest is CI-only): with the modal
 * fix reverted, the modal renders only the deduction title /
 * subtitle / body for every selection, so the getByText bonus and
 * mixed assertions in cases 1, 2 and 4 throw (those strings appear
 * nowhere in the old modal). The old modal also had no selectedItems
 * prop, so the reverted harness would not even compile the new
 * cases. CI runs this file.
 *
 * NOT DRIVEN: the backend push itself (pinned by
 * payroll-push-fail-closed.spec.ts, which this package does NOT
 * touch); the HR employee linking flow (the fix's guidance text
 * points at it, the link itself is out of scope).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { useState, type Dispatch, type SetStateAction } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerPushPayrollModal, getPayrollPushKind } from './ledger-push-payroll-modal';
import { useLedgerMutations } from './use-ledger-mutations';
import { createTestQueryClient } from '@/test/test-query-client';

const { mockPushToPayroll, mockToastSuccess, mockToastError } = vi.hoisted(() => ({
  mockPushToPayroll: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
}));

// The modal uses both t() forms: t(key, 'fallback') for titles/bodies
// and t(key, { defaultValue, count }) for the count subtitles, so the
// mock resolves both and interpolates {{count}} like i18next does —
// count lives in the SECOND-argument options object (i18next form),
// with the third-argument form kept as a fallback.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string, fallback?: string | { defaultValue?: string; count?: number }, opts?: { count?: number }) => {
      const raw = typeof fallback === 'string' ? fallback : fallback?.defaultValue ?? key;
      const count = typeof fallback === 'object' ? fallback.count : opts?.count;
      return count !== undefined ? raw.replace('{{count}}', String(count)) : raw;
    },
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

const BONUS_ITEM = { id: 7, entryType: 'bonus' };
const SHORTAGE_ITEM = { id: 8, entryType: 'cash_shortage' };

function Harness({ items }: { items: Array<{ id: number; entryType: string }> }) {
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(true);
  const [ids, setIds] = useState<number[]>(items.map((it) => it.id));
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
      selectedItems={items}
      setIsPushPayrollOpen={setIsOpen as Dispatch<SetStateAction<boolean>>}
      setPayrollTargetMonth={() => {}}
    />
  );
}

function renderHarness(items: Array<{ id: number; entryType: string }>) {
  const queryClient = createTestQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <Harness items={items} />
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
    renderHarness([BONUS_ITEM]);
    fireEvent.click(screen.getByText('تأكيد الترحيل لمسير الرواتب'));
    await waitFor(() => expect(mockToastError).toHaveBeenCalled());
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError.mock.calls[0][0]).toContain(NO_LINK_REASON);
    // The modal stays open and the selection stays: the subtitle
    // still shows 1 selected item — in BONUS wording, because the
    // selected item is the 50 EGP bonus, not a shortage. The old
    // modal called it a deduction here (INV-PAYROLL-MODAL-KIND-WORDING).
    expect(screen.getByText('ترحيل المكافآت المحددة لمسير الرواتب')).toBeTruthy();
    expect(screen.getByText('تم تحديد 1 بند مكافأة / عمولة للصرف مع راتب المندوب')).toBeTruthy();
    expect(
      screen.getByText(
        'سيتم نقل هذه المكافآت والعمولات مباشرة إلى موديول الرواتب والأجور (HR) كبند مكافأة / عمولة في مسير الشهر المحدد، وبذلك تقفل في كشف حساب المندوب.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('ترحيل العجوزات المحددة كاستقطاعات لمسير الرواتب')).toBeNull();
  });

  it('closes the modal and clears the selection only on a fully successful push', async () => {
    mockPushToPayroll.mockResolvedValue({
      ok: true,
      targetMonth: '2026-12',
      processedCount: 1,
      results: [{ id: 7, repName: 'محسن', amount: 50, success: true, message: 'تم الترحيل بنجاح لملف الموظف في مسير شهر 2026-12' }],
    });
    renderHarness([BONUS_ITEM]);
    fireEvent.click(screen.getByText('تأكيد الترحيل لمسير الرواتب'));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    expect(mockToastError).not.toHaveBeenCalled();
    expect(mockToastSuccess.mock.calls[0][0]).toContain('تم ترحيل 1 بند بنجاح');
    // INV-PAYROLL-PUSH-RESULT-KIND-WORDING: a bonus push is toasted
    // as a bonus, never as a deduction.
    expect(mockToastSuccess.mock.calls[0][0]).toContain('كمكافأة / عمولة');
    expect(mockToastSuccess.mock.calls[0][0]).not.toContain('كاستقطاع');
    await waitFor(() =>
      expect(screen.queryByText('ترحيل المكافآت المحددة لمسير الرواتب')).toBeNull(),
    );
  });

  it('toasts a shortage-only successful push as a deduction', async () => {
    mockPushToPayroll.mockResolvedValue({
      ok: true,
      targetMonth: '2026-12',
      processedCount: 1,
      results: [{ id: 8, repName: 'محسن', amount: 25, success: true, message: 'تم الترحيل بنجاح لملف الموظف في مسير شهر 2026-12' }],
    });
    renderHarness([SHORTAGE_ITEM]);
    fireEvent.click(screen.getByText('تأكيد الترحيل لمسير الرواتب'));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    expect(mockToastSuccess.mock.calls[0][0]).toContain('تم ترحيل 1 بند بنجاح');
    expect(mockToastSuccess.mock.calls[0][0]).toContain('كاستقطاع');
    expect(mockToastSuccess.mock.calls[0][0]).not.toContain('مكافأة');
  });

  it('toasts a mixed successful push as deductions and bonuses together', async () => {
    mockPushToPayroll.mockResolvedValue({
      ok: true,
      targetMonth: '2026-12',
      processedCount: 2,
      results: [
        { id: 7, repName: 'محسن', amount: 50, success: true, message: 'تم الترحيل بنجاح لملف الموظف في مسير شهر 2026-12' },
        { id: 8, repName: 'محسن', amount: 25, success: true, message: 'تم الترحيل بنجاح لملف الموظف في مسير شهر 2026-12' },
      ],
    });
    renderHarness([BONUS_ITEM, SHORTAGE_ITEM]);
    fireEvent.click(screen.getByText('تأكيد الترحيل لمسير الرواتب'));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalled());
    expect(mockToastSuccess.mock.calls[0][0]).toContain('تم ترحيل 2 بند بنجاح');
    expect(mockToastSuccess.mock.calls[0][0]).toContain('(استقطاعات ومكافآت)');
    expect(mockToastSuccess.mock.calls[0][0]).not.toContain('كاستقطاع لمسير');
  });

  it('keeps the deduction wording for a shortage-only selection', () => {
    renderHarness([SHORTAGE_ITEM]);
    expect(screen.getByText('ترحيل العجوزات المحددة كاستقطاعات لمسير الرواتب')).toBeTruthy();
    expect(screen.getByText('تم تحديد 1 بند للتسوية والخصم الرسمي من راتب المندوب')).toBeTruthy();
    expect(
      screen.getByText(
        'سيتم نقل هذه العجوزات مباشرة إلى موديول الرواتب والأجور (HR) كبند استقطاع رسمي تحت مسمى (عجز عهدة سيارة توزيع) في مسير الشهر المحدد، وبذلك تقفل في كشف حساب المندوب.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('ترحيل المكافآت المحددة لمسير الرواتب')).toBeNull();
    expect(screen.queryByText('ترحيل البنود المحددة (استقطاعات ومكافآت) لمسير الرواتب')).toBeNull();
  });

  it('shows the combined wording for a mixed selection (bonus + shortage)', () => {
    renderHarness([BONUS_ITEM, SHORTAGE_ITEM]);
    expect(screen.getByText('ترحيل البنود المحددة (استقطاعات ومكافآت) لمسير الرواتب')).toBeTruthy();
    expect(screen.getByText('تم تحديد 2 بند للتسوية — استقطاعات من راتب المندوب ومكافآت تصرف معه')).toBeTruthy();
    expect(
      screen.getByText(
        'سيتم نقل العجوزات المحددة إلى موديول الرواتب والأجور (HR) كبنود استقطاع رسمي، والمكافآت والعمولات كبنود مكافأة / عمولة، في مسير الشهر المحدد، وبذلك تقفل في كشف حساب المندوب.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText('ترحيل العجوزات المحددة كاستقطاعات لمسير الرواتب')).toBeNull();
    expect(screen.queryByText('ترحيل المكافآت المحددة لمسير الرواتب')).toBeNull();
  });
});

describe('getPayrollPushKind', () => {
  it('maps bonuses, commissions, overages, reimbursements and unknown types to allowance (backend writes them as HR allowances)', () => {
    expect(getPayrollPushKind([{ entryType: 'bonus' }])).toBe('allowance');
    expect(getPayrollPushKind([{ entryType: 'commission' }])).toBe('allowance');
    expect(getPayrollPushKind([{ entryType: 'cash_overage' }])).toBe('allowance');
    expect(getPayrollPushKind([{ entryType: 'cash_reimbursement' }])).toBe('allowance');
    expect(getPayrollPushKind([{ entryType: 'waiver' }])).toBe('allowance');
    expect(getPayrollPushKind([{ entryType: 'something_new' }])).toBe('allowance');
  });

  it('maps cash and stock shortages to deduction', () => {
    expect(getPayrollPushKind([{ entryType: 'cash_shortage' }])).toBe('deduction');
    expect(getPayrollPushKind([{ entryType: 'stock_shortage' }])).toBe('deduction');
  });

  it('maps a mixed selection to mixed and an empty selection to deduction (the pre-fix default)', () => {
    expect(
      getPayrollPushKind([{ entryType: 'bonus' }, { entryType: 'cash_shortage' }]),
    ).toBe('mixed');
    expect(getPayrollPushKind([])).toBe('deduction');
  });
});
