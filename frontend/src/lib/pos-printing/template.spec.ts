import { describe, it, expect, vi } from 'vitest';

vi.mock('@/lib/browser', () => ({
  escapeHtml: (str: string) => str,
}));

import { formatReceiptQuantity, buildReceiptDocument, getInvoiceStyles } from './template';

describe('Receipt Printing formatReceiptQuantity', () => {
  const englishSettings = { printNumberFormat: 'english' as const };

  it('should format zero correctly', () => {
    expect(formatReceiptQuantity(0, englishSettings)).toBe('0');
  });

  it('should format exact fractional quantities without rounding (up to 3 decimals)', () => {
    expect(formatReceiptQuantity(0.135, englishSettings)).toBe('0.135');
    expect(formatReceiptQuantity(1.575, englishSettings)).toBe('1.575');
    expect(formatReceiptQuantity(1.5, englishSettings)).toBe('1.5');
    expect(formatReceiptQuantity(0.5, englishSettings)).toBe('0.5');
  });

  it('should format whole numbers without decimal zeros', () => {
    expect(formatReceiptQuantity(3, englishSettings)).toBe('3');
    expect(formatReceiptQuantity(3.000, englishSettings)).toBe('3');
  });

  it('should handle invalid or missing values gracefully', () => {
    expect(formatReceiptQuantity(null as any, englishSettings)).toBe('0');
    expect(formatReceiptQuantity(undefined as any, englishSettings)).toBe('0');
    expect(formatReceiptQuantity(NaN, englishSettings)).toBe('0');
  });

  it('should format with Arabic locale when configured', () => {
    const settings = { printNumberFormat: 'arabic' as const };
    const res = formatReceiptQuantity(1.575, settings);
    expect(res).toBeDefined();
  });
});

