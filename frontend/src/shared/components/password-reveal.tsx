import { cloneElement, useState, type InputHTMLAttributes, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

interface PasswordRevealProps {
  /** One `<input type="password">`; it keeps its own props, ref and form binding. */
  children: ReactElement<InputHTMLAttributes<HTMLInputElement>>;
}

/**
 * Optional show/hide button around an existing password input (for
 * react-hook-form `register` fields). The input stays a real password
 * input, hidden by default; for controlled value/onChange fields use
 * `PasswordToggleInput`.
 */
export function PasswordReveal({ children }: PasswordRevealProps) {
  const { t } = useTranslation();
  const [show, setShow] = useState(false);
  const { disabled, style } = children.props;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%' }}>
      {cloneElement(children, {
        ...(show ? { type: 'text' } : {}),
        autoComplete: 'new-password',
        ...({
          'data-lpignore': 'true',
          'data-1p-ignore': 'true',
          'data-form-type': 'other',
        } as Record<string, string>),
        style: { ...style, flex: 1, minWidth: 0 },
      })}
      <button
        type="button"
        onClick={() => setShow((current) => !current)}
        disabled={disabled}
        aria-pressed={show}
        style={{
          fontSize: '11.5px',
          fontWeight: 700,
          color: '#170e5e',
          background: '#f1f5f9',
          border: '1px solid #cbd5e1',
          borderRadius: '6px',
          padding: '4px 10px',
          cursor: 'pointer',
          flexShrink: 0,
        }}
      >
        {show ? t('shared.passwordToggle.hide', 'إخفاء') : t('shared.passwordToggle.show', 'إظهار')}
      </button>
    </div>
  );
}
