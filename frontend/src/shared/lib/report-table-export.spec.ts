import { describe, expect, it } from 'vitest';
import { buildReportTableExcelRows, buildReportTablePrintHtml } from './report-table-export';

// INV-REPORT-PRINT-EXPORT-PARITY: the shared print/Excel table
// builder must escape screen values, keep numbers numeric in Excel,
// carry the filter meta + totals row, and never invent rows.
describe('report-table-export', () => {
  const input = {
    headers: ['الصنف', 'المباع', 'المتبقي'],
    rows: [
      ['صنف <script>alert(1)</script>', 20, 0],
      ['صنف ب', 3.5, null],
    ],
    metaLines: ['الفترة: 2027-01-01 إلى 2027-01-02', 'بحث بالصنف: صنف', ''],
    totalsRow: ['الإجمالي', 23.5, 0],
  };

  it('escapes HTML in print cells and meta, shows totals and meta', () => {
    const html = buildReportTablePrintHtml(input);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('الفترة: 2027-01-01 إلى 2027-01-02');
    expect(html).toContain('بحث بالصنف: صنف');
    expect(html).toContain('<tfoot>');
    expect(html).toContain('الإجمالي');
    expect(html).toContain('23.5');
    expect(html).toContain('—'); // null cell renders as dash, not blank/undefined
    expect(html).not.toContain('undefined');
  });

  it('keeps Excel numbers numeric and appends the totals row last', () => {
    const rows = buildReportTableExcelRows(input);
    expect(rows).toEqual([
      ['صنف <script>alert(1)</script>', 20, 0],
      ['صنف ب', 3.5, ''],
      ['الإجمالي', 23.5, 0],
    ]);
    expect(typeof rows[0][1]).toBe('number');
  });

  it('empty rows print an explicit empty line and export no invented rows', () => {
    const empty = { headers: ['الصنف'], rows: [] as Array<Array<string | number>> };
    expect(buildReportTablePrintHtml(empty)).toContain('لا توجد بيانات مطابقة للفلاتر الحالية');
    expect(buildReportTableExcelRows(empty)).toEqual([]);
  });
});
