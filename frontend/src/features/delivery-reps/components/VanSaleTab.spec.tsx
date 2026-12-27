/* INV-VAN-SALES-MOCK-EVALUATE-PROMOTIONS — VanSaleTab evaluates cart
 * promotions 250ms after a non-empty cart renders, through
 * vanSalesApi.evaluateCartPromotions. The manual API mocks in the
 * delivery-reps specs listed only the functions each tab's own test
 * exercised, so evaluateCartPromotions was missing from 5 of the 6
 * specs — and the call sits inside a setTimeout, where a sync throw
 * of `undefined is not a function` can never be caught by the chained
 * .catch (no promise exists yet). This spec renders the real tab with
 * a one-item cart and waits past the timer, so it fails while the mock
 * lacks the function and passes once the stub is present. The mock
 * uses the importOriginal pattern (INV-VAN-SALES-MOCK-IMPORT-ORIGINAL):
 * it spreads the real API and overrides only the two functions this
 * test drives — getCustomerLastSoldPrices and evaluateCartPromotions —
 * with the stub matching the real return shape
 * (van-sales-fraud-promotions.ts:124).
 */
import { act, render, screen } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { VanSaleTab } from './VanSaleTab';
import mockAr from '@/locales/ar.json';

const { mockEvaluateCartPromotions, mockGetCustomerLastSoldPrices } = vi.hoisted(() => ({
  mockEvaluateCartPromotions: vi.fn().mockResolvedValue({
    ok: true,
    appliedPromotions: [],
    bonusItemsToAdd: [],
    totalPromotionalDiscount: 0,
    upsellNudges: [],
  }),
  mockGetCustomerLastSoldPrices: vi.fn().mockResolvedValue({ lastPrices: {} }),
}));

// INV-I18N-KEY-COLLISION-VAN-SALE: resolve t() from the REAL ar.json
// (like i18next does — a present key wins over the code fallback), so a
// key reused for a different string renders the wrong Arabic here too
// instead of being masked by the fallback.
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (
      key: string,
      fallback?: string | ({ defaultValue?: string } & Record<string, string | undefined>),
      opts?: Record<string, string | undefined>,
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
      const vars = typeof fallback === 'object' ? fallback : opts;
      return raw.replace(/\{\{(\w+)\}\}/g, (_m, name: string) =>
        String(vars?.[name] ?? ''),
      );
    },
    i18n: { language: 'ar' },
  }),
}));

vi.mock('@/shared/components/system-alert', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

vi.mock('../api/van-sales.api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/van-sales.api')>();
  return {
    ...actual,
    vanSalesApi: {
      ...actual.vanSalesApi,
      getCustomerLastSoldPrices: mockGetCustomerLastSoldPrices,
      evaluateCartPromotions: mockEvaluateCartPromotions,
    },
  };
});

const CUSTOMERS = [{ id: 7, name: 'محل اختبار', balance: 0 }];
const CART = [
  {
    productId: 2,
    name: 'صنف اختبار',
    qty: 2,
    unitPrice: 24,
    maxQty: 100,
    unitName: 'قطعة',
    unitMultiplier: 1,
    isBonus: false,
  },
];

