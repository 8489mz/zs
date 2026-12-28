/*
 * New file: frontend/src/features/delivery-reps/components/VanDamagedSwapModal.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-DAMAGED-SWAP-SUPERVISOR-APPROVAL, rep half):
 * the damaged-swap modal used to say "تأكيد وصرف الاستبدال الفوري"
 * and dispense sound van stock on the spot (live wave-C test
 * 2026-12-03). It now only SUBMITS the request for supervisor
 * approval — the button says so, the call goes to submitDamagedSwap
 * (no immediate-execute call is kept), and the rep sees the server's
 * pending confirmation instead of silence.
 *
 * WHAT IS DRIVEN (real modal, mocked api + i18n + toast): render the
 * modal with two van items in stock.
 * - Case 1: the submit button reads "إرسال طلب الاستبدال للاعتماد".
 * - Case 2: clicking it calls submitDamagedSwap with the trip + the
 *   chosen items, toasts the server's pending message, and calls
 *   onSwapSuccess with the pending result.
 * - Case 3: a replacement qty above van stock keeps the submit
 *   button disabled (the early refusal is unchanged).
 *
 * NOT DRIVEN: the backend submit itself (proven by the
 * van-damaged-swap-journal backend spec); the admin approval (pinned
 * by VanDamagedSwapsAdminTab.spec.tsx).
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VanDamagedSwapModal } from './VanDamagedSwapModal';

const { mockSubmitSwap, mockToastSuccess, mockEligibleSales } = vi.hoisted(() => ({
  mockSubmitSwap: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockEligibleSales: vi.fn(),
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
      submitDamagedSwap: mockSubmitSwap,
      getCustomerEligibleSales: mockEligibleSales,
    },
  };
});

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: mockToastSuccess, error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  systemConfirm: vi.fn(),
}));

const inventory: any[] = [
  { productId: 101, productName: 'صنف تالف أ', retailPrice: 10, costPrice: 4, qty: 0 },
  { productId: 102, productName: 'صنف بديل ب', retailPrice: 12, costPrice: 5, qty: 10 },
];

const customers = [{ id: 201, name: 'محل اختبار', phone: '01000000001' }];

const pendingResult = {
  ok: true,
  swapId: 5,
  status: 'pending_approval' as const,
  damagedProductName: 'صنف تالف أ',
  replacementProductName: 'صنف بديل ب',
  damagedQty: 1,
  replacementQty: 1,
  priceDifference: 2,
  messageAr: 'تم إرسال طلب الاستبدال (1 من صنف تالف أ مقابل 1 من صنف بديل ب) للاعتماد — بانتظار موافقة المشرف قبل صرف البديل',
};

const eligibleSales = [
  {
    id: 301,
    docNo: 'INV-301',
    createdAt: '2026-12-01T00:00:00.000Z',
    total: 20,
    discount: 0,
    paymentType: 'cash',
    items: [
      {
        saleItemId: 401,
        productId: 101,
        productName: 'صنف تالف أ',
        soldQty: 2,
        alreadyReturnedQty: 0,
        remainingReturnableQty: 2,
        unitPrice: 10,
        netUnitPrice: 10,
      },
    ],
  },
];

function renderModal(props: Record<string, unknown> = {}) {
  mockEligibleSales.mockResolvedValue(eligibleSales);
  const onSwapSuccess = vi.fn();
  render(
    <VanDamagedSwapModal
      open
      onClose={() => {}}
      tripId={10}
      inventory={inventory}
      customers={customers}
      defaultCustomerId={201}
      onSwapSuccess={onSwapSuccess}
      {...props}
    />,
  );
  return { onSwapSuccess };
}

describe('VanDamagedSwapModal — submit for approval (WC1)', () => {
  it('case 1: the submit button reads as a request for approval, not an instant swap', () => {
    renderModal();
    expect(screen.getByRole('button', { name: 'إرسال طلب الاستبدال للاعتماد' })).toBeTruthy();
    expect(screen.queryByText('تأكيد وصرف الاستبدال الفوري')).toBeNull();
  });

  it('case 2: clicking it submits the request and shows the pending confirmation', async () => {
    mockSubmitSwap.mockResolvedValue(pendingResult);
    const { onSwapSuccess } = renderModal();
    // Pick the stocked replacement first: the default replacement is
    // the first inventory item (qty 0 in the van), which disables
    // submit until a stocked item is chosen.
    // P1-02: the original invoice must be picked from the
    // customer's eligible sales before submitting.
    await waitFor(() => expect(screen.getByRole('option', { name: /INV-301/ })).toBeTruthy());
    const selects = screen.getAllByRole('combobox');
    // selects: customer, original invoice, damaged product, replacement product.
    fireEvent.change(selects[1], { target: { value: '301' } });
    fireEvent.change(selects[3], { target: { value: '102' } });
    fireEvent.click(screen.getByRole('button', { name: 'إرسال طلب الاستبدال للاعتماد' }));
    await waitFor(() => expect(mockSubmitSwap).toHaveBeenCalledWith(
      10,
      expect.objectContaining({
        customerId: 201,
        saleId: 301,
        damagedProductId: 101,
        damagedQty: 1,
        replacementProductId: 102,
        replacementQty: 1,
      }),
    ));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith(pendingResult.messageAr));
    await waitFor(() => expect(onSwapSuccess).toHaveBeenCalledWith(pendingResult));
  });

  it('case 3: a replacement qty above van stock keeps the submit disabled', () => {
    renderModal();
    // The replacement stepper defaults to the first inventory item
    // (qty 0 in the van); pick the stocked item first, then raise the
    // qty above what the van holds.
    const selects = screen.getAllByRole('combobox');
    // selects: customer, original invoice, damaged product, replacement product.
    fireEvent.change(selects[3], { target: { value: '102' } });
    const qtyInputs = screen.getAllByRole('textbox').filter((el) => (el as HTMLInputElement).inputMode === 'numeric');
    // qty inputs: damaged qty, replacement qty.
    fireEvent.change(qtyInputs[1], { target: { value: '11' } });
    expect(
      (screen.getByRole('button', { name: 'إرسال طلب الاستبدال للاعتماد' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
