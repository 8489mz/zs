import { describe, it, expect } from 'vitest';
import {
  buildVanSalePosDocument,
  buildVanSaleThermalReceiptHtml,
  buildVanReceiptPrintLinesFromPosEngine,
  deriveVanSaleBalanceBlock,
  deriveVanSaleSyncStatus,
  formatVanReceiptDateTime,
  formatVanSaleShareMessage,
  pairVanReceiptLines,
  resolveVanReceiptIdentity,
  resolveVanReceiptPrintOptions,
  vanOfflineBalanceReviewLine,
  vanReceiptItemNameFontSizePx,
  VAN_OFFLINE_BALANCE_REVIEW_LINE,
  VanSaleReceiptData,
} from './van-sales-receipt.utils';
import { buildReceiptPrintLines } from './native-printer.util';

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
      settings: { storeName: 'شركة التوزيع المتحدة' },
      currency: 'ج.م',
    });

    expect(html).toContain('شركة التوزيع المتحدة');
    expect(html).toContain('VAN-260928-64989');
    expect(html).toContain('م. حازم عبد الصمد');
    expect(html).not.toContain('(CUST-009)');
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

  it('one row per item: name ellipsizes, qty/price/total stay on the row (INV-VAN-RECEIPT-ONE-LINE-ITEM)', () => {
    const html = buildVanSaleThermalReceiptHtml(
      {
        ...sampleReceipt,
        items: Array.from({ length: 20 }, (_, i) => ({
          productId: i + 1,
          name: `باونتي - تويكس- فلوتس رول 2 صابع 12 قطعه ${i + 1}`,
          qty: 1,
          unitName: 'علبة',
          unitPrice: 125,
          lineTotal: 125,
        })),
      },
      { currency: 'ج.م' },
    );
    // 20 item rows, each wrapped cleanly to at most 2 lines at uniform legible font size.
    expect(html.match(/<td class="name-cell"/g)).toHaveLength(20);
    expect(html.match(/-webkit-line-clamp:\s*2/g)?.length).toBeGreaterThanOrEqual(20);
    // Qty is a bare number: no unit word after it, name clamp kept.
    expect(html).not.toContain('1 علبة');
    expect(html).toContain('<td class="qty-cell">1</td>');
    expect(html).toContain('125');
  });

  it('model qtyText is the bare number and total qty carries no unit', () => {
    const { document } = buildVanSalePosDocument(
      {
        ...sampleReceipt,
        items: [{ productId: 1, name: 'باونتي', qty: 1, unitName: 'علبة', unitPrice: 125, lineTotal: 125 }],
        total: 125,
      },
      { currency: 'ج.م' },
    );
    expect(document.model.items[0].qtyText).toBe('1');
    const totalsText = document.model.totalsRows.map((r) => `${r.label}: ${r.value}`).join('\n');
    expect(totalsText).toContain('1 صنف  -  1');
    expect(totalsText).not.toContain('علبة');
    expect(document.html).toMatch(/-webkit-line-clamp:\s*2/);
  });

  it('keeps one uniform legible item-name font size and wraps long names across 2 lines instead of shrinking (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', () => {
    expect(vanReceiptItemNameFontSizePx('سكر')).toBe(9.5);
    expect(vanReceiptItemNameFontSizePx('أ'.repeat(30))).toBe(9.5);
    expect(vanReceiptItemNameFontSizePx('أ'.repeat(60))).toBe(9.5);
    const longName = 'زيت خليط عباد الشمس المكرر عالي الجودة عبوة عائلية كبيرة الحجم';
    const html = buildVanSaleThermalReceiptHtml(
      {
        ...sampleReceipt,
        items: [
          { productId: 1, name: 'سكر', qty: 1, unitPrice: 50, lineTotal: 50 },
          { productId: 2, name: longName, qty: 1, unitPrice: 50, lineTotal: 50 },
        ],
      },
      { settings: { storeName: 'شركة', printNumberFormat: 'arabic' }, currency: 'ج.م' },
    );
    // Uniform 9.5px across short & long items; 2-line wrap; unified English digits even if general printNumberFormat was arabic.
    expect(html.match(/font-size:9\.5px/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain('font-size:7px');
    expect(html).toMatch(/-webkit-line-clamp:\s*2/);
    expect(html).not.toMatch(/[٠-٩]/);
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
    expect(html).toContain('عدد الأصناف');
    expect(html).toContain('total-line');
    expect(html).toContain('100');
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
    expect(message).toContain('*فاتورة مبيعات*');
    expect(message).toContain('VAN-260928-64989');
    expect(message).toContain('م. حازم عبد الصمد');
    expect(message).toContain('• شاي العروسة 250جم × 1 = 50.00 ج.م');
    expect(message).not.toContain('وحدة');
    expect(message).not.toContain('إجمالي الخصومات');
    expect(message).toContain('• سكر أبيض 1كجم × 2 = 400.00 ج.م');
    expect(message).toContain('450.00 ج.م');
  });

  it('formats WhatsApp sharing message with tenant identity, bonus items, and electronic payment details', () => {
    const electronicReceipt: VanSaleReceiptData = {
      docNo: 'VAN-261015-0012',
      total: 350,
      paymentMethod: 'instapay',
      transferReference: 'IP-9988221',
      customerName: 'سوبرماركت المدينة',
      customerCode: 'CUST-88',
      customerTotalBalance: 1200,
      items: [
        { productId: 10, name: 'لبن جهينة 1 لتر', qty: 10, unitPrice: 35, unitName: 'كرتونة', lineTotal: 350 },
        { productId: 11, name: 'عصير برتقال هدية', qty: 1, unitPrice: 0, unitName: 'قطعة', lineTotal: 0, isBonus: true },
      ],
      packagingBreakdown: { cartonsCount: 10, piecesCount: 1, itemsCount: 2 },
    };

    const message = formatVanSaleShareMessage(electronicReceipt, {
      settings: { storeName: 'شركة الأمل لتوزيع الأغذية' },
      currency: 'ج.م',
    });
    expect(message).toContain('*شركة الأمل لتوزيع الأغذية*');
    expect(message).toContain('VAN-261015-0012');
    expect(message).toContain('سوبرماركت المدينة');
    expect(message).toContain('[CUST-88]');
    expect(message).toContain('تحويل بنكي / إنستاباي (مرجع: IP-9988221)');
    expect(message).toContain('• لبن جهينة 1 لتر × 10 = 350.00 ج.م');
    expect(message).not.toContain('× 10 كرتونة');
    expect(message).toContain('• عصير برتقال هدية × 1 [بونص مجاني 0.00]');
    // INV-INVOICE-PARITY-BALANCE-BLOCK-1: the share line must agree with the
    // printed block — customerTotalBalance is the PRE-SALE (previous) balance,
    // so the message shows previous / current invoice / paid / current balance.
    // Compressed pairs: previous+current invoice, paid+current balance.
    expect(message).toContain('رصيد سابق: 1200.00 | فاتورة حالية: 350.00 ج.م');
    expect(message).toContain('الرصيد المستحق عليه: 1550.00');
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
    expect(html).toContain('الأصناف والقطع');
    expect(html).toContain('2 صنف  -  3');
    expect(html).not.toContain('3 وحدة');
  });

  it('renders the net total as a big boxed line (INV-INVOICE-PARITY-NET-TOTAL-1)', () => {
    const html = buildVanSaleThermalReceiptHtml(sampleReceipt, { currency: 'ج.م' });
    expect(html).toContain('total-line');
    expect(html).toContain('الإجمالي:');
    expect(html).toContain('450.00 ج.م');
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
    expect(hidden).not.toContain('مستهلك');
    expect(hidden).not.toContain('هامش');
    // Setting on: exactly as today, price + margin.
    const shown = buildVanSaleThermalReceiptHtml(pricedReceipt, { currency: 'ج.م', showConsumerPrice: true });
    expect(shown).toContain('(مستهلك 60 هامش 10)');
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
    expect(html).toContain('(مستهلك 50)');
    expect(html).not.toContain('هامش');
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

  it('share text hides internal journal/sync, address unlabelled, balance عليه/له (INV-VAN-WHATSAPP-INVOICE-POLISH)', () => {
    const synced = formatVanSaleShareMessage(
      { ...sampleReceipt, customerAddress: 'بير مجدي، شارع السوق', customerTotalBalance: 100 },
      'ج.م',
    );
    expect(synced).not.toContain('رقم القيد');
    expect(synced).not.toContain('حالة المزامنة');
    expect(synced).toContain('بير مجدي، شارع السوق');
    expect(synced).not.toContain('عنوان العميل');
    expect(synced).toContain('الرصيد المستحق عليه: 550.00');
    const inCredit = formatVanSaleShareMessage(
      { ...sampleReceipt, customerTotalBalance: -1000, paidAmount: 450 },
      'ج.م',
    );
    expect(inCredit).toContain('الرصيد الدائن له: 1000.00');
    const pending = formatVanSaleShareMessage(
      { ...sampleReceipt, saleId: -1730000000000, isOffline: true },
      'ج.م',
    );
    expect(pending).not.toContain('حالة المزامنة');
    expect(pending).not.toContain('-1730000000000');
  });

  // INV-VAN-RECEIPT-HEADER-TENANT-IDENTITY: real printed receipt
  // VAN-261223-0009 titled itself with the warehouse name and had no
  // logo/shop identity. Header must come from settings even when the
  // warehouse name differs; warehouse is a secondary line only.
  it('headers the receipt with tenant identity, logo and contact, warehouse secondary', () => {
    const settings = {
      storeName: 'محلات عماد فخري',
      brandName: 'عماد فخري للتوزيع',
      logoData: 'data:image/png;base64,LOGO',
      address: 'شارع الجمهورية، بورسعيد',
      phone: '01001234567',
      taxNumber: '123-456-789',
      printShowTaxNumber: true,
    };
    const identity = resolveVanReceiptIdentity(settings);
    expect(identity).toEqual({
      storeName: 'عماد فخري للتوزيع',
      logoData: 'data:image/png;base64,LOGO',
      address: 'شارع الجمهورية، بورسعيد',
      phone: '01001234567',
      taxNumber: '123-456-789',
    });

    const receipt: VanSaleReceiptData = {
      docNo: 'VAN-261223-0009',
      total: 125,
      paymentMethod: 'cash',
      paidAmount: 125,
      customerName: 'بقالة الأمانة',
      customerCode: 'PS-1005',
      customerPhone: '01112345005',
      repName: 'حسين',
      vehiclePlate: 'أ ب ج 1234',
      warehouseName: 'رصيد الفرع الرئيسي',
      date: '2026-12-23T20:13:02.000Z',
      items: [
        { productId: 1, name: 'باونتي', qty: 1, unitPrice: 125, unitName: 'علبة', lineTotal: 125 },
      ],
    };
    const html = buildVanSaleThermalReceiptHtml(receipt, {
      settings,
      warehouseName: 'رصيد الفرع الرئيسي',
      currency: 'ج.م',
    });
    expect(html).toContain('عماد فخري للتوزيع');
    expect(html).toContain('data:image/png;base64,LOGO');
    expect(html).toContain('شارع الجمهورية، بورسعيد');
    expect(html).toContain('01001234567');
    expect(html).toContain('الرقم الضريبي: 123-456-789');
    expect(html).toContain('المستودع');
    expect(html).toContain('رصيد الفرع الرئيسي');
    expect(html.indexOf('عماد فخري للتوزيع')).toBeLessThan(
      html.indexOf('رصيد الفرع الرئيسي'),
    );
    expect(html).not.toContain('PS-1005');
    expect(html).toContain('أ ب ج 1234');
    expect(html).toContain('1 صنف  -  1');
    expect(html).not.toContain('1 علبة');

    const lines = buildReceiptPrintLines(
      {
        companyName: identity.storeName,
        companyAddress: identity.address,
        companyPhone: identity.phone,
        logoData: identity.logoData,
        taxNumber: identity.taxNumber,
        customerCode: receipt.customerCode,
        vehiclePlate: receipt.vehiclePlate,
        warehouseName: receipt.warehouseName,
        invoiceNo: receipt.docNo,
        repName: 'حسين',
        customerName: receipt.customerName,
        customerPhone: receipt.customerPhone,
        dateStr: formatVanReceiptDateTime(receipt.date).dateTimeStr,
        items: [{ name: 'باونتي', qty: 1, unitPrice: 125, lineTotal: 125, unitName: 'علبة' }],
        subtotal: 125,
        discount: 0,
        total: 125,
        paymentMethod: 'cash',
      },
      '80mm',
    );
    expect(lines[0].imageData).toBe('data:image/png;base64,LOGO');
    const text = lines.map((line) => line.text).join('\n');
    expect(text).toContain('عماد فخري للتوزيع');
    expect(text).toContain('المستودع: رصيد الفرع الرئيسي');
    expect(text).not.toContain('(PS-1005)');
    expect(text).toContain('السيارة: أ ب ج 1234');
    expect(text).toContain('1 صنف  -  1');
    expect(text).not.toContain('1 علبة');
    // Western digits, no seconds.
    expect(text).toMatch(/رقم الفاتورة: VAN-261223-0009/);
    expect(text).toMatch(/التاريخ: \d{2}\/\d{2}\/\d{4}/);
    expect(text).not.toMatch(/[٠-٩]/);
    expect(formatVanReceiptDateTime('2026-12-23T20:13:02.000Z').dateTimeStr).not.toMatch(
      /:\d{2}:\d{2}/,
    );

    const message = formatVanSaleShareMessage(receipt, { settings, currency: 'ج.م' });
    expect(message).toContain('*عماد فخري للتوزيع*');
    expect(message).toContain('شارع الجمهورية، بورسعيد');
    expect(message).not.toContain('رصيد الفرع الرئيسي');
  });

  it('honours printShow flags and falls back without settings identity', () => {
    const identity = resolveVanReceiptIdentity({
      storeName: 'محل',
      logoData: 'data:image/png;base64,LOGO',
      phone: '0100',
      taxNumber: '999',
      printShowLogo: false,
      printShowPhone: false,
    });
    expect(identity.logoData).toBeUndefined();
    expect(identity.phone).toBeUndefined();
    // Tax number stays hidden until the owner enables it (POS default).
    expect(identity.taxNumber).toBeUndefined();
    expect(resolveVanReceiptIdentity({}).storeName).toBe('مبيعات التوزيع الميداني');
  });
  // INV-VAN-RECEIPT-POS-PRINT-SETTINGS: one general printing-settings
  // place controls cashier and van receipts (owner 2026-12-24).
  it('honours the POS printing toggles on the van sale receipt', () => {
    const receipt: VanSaleReceiptData = {
      ...sampleReceipt,
      customerAddress: 'بير مجدي، شارع السوق',
      subtotal: 500,
      discount: 50,
    };
    const off = buildVanSaleThermalReceiptHtml(receipt, {
      settings: {
        storeName: 'عماد فخري للتجارة والتوكيلات',
        vanPrintShowItemCount: false,
        printShowPiecesCount: false,
        printShowDiscountBreakdown: false,
        printShowPaymentMethod: false,
        printShowDocumentNumber: false,
        printShowDate: false,
        printShowCustomer: false,
        printShowCashier: false,
      },
      currency: 'ج.م',
    });
    expect(off).not.toContain('الأصناف والقطع');
    expect(off).not.toContain('إجمالي الخصومات');
    expect(off).not.toContain('طريقة الدفع');
    // Document number hidden; the barcode (its own toggle, still on) may
    // still encode it.
    expect(off).not.toContain('meta-line meta-document-badge');
    expect(off).not.toContain('م. حازم عبد الصمد');
    expect(off).not.toContain('سيد محمد');
    // Van-only vehicle plate survives the cashier toggle.
    expect(off).toContain('س ط أ 1234');

    const on = buildVanSaleThermalReceiptHtml(receipt, {
      settings: { storeName: 'عماد فخري للتجارة والتوكيلات' },
      currency: 'ج.م',
    });
    expect(on).toContain('فاتورة مبيعات');
    expect(on).toContain('الأصناف والقطع');
    expect(on).toContain('العميل:');
    expect(on).not.toContain('هاتف العميل:');
    expect(on).toContain('01012345678');
    expect(on).not.toContain('عنوان العميل');
    expect(on).toContain('بير مجدي، شارع السوق');
  });

  it('prints transfer numbers only when genuinely set, never the schema placeholder', () => {
    const placeholder = resolveVanReceiptPrintOptions({
      walletNumber: '01018017523',
      instapayAddress: '01018017523',
    });
    expect(placeholder.transferLines).toEqual([]);
    // +20/0020 forms of the placeholder are unset too; the owner's own
    // 522 number is genuine and prints.
    for (const variant of ['+201018017523', '00201018017523']) {
      expect(resolveVanReceiptPrintOptions({ walletNumber: variant, instapayAddress: variant }).transferLines).toEqual([]);
    }
    expect(
      resolveVanReceiptPrintOptions({ walletNumber: '01018017522' }).transferLines.join(' '),
    ).toContain('01018017522');

    const settings = {
      storeName: 'عماد فخري للتجارة والتوكيلات',
      walletNumber: '01227170089',
      walletProviderName: 'فودافون كاش',
      instapayAddress: '01096095516',
      invoiceFooter: 'شكراً لتعاملكم معنا',
    };
    const html = buildVanSaleThermalReceiptHtml(sampleReceipt, { settings, currency: 'ج.م' });
    expect(html).toContain('تحويل فودافون كاش: 01227170089');
    expect(html).toContain('تحويل إنستاباي: 01096095516');
    const message = formatVanSaleShareMessage(sampleReceipt, { settings, currency: 'ج.م' });
    expect(message).toContain('تحويل فودافون كاش: 01227170089');
    expect(message).toContain('عدد الأصناف: 2');
    // Footer toggle off hides the footer phrase.
    const noFooter = buildVanSaleThermalReceiptHtml(sampleReceipt, {
      settings: { ...settings, printShowFooter: false },
      currency: 'ج.م',
    });
    expect(noFooter).not.toContain('شكراً لتعاملكم معنا');
    // Empty invoiceFooter: no hardcoded thanks on HTML or share message;
    // small branding line stays mandatory.
    const emptyFooter = buildVanSaleThermalReceiptHtml(sampleReceipt, {
      settings: { ...settings, invoiceFooter: '' },
      currency: 'ج.م',
    });
    expect(emptyFooter).not.toContain('شكراً لتعاملكم معنا');
    expect(emptyFooter).toContain('منظومة زد لإدارة التوزيع والجملة');
    expect(
      formatVanSaleShareMessage(sampleReceipt, {
        settings: { ...settings, invoiceFooter: '' },
        currency: 'ج.م',
      }),
    ).not.toContain('شكراً لتعاملكم معنا');
  });

  it('applies the same toggles to the native/iOS print lines', () => {
    const print = resolveVanReceiptPrintOptions({
      vanPrintShowItemCount: false,
      walletNumber: '01227170089',
      walletProviderName: 'فودافون كاش',
    });
    const lines = buildReceiptPrintLines(
      {
        companyName: 'عماد فخري للتجارة والتوكيلات',
        invoiceNo: 'VAN-1',
        repName: 'حسين',
        customerName: 'بقالة الأمانة',
        customerAddress: 'بير مجدي',
        dateStr: '24/12/2026 09:30 ص',
        items: [{ name: 'باونتي', qty: 1, unitPrice: 125, lineTotal: 125, unitName: 'علبة' }],
        subtotal: 125,
        discount: 0,
        total: 125,
        paymentMethod: 'cash',
      },
      '80mm',
      { print },
    );
    const text = lines.map((line) => line.text).join('\n');
    expect(text).toContain('فاتورة مبيعات');
    expect(text).toContain('بير مجدي');
    expect(text).not.toContain('عنوان العميل:');
    expect(text).not.toContain('عدد الأصناف');
    expect(text).toContain('إجمالي القطع: 1');
    expect(text).not.toContain('1 علبة');
    expect(text).toContain('تحويل فودافون كاش: 01227170089');
  });

  // INV-VAN-PRINT-SETTINGS-SECTION: van-only toggles, default ON,
  // unchecking hides from van printing only; compressed paired lines.
  it('defaults every van print toggle on and hides each item when unchecked', () => {
    const defaults = resolveVanReceiptPrintOptions({});
    expect(defaults.showCustomerBalance).toBe(true);
    expect(defaults.showTransferNumbers).toBe(true);
    expect(defaults.showCustomerAddress).toBe(true);
    expect(defaults.showItemCount).toBe(true);
    expect(defaults.showRepVehicle).toBe(true);
    expect(defaults.showWarehouse).toBe(true);

    const receipt: VanSaleReceiptData = {
      ...sampleReceipt,
      customerAddress: 'بير مجدي، شارع السوق',
      customerTotalBalance: 1200,
      paidAmount: 0,
      warehouseName: 'مخزن بورسعيد الرئيسي',
    };
    const settings = {
      storeName: 'عماد فخري للتجارة والتوكيلات',
      walletNumber: '01227170089',
      walletProviderName: 'محفظة المحل',
      instapayAddress: 'emad@instapay',
    };
    const onHtml = buildVanSaleThermalReceiptHtml(receipt, { settings, currency: 'ج.م' });
    expect(onHtml).toContain('كشف حساب العميل');
    expect(onHtml).toContain('تحويل محفظة المحل: 01227170089');
    expect(onHtml).toContain('تحويل إنستاباي: emad@instapay');
    expect(onHtml).toContain('بير مجدي، شارع السوق');
    expect(onHtml).toContain('الأصناف والقطع');
    expect(onHtml).toContain('س ط أ 1234');
    expect(onHtml).toContain('مخزن بورسعيد الرئيسي');

    const offHtml = buildVanSaleThermalReceiptHtml(receipt, {
      settings: {
        ...settings,
        vanPrintShowCustomerBalance: false,
        vanPrintShowTransferNumbers: false,
        vanPrintShowCustomerAddress: false,
        vanPrintShowItemCount: false,
        vanPrintShowRepVehicle: false,
        vanPrintShowWarehouse: false,
      },
      currency: 'ج.م',
    });
    expect(offHtml).not.toContain('كشف حساب العميل');
    expect(offHtml).not.toContain('01227170089');
    expect(offHtml).not.toContain('emad@instapay');
    expect(offHtml).not.toContain('بير مجدي، شارع السوق');
    expect(offHtml).not.toContain('الأصناف والقطع');
    expect(offHtml).not.toContain('س ط أ 1234');
    expect(offHtml).not.toContain('مخزن بورسعيد الرئيسي');
    // Total quantity (general toggle) still prints.
    expect(offHtml).toContain('إجمالي القطع');

    const offMessage = formatVanSaleShareMessage(receipt, {
      settings: {
        ...settings,
        vanPrintShowCustomerBalance: false,
        vanPrintShowTransferNumbers: false,
        vanPrintShowCustomerAddress: false,
        vanPrintShowItemCount: false,
        vanPrintShowRepVehicle: false,
      },
      currency: 'ج.م',
    });
    expect(offMessage).not.toContain('رصيد سابق');
    expect(offMessage).not.toContain('01227170089');
    expect(offMessage).not.toContain('بير مجدي، شارع السوق');
    expect(offMessage).not.toContain('عدد الأصناف');
    expect(offMessage).not.toContain('س ط أ 1234');

    // The general item-count toggle governs the cashier receipt only:
    // turning it off alone must NOT hide the van item count.
    const generalOff = buildVanSaleThermalReceiptHtml(receipt, {
      settings: { ...settings, printShowItemCount: false },
      currency: 'ج.م',
    });
    expect(generalOff).toContain('الأصناف والقطع');
  });

  it('pairs short facts on one line and stacks them on 58mm when they overflow', () => {
    expect(pairVanReceiptLines('رصيد سابق: 1200.00', 'فاتورة حالية: 450.00 ج.م', 48)).toEqual([
      'رصيد سابق: 1200.00 | فاتورة حالية: 450.00 ج.م',
    ]);
    expect(
      pairVanReceiptLines('العميل: سوبرماركت المدينة الكبير', 'المندوب: حسين محمد', 32),
    ).toEqual(['العميل: سوبرماركت المدينة الكبير', 'المندوب: حسين محمد']);
    expect(pairVanReceiptLines('', 'السيارة: أ ب ج 1234', 32)).toEqual([
      'السيارة: أ ب ج 1234',
    ]);

    // Native/iOS lines carry the same pairs and the same toggles.
    const print = resolveVanReceiptPrintOptions({
      posReceiptTheme: 'ultra-compact',
      vanPrintShowCustomerBalance: false,
      vanPrintShowRepVehicle: false,
      vanPrintShowWarehouse: false,
      vanPrintShowCustomerAddress: false,
    });
    const lines = buildReceiptPrintLines(
      {
        companyName: 'عماد فخري للتجارة والتوكيلات',
        invoiceNo: 'VAN-2',
        repName: 'حسين',
        vehiclePlate: 'أ ب ج 1234',
        warehouseName: 'مخزن بورسعيد الرئيسي',
        customerName: 'بقالة الأمانة',
        customerPhone: '01112345005',
        customerAddress: 'بير مجدي',
        customerTotalBalance: 1200,
        dateStr: '24/12/2026 09:30 ص',
        items: [{ name: 'باونتي', qty: 1, unitPrice: 125, lineTotal: 125, unitName: 'علبة' }],
        subtotal: 125,
        discount: 0,
        total: 125,
        paymentMethod: 'credit',
      },
      '80mm',
      { print },
    );
    const text = lines.map((line) => line.text).join('\n');
    expect(text).toContain('نوع المستند: فاتورة مبيعات | رقم الفاتورة: VAN-2');
    expect(text).toContain('التاريخ: 24/12/2026 09:30 ص | المندوب: حسين');
    expect(text).toContain('العميل: بقالة الأمانة | 01112345005');
    expect(text).not.toContain('هاتف العميل:');
    expect(text).not.toContain('كشف حساب العميل');
    expect(text).not.toContain('أ ب ج 1234');
    expect(text).not.toContain('مخزن بورسعيد الرئيسي');
    expect(text).not.toContain('عنوان العميل: بير مجدي');
  });

  it('offline/unsynced sale prints the management-review line with the balance statement (HTML, WhatsApp, native/iOS lines); online prints none', () => {
    const offline = { ...sampleReceipt, isOffline: true, customerTotalBalance: 1200 };
    const online = { ...sampleReceipt, isOffline: false, customerTotalBalance: 1200 };

    expect(vanOfflineBalanceReviewLine(offline)).toBe(VAN_OFFLINE_BALANCE_REVIEW_LINE);
    expect(vanOfflineBalanceReviewLine(online)).toBeNull();
    expect(vanOfflineBalanceReviewLine({})).toBeNull();

    const offlineHtml = buildVanSaleThermalReceiptHtml(offline, { currency: 'ج.م' });
    expect(offlineHtml).toContain('كشف حساب العميل');
    expect(offlineHtml).toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);
    const onlineHtml = buildVanSaleThermalReceiptHtml(online, { currency: 'ج.م' });
    expect(onlineHtml).toContain('كشف حساب العميل');
    expect(onlineHtml).not.toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);

    // No balance statement known: the review line has nothing to
    // qualify and stays off the paper.
    const offlineNoBalance = buildVanSaleThermalReceiptHtml(
      { ...sampleReceipt, isOffline: true },
      { currency: 'ج.م' },
    );
    expect(offlineNoBalance).not.toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);

    expect(formatVanSaleShareMessage(offline, 'ج.م')).toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);
    expect(formatVanSaleShareMessage(online, 'ج.م')).not.toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);

    const nativeData = {
      companyName: 'شركة التوزيع المتحدة',
      invoiceNo: 'VAN-OFF-1',
      repName: 'سيد محمد',
      customerName: 'عماد فخرى',
      customerTotalBalance: 1200,
      dateStr: '24/12/2026 09:30 ص',
      items: [{ name: 'شاي', qty: 1, unitPrice: 50, lineTotal: 50 }],
      subtotal: 50,
      discount: 0,
      total: 50,
      paymentMethod: 'credit',
    };
    const offlineLines = buildReceiptPrintLines({ ...nativeData, isOffline: true }, '80mm')
      .map((line) => line.text)
      .join('\n');
    expect(offlineLines).toContain('كشف حساب العميل');
    expect(offlineLines).toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);
    const onlineLines = buildReceiptPrintLines({ ...nativeData, isOffline: false }, '80mm')
      .map((line) => line.text)
      .join('\n');
    expect(onlineLines).not.toContain(VAN_OFFLINE_BALANCE_REVIEW_LINE);
  });

  // INV-VAN-RECEIPT-THEME: van receipt honours posReceiptTheme.
  it('resolves theme from settings, classic by default', () => {
    expect(resolveVanReceiptPrintOptions({}).theme).toBe('classic');
    expect(resolveVanReceiptPrintOptions({ posReceiptTheme: 'boxed' }).theme).toBe('boxed');
    expect(resolveVanReceiptPrintOptions({ posReceiptTheme: 'ultra-compact' }).theme).toBe('ultra-compact');
    expect(resolveVanReceiptPrintOptions({ posReceiptTheme: 'weird' }).theme).toBe('classic');
  });

  it('ultra-compact html is tighter and unboxed, boxed html frames sections', () => {
    const ultra = buildVanSaleThermalReceiptHtml(sampleReceipt, {
      settings: { storeName: 'محل', posReceiptTheme: 'ultra-compact' }, currency: 'ج.م',
    });
    expect(ultra).toContain('receipt-theme-ultra-compact');
    expect(ultra).toContain('.receipt-theme-ultra-compact .invoice-card { padding: 1px 0; border: none;');
    const boxed = buildVanSaleThermalReceiptHtml(sampleReceipt, {
      settings: { storeName: 'محل', posReceiptTheme: 'boxed' }, currency: 'ج.م',
    });
    expect(boxed).toContain('receipt-theme-boxed');
    expect(boxed).toContain('.receipt-theme-boxed .invoice-card { border: 1px solid #000;');
    expect(boxed).toContain('.receipt-theme-boxed .invoice-items-table th { background: #000; color: #fff; }');
    const classic = buildVanSaleThermalReceiptHtml(sampleReceipt, {
      settings: { storeName: 'محل' }, currency: 'ج.م',
    });
    expect(classic).toContain('receipt-theme-classic');
    // POS cashier template structure + paired meta compression.
    for (const html of [ultra, boxed, classic]) {
      expect(html).toContain('invoice-store-card');
      expect(html).toContain('invoice-meta-panel');
      expect(html).toContain('meta-pair-row');
      expect(html).toContain('invoice-items-table');
      expect(html).toContain('invoice-totals-card');
      expect(html).toContain('فاتورة مبيعات');
    }
  });

  // INV-VAN-RECEIPT-POS-TEMPLATE: HTML (POS engine) and native lines
  // (shared section model) carry the same sections in the same order.
  it('html and native lines share section order and van extras', () => {
    const receipt: VanSaleReceiptData = {
      ...sampleReceipt,
      customerTotalBalance: 1200,
      warehouseName: 'مخزن بورسعيد الرئيسي',
    };
    const settings = {
      storeName: 'عماد فخري للتجارة والتوكيلات',
      walletNumber: '01227170089',
      walletProviderName: 'فودافون كاش',
    };
    const html = buildVanSaleThermalReceiptHtml(receipt, { settings, currency: 'ج.م' });
    const lines = buildReceiptPrintLines(
      {
        companyName: settings.storeName,
        invoiceNo: receipt.docNo,
        repName: receipt.repName || '',
        customerName: receipt.customerName,
        customerCode: receipt.customerCode,
        customerPhone: receipt.customerPhone,
        vehiclePlate: receipt.vehiclePlate,
        warehouseName: receipt.warehouseName,
        customerTotalBalance: 1200,
        dateStr: '24/12/2026 09:30 ص',
        items: (receipt.items || []).map((it) => ({ name: it.name, qty: it.qty, unitName: it.unitName, unitPrice: it.unitPrice, lineTotal: it.lineTotal || 0 })),
        subtotal: 450,
        discount: 0,
        total: 450,
        paymentMethod: 'credit',
      },
      '80mm',
      { print: resolveVanReceiptPrintOptions(settings) },
    ).map((line) => line.text).join('\n');
    for (const marker of ['عماد فخري للتجارة والتوكيلات', 'فاتورة مبيعات', 'شاي العروسة 250جم', 'كشف حساب العميل', 'تحويل فودافون كاش: 01227170089', 'منظومة زد لإدارة التوزيع والجملة']) {
      expect(html).toContain(marker);
      expect(lines).toContain(marker);
    }
    expect(html.indexOf('invoice-items-table')).toBeLessThan(html.indexOf('كشف حساب العميل'));
    expect(lines.indexOf('شاي العروسة')).toBeLessThan(lines.indexOf('كشف حساب العميل'));
  });

  // INV-VAN-BLUETOOTH-POS-ENGINE: Bluetooth lines come from the POS
  // document model; boxed frames sections; warehouse toggle off
  // (boolean or string) hides the warehouse line.
  it('bluetooth lines from POS engine: boxed frames, warehouse toggle off hides', () => {
    const receipt: VanSaleReceiptData = { ...sampleReceipt, warehouseName: 'رصيد الفرع الرئيسي', customerTotalBalance: 0 };
    const settings = {
      storeName: 'عماد فخري للتجارة والتوكيلات',
      posReceiptTheme: 'boxed' as const,
      vanPrintShowWarehouse: 'false' as unknown as boolean,
    };
    const lines = buildVanReceiptPrintLinesFromPosEngine(receipt, '80mm', { settings, warehouseName: 'رصيد الفرع الرئيسي' });
    const text = lines.map((l) => l.text).join('\n');
    expect(text).toContain('+----------------------------------------------+');
    expect(text).toContain('عماد فخري للتجارة والتوكيلات');
    expect(text).toContain('فاتورة مبيعات');
    expect(text).not.toContain('رصيد الفرع الرئيسي');
    const shown = buildVanReceiptPrintLinesFromPosEngine(receipt, '80mm', {
      settings: { ...settings, vanPrintShowWarehouse: true },
      warehouseName: 'رصيد الفرع الرئيسي',
    }).map((l) => l.text).join('\n');
    expect(shown).toContain('رصيد الفرع الرئيسي');

    // General printShowLocation OFF also hides the warehouse everywhere (HTML + Bluetooth lines).
    const locationOffSettings = {
      storeName: 'عماد فخري للتجارة والتوكيلات',
      posReceiptTheme: 'boxed' as const,
      printShowLocation: 'false' as unknown as boolean,
      vanPrintShowWarehouse: true,
    };
    expect(
      buildVanSaleThermalReceiptHtml(receipt, { settings: locationOffSettings, warehouseName: 'رصيد الفرع الرئيسي' }),
    ).not.toContain('رصيد الفرع الرئيسي');
    expect(
      buildVanReceiptPrintLinesFromPosEngine(receipt, '80mm', {
        settings: locationOffSettings,
        warehouseName: 'رصيد الفرع الرئيسي',
      }).map((l) => l.text).join('\n'),
    ).not.toContain('رصيد الفرع الرئيسي');
  });

  it('omits redundant «تفقيط الطرود» card when cartonsCount is 0 and item/piece count is already shown, while keeping it when cartons exist (INV-VAN-PRINT-CLARITY-AND-OFFLINE-CREDIT)', () => {
    const pieceOnly: VanSaleReceiptData = {
      ...sampleReceipt,
      packagingBreakdown: { cartonsCount: 0, piecesCount: 2, itemsCount: 2 },
    };
    const htmlPieceOnly = buildVanSaleThermalReceiptHtml(pieceOnly, {
      settings: { storeName: 'عماد فخري للتجارة والتوكيلات', posReceiptTheme: 'boxed' },
    });
    expect(htmlPieceOnly).toContain('الأصناف والقطع');
    expect(htmlPieceOnly).not.toContain('تفقيط الطرود');

    const withCartons: VanSaleReceiptData = {
      ...sampleReceipt,
      packagingBreakdown: { cartonsCount: 2, piecesCount: 4, itemsCount: 2 },
    };
    const htmlWithCartons = buildVanSaleThermalReceiptHtml(withCartons, {
      settings: { storeName: 'عماد فخري للتجارة والتوكيلات', posReceiptTheme: 'boxed' },
    });
    expect(htmlWithCartons).toContain('تفقيط الطرود');
    expect(htmlWithCartons).toContain('2 كرتونة');
  });
});
