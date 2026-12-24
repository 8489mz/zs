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
