import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ImportWorkbench } from '@/shared/components/ImportWorkbench';
import type { ImportFieldMapping } from '@/shared/components/import-workbench.utils';

// The products field mappings, as wired in SettingsBackupImportSection
// (unit keys only; the duplicate check needs no other field).
const PRODUCTS_UNIT_MAPPINGS: ImportFieldMapping[] = [
  { key: 'name', label: 'اسم الصنف', aliases: ['اسم الصنف (إجباري)', 'اسم الصنف', 'name'] },
  { key: 'unitName', label: 'وحدة القياس الأساسية', aliases: ['وحدة القياس الأساسية', 'unit', 'unitName'] },
  { key: 'saleUnit', label: 'وحدة البيع', aliases: ['وحدة البيع', 'saleUnit', 'sale_unit'] },
  { key: 'purchaseUnit', label: 'وحدة الشراء', aliases: ['وحدة الشراء', 'purchaseUnit', 'purchase_unit'] },
  { key: 'extraUnitName', label: 'اسم وحدة إضافية', aliases: ['اسم وحدة إضافية', 'اسم وحدة إضافية 1', 'extraUnitName'] },
  { key: 'extraUnitMultiplier', label: 'معامل الوحدة الإضافية', aliases: ['معامل الوحدة الإضافية', 'معامل الوحدة الإضافية 1', 'extraUnitMultiplier'] },
  { key: 'extraUnitBarcode', label: 'باركود الوحدة الإضافية', aliases: ['باركود الوحدة الإضافية', 'extraUnitBarcode'] },
  { key: 'extraUnit2Name', label: 'اسم وحدة إضافية 2', aliases: ['اسم وحدة إضافية 2', 'extraUnit2Name'] },
  { key: 'extraUnit2Multiplier', label: 'معامل الوحدة الإضافية 2', aliases: ['معامل الوحدة الإضافية 2', 'extraUnit2Multiplier'] },
  { key: 'extraUnit2Barcode', label: 'باركود الوحدة الإضافية 2', aliases: ['باركود الوحدة الإضافية 2', 'extraUnit2Barcode'] },
];

/* The real unit-b fixture files (backend/test/fixtures/import/),
 * verified cell by cell: base قطعة, sale علبة, purchase كرتونة; the
 * duplicate file carries كرتونة ×24 twice, the box file صندوق ×6
 * then كرتونة ×24. The preview tests upload the actual .xlsx files
 * so the suite can never again pin a hand-typed row shifted one
 * column from the sheet. */
const FIXTURES_DIR = path.resolve(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'backend',
  'test',
  'fixtures',
  'import',
);

/* The exact normalized unit row the box/carton fixture sends. */
const EXPECTED_BOX_UNIT_ROW = {
  name: 'اختبار صندوق كرتونة',
  unitName: 'قطعة',
  saleUnit: 'علبة',
  purchaseUnit: 'كرتونة',
  extraUnitName: 'صندوق',
  extraUnitMultiplier: '6',
  extraUnitBarcode: '777000000002',
  extraUnit2Name: 'كرتونة',
  extraUnit2Multiplier: '24',
  extraUnit2Barcode: '777000000003',
};

async function uploadXlsx(container: HTMLElement, fileName: string) {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error('File input not found');
  }

  const user = userEvent.setup();
  const bytes = readFileSync(path.join(FIXTURES_DIR, fileName));
  await user.upload(
    input,
    new File([bytes], fileName, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }),
  );
  return user;
}

async function uploadCsv(container: HTMLElement, contents: string, fileName = 'import.csv') {
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) {
    throw new Error('File input not found');
  }

  const user = userEvent.setup();
  await user.upload(input, new File([contents], fileName, { type: 'text/csv' }));
  return user;
}

