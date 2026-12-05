import { describe, it, expect } from 'vitest';
import {
  buildVanSaleThermalReceiptHtml,
  deriveVanSaleBalanceBlock,
  deriveVanSaleSyncStatus,
  formatVanSaleShareMessage,
  VanSaleReceiptData,
} from './van-sales-receipt.utils';

describe('Van Sales Receipt Utilities', () => {
  const sampleReceipt: VanSaleReceiptData = {
    docNo: 'VAN-260928-64989',
    saleId: 101,
    total: 450,
    paymentMethod: 'credit',
    customerName: 'م. حازم عبد الصمد',
    customerCode: 'CUST-009',
    customerPhone: '01012345678',
    repName: 'سيد محمد',
    vehiclePlate: 'س ط أ 1234',
    packagingBreakdown: {
      cartonsCount: 1,
      piecesCount: 3,
      itemsCount: 3,
    },
    items: [
      { productId: 1, name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, lineTotal: 50 },
      { productId: 2, name: 'سكر أبيض 1كجم', qty: 2, unitPrice: 200, lineTotal: 400 },
    ],
    date: '2026-09-28T14:38:00.000Z',
  };

  it('builds valid 80mm thermal receipt html with all fields and barcode', () => {
    const html = buildVanSaleThermalReceiptHtml(sampleReceipt, {
      storeName: 'شركة التوزيع المتحدة',
      currency: 'ج.م',
    });

    expect(html).toContain('شركة التوزيع المتحدة');
    expect(html).toContain('VAN-260928-64989');
    expect(html).toContain('م. حازم عبد الصمد');
    expect(html).toContain('CUST-009');
    expect(html).toContain('01012345678');
    expect(html).toContain('سيد محمد');
    expect(html).toContain('س ط أ 1234');
    expect(html).toContain('شاي العروسة 250جم');
    expect(html).toContain('سكر أبيض 1كجم');
    expect(html).toContain('450.00 ج.م');
    expect(html).toContain('1 كرتونة');
    expect(html).toContain('3 قطعة');
    expect(html).toContain('svg'); // barcode SVG was generated
  });

  it('handles receipt without items array gracefully using itemsCount fallback', () => {
    const receiptWithoutItems: VanSaleReceiptData = {
      docNo: 'VAN-260928-11111',
      total: 100,
      paymentMethod: 'cash',
      customerName: 'عميل نقدي سريع',
      itemsCount: 2,
    };

    const html = buildVanSaleThermalReceiptHtml(receiptWithoutItems, { currency: 'ج.م' });
    expect(html).toContain('VAN-260928-11111');
    expect(html).toContain('عميل نقدي سريع');
    expect(html).toContain('إجمالي البنود المباعة: <b>2</b>');
    expect(html).toContain('100.00 ج.م');
    expect(html).toContain('تم التحصيل نقداً');
  });

  it('escapes customer name and item names against XSS', () => {
    const dangerousReceipt: VanSaleReceiptData = {
      docNo: 'VAN-TEST',
      total: 50,
      paymentMethod: 'cash',
      customerName: '<script>alert(1)</script>',
      items: [{ productId: 5, name: '<b style="color:red">خطر</b>', qty: 1, unitPrice: 50 }],
    };

    const html = buildVanSaleThermalReceiptHtml(dangerousReceipt);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<b style="color:red">');
    expect(html).toContain('&lt;b style=');
  });

  it('formats WhatsApp sharing message accurately', () => {
    const message = formatVanSaleShareMessage(sampleReceipt, 'ج.م');
    expect(message).toContain('*فاتورة بيع مباشر (Van Sale)*');
    expect(message).toContain('VAN-260928-64989');
    expect(message).toContain('م. حازم عبد الصمد');
    expect(message).toContain('• شاي العروسة 250جم × 1 = 50.00 ج.م');
    expect(message).toContain('• سكر أبيض 1كجم × 2 = 400.00 ج.م');
    expect(message).toContain('450.00 ج.م');
  });

  it('formats WhatsApp sharing message with storeName, bonus items, and electronic payment details', () => {
    const electronicReceipt: VanSaleReceiptData = {
      docNo: 'VAN-261015-0012',
      total: 350,
      paymentMethod: 'instapay',
      transferReference: 'IP-9988221',
      customerName: 'سوبرماركت المدينة',
      customerCode: 'CUST-88',
      storeName: 'شركة الأمل لتوزيع الأغذية',
      customerTotalBalance: 1200,
      items: [
        { productId: 10, name: 'لبن جهينة 1 لتر', qty: 10, unitPrice: 35, unitName: 'كرتونة', lineTotal: 350 },
        { productId: 11, name: 'عصير برتقال هدية', qty: 1, unitPrice: 0, unitName: 'قطعة', lineTotal: 0, isBonus: true },
      ],
      packagingBreakdown: { cartonsCount: 10, piecesCount: 1, itemsCount: 2 },
    };

    const message = formatVanSaleShareMessage(electronicReceipt, { storeName: 'شركة الأمل لتوزيع الأغذية', currency: 'ج.م' });
    expect(message).toContain('*شركة الأمل لتوزيع الأغذية*');
    expect(message).toContain('VAN-261015-0012');
    expect(message).toContain('سوبرماركت المدينة');
    expect(message).toContain('[CUST-88]');
    expect(message).toContain('تحويل بنكي / إنستاباي (مرجع: IP-9988221)');
    expect(message).toContain('• لبن جهينة 1 لتر × 10 كرتونة = 350.00 ج.م');
    expect(message).toContain('• عصير برتقال هدية × 1 قطعة [بونص مجاني 0.00]');
    // INV-INVOICE-PARITY-BALANCE-BLOCK-1: the share line must agree with the
    // printed block — customerTotalBalance is the PRE-SALE (previous) balance,
    // so the message shows previous / current invoice / paid / current balance.
    expect(message).toContain('رصيد سابق: 1200.00 ج.م');
    expect(message).toContain('فاتورة حالية: 350.00 ج.م');
    expect(message).toContain('المدفوع: 0.00 ج.م');
    expect(message).toContain('الرصيد الحالي: 1550.00 ج.م');
  });

  it('derives the balance block from the pre-sale customer balance (INV-INVOICE-PARITY-BALANCE-BLOCK-1)', () => {
    // Quick Sell receipt photo: previous 0 / current invoice 3,686 / paid 0 / current 3,686.
    expect(deriveVanSaleBalanceBlock({ total: 3686, customerTotalBalance: 0 })).toEqual({
      previous: 0,
      currentInvoice: 3686,
      paid: 0,
      currentBalance: 3686,
    });
    // Non-zero previous balance, nothing paid: 1200 + 450 = 1650.
    expect(deriveVanSaleBalanceBlock({ total: 450, customerTotalBalance: 1200 })).toEqual({
      previous: 1200,
      currentInvoice: 450,
      paid: 0,
      currentBalance: 1650,
    });
    // Partial payment: 1200 + 450 - 200 = 1450.
    expect(deriveVanSaleBalanceBlock({ total: 450, customerTotalBalance: 1200, paidAmount: 200 })).toEqual({
      previous: 1200,
      currentInvoice: 450,
      paid: 200,
      currentBalance: 1450,
    });
    // No balance known (reprint path): no block at all.
    expect(deriveVanSaleBalanceBlock({ total: 450 })).toBeNull();
  });

  it('prints the customer balance block on the receipt (INV-INVOICE-PARITY-BALANCE-BLOCK-1)', () => {
    const html = buildVanSaleThermalReceiptHtml(
      { docNo: 'VAN-261201-0001', total: 3686, paymentMethod: 'credit', customerName: 'عماد فخرى', customerTotalBalance: 0 },
      { currency: 'ج.م' },
    );
    expect(html).toContain('كشف حساب العميل');
    expect(html).toContain('رصيد سابق:');
    expect(html).toContain('فاتورة حالية:');
    expect(html).toContain('المدفوع:');
    expect(html).toContain('الرصيد الحالي:');
    expect(html).toContain('3686.00 ج.م');
  });

  it('hides the balance block when no customer balance is known (INV-INVOICE-PARITY-BALANCE-BLOCK-1)', () => {
    const html = buildVanSaleThermalReceiptHtml(sampleReceipt, { currency: 'ج.م' });
    expect(html).not.toContain('كشف حساب العميل');
    expect(html).not.toContain('رصيد سابق');
  });

  it('prints item count and total quantity (INV-INVOICE-PARITY-ITEM-COUNT-1)', () => {
    const html = buildVanSaleThermalReceiptHtml(sampleReceipt, { currency: 'ج.م' });
    // Sample receipt: 2 items, quantities 1 + 2 = 3 (Quick Sell photo: 15 items / 28 qty).
    expect(html).toContain('عدد الأصناف: <b>2</b>');
    expect(html).toContain('إجمالي الكمية: <b>3</b>');
  });

  it('renders the net total as a big boxed line (INV-INVOICE-PARITY-NET-TOTAL-1)', () => {
    const html = buildVanSaleThermalReceiptHtml(sampleReceipt, { currency: 'ج.م' });
    expect(html).toContain('الإجمالي المطلوب:');
    expect(html).toContain('450.00 ج.م');
    expect(html).toContain('border: 2px solid #000');
  });

  it('hides consumer price and shop margin by default, shows them when the setting is on (INV-INVOICE-PARITY-CONSUMER-PRICE-1)', () => {
    const pricedReceipt: VanSaleReceiptData = {
      docNo: 'VAN-261201-0002',
      total: 50,
      paymentMethod: 'cash',
      customerName: 'سوبرماركت المدينة',
      items: [{ productId: 1, name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, consumerPrice: 60, lineTotal: 50 }],
    };
    // Default (setting off): the customer's paper shows no consumer price.
    const hidden = buildVanSaleThermalReceiptHtml(pricedReceipt, { currency: 'ج.م' });
    expect(hidden).not.toContain('سعر المستهلك');
    expect(hidden).not.toContain('هامش المحل');
    // Setting on: exactly as today, price + margin.
    const shown = buildVanSaleThermalReceiptHtml(pricedReceipt, { currency: 'ج.م', showConsumerPrice: true });
    expect(shown).toContain('سعر المستهلك: 60.00 ج.م');
    expect(shown).toContain('هامش المحل: 10.00');
  });

  it('shows no shop margin when the consumer price is not above the selling price (INV-INVOICE-PARITY-CONSUMER-PRICE-1)', () => {
    const flatReceipt: VanSaleReceiptData = {
      docNo: 'VAN-261201-0003',
      total: 50,
      paymentMethod: 'cash',
      customerName: 'سوبرماركت المدينة',
      items: [{ productId: 1, name: 'شاي العروسة 250جم', qty: 1, unitPrice: 50, consumerPrice: 50, lineTotal: 50 }],
    };
    const html = buildVanSaleThermalReceiptHtml(flatReceipt, { currency: 'ج.م', showConsumerPrice: true });
    expect(html).toContain('سعر المستهلك: 50.00 ج.م');
    expect(html).not.toContain('هامش المحل');
  });

  it('derives the sync status from the offline flag and server sale id (INV-VAN-REP-RECEIPT-SYNC-STATUS)', () => {
    // Queued offline sale: pending, even though it carries a negative
    // placeholder id.
    expect(deriveVanSaleSyncStatus({ isOffline: true, saleId: -1730000000000 })).toBe('pending-sync');
    // Online result / history row: positive server id means synced.
    expect(deriveVanSaleSyncStatus({ saleId: 101 })).toBe('synced');
    expect(deriveVanSaleSyncStatus({ isOffline: false })).toBe('synced');
    // No flag and no positive id: unknown, never a guessed "synced".
    expect(deriveVanSaleSyncStatus({})).toBeNull();
    expect(deriveVanSaleSyncStatus({ saleId: -1730000000000 })).toBeNull();
  });

  it('share text carries the system sale id and sync state (INV-VAN-REP-RECEIPT-SYNC-STATUS)', () => {
    const synced = formatVanSaleShareMessage(sampleReceipt, 'ج.م');
    expect(synced).toContain('رقم القيد بالنظام: #101');
    expect(synced).toContain('حالة المزامنة: مُرحّلة للنظام');

    const pending = formatVanSaleShareMessage(
      { ...sampleReceipt, saleId: -1730000000000, isOffline: true },
      'ج.م',
    );
    expect(pending).toContain('حالة المزامنة: بانتظار المزامنة');
    // The negative offline placeholder id is never shown as a system id.
    expect(pending).not.toContain('رقم القيد بالنظام');
    expect(pending).not.toContain('-1730000000000');

    const unknown = formatVanSaleShareMessage(
      { docNo: 'VAN-261203-0004', total: 100, paymentMethod: 'cash', customerName: 'عميل نقدي' },
      'ج.م',
    );
    expect(unknown).not.toContain('حالة المزامنة');
    expect(unknown).not.toContain('رقم القيد بالنظام');
  });
});