describe('VanSaleTab promo evaluation', () => {
  it('calls evaluateCartPromotions with the real cart payload once the 250ms timer fires', async () => {
    render(
      <VanSaleTab
        customers={CUSTOMERS}
        selectedCustomerId={7}
        onSelectCustomer={() => {}}
        newCustomerName=""
        onNewCustomerNameChange={() => {}}
        cart={CART}
        onUpdateCartQty={() => {}}
        cartTotal={48}
        onGoToInventory={() => {}}
        onSubmitSale={() => {}}
        isSubmitting={false}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(mockEvaluateCartPromotions).toHaveBeenCalledTimes(1);
    expect(mockEvaluateCartPromotions).toHaveBeenCalledWith({
      cartItems: [
        {
          productId: 2,
          productName: 'صنف اختبار',
          qty: 2,
          unitPrice: 24,
          uom: 'قطعة',
          multiplier: 1,
          isBonus: false,
        },
      ],
      invoiceSubtotal: 48,
      customerType: undefined,
    });
  });

  it('INV-VAN-BONUS-PRICE-RESTORE: the resolved evaluation is lifted up so the checkout modal can waive the bonus PIN on an active BOGO', async () => {
    const onPromoEvaluationChange = vi.fn();
    mockEvaluateCartPromotions.mockResolvedValueOnce({
      ok: true,
      appliedPromotions: [
        {
          promoId: 1,
          promoName: 'اشتري 2 واحصل على 1 مجاناً',
          promoType: 'mix_and_match',
          applyType: 'free_bonus',
          applicationsCount: 1,
          discountAmount: 0,
          bonusItems: [{ productId: 2, bonusQty: 1 }],
          description: 'تم تطبيق اشتري 2 واحصل على 1 مجاناً (باقة واحدة)',
        },
      ],
      bonusItemsToAdd: [{ productId: 2, productName: 'صنف اختبار', qty: 1, unitPrice: 0, uom: 'قطعة', isBonus: true }],
      totalPromotionalDiscount: 0,
      upsellNudges: [],
    });
    render(
      <VanSaleTab
        customers={CUSTOMERS}
        selectedCustomerId={7}
        onSelectCustomer={() => {}}
        newCustomerName=""
        onNewCustomerNameChange={() => {}}
        cart={CART}
        onUpdateCartQty={() => {}}
        onPromoEvaluationChange={onPromoEvaluationChange}
        cartTotal={48}
        onGoToInventory={() => {}}
        onSubmitSale={() => {}}
        isSubmitting={false}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(onPromoEvaluationChange).toHaveBeenCalledTimes(1);
    const lifted = onPromoEvaluationChange.mock.calls[0][0];
    expect(lifted.appliedPromotions[0].applyType).toBe('free_bonus');
    expect(lifted.appliedPromotions[0].bonusItems).toHaveLength(1);
  });

  // Round 10 P2-5: removing/toggling off the bonus restored the price
  // (770) but the promotion banner lingered — the re-evaluation still
  // qualified on the remaining charged lines (or failed and kept the
  // stale state), and nothing tied banner visibility to a bonus line
  // actually being in the cart.
  const bogoResult = {
    ok: true,
    appliedPromotions: [
      {
        promoId: 1,
        promoName: 'اشتري 2 واحصل على 1 مجاناً',
        promoType: 'mix_and_match',
        applyType: 'free_bonus',
        applicationsCount: 1,
        discountAmount: 0,
        bonusItems: [{ productId: 3, bonusQty: 1 }],
        description: 'عرض بونص اختبار',
      },
    ],
    bonusItemsToAdd: [{ productId: 3, productName: 'صنف بونص', qty: 1, unitPrice: 0, uom: 'قطعة', isBonus: true }],
    totalPromotionalDiscount: 0,
    upsellNudges: [],
  };
  const cartWithBonus = [
    { productId: 2, name: 'صنف مدفوع', qty: 2, unitPrice: 385, maxQty: 100, unitName: 'قطعة', unitMultiplier: 1, isBonus: false },
    { productId: 3, name: 'صنف بونص', qty: 1, unitPrice: 0, priceBeforeBonus: 770, maxQty: 100, unitName: 'قطعة', unitMultiplier: 1, isBonus: true },
  ];
  const cartBonusToggledOff = [
    cartWithBonus[0],
    { ...cartWithBonus[1], isBonus: false, unitPrice: 770, priceBeforeBonus: undefined },
  ];
  const tabProps = (cart: any[], onPromoEvaluationChange: any) => ({
    customers: CUSTOMERS,
    selectedCustomerId: 7 as const,
    onSelectCustomer: () => {},
    newCustomerName: '',
    onNewCustomerNameChange: () => {},
    cart,
    onUpdateCartQty: () => {},
    onToggleBonus: () => {},
    onPromoEvaluationChange,
    onAddToCart: () => {},
    cartTotal: 770,
    onGoToInventory: () => {},
    onSubmitSale: () => {},
    isSubmitting: false,
  });

  it('toggle bonus off: price restored to 770 and the banner is gone even though re-evaluation still qualifies', async () => {
    const onPromoEvaluationChange = vi.fn();
    mockEvaluateCartPromotions.mockResolvedValue(bogoResult);
    const { container, rerender } = render(<VanSaleTab {...tabProps(cartWithBonus, onPromoEvaluationChange)} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(container.textContent).toContain('عرض بونص اختبار');

    rerender(<VanSaleTab {...tabProps(cartBonusToggledOff, onPromoEvaluationChange)} />);
    // The banner follows the cart at once, before the re-evaluation lands.
    expect(container.textContent).not.toContain('عرض بونص اختبار');
    expect(container.textContent).toContain('770.00');

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(container.textContent).not.toContain('عرض بونص اختبار');
    expect(container.textContent).not.toContain('إدراج البونص الترويجي');
    expect(container.textContent).toContain('770.00');
    const liftedCalls = onPromoEvaluationChange.mock.calls;
    expect(liftedCalls[liftedCalls.length - 1][0]).toBeNull();
  });

  it('a failed re-evaluation clears the stale banner instead of keeping it', async () => {
    const onPromoEvaluationChange = vi.fn();
    mockEvaluateCartPromotions.mockResolvedValueOnce(bogoResult);
    const { container, rerender } = render(<VanSaleTab {...tabProps(cartWithBonus, onPromoEvaluationChange)} />);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(container.textContent).toContain('عرض بونص اختبار');

    mockEvaluateCartPromotions.mockRejectedValueOnce(new Error('offline'));
    rerender(
      <VanSaleTab
        {...tabProps([{ ...cartWithBonus[0], qty: 3 }, cartWithBonus[1]], onPromoEvaluationChange)}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 450));
    });
    expect(container.textContent).not.toContain('عرض بونص اختبار');
    const liftedCalls = onPromoEvaluationChange.mock.calls;
    expect(liftedCalls[liftedCalls.length - 1][0]).toBeNull();
  });
});

