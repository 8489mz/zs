/*
 * New file: frontend/src/features/delivery-reps/components/van-collection/collection-return-form.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-RETURN-UNLINKED-UI-REMOVED, Round 9 P1 #7):
 * the "return without invoice — from van stock" section still rendered
 * with working "+ إضافة" buttons even though the server has refused
 * every unlinked return since the linkage lock — the refusal only
 * surfaced as a toast on the final click. The fix deletes the unlinked
 * picker: a return is built only from the items of a picked original
 * invoice, and approval fails closed on any row whose sale link is
 * missing.
 *
 * WHAT IS DRIVEN (real form, mocked handlers): render the return form
 * directly.
 * - Case 1: customer selected, no sale picked, eligible sales empty
 *   -> NO unlinked section renders: no heading, no van-stock item
 *   names, no "+ إضافة" buttons; the submit stays disabled with an
 *   empty cart. (RED-proven: the section rendered pre-fix.)
 * - Case 2 (no-regression): a picked sale renders its items with a
 *   working "+ إضافة" button that calls handleAddSaleItemToReturn.
 * - Case 3: source + invariant pins.
 *
 * NOT DRIVEN: the approval-time refusal of historical unlinked rows
 * (pinned by backend/test/critical/van-field-return-unlinked-approve.spec.ts);
 * the tab-level submit guard (pinned by VanCollectionTab.spec.tsx case 3).
 *
 * R10-P0-5 (INV-VAN-RETURN-EXPLICIT-SETTLEMENT-REASON): the form
 * pre-selected BOTH decisions that move money — the reason defaulted to
 * 'damaged' from first render and picking a cash invoice auto-set the
 * settlement to cash — so add-item -> submit was one click on an 860 EGP
 * cash-out the rep never chose. The fix initialises both to empty and
 * drops the pick-time auto-set entirely (a "suggested" pre-highlight is
 * visually identical to a default, so it would reintroduce the trap the
 * moment any submit gate reads it): the rep must tap a settlement
 * button AND pick a reason, and the submit stays disabled until both
 * are explicitly chosen. Picking (or changing) an invoice clears both
 * choices, so a choice made for one invoice never leaks into the
 * next return.
 * WHAT IS DRIVEN (real form, mocked handlers):
 * - Case 4: fresh form, cart non-empty, no settlement and no reason ->
 *   submit disabled (RED-proven: the pre-fix defaults enabled it).
 * - Case 5: reason chosen, no settlement -> submit disabled.
 * - Case 6: settlement chosen, no reason -> submit disabled.
 * - Case 7: both explicitly chosen -> submit enabled and fires.
 * - Case 8: picking a cash invoice does NOT set the refund method
 *   (setRefundMethod is called with '' — never 'cash').
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CollectionReturnForm } from './collection-return-form';

// jsdom has no Element.scrollIntoView; the shared CustomSelect calls it
// when its dropdown opens.
window.HTMLElement.prototype.scrollIntoView = vi.fn() as unknown as typeof window.HTMLElement.prototype.scrollIntoView;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

const retailCustomer: any = {
  id: 3060,
  name: 'محل اختبار جملة 1',
  phone: '01122220001',
  balance: 18,
  creditLimit: 5000,
  customerCode: 'C-3060',
};

const cashSale: any = {
  id: 100,
  docNo: 'VAN-261113-0002',
  createdAt: '2026-11-13T10:00:00.000Z',
  total: 288,
  discount: 0,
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

function renderForm(props: {
  sale?: any;
  eligibleSales?: any[];
  refundMethod?: 'credit' | 'cash' | '';
  returnReason?: string;
  returnCart?: any[];
  totalReturnAmount?: number;
} = {}) {
  const handlers = {
    handleAddSaleItemToReturn: vi.fn(),
    handleSubmitReturn: vi.fn(async () => {}),
    handleUpdateReturnQty: vi.fn(),
    setRefundMethod: vi.fn(),
    setReturnCart: vi.fn(),
    setReturnCustomerId: vi.fn(),
    setReturnNotes: vi.fn(),
    setReturnReason: vi.fn(),
    setSelectedSaleId: vi.fn(),
  };
  render(
    <CollectionReturnForm
      customers={[retailCustomer]}
      eligibleSales={props.eligibleSales ?? (props.sale ? [props.sale] : [])}
      handleAddSaleItemToReturn={handlers.handleAddSaleItemToReturn}
      handleSubmitReturn={handlers.handleSubmitReturn}
      handleUpdateReturnQty={handlers.handleUpdateReturnQty}
      isLoadingSales={false}
      isSubmittingReturn={false}
      refundMethod={props.refundMethod ?? 'credit'}
      returnCart={props.returnCart ?? []}
      returnCustomerId={3060}
      returnNotes=""
      returnReason={props.returnReason ?? 'damaged'}
      selectedSale={props.sale}
      selectedSaleId={props.sale ? props.sale.id : ''}
      setRefundMethod={handlers.setRefundMethod}
      setReturnCart={handlers.setReturnCart}
      setReturnCustomerId={handlers.setReturnCustomerId}
      setReturnNotes={handlers.setReturnNotes}
      setReturnReason={handlers.setReturnReason}
      setSelectedSaleId={handlers.setSelectedSaleId}
      totalReturnAmount={props.totalReturnAmount ?? 0}
    />,
  );
  return handlers;
}

const cartItem: any = {
  productId: 1,
  productName: 'صنف اختبار جملة أ',
  qty: 1,
  unitPrice: 144,
  maxQty: 2,
  saleItemId: 1001,
  unitMultiplier: 12,
  unitName: 'كرتونة',
};

function submitButton() {
  return screen.getByRole('button', { name: /إرسال إذن المرتجع للإدارة/ });
}

describe('CollectionReturnForm unlinked picker removed (P1 #7)', () => {
  it('case 1: no sale picked -> no unlinked section, no add buttons, submit disabled', () => {
    renderForm();
    expect(screen.getByText('لا توجد فواتير مرحلة سابقة لهذا العميل.')).toBeTruthy();
    expect(screen.queryByText('أو إرجاع بدون فاتورة — من بضاعة السيارة:')).toBeNull();
    expect(screen.queryByText('صنف اختبار جملة أ')).toBeNull();
    expect(screen.queryByText('+ إضافة')).toBeNull();
    expect(screen.getByRole('button', { name: /إرسال إذن المرتجع للإدارة/ })).toBeDisabled();
  });

  it('case 2: a picked sale renders its items with a working add button', () => {
    const handlers = renderForm({ sale: cashSale });
    expect(screen.getByText(/بنود الفاتورة الأصلية #/)).toBeTruthy();
    expect(screen.getByText('صنف اختبار جملة أ')).toBeTruthy();
    expect(screen.queryByText('أو إرجاع بدون فاتورة — من بضاعة السيارة:')).toBeNull();
    fireEvent.click(screen.getByText('+ إضافة'));
    expect(handlers.handleAddSaleItemToReturn).toHaveBeenCalledTimes(1);
    expect(handlers.handleAddSaleItemToReturn).toHaveBeenCalledWith(cashSale.items[0]);
  });

  it('case 3: source + invariant pins', () => {
    const src = fs.readFileSync(path.resolve(__dirname, './collection-return-form.tsx'), 'utf8');
    expect(src).not.toContain('أو إرجاع بدون فاتورة');
    expect(src).not.toContain('handleAddStockItemToReturn');
    expect(src).not.toContain('resolveUnlinkedUnitPrice');
    expect(src).not.toContain('VanStockItem');
    // R10-P0-5 settlement stays explicit; the return reason became
    // optional 2026-12-26 (INV-VAN-PAYMENT-REVERSAL-AUDIT).
    expect(src).toContain('!refundMethod}');
    expect(src).not.toContain('!refundMethod || !returnReason');
    // One level deeper than the customers/components specs, so the
    // frontend dir is five levels up, not four.
    const frontendDir = path.resolve(__dirname, '../../../../..');
    const invariants = fs.readFileSync(path.join(frontendDir, '..', 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    expect(invariants.split('INV-VAN-RETURN-UNLINKED-UI-REMOVED').length - 1).toBe(1);
    expect(invariants.split('INV-VAN-RETURN-EXPLICIT-SETTLEMENT-REASON').length - 1).toBe(1);
  });

  it('case 4 (R10-P0-5): fresh form, cart non-empty, nothing chosen -> submit disabled', () => {
    renderForm({ sale: cashSale, refundMethod: '', returnReason: '', returnCart: [cartItem], totalReturnAmount: 144 });
    expect(screen.getByPlaceholderText('اختر سبب المرتجع')).toBeTruthy();
    expect(submitButton()).toBeDisabled();
  });

  it('case 5 (R10-P0-5): reason chosen, no settlement -> submit disabled', () => {
    renderForm({ sale: cashSale, refundMethod: '', returnReason: 'damaged', returnCart: [cartItem], totalReturnAmount: 144 });
    expect(submitButton()).toBeDisabled();
  });

  it('case 6 (owner 2026-12-26): settlement chosen, no reason -> submit enabled (reason optional)', () => {
    renderForm({ sale: cashSale, refundMethod: 'cash', returnReason: '', returnCart: [cartItem], totalReturnAmount: 144 });
    expect(submitButton()).not.toBeDisabled();
  });

  it('case 7 (R10-P0-5): both explicitly chosen -> submit enabled and fires', () => {
    const handlers = renderForm({ sale: cashSale, refundMethod: 'cash', returnReason: 'damaged', returnCart: [cartItem], totalReturnAmount: 144 });
    expect(submitButton()).not.toBeDisabled();
    fireEvent.click(submitButton());
    expect(handlers.handleSubmitReturn).toHaveBeenCalledTimes(1);
  });

  it('case 8 (R10-P0-5): picking a cash invoice does NOT set the refund method', async () => {
    const handlers = renderForm({ eligibleSales: [cashSale], refundMethod: '', returnReason: '' });
    const picker = await screen.findByPlaceholderText('اختر الفاتورة الأصلية');
    fireEvent.click(picker);
    const option = await screen.findByText((_, el) => el?.tagName === 'SPAN' && (el.textContent || '').startsWith('فاتورة VAN-261113-0002'));
    fireEvent.click(option);
    expect(handlers.setSelectedSaleId).toHaveBeenCalledWith(100);
    expect(handlers.setRefundMethod).toHaveBeenCalledWith('');
    expect(handlers.setRefundMethod).not.toHaveBeenCalledWith('cash');
  });

  it('case 9 (INV-VAN-REAL-UNIT-LABELS): return price shows the real unit name, never the ق abbreviation', () => {
    const sale = { ...cashSale, items: [{ ...cashSale.items[0], unitName: 'علبة', netUnitPrice: 770 }] };
    renderForm({ sale });
    expect(screen.getByText(/770\.00/)).toBeTruthy();
    expect(document.body.textContent).toContain('/ علبة');
    expect(document.body.textContent).not.toContain('/ ق');
    const src = fs.readFileSync(path.resolve(__dirname, './collection-return-form.tsx'), 'utf8');
    expect(src).toContain("whiteSpace: 'nowrap'");
    const frontendDir = path.resolve(__dirname, '../../../../..');
    const invariants = fs.readFileSync(path.join(frontendDir, '..', 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    expect(invariants.split('INV-VAN-REAL-UNIT-LABELS').length - 1).toBe(1);
  });

  it('case 10 (INV-VAN-RETURN-ACCOUNT-CREDIT): account-credit option always offered, no dead end', () => {
    const handlers = renderForm({ sale: cashSale, refundMethod: '', returnReason: '', returnCart: [cartItem], totalReturnAmount: 770 });
    fireEvent.click(screen.getByText('رصيد في حساب العميل'));
    expect(document.body.textContent).toContain('هيتسجل للعميل رصيد بقيمة 770.00');
    fireEvent.click(screen.getByText('أيوه، العميل موافق'));
    expect(handlers.setRefundMethod).toHaveBeenCalledWith('account');
    const invariants = fs.readFileSync(path.resolve(__dirname, '../../../../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    expect(invariants.split('INV-VAN-RETURN-ACCOUNT-CREDIT').length - 1).toBe(1);
  });
  it('case 11: warning says goods enter the vehicle now, account after approval', () => {
    renderForm({ sale: cashSale });
    expect(document.body.textContent).toContain('البضاعة هتدخل العربية فوراً وتقدر تبيعها');
    expect(document.body.textContent).toContain('حساب العميل مش هيتسوى إلا بعد اعتماد المشرف');
    expect(document.body.textContent).not.toContain('لن يتم تسوية الحساب أو إضافة البضاعة');
  });

});
