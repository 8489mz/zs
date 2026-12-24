import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  canUseIosThermalShare,
  computeCanvasHeight,
  IOS_THERMAL_NO_WRAP_MIN_FONT_PX,
  renderReceiptLinesToCanvas,
  resolveCanvasWidthPx,
  separatorKind,
  sharePosReceiptModelPng,
  shareReceiptPng,
  wrapLineText,
} from './ios-thermal-share.util';
import { buildReceiptDocument } from '@/lib/pos-printing/template';
import type { ReceiptPrintLine } from './native-printer.util';
import { buildCollectionPrintLines, type VanCollectionReceiptData } from './van-collection-receipt.utils';

const measureByLength = (text: string) => text.length * 10;

function stubNavigator(props: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(navigator, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
}

function clearNavigatorStubs(): void {
  for (const key of ['canShare', 'share', 'bluetooth']) {
    delete (navigator as unknown as Record<string, unknown>)[key];
  }
}

interface FakeCtx {
  font: string;
  fillStyle: string;
  strokeStyle: string;
  direction: string;
  textAlign: string;
  textBaseline: string;
  lineWidth: number;
  measureText: ReturnType<typeof vi.fn>;
  fillRect: ReturnType<typeof vi.fn>;
  fillText: ReturnType<typeof vi.fn>;
  beginPath: ReturnType<typeof vi.fn>;
  moveTo: ReturnType<typeof vi.fn>;
  lineTo: ReturnType<typeof vi.fn>;
  stroke: ReturnType<typeof vi.fn>;
  setLineDash: ReturnType<typeof vi.fn>;
}

function makeFakeCtx(): FakeCtx {
  const ctx: FakeCtx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    direction: '',
    textAlign: '',
    textBaseline: '',
    lineWidth: 1,
    measureText: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    setLineDash: vi.fn(),
  };
  // Width scales with the font size the renderer set, like a real canvas.
  ctx.measureText = vi.fn((text: string) => {
    const size = Number(/(\d+)px/.exec(ctx.font)?.[1] ?? 28);
    return { width: text.length * size * 0.5 };
  }) as FakeCtx['measureText'];
  return ctx;
}

function mockCanvas(ctx: FakeCtx, blob: Blob | null): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    ctx as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback: BlobCallback) =>
    callback(blob),
  );
}

const sampleLines: ReceiptPrintLine[] = [
  { text: 'شركة التوزيع', bold: true, align: 'center', size: 'large' },
  { text: '-'.repeat(48), align: 'center' },
  { text: 'العميل: عماد فخرى', align: 'right' },
  { text: 'صافي الفاتورة: 450.00 ج.م', bold: true, align: 'right' },
];

describe('wrapLineText', () => {
  it('keeps a fitting line on one segment', () => {
    expect(wrapLineText('aaa bbb', 70, measureByLength)).toEqual(['aaa bbb']);
  });

  it('wraps on word boundaries at the measured width', () => {
    expect(wrapLineText('aaa bbb ccc', 70, measureByLength)).toEqual(['aaa bbb', 'ccc']);
    expect(wrapLineText('aaa bbb ccc', 69, measureByLength)).toEqual(['aaa', 'bbb', 'ccc']);
  });

  it('hard-breaks a single word wider than the line', () => {
    expect(wrapLineText('abcdefghij', 30, measureByLength)).toEqual(['abc', 'def', 'ghi', 'j']);
    expect(wrapLineText('aa abcdefgh', 30, measureByLength)).toEqual(['aa', 'abc', 'def', 'gh']);
  });

  it('keeps explicit newlines and blank lines as segments', () => {
    expect(wrapLineText('aa\n\nbb', 100, measureByLength)).toEqual(['aa', '', 'bb']);
    expect(wrapLineText('', 100, measureByLength)).toEqual(['']);
    expect(wrapLineText('   ', 100, measureByLength)).toEqual(['']);
  });

  it('collapses whitespace runs and guards a non-positive width', () => {
    expect(wrapLineText('aa    bb', 100, measureByLength)).toEqual(['aa bb']);
    expect(wrapLineText('aaa bbb', 0, measureByLength)).toEqual(['aaa bbb']);
  });
});