describe('ImportWorkbench', () => {
  it('shows missing required columns and blocks the import action', async () => {
    const onImportRows = vi.fn();
    const { container } = render(
      <ImportWorkbench
        title="استيراد المنتجات"
        requiredColumns={['name', 'price']}
        onDownloadTemplate={vi.fn()}
        onImportRows={onImportRows}
      />,
    );

    await uploadCsv(container, 'name\nتفاح');

    expect(await screen.findByText(/العمود المطلوب غير موجود:\s*price/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'استيراد الآن' })).toBeDisabled();
    expect(onImportRows).not.toHaveBeenCalled();
  });

  it('renders backend warnings after a successful import', async () => {
    const onImportRows = vi.fn().mockResolvedValue({
      inserted: 1,
      updated: 1,
      warnings: ['تم تجاهل stockQty للمنتج الموجود.', 'الصف 3 (برتقال): العميل موجود مسبقًا، فتم تجاهل الرصيد الافتتاحي 500 ولم يتغير رصيده الحالي.'],
    });

    const { container } = render(
      <ImportWorkbench
        title="استيراد المنتجات"
        requiredColumns={['name', 'price']}
        onDownloadTemplate={vi.fn()}
        onImportRows={onImportRows}
      />,
    );

    const user = await uploadCsv(container, 'name,price\nتفاح,10\nبرتقال,20');

    expect(await screen.findByText('تفاح')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'استيراد الآن' }));

    await waitFor(() => {
      expect(onImportRows).toHaveBeenCalledWith([
        { name: 'تفاح', price: '10' },
        { name: 'برتقال', price: '20' },
      ]);
    });

    expect(await screen.findByText(/تمت العملية بنجاح/)).toBeInTheDocument();
    expect(screen.getByText(/2 ملاحظة \(اكتمل الاستيراد بنجاح دون أخطاء\)/)).toBeInTheDocument();
    const detailsToggle = screen.getByText(/عرض تفاصيل الملحوظات \(2\)/);
    const details = detailsToggle.closest('details');
    expect(details).not.toHaveAttribute('open');
    await user.click(detailsToggle);
    expect(details).toHaveAttribute('open');
    expect(screen.getByText('تم تجاهل stockQty للمنتج الموجود.')).toBeInTheDocument();
  });

  it('renders custom templateOptions and triggers download callbacks', async () => {    const onDownloadRetail = vi.fn();
    const onDownloadVan = vi.fn();
    const user = userEvent.setup();

    render(
      <ImportWorkbench
        title="استيراد العملاء"
        requiredColumns={['name']}
        templateOptions={[
          { label: 'قالب تجزئة ونقدي', onDownload: onDownloadRetail },
          { label: 'قالب جملة وتوزيع (فان)', variant: 'primary', onDownload: onDownloadVan },
        ]}
        onImportRows={vi.fn()}
      />,
    );

    const retailBtn = screen.getByRole('button', { name: 'قالب تجزئة ونقدي' });
    const vanBtn = screen.getByRole('button', { name: 'قالب جملة وتوزيع (فان)' });

    expect(retailBtn).toBeInTheDocument();
    expect(vanBtn).toBeInTheDocument();

    await user.click(retailBtn);
    expect(onDownloadRetail).toHaveBeenCalledTimes(1);

    await user.click(vanBtn);
    expect(onDownloadVan).toHaveBeenCalledTimes(1);
  });

  // INV-IMPORT-DUPLICATE-UNIT-PREVIEW-BLOCK: the preview must surface
  // a duplicate extra unit before import and block استيراد الآن until
  // the sheet is fixed — the backend only reports the dropped
  // duplicate after the import, when a bogus unit is already stored.
  it('shows the duplicate-unit warning in preview and blocks import', async () => {
    const onImportRows = vi.fn();
    const { container } = render(
      <ImportWorkbench
        title="استيراد الأصناف"
        requiredColumns={['اسم الصنف']}
        requiredFieldKeys={['name']}
        fieldMappings={PRODUCTS_UNIT_MAPPINGS}
        onDownloadTemplate={vi.fn()}
        onImportRows={onImportRows}
      />,
    );

    await uploadXlsx(container, 'unit-b-duplicate-unit.xlsx');

    const warning = await screen.findByText(/وحدة إضافية مكررة الاسم/);
    expect(warning.textContent).toContain('اختبار وحدة مكررة');
    expect(warning.textContent).toContain('"كرتونة"');
    expect(warning.textContent).toContain('(معامل 24)');
    // 777000000013 is the dropped second extra's barcode, not the
    // multiplier: the warning must name the unit and its factor,
    // never the barcode the old shifted row asserted.
    expect(warning.textContent).not.toContain('777000000013');
    expect(screen.getByRole('button', { name: 'استيراد الآن' })).toBeDisabled();
    expect(onImportRows).not.toHaveBeenCalled();
  });

  it('leaves import enabled for distinct extra units (box + carton)', async () => {
    const onImportRows = vi.fn().mockResolvedValue({ inserted: 1, updated: 0, warnings: [] });
    const { container } = render(
      <ImportWorkbench
        title="استيراد الأصناف"
        requiredColumns={['اسم الصنف']}
        requiredFieldKeys={['name']}
        fieldMappings={PRODUCTS_UNIT_MAPPINGS}
        onDownloadTemplate={vi.fn()}
        onImportRows={onImportRows}
      />,
    );

    const user = await uploadXlsx(container, 'unit-b-box-carton.xlsx');

    expect(await screen.findByText('اختبار صندوق كرتونة')).toBeInTheDocument();
    expect(screen.queryByText(/وحدة إضافية مكررة الاسم/)).not.toBeInTheDocument();
    const importButton = screen.getByRole('button', { name: 'استيراد الآن' });
    expect(importButton).not.toBeDisabled();
    await user.click(importButton);
    expect(onImportRows).toHaveBeenCalledTimes(1);
    expect(onImportRows).toHaveBeenCalledWith([EXPECTED_BOX_UNIT_ROW]);
  });
});
