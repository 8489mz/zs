import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildReceiptDocument } from './template';
import {
  renderPosReceiptModelToCanvas,
  THERMAL_MODEL_METRICS,
} from './model-thermal-canvas';
import {
  buildVanSalePosDocument,
  buildVanReceiptPrintLinesFromPosEngine,
  type VanSaleReceiptData,
} from '@/features/delivery-reps/utils/van-sales-receipt.utils';
import { renderReceiptLinesToCanvas } from '@/features/delivery-reps/utils/ios-thermal-share.util';

interface MockCanvasCtx {
  font: string;
  fillStyle: string;
  strokeStyle: string;
  direction: string;
  textAlign: string;
  textBaseline: string;
  lineWidth: number;
  measureText: ReturnType<typeof vi.fn>;
  fillRect: ReturnType<typeof vi.fn>;
  strokeRect: ReturnType<typeof vi.fn>;
  fillText: ReturnType<typeof vi.fn>;
  beginPath: ReturnType<typeof vi.fn>;
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  stroke: ReturnType<typeof vi.fn>;
  setLineDash: ReturnType<typeof vi.fn>;
  drawImage: ReturnType<typeof vi.fn>;
  fillTextColors: Array<{ text: string; fillStyle: string; font: string }>;
  fillRectCalls: Array<{ x: number, y: number, w: number, h: number, fillStyle: string }>;
}

function makeMockCtx(): MockCanvasCtx {
  const fillTextColors: Array<{ text: string; fillStyle: string; font: string }> = [];
  const fillRectCalls: Array<{ x: number; y: number; w: number; h: number; fillStyle: string }> = [];
  const ctx: MockCanvasCtx = {
    font: '',
    fillStyle: '#000000',
    strokeStyle: '#000000',
    direction: '',
    textAlign: '',
    textBaseline: '',
    lineWidth: 1,
    measureText: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    fillText: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
    drawImage: vi.fn(),
    fillTextColors,
    fillRectCalls,
  };
  ctx.measureText = vi.fn((text: string) => {
    const size = Number(/(\d+)px/.exec(ctx.font)?.[1] ?? 18);
    return { width: text.length * size * 0.48 };
  }) as MockCanvasCtx['measureText'];
  ctx.fillText = vi.fn((text: string) => {
    fillTextColors.push({ text, fillStyle: ctx.fillStyle, font: ctx.font });
  }) as MockCanvasCtx['fillText'];
  ctx.fillRect = vi.fn((x: number, y: number, w: number, h: number) => {
    fillRectCalls.push({ x, y, w, h, fillStyle: ctx.fillStyle });
  }) as MockCanvasCtx['fillRect'];
  return ctx;
}

function attachMockCanvas(ctx: MockCanvasCtx): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
}

const sampleVanReceipt: VanSaleReceiptData = {
  docNo: 'VAN-261224-0042',
  total: 450,
  subtotal: 500,
  discount: 50,
  paymentMethod: 'credit',
  paidAmount: 100,
  customerName: 'سوبرماركت النور',
  customerCode: 'PS-1009',
  customerPhone: '01012345678',
  customerAddress: 'شارع الجمهورية، بورسعيد',
  customerTotalBalance: 1200,
  repName: 'محسن',
  vehiclePlate: 'س ط أ 1234',
  warehouseName: 'رصيد الفرع الرئيسي',
  isOffline: true,
  items: [
    { productId: 1, name: 'شاي العروسة 250جم', qty: 1, unitName: 'علبة', unitPrice: 50, lineTotal: 50 },
    { productId: 2, name: 'سكر أبيض 1كجم', qty: 2, unitName: 'كيس', unitPrice: 200, lineTotal: 400 },
  ],
};

