import { describe, expect, it } from 'vitest';
import {
  buildTodayRange,
  combineDateAndTimeIso,
  isCustomTimeRange,
  toDateInputValue,
  toTimeInputValue,
} from '@/features/reports/lib/reports-format';
import {
  generateShiftSoldItemsReceiptHtml,
  sortShiftSoldItems,
} from '@/shared/utils/shift-sold-items-receipt';
import { generateCashDrawerSettlementReceiptHtml } from '@/shared/utils/cash-drawer-receipt';

describe('reports time filter (auto-24h bounds + overnight custom hours)', () => {
  it('locks today preset to full 24h bounds (00:00 -> 23:59) automatically', () => {
    const today = buildTodayRange();
    expect(toTimeInputValue(today.from, '00:00')).toBe('00:00');
    expect(toTimeInputValue(today.to, '23:59')).toBe('23:59');
    expect(isCustomTimeRange(today.from, today.to)).toBe(false);
  });

  it('preserves 00:00 / 23:59 when changing date only and supports overnight 3:30 AM end time', () => {
    const fromFullDay = combineDateAndTimeIso('2026-11-29', '00:00', 'start');
    const toFullDay = combineDateAndTimeIso('2026-11-29', '23:59', 'end');
    expect(toDateInputValue(fromFullDay)).toBe('2026-11-29');
    expect(toTimeInputValue(fromFullDay)).toBe('00:00');
    expect(toTimeInputValue(toFullDay)).toBe('23:59');
    expect(isCustomTimeRange(fromFullDay, toFullDay)).toBe(false);

    const overnightFrom = combineDateAndTimeIso('2026-11-29', '12:00', 'start');
    const overnightTo = combineDateAndTimeIso('2026-11-30', '03:30', 'end');
    expect(toDateInputValue(overnightFrom)).toBe('2026-11-29');
    expect(toTimeInputValue(overnightFrom)).toBe('12:00');
    expect(toDateInputValue(overnightTo)).toBe('2026-11-30');
    expect(toTimeInputValue(overnightTo)).toBe('03:30');
    expect(new Date(overnightTo).getSeconds()).toBe(59);
    expect(new Date(overnightTo).getMilliseconds()).toBe(999);
    expect(isCustomTimeRange(overnightFrom, overnightTo)).toBe(true);
  });
});