// INV-VAN-CUSTOMER-SALE-OPENS-VEHICLE-GOODS: starting a sale for a
// customer (from the route hub or the customer picker) opens the
// vehicle-goods list directly — no empty-cart stop with a button to
// open it — titled «فاتورة بيع لـ <customer>». Returning to the sale
// tab with items already in the cart must NOT force the list open.
describe('customer sale opens vehicle goods (INV-VAN-CUSTOMER-SALE-OPENS-VEHICLE-GOODS)', () => {
  const INVENTORY = [
    {
      productId: 2,
      productName: 'صنف العربية',
      barcode: '',
      qty: 10,
      costPrice: 20,
      retailPrice: 24,
    },
  ];
  const saleProps = (cart: any[]) => ({
    customers: CUSTOMERS,
    selectedCustomerId: 7 as const,
    onSelectCustomer: () => {},
    newCustomerName: '',
    onNewCustomerNameChange: () => {},
    cart,
    onUpdateCartQty: () => {},
    onAddToCart: () => {},
    cartTotal: cart.length ? 48 : 0,
    onGoToInventory: () => {},
    onSubmitSale: () => {},
    isSubmitting: false,
    inventory: INVENTORY,
  });

  it('empty cart + customer: goods list is open, titled فاتورة بيع لـ the customer', () => {
    render(<VanSaleTab {...saleProps([])} />);
    // Picker dialog open without any tap: its save-and-return footer
    // and the vehicle item are on screen.
    expect(screen.getByText(/حفظ والعودة للفاتورة/)).toBeTruthy();
    expect(screen.getAllByText(/صنف العربية/).length).toBeGreaterThan(0);
    // Title names the customer (picker title + sale header).
    expect(screen.getAllByText('فاتورة بيع لـ محل اختبار').length).toBeGreaterThan(0);
  });

  it('cart already has items: goods list does not force itself open', () => {
    render(<VanSaleTab {...saleProps(CART)} />);
    expect(screen.queryByText(/حفظ والعودة للفاتورة/)).toBeNull();
    expect(screen.getAllByText('فاتورة بيع لـ محل اختبار').length).toBeGreaterThan(0);
  });
});

