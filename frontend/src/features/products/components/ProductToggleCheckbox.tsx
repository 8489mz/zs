import type { ReactNode } from 'react';
import type { UseFormRegisterReturn } from 'react-hook-form';

/**
 * Shared green toggle-checkbox row for the product forms (trackSerials
 * and bonusEnabled in Edit/NewProductForm). Extracted so both forms
 * drop back under their file-size baselines after the bonus toggle
 * was added; markup and styles are identical to the inline blocks.
 */
export function ProductToggleCheckbox({
  inputProps,
  disabled,
  children,
}: {
  inputProps: UseFormRegisterReturn;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <div style={{ marginTop: '0.85rem', paddingTop: '0.65rem', borderTop: '1px solid #f1f5f9' }}>
      <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer', fontSize: '0.85rem', fontWeight: 600, color: '#166534' }}>
        <input type="checkbox" {...inputProps} disabled={disabled} style={{ width: 18, height: 18 }} />
        {children}
      </label>
    </div>
  );
}
