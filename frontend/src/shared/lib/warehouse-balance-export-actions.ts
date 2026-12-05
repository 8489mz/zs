import { downloadExcelFile, escapeHtml, printHtmlDocument } from '@/lib/browser';
import { formatCurrency } from '@/lib/format';
import {
  buildWarehouseBalanceExcelRows,
  WAREHOUSE_BALANCE_EXCEL_HEADERS,
  type WarehouseBalanceExportMode,
  type WarehouseBalanceGroup,
} from './warehouse-balance-export';

function todayLabel(): string {
  return new Date().toLocaleDateString('en-GB').replace(/\//g, '-');
}

export function exportWarehouseBalancesExcel(groups: WarehouseBalanceGroup[], scopeLabel: string, mode: WarehouseBalanceExportMode = 'balance') {
  downloadExcelFile(
    `${mode === 'short' ? 'ناقص المخزن' : 'رصيد المخزن الحالي'} - ${scopeLabel} ${todayLabel()}.xlsx`,
    WAREHOUSE_BALANCE_EXCEL_HEADERS,
    buildWarehouseBalanceExcelRows(groups),
  );
}

// PDF is the A4 print document; the user saves it as PDF from the
// print dialog. No PDF library is added.
export function printWarehouseBalancesPdf(groups: WarehouseBalanceGroup[], scopeLabel: string, mode: WarehouseBalanceExportMode = 'balance') {
  const totalQty = groups.reduce((sum, group) => sum + group.totalQty, 0);
  const totalCost = groups.reduce((sum, group) => sum + group.totalCost, 0);
  const sections = groups.map((group) => `
    <h2 style="margin: 18px 0 8px; font-size: 16px;">${escapeHtml(group.headline)}</h2>
    <table>
      <thead><tr><th>الصنف</th><th style="text-align: center;">الرصيد في المخزن</th><th>القسم</th><th>المورد</th><th style="text-align: left;">التكلفة</th></tr></thead>
      <tbody>${group.items.map((item) => `<tr>
        <td>${escapeHtml(item.name)}</td>
        <td style="text-align: center;">${escapeHtml(String(item.qty))}</td>
        <td>${escapeHtml(item.category || '—')}</td>
        <td>${escapeHtml(item.supplier || '—')}</td>
        <td style="text-align: left;"><strong>${formatCurrency(item.lineCost)}</strong></td>
      </tr>`).join('')}</tbody>
    </table>`).join('');

  printHtmlDocument(`${mode === 'short' ? 'ناقص المخزن' : 'رصيد المخزن الحالي'} - ${scopeLabel} ${todayLabel()}`, `
    <div class="meta-grid">
      <div class="meta-box"><strong>النطاق</strong><span>${escapeHtml(scopeLabel)}</span></div>
      <div class="meta-box"><strong>إجمالي الكميات</strong><span>${escapeHtml(String(totalQty))}</span></div>
      <div class="meta-box"><strong>قيمة التكلفة</strong><span>${formatCurrency(totalCost)}</span></div>
    </div>
    ${sections}
    <div class="totals">
      <div><span>إجمالي قيمة التكلفة:</span><strong>${formatCurrency(totalCost)}</strong></div>
    </div>
  `, { subtitle: mode === 'short' ? 'الناقص: رصيد صفر، أو عند الحد الأدنى أو أقل منه عند وجود حد أدنى، مجمعاً تحت عنوان كل مخزن' : 'الأصناف ذات الرصيد الحالي فقط، مجمعة تحت عنوان كل مخزن', pageSize: 'A4' });
}