describe('computeCanvasHeight', () => {
  const measure = (text: string, line: ReceiptPrintLine) =>
    text.length * (line.size === 'large' ? 20 : 10);

  it('sums padding, line heights and separator blocks at 80mm', () => {
    // 20 padding + 49 large + 20 separator + 36 normal (1.3 line ratio).
    expect(
      computeCanvasHeight(
        [
          { text: 'عنوان', bold: true, align: 'center', size: 'large' },
          { text: '-'.repeat(48), align: 'center' },
          { text: 'سطر عادي', align: 'right' },
        ],
        80,
        measure,
      ),
    ).toBe(125);
  });

  it('counts wrapped segments at 80mm content width (544px)', () => {
    const longLine = `${'a'.repeat(30)} ${'b'.repeat(30)}`;
    // 20 padding + 2 wrapped segments * 36.
    expect(computeCanvasHeight([{ text: longLine }], 80, measure)).toBe(92);
  });

  it('uses the tighter 58mm metrics', () => {
    // 16 padding + 31 normal + 16 separator.
    expect(
      computeCanvasHeight(
        [{ text: 'سطر' }, { text: '-'.repeat(32), align: 'center' }],
        58,
        measure,
      ),
    ).toBe(63);
    expect(resolveCanvasWidthPx(80)).toBe(576);
    expect(resolveCanvasWidthPx(58)).toBe(384);
  });

  it('noWrap item rows shrink to the lowered 12px floor instead of wrapping', () => {
    expect(IOS_THERMAL_NO_WRAP_MIN_FONT_PX).toBe(12);
    // 200 chars at 10px/char = 2000px wide on a 544px content
    // width: proportional shrink would be 7px, floored at 12px ->
    // line height round(12 * 1.3) = 16; 20 padding + 16 = 36.
    expect(computeCanvasHeight([{ text: 'أ'.repeat(200), noWrap: true }], 80, measure)).toBe(36);
  });

  it('is just the vertical padding for no lines', () => {
    expect(computeCanvasHeight([], 80, measure)).toBe(20);
    expect(computeCanvasHeight([], 58, measure)).toBe(16);
  });
});

describe('separatorKind', () => {
  it('recognises dashed and double rules only', () => {
    expect(separatorKind('-'.repeat(48))).toBe('dashed');
    expect(separatorKind('='.repeat(32))).toBe('double');
    expect(separatorKind('---')).toBeNull();
    expect(separatorKind('-=-=-=-=')).toBeNull();
    expect(separatorKind('العميل: عماد')).toBeNull();
  });
});

describe('canUseIosThermalShare', () => {
  beforeEach(() => {
    clearNavigatorStubs();
    delete (window as unknown as { VanPrinter?: unknown }).VanPrinter;
  });

  afterEach(() => {
    clearNavigatorStubs();
    delete (window as unknown as { VanPrinter?: unknown }).VanPrinter;
  });

  it('is true on iOS Safari shape: canShare, no bluetooth, no bridge', () => {
    stubNavigator({ canShare: vi.fn(() => true) });
    expect(canUseIosThermalShare()).toBe(true);
  });

  it('is false when Web Bluetooth exists (Chrome path wins)', () => {
    stubNavigator({ canShare: vi.fn(() => true), bluetooth: {} });
    expect(canUseIosThermalShare()).toBe(false);
  });

  it('is false inside the native APK bridge', () => {
    stubNavigator({ canShare: vi.fn(() => true) });
    (window as unknown as { VanPrinter: unknown }).VanPrinter = {
      printReceiptLines: vi.fn(() => '{}'),
    };
    expect(canUseIosThermalShare()).toBe(false);
  });

  it('is false without the Web Share API', () => {
    expect(canUseIosThermalShare()).toBe(false);
  });
});

