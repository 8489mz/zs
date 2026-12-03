/**
 * INV-RETURNS-ANOMALY-MINIMUM-SAMPLE — the returns risk engine must not
 * brand a cashier "high suspicion" from a sample too small to judge:
 * minimum-sample guards (minSalesCount / minReturnsCount / minSalesTotal),
 * rapid escalation gated on a sufficient sample, and the numerator
 * aligned to the fed sales window (only returns whose original sale is
 * in the fed sales list count toward the cashier rate).
 */
import { describe, expect, it } from 'vitest';
import { detectReturnsAnomalies } from './returns-anomaly-detector';
import type { ReturnRecord, Sale } from '@/types/domain';

function makeSale(overrides: {
  id: string;
  docNo: string;
  total: number;
  createdBy: string;
  date: string;
  customerId?: string;
}): Sale {
  return {
    id: overrides.id,
    docNo: overrides.docNo,
    customerId: overrides.customerId ?? 'walk-in',
    customerName: 'عميل نقدي',
    paymentType: 'cash',
    paymentChannel: 'cash',
    subTotal: overrides.total,
    discount: 0,
    taxRate: 0,
    taxAmount: 0,
    pricesIncludeTax: true,
    total: overrides.total,
    paidAmount: overrides.total,
    tenderedAmount: overrides.total,
    changeAmount: 0,
    status: 'posted',
    note: '',
    createdBy: overrides.createdBy,
    branchId: '1',
    branchName: 'الفرع الرئيسي',
    locationId: '1',
    locationName: 'المخزن الرئيسي',
    date: overrides.date,
    items: [],
  };
}

function makeReturn(overrides: {
  id: string;
  docNo: string;
  total: number;
  createdAt: string;
  createdByName: string;
  invoiceId?: string;
  invoiceDocNo?: string;
  customerName?: string;
  partyName?: string;
}): ReturnRecord {
  return {
    id: overrides.id,
    docNo: overrides.docNo,
    invoiceId: overrides.invoiceId ?? '',
    invoiceDocNo: overrides.invoiceDocNo ?? '',
    productName: 'صنف تجريبي',
    qty: 1,
    total: overrides.total,
    note: '',
    createdAt: overrides.createdAt,
    returnType: 'sale',
    refundMethod: 'cash',
    createdBy: overrides.createdByName,
    createdByName: overrides.createdByName,
    customerName: overrides.customerName,
    partyName: overrides.partyName,
  };
}

