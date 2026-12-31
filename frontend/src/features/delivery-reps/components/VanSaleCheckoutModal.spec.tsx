/*
 * New file: frontend/src/features/delivery-reps/components/VanSaleCheckoutModal.spec.tsx
 *
 * WHAT THIS PINS (INV-VAN-CHECKOUT-DISCOUNT-PERMISSION, part of P7): the
 * checkout modal offered a cash-discount control to every rep even when
 * the admin's can_give_discount flag was OFF (the server then refused
 * the submit — live trial test10k 2026-11-13).
 *
 * WHAT IS DRIVEN (real modal, mocked i18n only): render the modal with a
 * 72.00 cart and assert the discount section.
 * - Case 1 (P7): canGiveDiscount={false} -> no discount control renders.
 * - Case 2 (P7, contract updated by P3 INV-VAN-REP-DISCOUNT-CAP-TENANT-
 *   SETTING): canGiveDiscount={true} + canGiveInvoiceDiscount={true} ->
 *   the control renders and 2% applies locally (confirm passes
 *   cashDiscountAmount 1.44). The invoice-discount section needs the
 *   per-rep invoice permission too — canGiveDiscount alone no longer
 *   opens it (user decision 2026-11-16 15:31).
 * - Case 2b (P3): canGiveDiscount={true} + canGiveInvoiceDiscount=
 *   {false} (per-line-only rep) -> no discount control renders.
 * - Case 3 (P7, fail closed): prop omitted -> no discount control.
 *
 * NOT DRIVEN: the server-side discount gate (van-sales.service.ts
 * refuses any cash discount when can_give_discount is false — untouched);
 * the backend login already returns the rep's full permissions object,
 * so no backend change is needed for the flag to reach the page.
 * (P11 WhatsApp-share cases live in the same file, added by the P11
 * package — see the second describe block: INV-VAN-WHATSAPP-SHARE-OPT-IN.
 * The checkbox defaults OFF; ticking it opts in for that one sale only,
 * and re-opening the modal resets it.)
 *
 * R10-P0-6 (INV-VAN-ZERO-TOTAL-SALE-BLOCK, frontend only): an
 * all-bonus cart totals 0.00, and the modal only stopped the CASH
 * method (cashPaid <= 0) — a credit-method 0-total bonus invoice
 * confirmed, and with a supervisor PIN it posted outright. The
 * modal now refuses to confirm a 0-total sale with an explicit
 * zero-total validation error, PIN or no PIN (the PIN authorises a
 * bonus line, it does not authorise a sale with nothing charged);
 * the tab submit is disabled for the same cart in sale-checkout.tsx
 * (pinned by product-zero-price.spec.ts case 15, source pins). The
 * backend still accepts a PIN-approved 0-total sale — refusing it
 * server-side needs a product decision first, so no backend total
 * guard is part of this package.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { VanSaleCheckoutModal } from './VanSaleCheckoutModal';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
    i18n: { language: 'ar' },
  }),
}));

const DISCOUNT_TOGGLE = '+ إضافة خصم تسوية نقدي (اختياري)';
const WHATSAPP_LABEL = 'مشاركة الفاتورة مع العميل عبر واتساب فور الإصدار';
const CONFIRM_LABEL = 'تأكيد وإصدار الفاتورة';

const customerNoPhone = { id: 3060, name: 'محل اختبار جملة 1', balance: 0 };
const customerWithPhone = { ...customerNoPhone, phone: '01122220001' };

function renderModal(props: Record<string, unknown>) {
  const onConfirmCheckout = vi.fn();
  const utils = render(
    <VanSaleCheckoutModal {...baseProps} onConfirmCheckout={onConfirmCheckout} {...props} />,
  );
  return { ...utils, onConfirmCheckout };
}

const baseProps = {
  open: true,
  onClose: () => {},
  cartTotal: 72,
  cartItemsCount: 1,
  cartTotalPieces: 1,
  cartonsCount: '0',
  onCartonsCountChange: () => {},
  deliveryProofPhoto: '',
  onDeliveryProofPhotoChange: () => {},
  isSubmitting: false,
  onConfirmCheckout: vi.fn(),
};

describe('VanSaleCheckoutModal discount permission (P7)', () => {
  it('case 1: canGiveDiscount={false} renders no discount control', () => {
    renderModal({ canGiveDiscount: false, customer: customerNoPhone });
    expect(screen.queryByText(DISCOUNT_TOGGLE)).toBeNull();
  });

  it('case 2: canGiveDiscount={true} + canGiveInvoiceDiscount={true} renders the control and 2% applies locally', () => {
    const { onConfirmCheckout } = renderModal({ canGiveDiscount: true, canGiveInvoiceDiscount: true, customer: customerNoPhone });
    fireEvent.click(screen.getByText(DISCOUNT_TOGGLE));
    fireEvent.click(screen.getByText(/2% \(1\.44/));
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].cashDiscountAmount).toBe(1.44);
  });

  it('case 2b: per-line-only rep (canGiveInvoiceDiscount={false}) sees no invoice-discount control', () => {
    renderModal({ canGiveDiscount: true, canGiveInvoiceDiscount: false, customer: customerNoPhone });
    expect(screen.queryByText(DISCOUNT_TOGGLE)).toBeNull();
  });

  it('case 3: prop omitted hides the discount control (fail closed)', () => {
    renderModal({ customer: customerNoPhone });
    expect(screen.queryByText(DISCOUNT_TOGGLE)).toBeNull();
  });
});

describe('VanSaleCheckoutModal WhatsApp share default (P11)', () => {
  it('case 4: customer with a phone gets an unchecked checkbox by default', () => {
    const { onConfirmCheckout } = renderModal({ customer: customerWithPhone });
    expect(screen.getByText(WHATSAPP_LABEL)).toBeTruthy();
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].autoShareWhatsApp).toBe(false);
  });

  it('case 5: ticking the checkbox shares on confirm (manual opt-in)', () => {
    const { onConfirmCheckout } = renderModal({ customer: customerWithPhone });
    // Click the label text, not the input itself: fireEvent.click on a
    // checkbox nested in a <label> double-toggles in jsdom (the click
    // bubbles to the label, which fires a second activation click).
    fireEvent.click(screen.getByText(WHATSAPP_LABEL));
    expect(screen.getByRole('checkbox')).toBeChecked();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].autoShareWhatsApp).toBe(true);
  });

  it('case 6: re-opening the modal resets the checkbox to unchecked', () => {
    const { rerender } = renderModal({ customer: customerWithPhone });
    fireEvent.click(screen.getByText(WHATSAPP_LABEL));
    expect(screen.getByRole('checkbox')).toBeChecked();
    rerender(
      <VanSaleCheckoutModal {...baseProps} onConfirmCheckout={vi.fn()} customer={customerWithPhone} open={false} />,
    );
    rerender(
      <VanSaleCheckoutModal {...baseProps} onConfirmCheckout={vi.fn()} customer={customerWithPhone} open />,
    );
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('INV-VAN-REP-SELF-SETTLE-NO-PIN: credit sale to a new (unregistered) customer confirms without a supervisor PIN', () => {
    const { onConfirmCheckout } = renderModal({
      customer: undefined,
      newCustomerName: 'محل جديد',
    });

    // Choose the credit payment method.
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    fireEvent.click(screen.getByText(CONFIRM_LABEL));

    // The new-customer credit gate is removed (user order 2026-12-03):
    // no PIN field is shown and the checkout goes through with no
    // supervisor override.
    expect(screen.queryByText(/بيع آجل لعميل جديد/)).toBeNull();
    expect(screen.queryByLabelText(/PIN/)).toBeNull();
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].paymentMethod).toBe('credit');
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBeUndefined();
  });

  it('INV-VAN-CASH-ONLY-CREDIT-GATE-REMOVED: credit sale to a registered customer with no credit limit confirms without a supervisor PIN', () => {
    const { onConfirmCheckout } = renderModal({
      customer: { id: 3069, name: 'محل اختبار - عميل تجريبي', balance: 0, creditLimit: 0 },
    });

    // Choose the credit payment method.
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    fireEvent.click(screen.getByText(CONFIRM_LABEL));

    // The cash-only gate is removed for every customer (user order
    // 2026-12-03; wholesale: credit is the norm): no PIN field is
    // shown and the checkout goes through with no supervisor override.
    expect(screen.queryByText(/مصنف نقدي فقط/)).toBeNull();
    expect(screen.queryByLabelText(/PIN/)).toBeNull();
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].paymentMethod).toBe('credit');
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBeUndefined();
  });

  it('smart discount: a line discount above the cap shows the PIN field; confirm without it blocks with both options', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: [{ productId: 1, name: 'صنف', qty: 1, unitPrice: 100, lineDiscount: 10 }],
      discountCapPercent: 5,
    });

    // 10% line discount against a 5% cap (owner decision
    // 2026-12-24): two options — supervisor code by phone, or
    // reduce the discount.
    expect(screen.getByText(/تجاوز الخصم/)).toBeTruthy();
    expect(screen.getByPlaceholderText(/PIN/)).toBeTruthy();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.getAllByText(/رمز المشرف \(PIN\)/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/تخفيض الخصم/).length).toBeGreaterThan(0);
  });

  it('INV-VAN-DISCOUNT-CAP-MESSAGE-NAMES-LINE: combined 4.57% under the cap but one line at 10% names that line, never claims 4.57% exceeded 5%', () => {
    // Emad live 2026-12-26: invoice total discount 4.57% against a
    // 5% cap still demanded the supervisor PIN and the message read
    // «الخصم (4.57%) عدى الحد المسموح (5%)» — impossible on its
    // face. The trigger was one line above the cap (the cap binds
    // per line AND combined, server and preview alike); the
    // message must name that line and its own percent.
    const { onConfirmCheckout } = renderModal({
      cartTotal: 2087,
      cartItemsCount: 3,
      cart: [
        { productId: 1, name: 'صنف الخصم الكبير', qty: 1, unitPrice: 1000, lineDiscount: 100 },
        { productId: 2, name: 'صنف تاني', qty: 1, unitPrice: 1000 },
        { productId: 3, name: 'صنف تالت', qty: 1, unitPrice: 187 },
      ],
      discountCapPercent: 5,
    });

    expect(screen.getByPlaceholderText(/PIN/)).toBeTruthy();
    expect(screen.getByText(/صنف الخصم الكبير.*10\.00%/)).toBeTruthy();
    // Max allowed discount on that line in EGP (5% of 1000) and
    // the three ways out: reduce, supervisor PIN, or supervisor
    // raises the cap in settings.
    expect(screen.getByText(/الحد الأقصى للصنف 50\.00 ج\.م/)).toBeTruthy();
    expect(screen.getByText(/رفع سقف الخصم/)).toBeTruthy();
    expect(screen.queryByText(/\(4\.57%\)/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.queryByText(/\(4\.57%\)/)).toBeNull();
  });

  it('INV-VAN-DISCOUNT-CAP-PER-LINE: 50% on one item inside a large invoice reads 50% on that item, never the invoice percent', () => {
    // Mahmoud live 2026-12-31: ~250 off a ~500 item inside a 1930
    // invoice read «الخصم (12.95%) — الحد الأقصى للفاتورة 96.50».
    // The cap is per item: the message names the item at 50.00%
    // with its own max 25.00, and no invoice percent appears.
    const { onConfirmCheckout } = renderModal({
      cartTotal: 1680,
      cartItemsCount: 3,
      cart: [
        { productId: 1, name: 'صنف الخصم النص', qty: 1, unitPrice: 500, lineDiscount: 250 },
        { productId: 2, name: 'صنف تاني', qty: 1, unitPrice: 1000 },
        { productId: 3, name: 'صنف تالت', qty: 1, unitPrice: 430 },
      ],
      discountCapPercent: 5,
    });
    expect(screen.getByText(/صنف الخصم النص.*50\.00%/)).toBeTruthy();
    expect(screen.getByText(/الحد الأقصى للصنف 25\.00 ج\.م/)).toBeTruthy();
    expect(screen.queryByText(/12\.95%/)).toBeNull();
    expect(screen.queryByText(/الحد الأقصى للفاتورة/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    // OTP/PIN override still opens the gate.
    fireEvent.change(screen.getByPlaceholderText(/PIN/), { target: { value: '123456' } });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBe('123456');
  });

  it('INV-VAN-DISCOUNT-CAP-PER-LINE: every line at exactly 5% passes with no PIN field', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 1425,
      cartItemsCount: 2,
      cart: [
        { productId: 1, name: 'صنف أول', qty: 1, unitPrice: 500, lineDiscount: 25 },
        { productId: 2, name: 'صنف تاني', qty: 1, unitPrice: 1000, lineDiscount: 50 },
      ],
      discountCapPercent: 5,
    });
    expect(screen.queryByPlaceholderText(/PIN/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
  });

  it('smart discount: entering the supervisor code confirms and passes supervisorOverridePin', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: [{ productId: 1, name: 'صنف', qty: 1, unitPrice: 100, lineDiscount: 10 }],
      discountCapPercent: 5,
    });
    fireEvent.change(screen.getByPlaceholderText(/PIN/), { target: { value: '1234' } });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBe('1234');
  });

  it('smart discount cost floor: 3% discount on a 2%-margin item shows the PIN field without revealing cost', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 1000,
      cartItemsCount: 1,
      cartTotalPieces: 10,
      // Sugar: price 100, frozen cost 98 (never displayed), 3%
      // line discount inside the 5% cap but below the item limit.
      cart: [{ productId: 1, name: 'سكر', qty: 10, unitPrice: 100, lineDiscount: 30, costPrice: 98 }],
      discountCapPercent: 5,
    });
    expect(screen.getByText(/الحد المسموح لأحد أصناف الفاتورة/)).toBeTruthy();
    expect(screen.queryByText(/98/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText(/PIN/), { target: { value: '4321' } });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBe('4321');
  });

  it('smart discount: within cap and above the item limit shows no PIN field', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 1000,
      cartItemsCount: 1,
      cartTotalPieces: 10,
      cart: [{ productId: 1, name: 'سكر', qty: 10, unitPrice: 100, lineDiscount: 10, costPrice: 98 }],
      discountCapPercent: 5,
    });
    expect(screen.queryByPlaceholderText(/PIN/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBeUndefined();
  });
});

describe('VanSaleCheckoutModal bonus BOGO gate (INV-VAN-BONUS-PRICE-RESTORE, P1 #9)', () => {
  // One paid line (100) plus one bonus line (0): cashPaid is 100, so
  // the confirm flow reaches the bonus gate instead of stopping at
  // the zero-payment guard.
  const BONUS_CART = [
    { productId: 1, name: 'صنف مدفوع', qty: 1, unitPrice: 100 },
    { productId: 2, name: 'صنف بونص', qty: 1, unitPrice: 0, isBonus: true, bonusReason: 'بونص ترويجي ميداني' },
  ];

  it('case 1 (fail closed): a bonus line with no BOGO signal is blocked, no PIN field', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: BONUS_CART,
      cartItemsCount: 2,
      cartTotalPieces: 2,
    });
    expect(screen.queryByPlaceholderText(/PIN/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.getByText(/إزالة أصناف البونص/)).toBeTruthy();
  });

  it('case 2: a bonus line with an active BOGO confirms', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: BONUS_CART,
      cartItemsCount: 2,
      cartTotalPieces: 2,
      hasActiveBogoPromotion: true,
    });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBeUndefined();
  });

  it('case 3 (fail closed): hasActiveBogoPromotion={false} still blocks', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: BONUS_CART,
      cartItemsCount: 2,
      cartTotalPieces: 2,
      hasActiveBogoPromotion: false,
    });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.getByText(/إزالة أصناف البونص/)).toBeTruthy();
  });
});

describe('VanSaleCheckoutModal zero-total bonus sale (INV-VAN-ZERO-TOTAL-SALE-BLOCK, R10-P0-6)', () => {
  // Every line bonus at 0: the cart total is 0.00. Before this
  // package the modal only stopped the CASH method (cashPaid <= 0),
  // so a credit-method 0-total bonus invoice confirmed — with a
  // supervisor PIN it posted outright. The credit method is chosen
  // here precisely so the cash guard cannot mask the zero-total
  // guard: the RED proof is the PIN-entered case confirming pre-fix.
  const BONUS_ONLY_CART = [
    { productId: 2, name: 'صنف بونص', qty: 2, unitPrice: 0, isBonus: true, bonusReason: 'بونص ترويجي ميداني' },
  ];

  it('case 1: an all-bonus 0-total cart on credit shows the zero-total error, not the bonus-PIN error', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 0,
      cart: BONUS_ONLY_CART,
      cartItemsCount: 1,
      cartTotalPieces: 2,
      customer: undefined,
      newCustomerName: 'محل جديد',
    });
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.getByText(/إجمالي الفاتورة 0\.00/)).toBeTruthy();
  });

  it('case 2: no PIN field exists to waive the zero-total block', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 0,
      cart: BONUS_ONLY_CART,
      cartItemsCount: 1,
      cartTotalPieces: 2,
      customer: undefined,
      newCustomerName: 'محل جديد',
    });
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    expect(screen.queryByPlaceholderText(/PIN/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.getByText(/إجمالي الفاتورة 0\.00/)).toBeTruthy();
  });

  it('case 3 (control): a charged cart still confirms', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: [{ productId: 1, name: 'صنف مدفوع', qty: 1, unitPrice: 100 }],
      cartItemsCount: 1,
      cartTotalPieces: 1,
      customer: customerNoPhone,
    });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
  });

  it('case 4 (control): a bonus line inside a charged cart still confirms under BOGO', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: [
        { productId: 1, name: 'صنف مدفوع', qty: 1, unitPrice: 100 },
        { productId: 2, name: 'صنف بونص', qty: 1, unitPrice: 0, isBonus: true, bonusReason: 'بونص ترويجي ميداني' },
      ],
      cartItemsCount: 2,
      cartTotalPieces: 2,
      customer: customerNoPhone,
      hasActiveBogoPromotion: true,
    });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
  });
});

describe('VanSaleCheckoutModal no supervisor PIN in selling (owner decision 2026-12-23)', () => {
  it('card sale confirms with the transfer reference only, no PIN field', () => {
    const { onConfirmCheckout } = renderModal({ customer: customerNoPhone });
    fireEvent.click(screen.getByText('سداد عبر بطاقة بنكية / شبكة POS'));
    expect(screen.queryByPlaceholderText(/PIN/)).toBeNull();
    fireEvent.change(screen.getByPlaceholderText('رقم مرجع الإيصال أو الحوالة'), {
      target: { value: 'RRN-123456' },
    });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].paymentMethod).toBe('card');
    expect(onConfirmCheckout.mock.calls[0][0].transferReference).toBe('RRN-123456');
    expect(onConfirmCheckout.mock.calls[0][0].supervisorOverridePin).toBeUndefined();
  });

  it('card sale without a reference confirms (reference optional, owner 2026-12-24)', () => {
    const { onConfirmCheckout } = renderModal({ customer: customerNoPhone });
    fireEvent.click(screen.getByText('سداد عبر بطاقة بنكية / شبكة POS'));
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].paymentMethod).toBe('card');
    expect(onConfirmCheckout.mock.calls[0][0].transferReference).toBeUndefined();
  });

  it('credit sale over the customer ceiling hard-blocks with contact-company message', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 100,
      cart: [{ productId: 1, name: 'صنف', qty: 1, unitPrice: 100 }],
      customer: { id: 3070, name: 'محل فوق السقف', balance: 950, creditLimit: 1000 },
    });
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    expect(screen.queryByPlaceholderText(/PIN/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).not.toHaveBeenCalled();
    expect(screen.getAllByText(/تجاوز العميل حد الائتمان المسموح/).length).toBeGreaterThan(0);
  });

  it('geofence: credit sale far from a known customer location warns but confirms', async () => {
    const original = navigator.geolocation;
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: {
        getCurrentPosition: (ok: (pos: unknown) => void) =>
          ok({ coords: { latitude: 30.1, longitude: 31.3 } }),
      },
    });
    try {
      const { onConfirmCheckout } = renderModal({
        cartTotal: 100,
        cart: [{ productId: 1, name: 'صنف', qty: 1, unitPrice: 100 }],
        customer: {
          id: 3071,
          name: 'محل معروف الموقع',
          balance: 0,
          creditLimit: 0,
          metadata: { lat: 30.0, lng: 31.2 },
        },
      });
      fireEvent.click(screen.getByText('آجل (بالكامل)'));
      expect(await screen.findByText(/تنبيه: موقعك الحالي يبعد/)).toBeTruthy();
      fireEvent.click(screen.getByText(CONFIRM_LABEL));
      expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
      expect(onConfirmCheckout.mock.calls[0][0].geofenceWarning).toMatch(/خارج نطاق موقع العميل/);
    } finally {
      Object.defineProperty(navigator, 'geolocation', { configurable: true, value: original });
    }
  });
});

describe('VanSaleCheckoutModal tenant tax (INV-VAN-TAX-CASH-PAID-TOTAL)', () => {
  it('exclusive tax: cash declares the tax-inclusive total the server gates on', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 200,
      cart: [{ productId: 1, name: 'صنف مدفوع', qty: 2, unitPrice: 100 }],
      customer: customerNoPhone,
      taxRate: 14,
      taxMode: 'exclusive',
    });
    expect(screen.getByText(/ضريبة \(14% تضاف على الصافي\)/)).toBeTruthy();
    expect(screen.getAllByText(/الإجمالي المستحق: 228\.00/).length).toBeGreaterThan(0);
    const inputValues = Array.from(document.querySelectorAll('input')).map((i) => i.value);
    expect(inputValues).toContain('228.00');
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckout.mock.calls[0][0].paymentMethod).toBe('cash');
    expect(onConfirmCheckout.mock.calls[0][0].paidAmount).toBe(228);
  });

  it('inclusive tax: total unchanged, tax shown inside the shelf price', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 228,
      cart: [{ productId: 1, name: 'صنف مدفوع', qty: 2, unitPrice: 114 }],
      customer: customerNoPhone,
      taxRate: 14,
      taxMode: 'inclusive',
    });
    expect(screen.getByText(/ضريبة \(14% شاملة في السعر\)/)).toBeTruthy();
    expect(screen.getAllByText(/28\.00/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout.mock.calls[0][0].paidAmount).toBe(228);
  });

  it('exclusive tax resolves after the system cash discount, like the server', () => {
    const { onConfirmCheckout } = renderModal({
      cartTotal: 200,
      cart: [{ productId: 1, name: 'صنف مدفوع', qty: 2, unitPrice: 100 }],
      customer: customerNoPhone,
      taxRate: 14,
      taxMode: 'exclusive',
      systemCashDiscountPercent: 5,
    });
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    // net 190 after 5% system discount, tax 26.60 on top.
    expect(onConfirmCheckout.mock.calls[0][0].paidAmount).toBe(216.6);
  });

  it('no tax configured: declaration is the plain net, unchanged', () => {
    const { onConfirmCheckout } = renderModal({ customer: customerNoPhone });
    expect(screen.queryByText(/ضريبة \(/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout.mock.calls[0][0].paidAmount).toBe(72);
  });

  it('compacts wallet/instapay card onto one screen with short header/separation lines and nowrap amounts (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', () => {
    renderModal({
      cartTotal: 305,
      customer: { id: 3060, name: 'بقالة النصر', balance: 0, creditLimit: 5000, totalCompanyBalance: 0 },
    });
    // Notes are collapsed inside «تأكيد الاستلام» by default.
    expect(screen.queryByPlaceholderText(/ملاحظات على الفاتورة/)).toBeNull();

    // Switch to InstaPay / Wallet mode.
    fireEvent.click(screen.getByText('إنستاباي / محفظة'));
    expect(screen.getByText('تحويل لحساب الشركة:')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'إنستاباي' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'فودافون كاش' })).toBeTruthy();
    expect(screen.getByText('فصل مالي: محول للشركة ولا يُحتسب كاش على المندوب')).toBeTruthy();
  });
});

describe('VanSaleCheckoutModal without a credit-term basket', () => {
  it('a partial payment keeps the one price set and shows no credit-price line', () => {
    const { onConfirmCheckout } = renderModal({ customer: customerNoPhone });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '50' } });
    expect(screen.queryByText(/سعر الآجل مطبق/)).toBeNull();
    fireEvent.click(screen.getByText(CONFIRM_LABEL));
    expect(onConfirmCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ paymentMethod: 'split', paidAmount: 50 }),
    );
  });
});

describe('VanSaleCheckoutModal partial payment boundaries', () => {
  const basket = (price: number) => [{ productId: 1, name: 'صنف', qty: 1, unitPrice: price }];
  const open = (creditTotal: number) =>
    renderModal({
      customer: customerNoPhone,
      cartTotal: 100,
      cart: basket(100),
      creditSale: { cart: basket(creditTotal), total: creditTotal },
    });
  const type = (value: string) => fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value } });
  const confirm = () => fireEvent.click(screen.getByText(CONFIRM_LABEL));

  it.each([
    ['just below the cash total', '99.99', 'split', 99.99],
    ['equal to the cash total', '100', 'cash', 100],
    ['above the cash total (the rest is change)', '150', 'cash', 100],
  ])('%s', (_label, typed, paymentMethod, paidAmount) => {
    const { onConfirmCheckout } = open(110);
    type(typed);
    confirm();
    expect(onConfirmCheckout).toHaveBeenCalledWith(expect.objectContaining({ paymentMethod, paidAmount }));
    expect(screen.queryByText(/-\d+\.\d{2}/)).toBeNull();
  });

  it('keeps the same boundaries after switching to credit and back to cash', () => {
    const { onConfirmCheckout } = open(110);
    fireEvent.click(screen.getByText('آجل (بالكامل)'));
    fireEvent.click(screen.getByText('نقدي (كاش)'));
    type('100');
    confirm();
    expect(onConfirmCheckout).toHaveBeenLastCalledWith(
      expect.objectContaining({ paymentMethod: 'cash', paidAmount: 100 }),
    );
  });

  it.each(['90', '95', '99.99'])(
    'blocks %s when the credit total (90) is below the cash total: no split with nothing left',
    (typed) => {
      const { onConfirmCheckout } = open(90);
      type(typed);
      confirm();
      expect(screen.getByText(/يغطي إجمالي الآجل \(90\.00\)/)).toBeTruthy();
      expect(onConfirmCheckout).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['89.99', 'split', 89.99],
    ['100', 'cash', 100],
  ])('lower credit total: %s confirms as %s', (typed, paymentMethod, paidAmount) => {
    const { onConfirmCheckout } = open(90);
    type(typed);
    confirm();
    expect(onConfirmCheckout).toHaveBeenCalledWith(expect.objectContaining({ paymentMethod, paidAmount }));
  });
});
