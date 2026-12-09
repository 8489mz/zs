import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setGlobalSystemCurrency } from '@/lib/currencies';
import { useAuthStore } from '@/stores/auth-store';
import {
  buildLegacyPosSalePayload,
  buildPosSalePayload,
  type CreatePosSaleInput,
} from '@/features/pos/contracts';
import { computePosCartTotals } from '@/features/pos/lib/pos-cart-totals';
import {
  enqueueOfflineSale,
  getOfflineSalesQueue,
  getPosTerminalCode,
  removeOfflineSale,
} from '@/features/pos/lib/pos-offline-sync';
import type { PosItem } from '@/features/pos/types/pos.types';

function makeItem(overrides: Partial<PosItem> & { productId: string; name: string; price: number; qty: number }): PosItem {
  return {
    lineKey: overrides.lineKey ?? `${overrides.productId}::${overrides.unitId ?? 'base'}::${overrides.priceType ?? 'retail'}`,
    unitId: overrides.unitId ?? '1',
    unitName: overrides.unitName ?? 'قطعة',
    unitMultiplier: overrides.unitMultiplier ?? 1,
    costPrice: overrides.costPrice ?? 0,
    stockLimit: overrides.stockLimit ?? 100,
    currentStock: overrides.currentStock ?? 100,
    minStock: overrides.minStock ?? 0,
    priceType: overrides.priceType ?? 'retail',
    ...overrides,
  };
}

function buildReplayPayload(input: CreatePosSaleInput, offlineId: string, savedAt: string) {
  return {
    ...buildPosSalePayload(input),
    offlineDocNo: offlineId,
    offlineCreatedAt: savedAt,
    terminalCode: input.terminalCode || getPosTerminalCode(),
  };
}

