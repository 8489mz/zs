/* INV-PURCHASE-CANCEL-AMEND: the amend dialog seeds gross paid prices.
 * Stored line cost/total are net of the invoice discount, so seeding
 * them verbatim beside the header discount would subtract the discount
 * twice on reissue. Renders the REAL PurchaseEditDialog in amend mode.
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { PurchaseEditDialog } from './PurchaseEditDialog';
import type { Purchase } from '@/types/domain';

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: () => ({ user: { role: 'admin' } }),
  isAdminUser: () => true,
}));

const discountedPurchase: Purchase = {
  id: '7',
  docNo: 'ZP-261229-000007',
  supplierId: '9',
  supplierName: 'مورد',
  paymentType: 'credit',
  subTotal: 1000,
  discount: 100,
  taxRate: 0,
  taxAmount: 0,
  pricesIncludeTax: false,
  total: 900,
  note: '',
  status: 'posted',
  createdBy: 'admin',
  branchId: '',
  branchName: '',
  locationId: '1',
  locationName: 'المخزن',
  date: '2026-12-29T10:00:00.000Z',
  items: [
    // Gross 10 x 100 = 1000, discount 100 allocated in: stored net
    // unit cost 90, line total 900.
    { id: 'i1', productId: '10', name: 'صنف', qty: 10, bonusQty: 0, cost: 90, total: 900, unitName: 'قطعة', unitMultiplier: 1 },
  ],
};

describe('PurchaseEditDialog amend mode', () => {
  it('seeds the gross cost so the discount is not subtracted twice', async () => {
    const onSave = vi.fn();
    render(
      <PurchaseEditDialog mode="amend" open purchase={discountedPurchase} onCancel={vi.fn()} onSave={onSave} />,
    );

    expect(await screen.findByText(/تصحيح فاتورة مشتريات/)).toBeTruthy();
    expect(screen.getByText(/سيتم إلغاء الفاتورة الحالية بقيد عكسي/)).toBeTruthy();

    const costInput = screen.getAllByDisplayValue('100')[0] as HTMLInputElement;
    expect(Number(costInput.value)).toBe(100);

    const reason = screen.getByPlaceholderText(/تعديل التكلفة بعد مراجعة فاتورة المورد/);
    fireEvent.change(reason, { target: { value: 'تصحيح سعر' } });
    fireEvent.click(screen.getByText('تصحيح وإصدار فاتورة جديدة'));

    expect(onSave).toHaveBeenCalledTimes(1);
    const payload = onSave.mock.calls[0][0];
    expect(payload.discount).toBe(100);
    expect(payload.items[0].cost).toBeCloseTo(100, 6);
    expect(payload.items[0].qty).toBe(10);
  });
});
