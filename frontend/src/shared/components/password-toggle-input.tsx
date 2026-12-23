import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

interface PasswordToggleInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  style?: CSSProperties;
  dir?: string;
  disabled?: boolean;
  ariaLabel?: string;
}

/**
 * Real password input, hidden by default, with an explicit
 * show/hide toggle — never a plain-text field masked by CSS.
 */
export function PasswordToggleInput({
  value,
  onChange,
  placeholder,
  style,
  dir,
  disabled,
  ariaLabel,
}: PasswordToggleInputProps) {
  const { t } = useTranslation();
  const [show, setShow] = useState(false);
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: '6px', width: '100%' }}>
      <input
        type={show ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        style={{ flex: 1, minWidth: 0, ...style }}
        dir={dir}
        disabled={disabled}
        aria-label={ariaLabel}
        autoComplete="new-password"
        data-lpignore="true"
        data-1p-ignore="true"
        data-form-type="other"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
      />
      <button
        type="button"
        onClick={() => setShow((current) => !current)}
        disabled={disabled}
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
    </span>
  );
}