describe('POS Offline vs Online Payload & Totals Parity (4B-2)', () => {
  beforeEach(() => {
    localStorage.clear();
    setGlobalSystemCurrency('EGP');
    useAuthStore.setState({
      tenant: { id: 'tenant-pos-parity', accountId: 'acc-pos-parity' },
      user: { id: '1', tenantId: 'tenant-pos-parity', accountId: 'acc-pos-parity' },
    } as Parameters<typeof useAuthStore.setState>[0]);
  });

  afterEach(() => {
    for (const row of getOfflineSalesQueue()) {
      removeOfflineSale(row.id);
    }
    localStorage.clear();
    setGlobalSystemCurrency('EGP');
  });

  it('produces identical numeric sync payloads for tax-exclusive line+header discounts and split payment', () => {
    const cart: PosItem[] = [
      makeItem({ productId: '101', name: 'منتج أ', price: 100, qty: 3, lineDiscount: 15 }),
      makeItem({ productId: '102', name: 'منتج ب', price: 19.99, qty: 3 }),
    ];
    // Gross = 300 + 59.97 = 359.97; lineDiscount = 15 -> netSubTotal = 344.97
    // Manual header discount = 14.97 -> discounted = 330.00
    // Exclusive 14% VAT = 46.20; deliveryFee = 20 -> total = 396.20
    const totals = computePosCartTotals({
      cart,
      discount: 14.97,
      deliveryFee: 20,
      orderType: 'delivery',
      paymentType: 'cash',
      paymentChannel: 'mixed',
      cardAmount: 196.2,
      settings: { taxRate: 14, taxMode: 'exclusive' },
      bookDigits: 2,
    });

    expect(totals.subTotal).toBe(359.97);
    expect(totals.lineDiscountTotal).toBe(15);
    expect(totals.netSubTotal).toBe(344.97);
    expect(totals.discountValue).toBe(14.97);
    expect(totals.taxAmount).toBe(46.2);
    expect(totals.total).toBe(396.2);

    const input: CreatePosSaleInput = {
      cart,
      customerId: '501',
      paymentType: 'cash',
      paymentChannel: 'mixed',
      discount: totals.manualDiscount,
      deliveryFee: totals.deliveryFee,
      note: 'parity-exclusive',
      paidAmount: totals.total,
      tenderedAmount: totals.total,
      payments: [
        { paymentChannel: 'cash', amount: 200 },
        { paymentChannel: 'card', amount: 196.2 },
      ],
      taxRate: totals.taxRate,
      pricesIncludeTax: totals.pricesIncludeTax,
      expectedTotal: totals.total,
      branchId: '1',
      locationId: '10',
      orderType: 'delivery',
      terminalCode: 'T-PARITY',
    };

    const onlinePayload = buildPosSalePayload(input);
    const queued = enqueueOfflineSale(input, 'pos-parity-excl-1');
    const [stored] = getOfflineSalesQueue();
    expect(stored?.id).toBe(queued.id);

    const offlineReplay = buildReplayPayload(stored.payload, stored.id, stored.savedAt);
    const { offlineDocNo: _docNo, offlineCreatedAt: _at, ...replayCore } = offlineReplay;
    expect(_docNo).toBe('pos-parity-excl-1');
    expect(_at).toBe(stored.savedAt);
    expect(replayCore).toEqual(onlinePayload);

    // Legacy fallback payload also stays identical between online and queued offline
    expect(buildLegacyPosSalePayload(stored.payload)).toEqual(buildLegacyPosSalePayload(input));
  });

  it('preserves exact tax-inclusive + dine-in service charge + loyalty discount + tip parity', () => {
    const cart: PosItem[] = [makeItem({ productId: '201', name: 'وجبة', price: 150, qty: 2 })];
    // Gross = 300; manual=20 + loyalty 100pts*0.1=10 -> discount=30 -> discounted=270
    // Dine-in service charge 12% of 270 = 32.40 -> baseBeforeTax = 302.40
    // Inclusive 15% VAT -> total = 302.40 + tip 15 = 317.40; extracted tax = 302.40 - (302.40 / 1.15) = 39.44
    const totals = computePosCartTotals({
      cart,
      discount: 20,
      loyaltyPointsRedeemed: 100,
      deliveryFee: 0,
      tipAmount: 15,
      orderType: 'dine_in',
      paymentType: 'cash',
      paymentChannel: 'cash',
      settings: {
        taxRate: 15,
        taxMode: 'inclusive',
        loyaltyPointRedeemValue: 0.1,
        loyaltyMaxDiscountPercentage: 50,
        restaurantServiceChargeEnabled: true,
        restaurantServiceChargePercent: 12,
      },
      bookDigits: 2,
    });

    expect(totals.subTotal).toBe(300);
    expect(totals.discountValue).toBe(30);
    expect(totals.serviceCharge).toBe(32.4);
    expect(totals.taxAmount).toBe(39.44);
    expect(totals.total).toBe(317.4);

    const input: CreatePosSaleInput = {
      cart,
      customerId: '502',
      paymentType: 'cash',
      paymentChannel: 'cash',
      discount: totals.manualDiscount,
      loyaltyPointsRedeemed: 100,
      deliveryFee: 0,
      serviceCharge: totals.serviceCharge,
      tipAmount: totals.tipAmount,
      note: 'parity-inclusive',
      paidAmount: totals.total,
      tenderedAmount: 320,
      payments: [{ paymentChannel: 'cash', amount: totals.total }],
      taxRate: totals.taxRate,
      pricesIncludeTax: totals.pricesIncludeTax,
      expectedTotal: totals.total,
      orderType: 'dine_in',
      tableNumber: 'T-7',
      terminalCode: 'T-PARITY',
    };

    const onlinePayload = buildPosSalePayload(input);
    enqueueOfflineSale(input, 'pos-parity-incl-1');
    const stored = getOfflineSalesQueue().find((row) => row.id === 'pos-parity-incl-1');
    expect(stored).toBeDefined();

    const { offlineDocNo: _docNo, offlineCreatedAt: _at, ...replayCore } = buildReplayPayload(
      stored!.payload,
      stored!.id,
      stored!.savedAt,
    );
    expect(replayCore).toEqual(onlinePayload);
    expect(replayCore.expectedTotal).toBe(317.4);
    expect(replayCore.serviceCharge).toBe(32.4);
    expect(replayCore.tipAmount).toBe(15);
    expect(replayCore.pricesIncludeTax).toBe(true);
  });

  it('preserves 3-decimal KWD precision across online and offline sync without 2dp truncation', () => {
    setGlobalSystemCurrency('KWD');
    const cart: PosItem[] = [makeItem({ productId: '301', name: 'صنف كويتي', price: 12.345, qty: 3 })];
    // Matches backend Scenario 4: gross=37.035, discount=1.115 -> net=35.920, VAT 5% = 1.796 -> total=37.716
    const totals = computePosCartTotals({
      cart,
      discount: 1.115,
      deliveryFee: 0,
      orderType: 'takeaway',
      paymentType: 'cash',
      paymentChannel: 'cash',
      settings: { taxRate: 5, taxMode: 'exclusive' },
      bookDigits: 3,
    });

    expect(totals.subTotal).toBe(37.035);
    expect(totals.discountValue).toBe(1.115);
    expect(totals.taxAmount).toBe(1.796);
    expect(totals.total).toBe(37.716);

    const input: CreatePosSaleInput = {
      cart,
      customerId: '503',
      paymentType: 'cash',
      paymentChannel: 'cash',
      discount: totals.manualDiscount,
      deliveryFee: 0,
      note: 'parity-kwd-3dp',
      paidAmount: totals.total,
      tenderedAmount: totals.total,
      payments: [{ paymentChannel: 'cash', amount: totals.total }],
      taxRate: totals.taxRate,
      pricesIncludeTax: false,
      expectedTotal: totals.total,
      terminalCode: 'T-KWD',
    };

    const onlinePayload = buildPosSalePayload(input);
    enqueueOfflineSale(input, 'pos-parity-kwd-1');
    const stored = getOfflineSalesQueue().find((row) => row.id === 'pos-parity-kwd-1');
    expect(stored).toBeDefined();

    const { offlineDocNo: _docNo, offlineCreatedAt: _at, ...replayCore } = buildReplayPayload(
      stored!.payload,
      stored!.id,
      stored!.savedAt,
    );
    expect(replayCore).toEqual(onlinePayload);
    expect(replayCore.discount).toBe(1.115);
    expect(replayCore.expectedTotal).toBe(37.716);
    expect(replayCore.items[0].price).toBe(12.345);
  });
});
