import { describe, expect, it } from 'vitest';
import { vanReportTabTable } from './reports-tab-table';

// INV-REPORT-PRINT-EXPORT-PARITY (van): sold-by-item print/Excel
// rows carry Arabic headers, the item search cohort as given, and
// quantity totals — never raw English keys.
describe('vanReportTabTable items', () => {
  it('maps sold-by-item rows to Arabic headers with totals', () => {
    const table = vanReportTabTable(
      'items',
      [
        { productId: 1, productName: 'صنف أ', unitName: 'قطعة', repName: 'مندوب ١', vehicleName: 'عربية ١', openingQty: 5, loadedQty: 20, soldQty: 20, returnedQty: 2, remainingQty: 7 },
        { productId: 2, productName: 'صنف ب', unitName: 'كرتونة', repName: 'مندوب ١', vehicleName: 'عربية ١', openingQty: 0, loadedQty: 10, soldQty: 3.5, returnedQty: 0, remainingQty: 6.5 },
      ],
      'Africa/Cairo',
    );
    expect(table.headers).toEqual(['الصنف', 'الوحدة', 'المندوب', 'العربية', 'افتتاحي', 'محمّل', 'مباع', 'مرتجع', 'المتبقي']);
    expect(table.rows[0]).toEqual(['صنف أ', 'قطعة', 'مندوب ١', 'عربية ١', 5, 20, 20, 2, 7]);
    expect(table.totalsRow).toEqual(['الإجمالي', '', '', '', 5, 30, 23.5, 2, 13.5]);
    expect(JSON.stringify(table)).not.toContain('productName');
    expect(JSON.stringify(table)).not.toContain('soldQty');
  });

  it('labels payment/status codes in Arabic for other tabs', () => {
    const sales = vanReportTabTable(
      'sales',
      [{ invoiceNumber: 'INV-1', createdAt: '2027-01-02T10:00:00Z', customerName: 'عميل', repName: 'مندوب', paymentType: 'cash', total: 100, cashLeg: 100, creditLeg: 0, electronicLeg: 0, route: '' }],
      'Africa/Cairo',
    );
    expect(sales.rows[0][4]).toBe('نقدي');
    expect(sales.totalsRow?.[5]).toBe(100);
  });
});
