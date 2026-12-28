import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { VanCustomerSelect } from './van-customer-select';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, d?: string) => d ?? _k,
    i18n: { language: 'ar' },
  }),
}));

function mockMobileViewport() {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

// INV-VAN-CUSTOMER-PICKER-SEARCH-ALL: every van customer picker is the
// sale picker — one tap, keyboard + names, typing filters, name then
// code only, no debt in the list.
describe('VanCustomerSelect (INV-VAN-CUSTOMER-PICKER-SEARCH-ALL)', () => {
  it('mobile: one tap is typable with names visible, typing filters, no debt hint', () => {
    mockMobileViewport();
    render(
      <VanCustomerSelect
        customers={[
          { id: 1, name: 'ابو الدهب', customerCode: 'C-3354' },
          { id: 2, name: 'ابو الزيكو', customerCode: 'C-3360' },
        ]}
        value=""
        onChange={() => {}}
        emptyLabel="-- اختر العميل --"
        placeholder="اختر العميل"
      />,
    );
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.readOnly).toBe(false);
    expect(input.getAttribute('inputmode')).not.toBe('none');
    fireEvent.click(input);
    expect(screen.getByText('ابو الدهب [C-3354]')).toBeTruthy();
    expect(screen.queryByText(/مديونية/)).toBeNull();
    fireEvent.change(input, { target: { value: 'الزيكو' } });
    expect(screen.getByText('ابو الزيكو [C-3360]')).toBeTruthy();
    expect(screen.queryByText('ابو الدهب [C-3354]')).toBeNull();
  });

  it('census: every van customer picker renders VanCustomerSelect, none rebuilds a native/list-only picker', () => {
    const here = __dirname;
    const callers = [
      'van-sale/sale-customer-form.tsx',
      'van-collection/collection-return-form.tsx',
      'VanDamagedSwapModal.tsx',
      'van-pre-sales/booking-header.tsx',
      'van-pre-sales/cart-panel.tsx',
      'VanTripPackagingModal.tsx',
      'VanSaleNewInvoiceModal.tsx',
      'VanSalesHistoryTab.tsx',
      'DriverNewLoadRequisitionView.tsx',
    ];
    for (const rel of callers) {
      const src = fs.readFileSync(path.join(here, rel), 'utf8');
      expect(src, rel).toContain('<VanCustomerSelect');
      expect(src, rel).not.toMatch(/customers\.map\(\(c\) => \(\s*<option/);
    }
    // Company chips: one horizontal scroll row, natural-width cards,
    // in both the load catalog and pre-sales (same duplicated grid).
    for (const rel of [
      'load-requisition/LoadRequisitionCatalogTab.tsx',
      'van-pre-sales/search-results.tsx',
    ]) {
      const src = fs.readFileSync(path.join(here, rel), 'utf8');
      expect(src, rel).toContain("overflowX: 'auto'");
      expect(src, rel).toContain("width: 'max-content'");
      expect(src, rel).not.toContain('minmax(140px, 1fr)');
    }
    const invariants = fs.readFileSync(
      path.resolve(here, '../../../../..', 'ARCHITECTURE_INVARIANTS.md'),
      'utf8',
    );
    expect(invariants.split('INV-VAN-CUSTOMER-PICKER-SEARCH-ALL').length - 1).toBe(1);
  });
});
