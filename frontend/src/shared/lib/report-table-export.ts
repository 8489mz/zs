// INV-REPORT-PRINT-EXPORT-PARITY: one shared table builder for the
// print + Excel pair every report/list screen owes its reviewer.
// Screens pass Arabic headers + already-formatted cell values (the
// same values the screen shows, filters already applied by the
// caller); this module only escapes and lays out, so a printed or
// exported sheet can never drift from the filtered screen rows.
// Pure functions — printHtmlDocument / downloadExcelFile stay at the
// call site, exactly like the older per-screen print actions.

export type ReportCell = string | number | null | undefined;

export interface ReportTableInput {
  /** Arabic column headers, in display order. */
  headers: string[];
  /** One array per row, same length/order as headers. */
  rows: ReportCell[][];
  /** Filter/context lines printed above the table (period, rep, search…). */
  metaLines?: string[];
  /** Optional totals row, same shape as a data row. */
  totalsRow?: ReportCell[] | null;
  emptyText?: string;
}

function escapeCell(value: ReportCell): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function cellText(value: ReportCell): string {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

/** Body HTML for printHtmlDocument(title, body). */
export function buildReportTablePrintHtml(input: ReportTableInput): string {
  const meta = (input.metaLines || []).filter((line) => String(line || '').trim());
  const head = input.headers.map((header) => `<th>${escapeCell(header)}</th>`).join('');
  const body =
    input.rows.length > 0
      ? input.rows
          .map((row) => `<tr>${input.headers.map((_, index) => `<td>${escapeCell(cellText(row[index]))}</td>`).join('')}</tr>`)
          .join('')
      : `<tr><td colspan="${Math.max(1, input.headers.length)}" style="text-align:center;">${escapeCell(input.emptyText || 'لا توجد بيانات مطابقة للفلاتر الحالية')}</td></tr>`;
  const totals = input.totalsRow
    ? `<tfoot><tr>${input.headers
        .map((_, index) => `<td><strong>${escapeCell(cellText(input.totalsRow?.[index]))}</strong></td>`)
        .join('')}</tr></tfoot>`
    : '';
  return `
    ${meta.length ? `<div class="meta">${meta.map((line) => escapeCell(line)).join(' · ')}</div>` : ''}
    <table>
      <thead><tr>${head}</tr></thead>
      <tbody>${body}</tbody>
      ${totals}
    </table>
  `;
}

/** Rows for downloadExcelFile(filename, headers, rows): numbers stay numbers. */
export function buildReportTableExcelRows(input: ReportTableInput): Array<Array<string | number>> {
  const normalize = (row: ReportCell[]): Array<string | number> =>
    input.headers.map((_, index) => {
      const value = row[index];
      if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
      return value === null || value === undefined ? '' : String(value);
    });
  const rows = input.rows.map(normalize);
  if (input.totalsRow) rows.push(normalize(input.totalsRow));
  return rows;
}
