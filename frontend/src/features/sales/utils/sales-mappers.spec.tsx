/* Sales register amounts (INV-INVOICE-DETAIL-AMOUNTS): the register's
 * 'الضرائب' column shows the collected tax amount stored on each sale
 * (it used to render an e-invoice status that was never populated, so it
 * could only ever show '—'), and the register has a discount column
 * showing the discount stored on each sale.
 *
 * INV-MONEY-4-INDICATORS (4a): the "today" totals below run in the
 * Africa/Cairo operator zone on purpose — the UTC-day bug only bites
 * east of UTC (a sale issued 00:25 EET is Dec 2 22:25 UTC). The TZ
 * assignment runs before any test body constructs a Date, and no
 * module imported here constructs one at import time.
 */
process.env.TZ = 'Africa/Cairo';
import { describe, it, expect } from 'vitest';
import { getSalesTableColumns, getSalesTotals } from './sales-mappers';
import type { Sale } from '@/types/domain';

const taxedSale = {
  id: '1',
  docNo: 'Z-261105-16309',
  subTotal: 150,
  discount: 0,
  taxRate: 14,
  taxAmount: 21,
  total: 171,
} as Sale;

const discountedSale = {
  id: '2',
  docNo: 'Z-261105-16311',
  subTotal: 150,
  discount: 15,
  taxRate: 0,
  taxAmount: 0,
  total: 135,
} as Sale;

describe('sales register tax and discount columns', () => {
  it('shows the collected tax amount in the taxes column, not —', () => {
    const columns = getSalesTableColumns();
    const taxColumn = columns.find((column) => column.key === 'tax');

    expect(taxColumn).toBeTruthy();
    expect(taxColumn?.header).toBe('الضرائب');
    expect(taxColumn?.cell(taxedSale)).toBe('21.00');
    expect(taxColumn?.cell(discountedSale)).toBe('0.00');
  });

  it('shows the discount amount in the discount column', () => {
    const columns = getSalesTableColumns();
    const discountColumn = columns.find((column) => column.key === 'discount');

    expect(discountColumn).toBeTruthy();
    expect(discountColumn?.header).toBe('الخصم');
    expect(discountColumn?.cell(discountedSale)).toBe('15.00');
    expect(discountColumn?.cell(taxedSale)).toBe('0.00');
  });
});

describe('getSalesTotals today bucket (INV-MONEY-4-INDICATORS 4a)', () => {
  // Live emad case 2026-12-03: home showed today-sales 1,820/3 while
  // the log held 2,680/4 — the 860 invoice issued 00:25 EET (Dec 2
  // 22:25 UTC) dropped out of "today" under the UTC slice. The row
  // must be keyed by the operator-local calendar day of its instant.
  const rows = [
    { id: '1', date: '2026-12-02T22:25:00.000Z', total: 860 },
    { id: '2', date: '2026-12-03T08:00:00.000Z', total: 100 },
    { id: '3', date: '2026-12-02T20:00:00.000Z', total: 300 },
    { id: '4', date: '', total: 50 },
  ] as Sale[];

  it('counts the 00:25 EET sale in today and excludes yesterday 22:00', () => {
    const result = getSalesTotals(rows, '2026-12-03');

    expect(result.todaySales).toHaveLength(2);
    expect(result.todaySales.map((sale) => sale.id)).toEqual(['1', '2']);
    expect(result.todaySalesTotal).toBe(960);
  });

  it('still sums every row in the grand total, including the dateless one', () => {
    const result = getSalesTotals(rows, '2026-12-03');

    expect(result.totalSales).toBe(1310);
  });
});