describe('detectReturnsAnomalies', () => {
  it('detects rapid instant returns under 15 minutes', () => {
    const saleDate = '2026-08-27T10:00:00.000Z';
    const returnDate = '2026-08-27T10:04:00.000Z'; // 4 minutes later

    const sales: Sale[] = [
      {
        id: 's1',
        docNo: 'INV-1001',
        customerId: 'walk-in',
        customerName: 'عميل نقدي',
        paymentType: 'cash',
        paymentChannel: 'cash',
        subTotal: 500,
        discount: 0,
        taxRate: 0,
        taxAmount: 0,
        pricesIncludeTax: true,
        total: 500,
        paidAmount: 500,
        tenderedAmount: 500,
        changeAmount: 0,
        status: 'posted',
        note: '',
        createdBy: 'كاشير 1',
        branchId: '1',
        branchName: 'الفرع الرئيسي',
        locationId: '1',
        locationName: 'المخزن الرئيسي',
        date: saleDate,
        items: [],
      }
    ];

    const returns: ReturnRecord[] = [
      {
        id: 'ret1',
        docNo: 'RET-001',
        invoiceId: 's1',
        invoiceDocNo: 'INV-1001',
        productName: 'صنف تجريبي',
        qty: 1,
        total: 500,
        note: '',
        createdAt: returnDate,
        returnType: 'sale',
        refundMethod: 'cash',
        createdBy: 'كاشير 1',
        createdByName: 'كاشير 1',
      }
    ];

    const report = detectReturnsAnomalies(returns, sales);

    expect(report.totalRapidReturnsCount).toBe(1);
    expect(report.totalSuspectReturnsCount).toBe(1);
    expect(report.analyzedRecords[0].timeGapMinutes).toBe(4);
    expect(report.analyzedRecords[0].flags.some((f) => f.id === 'rapid_return')).toBe(true);
    expect(report.cashierMetrics[0].rapidReturnsCount).toBe(1);
  });

  it('does not flag the owner as high suspicion from ONE 100 EGP return 1 minute after the sale', () => {
    // Exact live shape (emad trial 2026-12-03): owner ميوز, one 100 EGP
    // sale, one 100 EGP return 1 minute later. The fed window holds a
    // single sale, so the raw rate is 100% — but a sample of one sale
    // and one return cannot support a "high suspicion" judgement.
    const sales: Sale[] = [
      makeSale({ id: 's-mewz', docNo: 'INV-MEWZ-1', total: 100, createdBy: 'ميوز', date: '2026-12-03T10:00:00.000Z' }),
    ];
    const returns: ReturnRecord[] = [
      makeReturn({
        id: 'ret-mewz',
        docNo: 'RET-MEWZ-1',
        total: 100,
        createdAt: '2026-12-03T10:01:00.000Z',
        createdByName: 'ميوز',
        invoiceId: 's-mewz',
        invoiceDocNo: 'INV-MEWZ-1',
      }),
    ];

    const report = detectReturnsAnomalies(returns, sales);
    const metric = report.cashierMetrics.find((c) => c.cashierKey === 'ميوز');

    // The single rapid return is still detected at record level (the
    // CCTV check keeps working) — only the cashier-level escalation
    // is gated.
    expect(report.analyzedRecords[0].timeGapMinutes).toBe(1);
    expect(report.analyzedRecords[0].flags.some((f) => f.id === 'rapid_return')).toBe(true);
    expect(report.totalRapidReturnsCount).toBe(1);

    // The raw rate is still the observed 100% — the fact is kept,
    // the judgement is what changes.
    expect(metric).toBeDefined();
    expect(metric!.returnRatePercent).toBe(100);
    expect(metric!.sampleSufficient).toBe(false);
    expect(metric!.riskLevel).toBe('medium');
    expect(metric!.riskLevel).not.toBe('high');
    expect(report.highRiskCashiersCount).toBe(0);
  });

  it('does not rate a cashier from returns whose original sale is outside the fed sales window', () => {
    // Feed-window mismatch: the returns feed carries all history while
    // the sales feed carries only the newest 30 sales. A return whose
    // sale is not in the fed list has no denominator to be judged
    // against, so it must not produce a 100% rate row.
    const sales: Sale[] = [];
    const returns: ReturnRecord[] = [
      makeReturn({
        id: 'ret-old',
        docNo: 'RET-OLD-1',
        total: 100,
        createdAt: '2026-12-03T10:01:00.000Z',
        createdByName: 'ميوز',
        invoiceId: 's-old',
        invoiceDocNo: 'INV-OLD-1',
      }),
    ];

    const report = detectReturnsAnomalies(returns, sales);

    expect(report.cashierMetrics.find((c) => c.cashierKey === 'ميوز')).toBeUndefined();
    expect(report.highRiskCashiersCount).toBe(0);
    // The return itself is still listed, flagged as unmatched.
    expect(report.analyzedRecords).toHaveLength(1);
    expect(report.analyzedRecords[0].flags.some((f) => f.id === 'unmatched_sale')).toBe(true);
    expect(report.totalReturnsCount).toBe(1);
  });

  it('does not escalate to high when sales total is below the minimum sample', () => {
    // 3 sales totalling 300 EGP, 3 returns totalling 300 EGP (raw rate
    // 100%, 2 of them rapid) — a real ratio on a trivially small base.
    const sales: Sale[] = [
      makeSale({ id: 's1', docNo: 'INV-300-1', total: 100, createdBy: 'كاشير 2', date: '2026-12-03T10:00:00.000Z' }),
      makeSale({ id: 's2', docNo: 'INV-300-2', total: 100, createdBy: 'كاشير 2', date: '2026-12-03T10:00:00.000Z' }),
      makeSale({ id: 's3', docNo: 'INV-300-3', total: 100, createdBy: 'كاشير 2', date: '2026-12-03T10:00:00.000Z', customerId: 'c1' }),
    ];
    const returns: ReturnRecord[] = [
      makeReturn({ id: 'r1', docNo: 'RET-300-1', total: 100, createdAt: '2026-12-03T10:02:00.000Z', createdByName: 'كاشير 2', invoiceId: 's1', invoiceDocNo: 'INV-300-1' }),
      makeReturn({ id: 'r2', docNo: 'RET-300-2', total: 100, createdAt: '2026-12-03T10:03:00.000Z', createdByName: 'كاشير 2', invoiceId: 's2', invoiceDocNo: 'INV-300-2' }),
      makeReturn({ id: 'r3', docNo: 'RET-300-3', total: 100, createdAt: '2026-12-04T10:00:00.000Z', createdByName: 'كاشير 2', invoiceId: 's3', invoiceDocNo: 'INV-300-3', customerName: 'عميل مسجل', partyName: 'عميل مسجل' }),
    ];

    const report = detectReturnsAnomalies(returns, sales);
    const metric = report.cashierMetrics.find((c) => c.cashierKey === 'كاشير 2');

    expect(metric).toBeDefined();
    expect(metric!.returnRatePercent).toBe(100);
    expect(metric!.salesCount).toBe(3);
    expect(metric!.salesTotal).toBe(300);
    expect(metric!.sampleSufficient).toBe(false);
    expect(metric!.riskLevel).not.toBe('high');
    expect(report.highRiskCashiersCount).toBe(0);
  });

  it('still flags a genuine pattern: high rate over a sufficient sample with rapid returns', () => {
    // Regression guard: the minimum-sample gate must not blind the
    // radar to a real pattern — 20 sales totalling 20,000 EGP, 4
    // returns totalling 2,000 EGP (10% rate, above the 5% high
    // threshold), 2 of them rapid.
    const sales: Sale[] = Array.from({ length: 20 }, (_, i) =>
      makeSale({
        id: `g${i + 1}`,
        docNo: `INV-G-${i + 1}`,
        total: 1000,
        createdBy: 'كاشير 3',
        date: '2026-12-03T10:00:00.000Z',
        customerId: i < 2 ? 'walk-in' : 'c1',
      }),
    );
    const returns: ReturnRecord[] = [
      makeReturn({ id: 'gr1', docNo: 'RET-G-1', total: 500, createdAt: '2026-12-03T10:05:00.000Z', createdByName: 'كاشير 3', invoiceId: 'g1', invoiceDocNo: 'INV-G-1' }),
      makeReturn({ id: 'gr2', docNo: 'RET-G-2', total: 500, createdAt: '2026-12-03T10:05:00.000Z', createdByName: 'كاشير 3', invoiceId: 'g2', invoiceDocNo: 'INV-G-2' }),
      makeReturn({ id: 'gr3', docNo: 'RET-G-3', total: 500, createdAt: '2026-12-04T10:00:00.000Z', createdByName: 'كاشير 3', invoiceId: 'g3', invoiceDocNo: 'INV-G-3', customerName: 'عميل مسجل', partyName: 'عميل مسجل' }),
      makeReturn({ id: 'gr4', docNo: 'RET-G-4', total: 500, createdAt: '2026-12-04T10:00:00.000Z', createdByName: 'كاشير 3', invoiceId: 'g4', invoiceDocNo: 'INV-G-4', customerName: 'عميل مسجل', partyName: 'عميل مسجل' }),
    ];

    const report = detectReturnsAnomalies(returns, sales);
    const metric = report.cashierMetrics.find((c) => c.cashierKey === 'كاشير 3');

    expect(metric).toBeDefined();
    expect(metric!.sampleSufficient).toBe(true);
    expect(metric!.returnRatePercent).toBe(10);
    expect(metric!.riskLevel).toBe('high');
    expect(report.highRiskCashiersCount).toBe(1);
  });

  it('aligns the feeds: out-of-window returns do not inflate the cashier rate or the overall rate', () => {
    // 10 fed sales totalling 10,000 EGP, one matched 100 EGP return
    // (rapid) plus five 500 EGP returns whose sales are outside the
    // fed window. The old numerator (all history, 2,600) over the
    // newest-30 denominator (10,000) read 26%; the aligned rate is
    // the matched 100 over 10,000 = 1%.
    const sales: Sale[] = Array.from({ length: 10 }, (_, i) =>
      makeSale({ id: `w${i + 1}`, docNo: `INV-W-${i + 1}`, total: 1000, createdBy: 'كاشير المخزن', date: '2026-12-03T09:00:00.000Z' }),
    );
    const returns: ReturnRecord[] = [
      makeReturn({ id: 'wr0', docNo: 'RET-W-0', total: 100, createdAt: '2026-12-03T09:05:00.000Z', createdByName: 'كاشير المخزن', invoiceId: 'w1', invoiceDocNo: 'INV-W-1' }),
      ...Array.from({ length: 5 }, (_, i) =>
        makeReturn({
          id: `wr${i + 1}`,
          docNo: `RET-W-${i + 1}`,
          total: 500,
          createdAt: '2026-12-03T09:30:00.000Z',
          createdByName: 'كاشير المخزن',
          invoiceId: `old-${i + 1}`,
          invoiceDocNo: `INV-OLD-${i + 1}`,
        }),
      ),
    ];

    const report = detectReturnsAnomalies(returns, sales);
    const metric = report.cashierMetrics.find((c) => c.cashierKey === 'كاشير المخزن');

    expect(metric).toBeDefined();
    expect(metric!.returnsCount).toBe(1);
    expect(metric!.returnsTotal).toBe(100);
    expect(metric!.returnRatePercent).toBe(1);
    expect(metric!.sampleSufficient).toBe(false);
    expect(metric!.riskLevel).not.toBe('high');
    expect(report.overallReturnRatePercent).toBe(1);
    expect(report.highRiskCashiersCount).toBe(0);
    // Summary totals still count every fed return; only the rates
    // are window-aligned.
    expect(report.totalReturnsCount).toBe(6);
    expect(report.analyzedRecords).toHaveLength(6);
  });
});
