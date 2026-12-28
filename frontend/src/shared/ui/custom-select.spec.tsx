import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CustomSelect } from './custom-select';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, d?: string) => d ?? _k, i18n: { language: 'ar' } }),
}));

const options = [
  { value: 'all', label: 'كافة الخطوط' },
  { value: 'a', label: 'خط الشرق والجمهورية' },
];

function mockViewport(mobile: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: mobile,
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

describe('CustomSelect mobileListOnly (INV-VAN-MOBILE-DROPDOWN-LIST-ONLY)', () => {
  it('mobile: tap opens list only, readOnly + inputMode none, no text selection', () => {
    mockViewport(true);
    render(<CustomSelect value="all" onChange={() => {}} options={options} mobileListOnly />);
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.readOnly).toBe(true);
    expect(input.getAttribute('inputmode')).toBe('none');
    fireEvent.click(input);
    expect(screen.getByText('خط الشرق والجمهورية')).toBeTruthy();
    expect(input.selectionStart === input.selectionEnd || input.selectionStart === null).toBe(true);
  });

  it('desktop: unchanged — editable, click selects all for type/search', () => {
    mockViewport(false);
    render(<CustomSelect value="all" onChange={() => {}} options={options} mobileListOnly />);
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.readOnly).toBe(false);
    fireEvent.click(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('كافة الخطوط'.length);
  });
});

describe('CustomSelect mobile list-only default (INV-MOBILE-DROPDOWN-LIST-ONLY-DEFAULT)', () => {
  it('mobile default (no prop): list only everywhere', () => {
    mockViewport(true);
    render(<CustomSelect value="all" onChange={() => {}} options={options} />);
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.readOnly).toBe(true);
    expect(input.getAttribute('inputmode')).toBe('none');
  });

  it('mobile opt-out and create-option stay typable', () => {
    mockViewport(true);
    const { unmount } = render(
      <CustomSelect value="all" onChange={() => {}} options={options} mobileListOnly={false} />,
    );
    expect((screen.getByRole('combobox') as HTMLInputElement).readOnly).toBe(false);
    unmount();
    render(<CustomSelect value="all" onChange={() => {}} options={options} onCreateOption={() => {}} />);
    expect((screen.getByRole('combobox') as HTMLInputElement).readOnly).toBe(false);
  });
});


describe('CustomSelect stackedOptions', () => {
  it('renders long details under the label so the label is not squeezed vertically', () => {
    mockViewport(true);
    render(
      <CustomSelect
        value=""
        onChange={() => {}}
        stackedOptions
        options={[{ value: '1', label: 'فاتورة VAN-1 — ٢٨ ديسمبر ٢٠٢٦', hint: 'الإجمالي 770.00 ج.م • كاش • مدفوع 770.00 • باقي 0.00' }]}
      />,
    );
    fireEvent.click(screen.getByRole('combobox'));
    const label = screen.getByText('فاتورة VAN-1 — ٢٨ ديسمبر ٢٠٢٦');
    const hint = screen.getByText(/الإجمالي 770/);
    expect(label.closest('.custom-combobox-option')?.getAttribute('style')).toContain('flex-direction: column');
    expect(hint.getAttribute('style')).toContain('white-space: normal');
  });
});