describe('renderReceiptLinesToCanvas', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders B/W RTL at 576px with drawn separators', async () => {
    const ctx = makeFakeCtx();
    mockCanvas(ctx, new Blob(['png'], { type: 'image/png' }));
    const canvas = await renderReceiptLinesToCanvas(
      [
        { text: 'شركة', bold: true, align: 'center', size: 'large' },
        { text: '-'.repeat(48), align: 'center' },
        { text: 'العميل: عماد', align: 'right' },
        { text: '='.repeat(48), align: 'center' },
        { text: 'left', align: 'left' },
      ],
      80,
    );
    expect(canvas.width).toBe(576);
    // 20 padding + 49 large + 20 dashed + 36 normal + 20 double + 36 normal.
    expect(canvas.height).toBe(181);
    expect(ctx.direction).toBe('rtl');
    expect(ctx.fillStyle).toBe('#000000');
    expect(ctx.fillRect).toHaveBeenCalledWith(0, 0, 576, 181);
    expect(ctx.setLineDash).toHaveBeenCalledWith([6, 4]);
    expect(ctx.setLineDash).toHaveBeenCalledWith([]);
    // One dashed stroke plus the two strokes of the double rule.
    expect(ctx.stroke).toHaveBeenCalledTimes(3);
    const drawn = ctx.fillText.mock.calls.map((call) => call[0]);
    expect(drawn).toEqual(['شركة', 'العميل: عماد', 'left']);
    expect(ctx.textAlign).toBe('left');
  });

  it('renders at 384px for 58mm and wraps long lines', async () => {
    const ctx = makeFakeCtx();
    mockCanvas(ctx, new Blob(['png'], { type: 'image/png' }));
    const canvas = await renderReceiptLinesToCanvas(
      [{ text: 'كلمة '.repeat(30).trim(), align: 'right' }],
      58,
    );
    expect(canvas.width).toBe(384);
    expect(ctx.fillText.mock.calls.length).toBeGreaterThan(1);
    expect(canvas.height).toBeGreaterThan(32 + 36);
  });
});

