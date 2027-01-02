import { Button } from '@/shared/ui/button';
import { ReportPrintMenu } from '@/shared/components/ReportPrintMenu';
import { toast } from '@/shared/components/system-alert';
import { downloadExcelFile, printHtmlDocument } from '@/lib/browser';
import {
  buildReportTableExcelRows,
  buildReportTablePrintHtml,
  type ReportTableInput,
} from '@/shared/lib/report-table-export';

// INV-REPORT-PRINT-EXPORT-PARITY: the print + Excel pair for a
// report/list screen, over the caller's already-filtered table.
export function ReportPrintExportActions({
  title,
  filename,
  table,
  disabled,
  landscape,
}: {
  title: string;
  filename: string;
  table: () => ReportTableInput;
  disabled?: boolean;
  landscape?: boolean;
}) {
  const handlePrint = () => {
    try {
      printHtmlDocument(title, buildReportTablePrintHtml(table()), {
        pageSize: 'A4',
        orientation: landscape ? 'landscape' : 'portrait',
      });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : 'فشلت الطباعة');
    }
  };
  const handleExport = () => {
    const built = table();
    downloadExcelFile(filename, built.headers, buildReportTableExcelRows(built));
  };
  return (
    <>
      <Button variant="secondary" onClick={handleExport} disabled={disabled}>
        تصدير Excel
      </Button>
      <ReportPrintMenu onPrintA4={handlePrint} disabled={disabled} />
    </>
  );
}
