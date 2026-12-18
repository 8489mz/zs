/*
 * New file: frontend/src/features/delivery-reps/components/VanCollectionTab.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-UNLINKED-RETURN-PICKER, part of P6): with no
 * invoice selected the return form showed NO item picker at all — the
 * picker rendered only when a sale was selected
 * (VanCollectionTab.tsx:1095), so an unlinked return could never be
 * created even though the backend accepts saleId: null and the submit
 * already sends it. A customer with no prior invoices dead-ended at
 * "لا توجد فواتير مرحلة سابقة لهذا العميل." (live trial test10k
 * 2026-11-13).
 *
 * P1 #7 (INV-VAN-RETURN-UNLINKED-UI-REMOVED) REMOVED that picker:
 * the server has refused every unlinked return since the linkage lock,
 * so the van-stock picker with working "+ إضافة" buttons was a trap —
 * the refusal only surfaced as a toast on the final click. The form
 * now renders no unlinked picker at all: a return is built only from
 * the items of a picked original invoice.
 * WHAT IS DRIVEN (real tab, mocked api): render the return form with a
 * customer selected and no sale picked.
 * - Case 1: customer with no invoices -> NO unlinked section renders:
 *   no heading, no van-stock item names, no "+ إضافة" buttons; the
 *   submit stays disabled with an empty cart.
 * - Case 2: a wholesale-typed customer with no invoices -> the same
 *   absence (the wholesale unlinked pricing rule retired with the
 *   picker — no unlinked cart line can exist to price).
 * - Case 3 (source pin): the no-invoice submit guard still toasts
 *   "يرجى اختيار الفاتورة الأصلية للمرتجع" before any API call — the
 *   guard is defense for the offline path, which shares the handler;
 *   no unlinked cart can be built via the UI anymore, so the guard
 *   itself is not drivable through clicks. The server-side refusal
 *   stays pinned by van-return-linkage-payment-lock.spec.ts.
 * - Case 4 (renumbered from old case 5, no-regression): the linked
 *   flow is unchanged — picking an eligible sale renders its items
 *   and no unlinked section exists in either state.
 *
 * NOT DRIVEN: the backend refusal of saleId: null (pinned by
 * van-return-linkage-payment-lock.spec.ts — missing saleId is refused
 * 400 RETURN_REQUIRES_SALE_ID before any other validation); the
 * approval-time refusal of historical unlinked rows (pinned by
 * van-field-return-unlinked-approve.spec.ts).
 *
 * WC2d (INV-VAN-OVER-COLLECTION-FUEL-GUARDS): the collection box
 * accepted 9,999 against a 460 debt with no warning and a live proof
 * button — the server refuses with 422, but the UI invited the attempt
 * (live emad trial 2026-12-03, customer C-3069 owes 460).
 * - Case 9: amount 9,999 vs debt 460 -> inline over-debt error shown,
 *   proof button disabled, no submit.
 * - Case 10: amount 460.01 vs debt 460 -> same block (strictly above).
 * - Case 11: amount 460 exactly (full payment) -> no error, proof
 *   button enabled, submit fires once.
 * - Case 12: amount 400 (partial) -> no error, proof button enabled.
 *
 * NOT DRIVEN (WC2d): the server-side 422 refusal itself (already
 * live-confirmed); a zero/credit balance is unchanged — the guard only
 * fires on a positive balance, so no new block is invented there.
 *
 * R10-P0-5 (INV-VAN-RETURN-EXPLICIT-SETTLEMENT-REASON): the P8
 * pick-time auto-default (cases 6–8 below, as originally written) plus
 * the 'damaged' / 'credit' initial values turned add-item -> submit
 * into one click on a cash-out the rep never chose — picking cash
 * invoice VAN-261203-0004 auto-selected "دفع كاش من السيارة" with a
 * reason already showing. The auto-set is dropped entirely (a
 * "suggested" pre-highlight is visually identical to a default): both
 * choices start empty, picking an invoice clears the settlement, and
 * the submit stays disabled until the rep taps a settlement button AND
 * picks a reason. Cases 6–8 are rewritten to that behaviour — the
 * submit must NOT fire after pick + add alone, and must fire with the
 * explicitly tapped method once both choices are made.
 * - Case 6: cash invoice picked + item added -> submit disabled, no
 *   API call; tap cash + pick reason -> submit fires, refundMethod
 *   'cash', returnReason 'damaged'.
 * - Case 7: credit invoice picked + item added -> submit disabled;
 *   tap credit + pick reason -> submit fires, refundMethod 'credit'.
 * - Case 8: cash invoice picked, rep explicitly taps credit + picks a
 *   reason -> the explicit choice wins, payload refundMethod 'credit'.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { VanCollectionTab } from './VanCollectionTab';
import { createTestQueryClient } from '@/test/test-query-client';
import mockAr from '@/locales/ar.json';

// jsdom has no Element.scrollIntoView; the shared CustomSelect calls it
// when its dropdown opens.
window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

const { mockGetEligibleSales, mockSubmitReturn, mockSubmitCollection } = vi.hoisted(() => ({
  mockGetEligibleSales: vi.fn(),
  mockSubmitReturn: vi.fn(),
  mockSubmitCollection: vi.fn(),
}));

// INV-I18N-KEY-COLLISION-VAN-SALE: resolve t() from the REAL ar.json
// (like i18next does — a present key wins over the code fallback), so a
// key reused for a different string renders the wrong Arabic here too
// instead of being masked by the fallback. The over-debt warning used
// to share the customers-to-collect key and rendered that string.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (
      key: string,
      fallback?: string | { defaultValue?: string; balance?: string },
      opts?: { balance?: string },
    ) => {
      const resolved = key
        .split('.')
        .reduce<unknown>(
          (node, part) =>
            node && typeof node === 'object'
              ? (node as Record<string, unknown>)[part]
              : undefined,
          mockAr,
        );
      const raw =
        typeof resolved === 'string'
          ? resolved
          : typeof fallback === 'string'
            ? fallback
            : fallback?.defaultValue ?? key;
      const balance =
        typeof fallback === 'object' ? fallback.balance : opts?.balance;
      return balance !== undefined
        ? raw.replace('{{balance}}', String(balance))
        : raw;
    },
    i18n: { language: 'ar' },
  }),
}));

vi.mock('../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getCustomerEligibleSales: mockGetEligibleSales,
      submitFieldReturn: mockSubmitReturn,
    },
  };
});

vi.mock('../offline/van-sales-offline.db', () => ({
  vanOfflineDb: {
    recordOfflineReturn: vi.fn(),
  },
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

const retailCustomer: any = {
  id: 3060,
  name: 'محل اختبار جملة 1',
  phone: '01122220001',
  balance: 18,
  creditLimit: 5000,
  customerCode: 'C-3060',
};

const wholesaleCustomer: any = {
  id: 3061,
  name: 'محل جملة 2',
  phone: '01122220002',
  balance: 0,
  creditLimit: 5000,
  customerCode: 'C-3061',
  customer_type: 'wholesale',
};

const cashSale: any = {
  id: 100,
  docNo: 'VAN-261113-0002',
  createdAt: '2026-11-13T10:00:00.000Z',
  total: 288,
  discount: 0,
  // R10-P0-5: the source invoice's payment type no longer defaults
  // the settlement — picking it must NOT choose a method by itself.
  paymentType: 'cash',
  items: [
    {
      saleItemId: 1001,
      productId: 1,
      productName: 'صنف اختبار جملة أ',
      soldQty: 2,
      alreadyReturnedQty: 0,
      remainingReturnableQty: 2,
      unitPrice: 144,
      netUnitPrice: 144,
      unitMultiplier: 12,
      unitName: 'كرتونة',
    },
  ],
};

const creditSale: any = {
  id: 101,
  docNo: 'VAN-261113-0003',
  createdAt: '2026-11-13T10:00:00.000Z',
  total: 288,
  discount: 0,
  paymentType: 'credit',
  items: [
    {
      saleItemId: 1002,
      productId: 2,
      productName: 'صنف اختبار جملة ب',
      soldQty: 1,
      alreadyReturnedQty: 0,
      remainingReturnableQty: 1,
      unitPrice: 288,
      netUnitPrice: 288,
      unitMultiplier: 1,
      unitName: 'قطعة',
    },
  ],
};

async function pickSale(docNo: string) {
  const picker = await screen.findByPlaceholderText('اختر الفاتورة الأصلية');
  fireEvent.click(picker);
  const option = await screen.findByText((_, el) => el?.tagName === 'SPAN' && (el.textContent || '').startsWith(`فاتورة #${docNo}`));
  fireEvent.click(option);
}

async function pickReason() {
  const picker = await screen.findByPlaceholderText('اختر سبب المرتجع');
  fireEvent.click(picker);
  const option = await screen.findByText((_, el) => el?.tagName === 'SPAN' && (el.textContent || '').startsWith('بضاعة تالفة'));
  fireEvent.click(option);
}

function returnSubmitButton() {
  return screen.getByRole('button', { name: /إرسال إذن المرتجع للإدارة/ });
}

function renderTab(props: { customer?: any; customers?: any[]; sales?: any[] } = {}) {
  const customer = props.customer ?? retailCustomer;
  mockGetEligibleSales.mockResolvedValue(props.sales ?? []);
  mockSubmitReturn.mockResolvedValue({
    ok: true,
    returnDocNo: 'VRET-261113-0002',
    returnId: 5,
    status: 'pending_approval',
    totalAmount: 12,
  });
  const queryClient = createTestQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <VanCollectionTab
        tripId={6}
        customers={props.customers ?? [retailCustomer, wholesaleCustomer]}
        colCustomerId=""
        onColCustomerChange={() => {}}
        colAmount=""
        onColAmountChange={() => {}}
        onSubmitCollection={() => {}}
        isSubmitting={false}
        initialSubMode="return"
        initialReturnCustomerId={customer.id}
      />
    </QueryClientProvider>,
  );
}

describe('VanCollectionTab unlinked return picker removed (P1 #7)', () => {
  it('case 1: customer with no invoices gets NO unlinked picker', async () => {
    renderTab();
    await screen.findByText('لا توجد فواتير مرحلة سابقة لهذا العميل.');
    expect(screen.queryByText('أو إرجاع بدون فاتورة — من بضاعة السيارة:')).toBeNull();
    expect(screen.queryByText('صنف اختبار جملة أ')).toBeNull();
    expect(screen.queryByText('صنف اختبار جملة ب')).toBeNull();
    expect(screen.queryByText('+ إضافة')).toBeNull();
    const submit = screen.getByRole('button', { name: /إرسال إذن المرتجع للإدارة/ });
    expect(submit).toBeDisabled();
    expect(mockSubmitReturn).not.toHaveBeenCalled();
  });

  it('case 2: a wholesale-typed customer with no invoices gets NO unlinked picker either', async () => {
    renderTab({ customer: wholesaleCustomer });
    await screen.findByText('لا توجد فواتير مرحلة سابقة لهذا العميل.');
    expect(screen.queryByText('أو إرجاع بدون فاتورة — من بضاعة السيارة:')).toBeNull();
    expect(screen.queryByText('صنف اختبار جملة أ')).toBeNull();
    expect(screen.queryByText('+ إضافة')).toBeNull();
  });

  it('case 3: the no-invoice submit guard still toasts before any API call (source pin)', () => {
    // No unlinked cart can be built via the UI anymore, so the guard
    // itself is not drivable through clicks — pin its presence in the
    // tab source instead; it is defense for the offline path, which
    // shares the submit handler.
    const src = fs.readFileSync(path.resolve(__dirname, './VanCollectionTab.tsx'), 'utf8');
    expect(src).toContain("toast.warning('يرجى اختيار الفاتورة الأصلية للمرتجع')");
    expect(src).not.toContain('handleAddStockItemToReturn');
    expect(src).not.toContain('resolveUnlinkedUnitPrice');
    expect(mockSubmitReturn).not.toHaveBeenCalled();
  });

  it('case 4: linked flow unchanged — picking a sale renders its items and no unlinked section exists', async () => {
    renderTab({ sales: [cashSale] });
    // Before picking: no unlinked section either.
    await screen.findByPlaceholderText('اختر الفاتورة الأصلية');
    expect(screen.queryByText('أو إرجاع بدون فاتورة — من بضاعة السيارة:')).toBeNull();
    const picker = await screen.findByPlaceholderText('اختر الفاتورة الأصلية');
    fireEvent.click(picker);
    const option = await screen.findByText((_, el) => el?.tagName === 'SPAN' && (el.textContent || '').startsWith('فاتورة #VAN-261113-0002'));
    fireEvent.click(option);
    expect(await screen.findByText(/بنود الفاتورة الأصلية #/)).toBeTruthy();
    expect(screen.getByText('صنف اختبار جملة أ')).toBeTruthy();
    expect(screen.queryByText('أو إرجاع بدون فاتورة — من بضاعة السيارة:')).toBeNull();
  });

  it('case 6 (R10-P0-5): picking a cash invoice does NOT enable submit — explicit settlement + reason required', async () => {
    renderTab({ sales: [cashSale] });
    await pickSale('VAN-261113-0002');
    expect(await screen.findByText(/بنود الفاتورة الأصلية #/)).toBeTruthy();
    fireEvent.click(screen.getAllByText('+ إضافة')[0]);
    // One click was the whole trap: pick + add alone must not submit.
    expect(returnSubmitButton()).toBeDisabled();
    fireEvent.click(returnSubmitButton());
    expect(mockSubmitReturn).not.toHaveBeenCalled();
    // Explicit choices: tap the cash settlement, pick a reason.
    fireEvent.click(screen.getByText('دفع كاش من السيارة'));
    await pickReason();
    expect(returnSubmitButton()).not.toBeDisabled();
    fireEvent.click(returnSubmitButton());
    await waitFor(() => expect(mockSubmitReturn).toHaveBeenCalledTimes(1));
    const payload = mockSubmitReturn.mock.calls[0][0];
    expect(payload.saleId).toBe(100);
    expect(payload.refundMethod).toBe('cash');
    expect(payload.returnReason).toBe('damaged');
  });

  it('case 7 (R10-P0-5): picking a credit invoice does NOT enable submit either', async () => {
    renderTab({ sales: [creditSale] });
    await pickSale('VAN-261113-0003');
    expect(await screen.findByText(/بنود الفاتورة الأصلية #/)).toBeTruthy();
    fireEvent.click(screen.getAllByText('+ إضافة')[0]);
    expect(returnSubmitButton()).toBeDisabled();
    expect(mockSubmitReturn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('خصم من الحساب (آجل)'));
    await pickReason();
    fireEvent.click(returnSubmitButton());
    await waitFor(() => expect(mockSubmitReturn).toHaveBeenCalledTimes(1));
    const payload = mockSubmitReturn.mock.calls[0][0];
    expect(payload.saleId).toBe(101);
    expect(payload.refundMethod).toBe('credit');
    expect(payload.returnReason).toBe('damaged');
  });

  it('case 8 (R10-P0-5): the explicit choice wins over the invoice payment type', async () => {
    renderTab({ sales: [cashSale] });
    await pickSale('VAN-261113-0002');
    expect(await screen.findByText(/بنود الفاتورة الأصلية #/)).toBeTruthy();
    // Cash invoice, but the rep explicitly taps credit and picks a reason.
    fireEvent.click(screen.getByText('خصم من الحساب (آجل)'));
    await pickReason();
    fireEvent.click(screen.getAllByText('+ إضافة')[0]);
    fireEvent.click(returnSubmitButton());
    await waitFor(() => expect(mockSubmitReturn).toHaveBeenCalledTimes(1));
    const payload = mockSubmitReturn.mock.calls[0][0];
    expect(payload.refundMethod).toBe('credit');
  });
});

// WC2d: the live emad case — C-3069 owes 460.
const debtor460: any = {
  id: 3069,
  name: 'محل اختبار - عميل تجريبي',
  phone: '01122220003',
  balance: 460,
  creditLimit: 5000,
  customerCode: 'C-3069',
};

function CollectionHarness({ initialAmount = '' }: { initialAmount?: string }) {
  const [colCustomerId, setColCustomerId] = useState<number | ''>(debtor460.id);
  const [colAmount, setColAmount] = useState(initialAmount);
  const queryClient = createTestQueryClient();
  return (
    <QueryClientProvider client={queryClient}>
      <VanCollectionTab
        tripId={6}
        customers={[debtor460]}
        colCustomerId={colCustomerId}
        onColCustomerChange={setColCustomerId}
        colAmount={colAmount}
        onColAmountChange={setColAmount}
        onSubmitCollection={mockSubmitCollection}
        isSubmitting={false}
        initialSubMode="collection"
      />
    </QueryClientProvider>
  );
}

function renderCollection(initialAmount = '') {
  return render(<CollectionHarness initialAmount={initialAmount} />);
}

function proofButton() {
  return screen.getByRole('button', { name: 'إثبات تحصيل النقدية' });
}

describe('VanCollectionTab over-collection guard (WC2d)', () => {
  it('case 9: amount 9,999 vs debt 460 -> inline error, proof disabled, no submit', () => {
    renderCollection();
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '9999' } });
    expect(
      screen.getByText(
        'المبلغ يتجاوز المديونية الحالية (460.00 ج.م) — لا يمكن إثبات تحصيل أكبر من الدين',
      ),
    ).toBeTruthy();
    expect(proofButton()).toBeDisabled();
    fireEvent.click(proofButton());
    expect(mockSubmitCollection).not.toHaveBeenCalled();
  });

  it('case 10: amount 460.01 vs debt 460 -> same block (strictly above)', () => {
    renderCollection();
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '460.01' } });
    expect(screen.getByText(/يتجاوز المديونية الحالية/)).toBeTruthy();
    expect(proofButton()).toBeDisabled();
    expect(mockSubmitCollection).not.toHaveBeenCalled();
  });

  it('case 11: amount 460 exactly (full payment) -> no error, proof fires once', () => {
    renderCollection();
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '460' } });
    expect(screen.queryByText(/يتجاوز المديونية الحالية/)).toBeNull();
    expect(proofButton()).not.toBeDisabled();
    fireEvent.click(proofButton());
    expect(mockSubmitCollection).toHaveBeenCalledTimes(1);
  });

  it('case 12: amount 400 (partial) -> no error, proof enabled', () => {
    renderCollection();
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '400' } });
    expect(screen.queryByText(/يتجاوز المديونية الحالية/)).toBeNull();
    expect(proofButton()).not.toBeDisabled();
  });
});