describe('renderPosReceiptModelToCanvas (INV-VAN-RECEIPT-UNIFIED-POS-MODEL)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('draws boxed card borders, inverted black item table header, barcode bars, and balance box in boxed theme', async () => {
    const ctx = makeMockCtx();
    attachMockCanvas(ctx);
    const { document } = buildVanSalePosDocument(sampleVanReceipt, {
      settings: {
        storeName: 'عماد فخري للتوزيع',
        posReceiptTheme: 'boxed',
        vanPrintShowWarehouse: false,
      },
      currency: 'ج.م',
    });

    const canvas = await renderPosReceiptModelToCanvas(document.model, 80);
    expect(canvas.width).toBe(576);
    expect(ctx.direction).toBe('rtl');
    // Boxed theme frames every card (store, meta, items, totals, balance, transfer/brand, barcode) via strokeRect.
    expect(ctx.strokeRect.mock.calls.length).toBeGreaterThanOrEqual(6);

    // Inverted black header bar with white Arabic column labels.
    const whiteLabels = ctx.fillTextColors
      .filter((c) => c.fillStyle === '#ffffff')
      .map((c) => c.text);
    expect(whiteLabels).toEqual(['الصنف', 'الكمية', 'السعر', 'الإجمالي']);

    // Pure Code 128 barcode bars drawn at barcodeHeightPx.
    const barcodeBars = ctx.fillRectCalls.filter(
      (r) => r.fillStyle === '#000000' && r.h === THERMAL_MODEL_METRICS[80].barcodeHeightPx,
    );
    expect(barcodeBars.length).toBeGreaterThan(20);

    // Balance box + offline management review line drawn; warehouse hidden because toggle is OFF.
    const allText = ctx.fillTextColors.map((c) => c.text).join('\n');
    expect(allText).toContain('عماد فخري للتوزيع');
    expect(allText).toContain('كشف حساب العميل');
    expect(allText).toContain('الرصيد خاضع لمراجعة الإدارة');
    expect(allText).not.toContain('رصيد الفرع الرئيسي');
    expect(allText).not.toMatch(/^={8,}$/m);
  });

  it('switches cleanly between boxed, classic, and ultra-compact themes with ultra-compact shortest', async () => {
    const heights: Record<'boxed' | 'classic' | 'ultra-compact', number> = {
      boxed: 0,
      classic: 0,
      'ultra-compact': 0,
    };
    const strokeCounts: Record<'boxed' | 'classic' | 'ultra-compact', number> = {
      boxed: 0,
      classic: 0,
      'ultra-compact': 0,
    };

    for (const theme of ['boxed', 'classic', 'ultra-compact'] as const) {
      const ctx = makeMockCtx();
      attachMockCanvas(ctx);
      const { model } = buildReceiptDocument({
        pageSize: 'receipt',
        settings: { storeName: 'متجر الكاشير', posReceiptTheme: theme, printShowInvoiceBarcode: false },
        documentLabel: 'فاتورة مبيعات',
        documentNumber: 'INV-261224-0001',
        items: [{ name: 'صنف 1', qty: 2, price: 25, total: 50 }],
        subtotal: 50,
        discount: 0,
        taxAmount: 0,
        total: 50,
      });
      const canvas = await renderPosReceiptModelToCanvas(model, 80);
      heights[theme] = canvas.height;
      strokeCounts[theme] = ctx.strokeRect.mock.calls.length;
    }

    expect(strokeCounts.boxed).toBeGreaterThanOrEqual(4);
    expect(strokeCounts.classic).toBe(0);
    expect(strokeCounts['ultra-compact']).toBe(0);
    expect(heights['ultra-compact']).toBeLessThan(heights.classic);
    expect(heights['ultra-compact']).toBeLessThan(heights.boxed);
  });

  it('omits barcode bars when printShowInvoiceBarcode is false and supports 58mm width', async () => {
    const ctx = makeMockCtx();
    attachMockCanvas(ctx);
    const { document } = buildVanSalePosDocument(sampleVanReceipt, {
      settings: {
        storeName: 'عماد فخري للتوزيع',
        posReceiptTheme: 'boxed',
        printShowInvoiceBarcode: false,
      },
    });
    const canvas = await renderPosReceiptModelToCanvas(document.model, 58);
    expect(canvas.width).toBe(384);
    const barcodeBars = ctx.fillRectCalls.filter(
      (r) => r.fillStyle === '#000000' && r.h === THERMAL_MODEL_METRICS[58].barcodeHeightPx,
    );
    expect(barcodeBars).toHaveLength(0);
  });

  it('renders a 10-item boxed receipt strictly shorter vertically than legacy flat lines (faster Bluetooth transfer)', async () => {
    const tenItems: VanSaleReceiptData = {
      ...sampleVanReceipt,
      items: Array.from({ length: 10 }, (_, i) => ({
        productId: i + 1,
        name: `صنف تجريبي رقم ${i + 1}`,
        qty: 2,
        unitName: 'علبة',
        unitPrice: 50,
        lineTotal: 100,
      })),
      subtotal: 1000,
      discount: 0,
      total: 1000,
    };
    const settings = {
      storeName: 'عماد فخري للتوزيع',
      posReceiptTheme: 'boxed' as const,
      printShowInvoiceBarcode: false,
    };
    const { document } = buildVanSalePosDocument(tenItems, { settings, currency: 'ج.م' });

    const ctxModel = makeMockCtx();
    attachMockCanvas(ctxModel);
    const modelCanvas = await renderPosReceiptModelToCanvas(document.model, 80);

    const ctxLegacy = makeMockCtx();
    attachMockCanvas(ctxLegacy);
    const lines = buildVanReceiptPrintLinesFromPosEngine(tenItems, '80mm', { settings });
    const legacyCanvas = await renderReceiptLinesToCanvas(lines, 80);

    expect(modelCanvas.height).toBeLessThan(legacyCanvas.height);
  });

  it('uses ONE uniform bold font size across short & long item names (2-line wrap, no shrinking), hides address label, and unifies English digits (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS)', async () => {
    const ctx = makeMockCtx();
    attachMockCanvas(ctx);
    const { document } = buildVanSalePosDocument(
      {
        ...sampleVanReceipt,
        items: [
          { productId: 1, name: 'باونتي فلوتس سنجل', qty: 1, unitName: 'علبة', unitPrice: 125, lineTotal: 125 },
          { productId: 2, name: 'باونتي تويكس فلوتس رول 2 صابع 12 قطعة عبوة عائلية فاخرة', qty: 1, unitName: 'علبة', unitPrice: 200, lineTotal: 200 },
        ],
        subtotal: 325,
        discount: 0,
        total: 325,
      },
      {
        settings: {
          storeName: 'عماد فخري للتوزيع',
          posReceiptTheme: 'boxed',
          printNumberFormat: 'arabic',
          vanPrintShowWarehouse: false,
        },
        currency: 'ج.م',
      },
    );

    await renderPosReceiptModelToCanvas(document.model, 80);

    // 1. Short & long item name lines render at the EXACT same fixed 18px clean-600 font (never shrunk to 13px, never heavy 800 bleed).
    const shortDraw = ctx.fillTextColors.find((c) => c.text.includes('باونتي فلوتس سنجل'));
    const longDraws = ctx.fillTextColors.filter((c) => c.text.includes('باونتي تويكس') || c.text.includes('عائلية'));
    expect(shortDraw?.font).toContain('600 18px');
    expect(longDraws.length).toBeGreaterThanOrEqual(2); // wrapped onto 2 lines
    for (const draw of longDraws) {
      expect(draw.font).toContain('600 18px');
    }

    // 2. Compact 2x2 meta header (owner 2026-12-24/25):
    // - No «عنوان العميل:», no «هاتف العميل:», and no trailing customer code «(PS-1009)».
    // - «المندوب» pairs immediately after «التاريخ», «العميل» pairs with phone, address pairs with payment status.
    const allText = ctx.fillTextColors.map((c) => c.text).join('\n');
    expect(allText).toContain('شارع الجمهورية');
    expect(allText).not.toContain('عنوان العميل:');
    expect(allText).not.toContain('هاتف العميل:');
    expect(allText).not.toContain('(PS-1009)');
    expect(allText).toContain('العميل:');
    expect(allText).toContain('01012345678');

    // Meta rows and transfer/branding lines use clean 600 weight (preventing thermal bleed),
    // while store brand title & grand total keep 800 emphasis (INV-VAN-PRINT-CLARITY-AND-OFFLINE-CREDIT).
    const repDraw = ctx.fillTextColors.find((c) => c.text.includes('المندوب:'));
    expect(repDraw?.font).toContain('600 16px');
    const brandDraw = ctx.fillTextColors.find((c) => c.text.includes('عماد فخري للتوزيع'));
    expect(brandDraw?.font).toContain('800 ');
    const brandingDraw = ctx.fillTextColors.find((c) => c.text.includes('منظومة زد'));
    expect(brandingDraw?.font).toContain('600 ');
    const dateIdx = document.model.metaRows.findIndex((r) => r.label === 'التاريخ');
    expect(document.model.metaRows[dateIdx + 1]?.label).toBe('المندوب');

    // 3. ZERO Arabic-Indic digits anywhere on the van receipt (even when general setting was arabic).
    expect(allText).not.toMatch(/[٠-٩]/);
    expect(allText).toContain('125.00');
    expect(allText).toContain('325.00');
  });

  it('skipBarcode option omits raster barcode card cleanly for native ESC/POS GS k barcode (INV-VAN-ROCKET-PRINT-AND-OFFLINE-HARDENING)', async () => {
    const { document } = buildVanSalePosDocument(sampleVanReceipt, {
      settings: { storeName: 'عماد فخري للتوزيع', posReceiptTheme: 'boxed', printShowInvoiceBarcode: true },
    });
    const ctxWith = makeMockCtx();
    attachMockCanvas(ctxWith);
    const canvasWith = await renderPosReceiptModelToCanvas(document.model, 80);

    const ctxWithout = makeMockCtx();
    attachMockCanvas(ctxWithout);
    const canvasWithout = await renderPosReceiptModelToCanvas(document.model, 80, { skipBarcode: true });

    expect(canvasWithout.height).toBeLessThan(canvasWith.height);
    const barsWithout = ctxWithout.fillRectCalls.filter(
      (r) => r.fillStyle === '#000000' && r.h === THERMAL_MODEL_METRICS[80].barcodeHeightPx,
    );
    expect(barsWithout).toHaveLength(0);
  });
});