describe('shift sold items receipt formatting & sorting', () => {
  const sampleItems = Array.from({ length: 14 }, (_, idx) => ({
    name: `وجبة رقم ${idx + 1}`,
    qty: idx === 0 ? 50 : idx + 1,
    revenue: (idx + 1) * 100,
    ordersCount: idx + 1,
  }));

  it('sorts items descending by revenue or quantity', () => {
    const byRevenue = sortShiftSoldItems(sampleItems, 'revenue');
    expect(byRevenue[0].name).toBe('وجبة رقم 14');

    const byQty = sortShiftSoldItems(sampleItems, 'qty');
    expect(byQty[0].name).toBe('وجبة رقم 1');
    expect(byQty[0].qty).toBe(50);
  });

  it('renders all 14 shift sold items with reconciliation totals on thermal receipt HTML', () => {
    const html = generateShiftSoldItemsReceiptHtml(
      {
        shift: {
          id: '15',
          docNo: 'SHF-261129-0002',
          status: 'closed',
          openedAt: '2026-11-29T12:00:00.000Z',
          closedAt: '2026-11-30T03:05:00.000Z',
          openedByName: 'كاشير المساء',
          closedByName: 'المدير',
          branchName: 'الفرع الرئيسي',
          locationName: 'صالة المطعم',
        },
        summary: {
          invoiceCount: 38,
          salesTotal: 10500,
          discountsTotal: 150,
          returnsTotal: 200,
          netSales: 10300,
          itemsCount: 14,
          totalQty: 154,
          itemsRevenueTotal: 10500,
        },
        items: sampleItems,
      },
      'مطعم الأصيل',
      { sortBy: 'revenue', printedAt: new Date('2026-11-30T03:10:00.000Z') },
    );

    expect(html).toContain('مطعم الأصيل');
    expect(html).toContain('SHF-261129-0002');
    expect(html).toContain('وجبة رقم 14');
    expect(html).toContain('وجبة رقم 1');
    expect(html).toContain('14 صنف');
    expect(html).toContain('صافي مبيعات الوردية');
  });

  it('excludes per-invoice cash sale rows from Section [2] of X/Z settlement receipt while keeping manual/exceptional movements', () => {
    const html = generateCashDrawerSettlementReceiptHtml(
      {
        id: '293',
        docNo: 'SHIFT-261111-0293',
        status: 'open',
        createdAt: '2026-11-29T12:00:00.000Z',
        openedByName: 'zs',
        branchName: 'الفرع الرئيسي',
        locationName: 'رصيد الفرع',
        openingCash: 0,
        cashSalesTotal: 960,
        shiftSalesTotal: 960,
        saleCount: 1000,
        supplierPaymentsTotal: 500,
        saleReturnCashRefundTotal: 45,
        movementItems: [
          { id: 'sale-tt-1', kind: 'cash_in', kindLabel: 'مبيعات نقدية', amount: 175, note: 'فاتورة بيع S-65025 - نقدي', createdAt: '' },
          { id: 'sale-tt-2', kind: 'cash_in', kindLabel: 'مبيعات نقدية', amount: 100, note: 'فاتورة بيع S-65026 - نقدي', createdAt: '' },
          { id: 'cp-9', kind: 'cash_in', kindLabel: 'تحصيل من عميل آجل', amount: 150, note: 'سداد عميل محمد', createdAt: '' },
          { id: 'tt-5', kind: 'cash_in', kindLabel: 'إيداع نقدي بالدرج (يدوياً)', amount: 200, note: 'فكة للدرج', createdAt: '' },
          { id: 'sp-3', kind: 'supplier_payment', kindLabel: 'سداد مورد', amount: 500, note: 'بيج كولا', createdAt: '' },
        ],
      } as any,
      'VITE FOOD',
      { reportType: 'X' },
    );

    expect(html).not.toContain('S-65025');
    expect(html).not.toContain('S-65026');
    expect(html).toContain('فكة للدرج');
    expect(html).toContain('+ تحصيلات عملاء آجل (كاش):');
    expect(html).toContain('سداد عميل محمد');
    expect(html).toContain('بيج كولا');
    // X-Report stays clean without closing-only fields (declared / variance / executive box / signatures)
    expect(html).not.toContain('إغلاق وردية الكاشير');
    expect(html).not.toContain('النقدية الفعلية المعدودة');
    expect(html).not.toContain('الخلاصة والقرار التنفيذي للوردية');
    expect(html).toContain('صافي النقدية المتوقعة بالدرج الآن:');

    // Z-Report retains full reconciliation, executive box and signatures
    const zHtml = generateCashDrawerSettlementReceiptHtml(
      {
        id: '293',
        docNo: 'SHIFT-261111-0293',
        status: 'closed',
        createdAt: '2026-11-29T12:00:00.000Z',
        closedAt: '2026-11-30T03:00:00.000Z',
        openedByName: 'zs',
        openingCash: 0,
        cashSalesTotal: 960,
        shiftSalesTotal: 960,
        declaredCash: 415,
        countedCash: 415,
        supplierPaymentsTotal: 500,
        saleReturnCashRefundTotal: 45,
        movementItems: [],
      } as any,
      'VITE FOOD',
      { reportType: 'Z' },
    );
    expect(zHtml).toContain('النقدية الفعلية المعدودة (إقرار):');
    expect(zHtml).toContain('الخلاصة والقرار التنفيذي للوردية');
    expect(zHtml).toContain('توقيع الكاشير:');
  });
});