describe('Receipt Printing Payment QR Section', () => {
  const baseOptions = {
    documentLabel: 'فاتورة ضريبية',
    documentNumber: 'INV-261017-0001',
    items: [{ name: 'زعفران أصلي', qty: 2, price: 150, total: 300 }],
    subtotal: 300,
    discount: 0,
    taxAmount: 0,
    total: 300,
  };

  it('should NOT render payment QR by default when printPaymentQrOnReceipt is false', () => {
    const doc = buildReceiptDocument({
      ...baseOptions,
      settings: {
        printPaymentQrOnReceipt: false,
        instapayAddress: '01018017523',
      },
    });
    expect(doc.html).not.toContain('invoice-payment-qr-card');
  });

  it('should render InstaPay QR on receipt when printPaymentQrOnReceipt is true', () => {
    const doc = buildReceiptDocument({
      ...baseOptions,
      payments: [{ paymentChannel: 'instapay', amount: 300 }],
      settings: {
        printPaymentQrOnReceipt: true,
        instapayAddress: '01001234567',
      },
    });
    expect(doc.html).toContain('invoice-payment-qr-card');
    expect(doc.html).toContain('انستاباي');
    expect(doc.html).toContain('01001234567');
    expect(doc.html).toContain('<svg');
  });

  it('should render Mobile Wallet QR on receipt when wallet payment is selected', () => {
    const doc = buildReceiptDocument({
      ...baseOptions,
      payments: [{ paymentChannel: 'wallet', amount: 300 }],
      settings: {
        printPaymentQrOnReceipt: true,
        walletNumber: '01001234567',
        walletProviderName: 'فودافون كاش',
      },
    });
    expect(doc.html).toContain('invoice-payment-qr-card');
    expect(doc.html).toContain('فودافون كاش');
    expect(doc.html).toContain('01001234567');
  });

  it('never prints the seeded placeholder transfer number on the POS receipt', () => {
    for (const placeholder of ['01018017523', '+201018017523', '00201018017523']) {
      const insta = buildReceiptDocument({
        ...baseOptions,
        payments: [{ paymentChannel: 'instapay', amount: 300 }],
        settings: { printPaymentQrOnReceipt: true, instapayAddress: placeholder },
      });
      expect(insta.html).not.toContain('invoice-payment-qr-card');
      expect(insta.html).not.toContain(placeholder);

      const wallet = buildReceiptDocument({
        ...baseOptions,
        payments: [{ paymentChannel: 'wallet', amount: 300 }],
        settings: {
          printPaymentQrOnReceipt: true,
          walletNumber: placeholder,
          walletProviderName: 'فودافون كاش',
        },
      });
      expect(wallet.html).not.toContain('invoice-payment-qr-card');
      expect(wallet.html).not.toContain(placeholder);
    }
    const unset = buildReceiptDocument({
      ...baseOptions,
      payments: [{ paymentChannel: 'instapay', amount: 300 }],
      settings: { printPaymentQrOnReceipt: true },
    });
    expect(unset.html).not.toContain('invoice-payment-qr-card');
    expect(unset.html).not.toContain('0101801752');
  });

  it('should render bilingual English item name when printBilingualItemNames is true', () => {
    const doc = buildReceiptDocument({
      ...baseOptions,
      items: [
        { name: 'برجر دجاج', nameEn: 'Chicken Burger', qty: 1, price: 100, total: 100 },
      ],
      settings: {
        printBilingualItemNames: true,
      },
    });
    expect(doc.html).toContain('برجر دجاج');
    expect(doc.html).toContain('Chicken Burger');
    expect(doc.html).toContain('item-name-en');
  });
  it('should render item modifiers as inline badges without repeating [إضافة]', () => {
    const doc = buildReceiptDocument({
      ...baseOptions,
      items: [
        {
          name: 'حواوشي سجق',
          qty: 1,
          price: 40,
          total: 50,
          modifiers: [
            { name: 'جبنه', price: 10, qty: 1 },
            { name: 'بطه', price: 0, qty: 3 },
          ],
        },
      ],
    });
    expect(doc.html).not.toContain('[إضافة]');
    expect(doc.html).toContain('+ جبنه');
    expect(doc.html).toContain('+ بطه (×3)');
    expect(doc.html).toContain('item-modifiers');
  });
  it('keeps every invoice table header white on the black header bar (INV-INVOICE-PRINT-HEADER-WHITE)', () => {
    for (const compact of [false, true]) {
      const styles = getInvoiceStyles(compact);
      expect(styles).toMatch(/\.invoice-items-table th \{[^}]*background: #000;[^}]*color: #fff;/);
      expect(styles).not.toMatch(/\.invoice-items-table \.(?:index|name|unit|qty|price|total)-th \{[^}]*color: #000;/);
    }
  });
  it('should render the duplicate-copy banner when isReprint is true', () => {
    const doc = buildReceiptDocument({ ...baseOptions, isReprint: true });
    expect(doc.html).toContain('receipt-reprint-banner');
    expect(doc.html).toContain('*** نسخة مكررة - REPRINT ***');
  });
  it('should omit the duplicate-copy banner when isReprint is not set', () => {
    const doc = buildReceiptDocument({ ...baseOptions });
    expect(doc.html).not.toContain('receipt-reprint-banner');
    expect(doc.html).not.toContain('*** نسخة مكررة - REPRINT ***');
  });
});

describe('Receipt Printing A4 invoice parity (Quick Sell)', () => {
  const a4Options = {
    pageSize: 'a4' as const,
    documentLabel: 'فاتورة بيع',
    documentNumber: 'INV-261201-0001',
    subtotal: 4170,
    discount: 0,
    taxAmount: 0,
    total: 4170,
    paidAmount: 0,
    paymentType: 'credit',
  };

  it('shows item code and type columns on A4 when the sale carries them (INV-INVOICE-PARITY-A4-ITEM-CODE-1)', () => {
    const doc = buildReceiptDocument({
      ...a4Options,
      items: [
        { name: 'شاي العروسة 250جم', productCode: '1001', categoryName: 'مواد غذائية', qty: 10, price: 50, total: 500 },
        { name: 'سكر أبيض 1كجم', productCode: '1002', categoryName: 'مواد غذائية', qty: 40, price: 91.75, total: 3670 },
      ],
    });
    expect(doc.html).toContain('كود الصنف');
    expect(doc.html).toContain('1001');
    expect(doc.html).toContain('1002');
    expect(doc.html).toContain('النوع');
    expect(doc.html).toContain('مواد غذائية');
  });

  it('omits the code and type columns when no item carries them (INV-INVOICE-PARITY-A4-ITEM-CODE-1)', () => {
    const doc = buildReceiptDocument({
      ...a4Options,
      items: [{ name: 'خدمة توصيل', qty: 1, price: 50, total: 50 }],
    });
    expect(doc.html).not.toContain('كود الصنف');
    expect(doc.html).not.toContain('النوع');
  });

  it('does not add code or type columns on the compact receipt (INV-INVOICE-PARITY-A4-ITEM-CODE-1)', () => {
    const doc = buildReceiptDocument({
      ...a4Options,
      pageSize: 'receipt' as const,
      items: [
        { name: 'شاي العروسة 250جم', productCode: '1001', categoryName: 'مواد غذائية', qty: 10, price: 50, total: 500 },
      ],
    });
    expect(doc.html).not.toContain('كود الصنف');
    expect(doc.html).not.toContain('1001');
  });

  it('prints the amount in words on A4 (INV-INVOICE-PARITY-AMOUNT-IN-WORDS-1)', () => {
    const doc = buildReceiptDocument({
      ...a4Options,
      items: [{ name: 'شاي العروسة 250جم', qty: 10, price: 417, total: 4170 }],
    });
    expect(doc.html).toContain('المبلغ كتابة:');
    expect(doc.html).toContain('أربعة آلاف ومائة وسبعون جنيه مصري فقط لا غير');
  });

  it('does not print the amount in words on the compact receipt (INV-INVOICE-PARITY-AMOUNT-IN-WORDS-1)', () => {
    const doc = buildReceiptDocument({
      ...a4Options,
      pageSize: 'receipt' as const,
      items: [{ name: 'شاي العروسة 250جم', qty: 10, price: 417, total: 4170 }],
    });
    expect(doc.html).not.toContain('المبلغ كتابة:');
    expect(doc.html).not.toContain('فقط لا غير');
  });

  it('shows this invoice paid and remaining, but no account balance block (INV-INVOICE-PARITY-A4-BALANCE-GAP-1)', () => {
    // The Sale object carries no customer account balance (it is
    // ledger-derived from customer_ledger, not a stored field), so the
    // A4 can only settle THIS invoice: total / paid / remaining. The
    // previous/current account balance block is a recorded gap, not
    // a hidden field — this test pins that the A4 does not invent it.
    const doc = buildReceiptDocument({
      ...a4Options,
      paymentType: 'credit',
      items: [{ name: 'شاي العروسة 250جم', qty: 10, price: 417, total: 4170 }],
    });
    expect(doc.html).toContain('المتبقي على العميل:');
    expect(doc.html).not.toContain('رصيد سابق');
    expect(doc.html).not.toContain('الرصيد الحالي');
  });

  it('Wave 3 #20: prints customer previous & current balance block on A4 when ledger balances are supplied', () => {
    const doc = buildReceiptDocument({
      ...a4Options,
      paymentType: 'credit',
      customerPreviousBalance: 1200,
      customerCurrentBalance: 5370,
      items: [{ name: 'شاي العروسة 250جم', qty: 10, price: 417, total: 4170 }],
    });
    expect(doc.html).toContain('receipt-customer-balance-block');
    expect(doc.html).toContain('الرصيد السابق');
    expect(doc.html).toContain('الرصيد الحالي');
  });

  // INV-VAN-RECEIPT-POS-TEMPLATE: additive hooks for the van receipt;
  // POS callers passing none render the classic single-column meta,
  // default footer and bare quantity exactly as before.
  it('paired meta, extra rows/sections, unit qty and footer override are opt-in', () => {
    const base = {
      documentLabel: 'فاتورة مبيعات',
      documentNumber: 'VAN-1',
      pageSize: 'receipt' as const,
      settings: { printNumberFormat: 'english' as const },
      items: [{ name: 'باونتي', qty: 1, unitName: 'علبة', price: 125, total: 125 }],
      subtotal: 125,
      discount: 0,
      taxAmount: 0,
      total: 125,
    };
    const plain = buildReceiptDocument(base);
    expect(plain.html).not.toContain('meta-pair-row');
    expect(plain.html).not.toContain('1علبة');
    expect(plain.html).toContain('يرجى الاحتفاظ بالفاتورة');
    const van = buildReceiptDocument({
      ...base,
      metaPaired: true,
      extraMetaRows: [{ label: 'المندوب', value: 'حسين' }],
      extraSectionsHtml: '<section>كشف حساب العميل</section>',
      footerOverride: null,
      compactQtyUnitInline: true,
      piecesUnitLabel: 'علبة',
    });
    expect(van.html).toContain('meta-pair-row');
    expect(van.html).toContain('المندوب');
    expect(van.html).toContain('كشف حساب العميل');
    expect(van.html).toContain('1 علبة');
    expect(van.html).toContain('1 صنف  -  1 علبة');
    expect(van.html).not.toContain('يرجى الاحتفاظ بالفاتورة');
  });

  // INV-VAN-RECEIPT-UNIFIED-POS-MODEL: buildReceiptDocument returns a complete
  // canonical PosReceiptDocumentModel (store, metaRows, items, totalsRows,
  // extraSections, barcodePayload, footerText) and coerces string "false"/"0"
  // print toggles identically for Cashier and Van.
  it('returns complete canonical PosReceiptDocumentModel and coerces string "false" toggles', () => {
    const doc = buildReceiptDocument({
      documentLabel: 'فاتورة مبيعات',
      documentNumber: 'VAN-261224-0007',
      pageSize: 'receipt',
      settings: {
        storeName: 'عماد فخري للتوزيع',
        phone: '01001234567',
        posReceiptTheme: 'boxed',
        printShowLocation: 'false' as unknown as boolean,
        printShowInvoiceBarcode: '0' as unknown as boolean,
        printShowFooter: true,
        invoiceFooter: 'نشكركم على زيارتكم',
      },
      customerName: 'بقالة النور',
      customerAddress: 'بير مجدي',
      items: [{ name: 'شاي', qty: 2, unitName: 'علبة', price: 50, total: 100 }],
      subtotal: 100,
      discount: 0,
      taxAmount: 0,
      total: 100,
      metaPaired: true,
      extraSections: [
        {
          kind: 'balance-box',
          title: 'كشف حساب العميل',
          rows: [
            { leftLabel: 'رصيد سابق', leftValue: '200.00', rightLabel: 'فاتورة حالية', rightValue: '100.00' },
          ],
        },
      ],
    });
    expect(doc.model.theme).toBe('boxed');
    expect(doc.model.store.name).toBe('عماد فخري للتوزيع');
    expect(doc.model.store.phone).toBe('01001234567');
    expect(doc.model.metaRows.some((r) => r.label === 'المخزن')).toBe(false);
    expect(doc.model.metaRows.some((r) => r.label === 'عنوان العميل' && r.value === 'بير مجدي')).toBe(true);
    expect(doc.model.barcodePayload).toBeUndefined();
    expect(doc.model.footerText).toBe('نشكركم على زيارتكم');
    expect(doc.model.extraSections).toHaveLength(1);
    expect(doc.html).toContain('كشف حساب العميل');
    expect(doc.html).not.toContain('invoice-barcode-card');
  });
});

describe("POS overpayment snapshot print (INV-POS-OVERPAYMENT-ACCOUNT-ALLOCATION)", () => {
  const snapshot = {
    version: 1 as const,
    disposition: "account" as const,
    priorBalance: 500,
    priorStoreCredit: 0,
    invoiceTotal: 2000,
    paidNow: 3000,
    storeCreditUsed: 0,
    appliedToInvoice: 2000,
    appliedToPriorBalance: 500,
    newStoreCredit: 500,
    accountExcess: 1000,
    cashChange: 0,
    endingBalance: 0,
    endingStoreCredit: 500,
  };
  const base = {
    documentLabel: "فاتورة بيع",
    documentNumber: "S-1",
    items: [{ name: "صنف", qty: 1, price: 2000, total: 2000 }],
    subtotal: 2000,
    discount: 0,
    taxAmount: 0,
    total: 2000,
    paidAmount: 2000,
    tenderedAmount: 3000,
    changeAmount: 0,
    paymentType: "cash",
    customerBalanceSnapshot: snapshot,
  };

  it("prints the frozen snapshot block on A4 and thermal alike", () => {
    for (const pageSize of ["a4", "receipt"] as const) {
      const doc = buildReceiptDocument({ ...base, pageSize });
      for (const label of [
        "الحساب السابق عليه",
        "قيمة الفاتورة",
        "المدفوع الآن",
        "سدد من الفاتورة",
        "خصم من الحساب القديم",
        "دفعة مقدمة جديدة",
        "مرحل لحساب العميل",
        "المتبقي له",
      ]) {
        expect(doc.html).toContain(label);
      }
      expect(doc.html).not.toContain("الباقي نقدًا للعميل");
      // Structured model rows carry the block to thermal canvas/PDF.
      const labels = doc.model.totalsRows.map((row) => row.label);
      expect(labels).toContain("مرحل لحساب العميل");
      expect(labels).toContain("المتبقي له");
    }
  });

  it("labels a prior store credit as له, never a bare previous 0", () => {
    const doc = buildReceiptDocument({
      ...base,
      pageSize: "receipt" as const,
      customerBalanceSnapshot: {
        ...snapshot,
        disposition: "change" as const,
        priorBalance: 0,
        priorStoreCredit: 2000,
        invoiceTotal: 3000,
        paidNow: 1000,
        storeCreditUsed: 2000,
        appliedToInvoice: 1000,
        appliedToPriorBalance: 0,
        newStoreCredit: 0,
        accountExcess: 0,
        endingBalance: 0,
        endingStoreCredit: 0,
      },
    });
    const labels = doc.model.totalsRows.map((row) => row.label);
    expect(labels).toContain("الحساب السابق له");
    expect(labels).not.toContain("الحساب السابق عليه");
    expect(doc.html).toContain("الحساب السابق له");
  });

  it("cancelled print shows the whole retained tender kept on account", () => {
    const doc = buildReceiptDocument({
      ...base,
      pageSize: "receipt" as const,
      customerBalanceSnapshot: {
        ...snapshot,
        cancelledReallocation: {
          appliedToPriorBalance: 0,
          newStoreCredit: 2000,
          endingBalance: 0,
          endingStoreCredit: 2500,
        },
        cancelled: {
          keptOnAccountAmount: 3000,
          endingBalance: 0,
          endingStoreCredit: 2500,
        },
      },
    });
    const keptRow = doc.model.totalsRows.find((row) =>
      row.label.includes("المدفوع باقٍ في حساب العميل"),
    );
    expect(keptRow?.value).toMatch(/3,000|٣٬٠٠٠/);
    expect(doc.html).toContain("المدفوع باقٍ في حساب العميل");
  });

  it("printShowCustomerBalance=false hides the snapshot block", () => {
    const doc = buildReceiptDocument({
      ...base,
      pageSize: "receipt" as const,
      settings: { printShowCustomerBalance: false } as never,
    });
    expect(doc.html).not.toContain("مرحل لحساب العميل");
    expect(doc.model.totalsRows.map((row) => row.label)).not.toContain(
      "الحساب السابق عليه",
    );
  });
});