describe('i18n key collisions (INV-I18N-KEY-COLLISION-VAN-SALE)', () => {
  it('the per-line discount input is labelled خصم, not عدد البنود:', () => {
    const { container } = render(
      <VanSaleTab
        customers={CUSTOMERS}
        selectedCustomerId={7}
        onSelectCustomer={() => {}}
        newCustomerName=""
        onNewCustomerNameChange={() => {}}
        cart={CART}
        onUpdateCartQty={() => {}}
        cartTotal={48}
        onGoToInventory={() => {}}
        onSubmitSale={() => {}}
        isSubmitting={false}
        canGiveDiscount
        discountCapPercent={5}
        onLineDiscountChange={() => {}}
      />,
    );
    // Rendered from the real ar.json: the discount label and the
    // checkout item-count line are different strings on different keys.
    expect(container.textContent).toContain('خصم');
    // عدد البنود: appears once (the checkout count line) — pre-fix the
    // discount label rendered it a second time.
    expect(screen.getAllByText(/عدد البنود:/)).toHaveLength(1);
  });

  it('each collided string owns its key in ar.json and at its call site', () => {
    const ar = mockAr as unknown as {
      delivery_reps: {
        van_collection_tab: Record<string, string>;
        van_sale_tab: Record<string, string>;
      };
      shared: {
        delivery_reps: {
          upsert_delivery_rep_modal: Record<string, string>;
        };
      };
    };
    // New keys carry the intended Arabic. s84/s85 are the advance-
    // collection notices (INV-VAN-COLLECTION-ADVANCE-CREDIT): s84 was
    // the over-debt error key, repurposed when over-collection became
    // an advance payment instead of a block.
    expect(ar.delivery_reps.van_collection_tab.s84).toBe(
      'الزيادة {{advance}} ج.م هتتسجل دفعة مقدمة، والعميل هيبقى له {{credit}} ج.م رصيد دائن',
    );
    expect(ar.delivery_reps.van_collection_tab.s85).toBe(
      'العميل ما عليهوش مديونية — المبلغ هيتسجل دفعة مقدمة وهيبقى له {{advance}} ج.م',
    );
    expect(ar.delivery_reps.van_sale_tab.s79).toBe('خصم');
    expect(ar.shared.delivery_reps.upsert_delivery_rep_modal.s64).toBe(
      'خصم على الفاتورة أيضاً (بجانب خصم السطور)',
    );
    // The original keys keep their original strings for their owners.
    expect(ar.delivery_reps.van_collection_tab.s28).toBe(
      'العملاء المطلوب تحصيلهم',
    );
    expect(ar.delivery_reps.van_sale_tab.s43).toBe('عدد البنود:');
    expect(ar.shared.delivery_reps.upsert_delivery_rep_modal.s58).toBe(
      'الحد الأقصى:',
    );
    // Call sites use the new keys, not the collided ones.
    const read = (rel: string) =>
      fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
    expect(read('./van-collection/collection-active-box.tsx')).toContain(
      "t('delivery_reps.van_collection_tab.s84'",
    );
    expect(read('./van-collection/collection-active-box.tsx')).toContain(
      "t('delivery_reps.van_collection_tab.s85'",
    );
    expect(read('./van-sale/sale-products.tsx')).toContain(
      "t('delivery_reps.van_sale_tab.s79'",
    );
    expect(
      read('../../../shared/components/delivery-reps/UpsertDeliveryRepModal.tsx'),
    ).toContain("t('shared.delivery_reps.upsert_delivery_rep_modal.s64'");
  });
});
