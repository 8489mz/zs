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

function renderForm(props: { sale?: any } = {}) {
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
      eligibleSales={props.sale ? [props.sale] : []}
      handleAddSaleItemToReturn={handlers.handleAddSaleItemToReturn}
      handleSubmitReturn={handlers.handleSubmitReturn}
      handleUpdateReturnQty={handlers.handleUpdateReturnQty}
      isLoadingSales={false}
      isSubmittingReturn={false}
      refundMethod="credit"
      returnCart={[]}
      returnCustomerId={3060}
      returnNotes=""
      returnReason="damaged"
      selectedSale={props.sale}
      selectedSaleId={props.sale ? props.sale.id : ''}
      setRefundMethod={handlers.setRefundMethod}
      setReturnCart={handlers.setReturnCart}
      setReturnCustomerId={handlers.setReturnCustomerId}
      setReturnNotes={handlers.setReturnNotes}
      setReturnReason={handlers.setReturnReason}
      setSelectedSaleId={handlers.setSelectedSaleId}
      totalReturnAmount={0}
    />,
  );
  return handlers;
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
    // One level deeper than the customers/components specs, so the
    // frontend dir is five levels up, not four.
    const frontendDir = path.resolve(__dirname, '../../../../..');
    const invariants = fs.readFileSync(path.join(frontendDir, '..', 'ARCHITECTURE_INVARIANTS.md'), 'utf8');
    expect(invariants.split('INV-VAN-RETURN-UNLINKED-UI-REMOVED').length - 1).toBe(1);
  });
});
