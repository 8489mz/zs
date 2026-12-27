/* Creating, resuming and billing a recurring contract needs sale authority or a
 * manager PIN; these are the screen side of that rule. */
import { useState, type FC } from 'react';
import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { userHasAnyPermission } from '@/shared/hooks/use-permission';
import { useAuthStore } from '@/stores/auth-store';

export function useNeedsSubscriptionPin(): boolean {
  const user = useAuthStore((state) => state.user);
  if (String(user?.role || '') === 'admin') return false;
  return !userHasAnyPermission(user, ['canEditInvoices', 'canManageSettings', 'accounting']);
}

export const SubscriptionPinField: FC<{ value: string; onChange: (value: string) => void; disabled?: boolean }> = ({
  value,
  onChange,
  disabled,
}) => (
  <label style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '13px', fontWeight: 600 }}>
    <span>رمز اعتماد المدير أو كلمة المرور *</span>
    <input
      type="password"
      inputMode="numeric"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
      placeholder="أدخل رمز المدير أو كلمة المرور"
      autoComplete="new-password"
      data-lpignore="true"
      data-1p-ignore="true"
      data-form-type="other"
      style={{ width: '100%', height: '36px', padding: '6px 10px', borderRadius: '8px', border: '1px solid #cbd5e1' }}
    />
  </label>
);

/** Asks for the manager PIN before an action; mounted only while open. */
export const SubscriptionApprovalDialog: FC<{
  title: string;
  message: string;
  onClose: () => void;
  onConfirm: (managerPin: string) => void;
}> = ({ title, message, onClose, onConfirm }) => {
  const [pin, setPin] = useState('');
  const submit = () => {
    if (pin.trim()) onConfirm(pin.trim());
  };
  return (
    <StandardDialog open onClose={onClose} title={title} size="sm">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}
      >
        <p style={{ margin: 0, fontSize: '13px' }}>{message}</p>
        <SubscriptionPinField value={pin} onChange={setPin} />
        <StandardDialogFooter
          onClose={onClose}
          primaryButton={{ label: 'اعتماد وتنفيذ', disabled: !pin.trim(), onClick: submit }}
        />
      </form>
    </StandardDialog>
  );
};