describe('shareReceiptPng', () => {
  const pngBlob = () => new Blob(['png'], { type: 'image/png' });

  beforeEach(() => {
    clearNavigatorStubs();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(() => 'blob:mock-receipt'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    clearNavigatorStubs();
    vi.restoreAllMocks();
  });

  it('shares the PNG file when canShare({ files }) passes', async () => {
    mockCanvas(makeFakeCtx(), pngBlob());
    const share = vi.fn(async () => undefined);
    const canShare = vi.fn(() => true);
    stubNavigator({ share, canShare });
    const openSpy = vi.spyOn(window, 'open');

    const result = await shareReceiptPng(sampleLines, 80, 'COL-261012-0042');

    expect(result).toEqual({ ok: true, method: 'share' });
    expect(canShare).toHaveBeenCalledOnce();
    const shareCalls = share.mock.calls as unknown as {
      files: File[];
      title: string;
    }[][];
    const payload = shareCalls[0][0];
    expect(payload.title).toBe('COL-261012-0042');
    expect(payload.files).toHaveLength(1);
    expect(payload.files[0].name).toBe('COL-261012-0042.png');
    expect(payload.files[0].type).toBe('image/png');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('sanitises the PNG file name from the document number', async () => {
    mockCanvas(makeFakeCtx(), pngBlob());
    const share = vi.fn(async () => undefined);
    stubNavigator({ share, canShare: vi.fn(() => true) });

    await shareReceiptPng(sampleLines, 58, 'COL/2026 0042');

    const shareCalls = share.mock.calls as unknown as { files: File[] }[][];
    const payload = shareCalls[0][0];
    expect(payload.files[0].name).toBe('COL-2026-0042.png');
  });

  it('opens the PNG in a new tab when file sharing is unavailable', async () => {
    mockCanvas(makeFakeCtx(), pngBlob());
    stubNavigator({
      share: vi.fn(async () => undefined),
      canShare: vi.fn(() => false),
    });
    const opened = {} as Window;
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(opened);
    const fallbackPrint = vi.fn();

    const result = await shareReceiptPng(sampleLines, 80, 'COL-1', fallbackPrint);

    expect(result).toEqual({ ok: true, method: 'new-tab' });
    expect(openSpy).toHaveBeenCalledWith('blob:mock-receipt', '_blank');
    expect(fallbackPrint).not.toHaveBeenCalled();
  });

  it('calls fallbackPrint when the new tab is blocked', async () => {
    mockCanvas(makeFakeCtx(), pngBlob());
    vi.spyOn(window, 'open').mockReturnValue(null);
    const fallbackPrint = vi.fn();

    const result = await shareReceiptPng(sampleLines, 80, 'COL-1', fallbackPrint);

    expect(result).toEqual({ ok: true, method: 'fallback-print' });
    expect(fallbackPrint).toHaveBeenCalledOnce();
  });

  it('resolves silently on a cancelled share sheet, with no fallback', async () => {
    mockCanvas(makeFakeCtx(), pngBlob());
    const abort = new Error('cancelled');
    abort.name = 'AbortError';
    stubNavigator({
      share: vi.fn(async () => {
        throw abort;
      }),
      canShare: vi.fn(() => true),
    });
    const openSpy = vi.spyOn(window, 'open');
    const fallbackPrint = vi.fn();

    const result = await shareReceiptPng(sampleLines, 80, 'COL-1', fallbackPrint);

    expect(result).toEqual({ ok: false, method: 'cancelled' });
    expect(openSpy).not.toHaveBeenCalled();
    expect(fallbackPrint).not.toHaveBeenCalled();
  });

  it('falls through to the tab when share fails for a real reason', async () => {
    mockCanvas(makeFakeCtx(), pngBlob());
    stubNavigator({
      share: vi.fn(async () => {
        throw new Error('not-allowed');
      }),
      canShare: vi.fn(() => true),
    });
    vi.spyOn(window, 'open').mockReturnValue({} as Window);

    const result = await shareReceiptPng(sampleLines, 80, 'COL-1');

    expect(result).toEqual({ ok: true, method: 'new-tab' });
  });

  it('uses fallbackPrint when PNG encoding fails, else reports none', async () => {
    mockCanvas(makeFakeCtx(), null);
    const fallbackPrint = vi.fn();

    await expect(shareReceiptPng(sampleLines, 80, 'COL-1', fallbackPrint)).resolves.toEqual({
      ok: true,
      method: 'fallback-print',
    });
    expect(fallbackPrint).toHaveBeenCalledOnce();

    await expect(shareReceiptPng(sampleLines, 80, 'COL-1')).resolves.toEqual({
      ok: false,
      method: 'none',
      error: 'png-encode-failed',
    });
  });

  it('sharePosReceiptModelPng renders the unified POS boxed document model to PNG and shares it', async () => {
    const ctx = { ...makeFakeCtx(), strokeRect: vi.fn(), drawImage: vi.fn() };
    mockCanvas(ctx, pngBlob());
    const share = vi.fn(async () => undefined);
    stubNavigator({ share, canShare: vi.fn(() => true) });
    const { model } = buildReceiptDocument({
      pageSize: 'receipt',
      settings: { storeName: 'متجر موحد', posReceiptTheme: 'boxed' },
      documentLabel: 'فاتورة مبيعات',
      documentNumber: 'VAN-261224-0088',
      items: [{ name: 'شاي العروسة', qty: 1, unitName: 'علبة', price: 50, total: 50 }],
      subtotal: 50,
      discount: 0,
      taxAmount: 0,
      total: 50,
    });

    const result = await sharePosReceiptModelPng(model, 80, 'VAN-261224-0088');
    expect(result).toEqual({ ok: true, method: 'share' });
    expect(ctx.strokeRect).toHaveBeenCalled();
    const shareCalls = share.mock.calls as unknown as { files: File[]; title: string }[][];
    expect(shareCalls[0][0].files[0].name).toBe('VAN-261224-0088.png');
  });
});

describe('buildCollectionPrintLines', () => {
  const sampleReceipt: VanCollectionReceiptData = {
    receiptNo: 'COL-261012-0042',
    amount: 15000,
    previousBalance: 45000,
    newBalance: 30000,
    customerName: 'سوبر ماركت الإيمان',
    customerCode: 'CUST-881',
    customerPhone: '01099887766',
    customerAddress: 'حي الهرم - شارع فيصل',
    repName: 'محمد طارق',
    vehiclePlate: 'ق هـ ر 7741',
    date: '2026-10-12T15:30:00.000Z',
    notes: 'دفعة سداد حساب نقدي',
    isOffline: false,
  };

  it('mirrors the collection HTML content as structured lines', () => {
    const lines = buildCollectionPrintLines(sampleReceipt, '80mm', {
      settings: {
        storeName: 'شركة النور للتجارة والتوزيع',
        logoData: 'data:image/png;base64,LOGO',
      },
      currency: 'ج.م',
    });
    const text = lines.map((line) => line.text).join('\n');

    expect(lines[0].imageData).toBe('data:image/png;base64,LOGO');
    expect(text).toContain('شركة النور للتجارة والتوزيع');
    expect(text).toContain('سند قبض نقدي رسمي معتمد');
    expect(text).toContain('#COL-261012-0042');
    expect(text).toContain('سوبر ماركت الإيمان');
    expect(text).toContain('الكود: CUST-881');
    expect(text).toContain('الهاتف: 01099887766');
    expect(text).toContain('العنوان/الخط: حي الهرم - شارع فيصل');
    expect(text).toContain('المندوب المستلم: محمد طارق');
    expect(text).toContain('السيارة: ق هـ ر 7741');
    expect(text).toContain('المبلغ المقبوض نقداً');
    expect(text).toContain('15000.00 ج.م');
    expect(text).toContain('الرصيد السابق للمحل: 45000.00 ج.م');
    expect(text).toContain('المبلغ المسدد الآن: - 15000.00 ج.م');
    expect(text).toContain('الرصيد المتبقي بذمة العميل: 30000.00 ج.م');
    expect(text).toContain('ملاحظات: دفعة سداد حساب نقدي');
    expect(text).toContain('إبراءً لذمة العميل');
    expect(text).toContain('Z-Systems ERP');
    expect(lines.some((line) => line.text === '-'.repeat(36))).toBe(true);
    expect(lines.some((line) => line.text === '='.repeat(36))).toBe(true);

    const amountLine = lines.find((line) => line.text === '15000.00 ج.م');
    expect(amountLine).toEqual(
      expect.objectContaining({ bold: true, align: 'center', size: 'large' }),
    );
    const remainingLine = lines.find((line) => line.text.startsWith('الرصيد المتبقي'));
    expect(remainingLine?.bold).toBe(true);
  });

  it('uses 24-char separators at 58mm and marks offline receipts', () => {
    const lines = buildCollectionPrintLines({ ...sampleReceipt, isOffline: true }, '58mm', {
      currency: 'ج.م',
    });
    const text = lines.map((line) => line.text).join('\n');
    expect(lines.some((line) => line.text === '-'.repeat(24))).toBe(true);
    expect(text).toContain('إثبات محلي معتمد (أوفلاين)');
    // Default store name matches the HTML builder default.
    expect(text).toContain('إدارة التوزيع والتحصيل الميداني');
  });
});
