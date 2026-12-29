import { useState, type FormEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { QueryFeedback } from '@/shared/components/query-feedback';
import { Button } from '@/shared/ui/button';
import { Field } from '@/shared/ui/field';
import { PlusIcon, XIcon } from '@/shared/components/icons/AppIcons';

export function AccountsPartyCard({
  title,
  description,
  isLoading,
  isError,
  error,
  isEmpty,
  loadingText,
  emptyTitle,
  emptyHint,
  quickLabel,
  quickName,
  onQuickNameChange,
  quickPhone,
  onQuickPhoneChange,
  quickPending,
  canManageParty,
  onQuickSubmit,
  quickSubmitLabel,
  permissionHint,
  children,
}: {
  title: string;
  description: string;
  badge?: string;
  isLoading: boolean;
  isError: boolean;
  error: unknown;
  isEmpty: boolean;
  loadingText: string;
  emptyTitle: string;
  emptyHint: string;
  quickLabel: string;
  quickName: string;
  onQuickNameChange: (value: string) => void;
  quickPhone: string;
  onQuickPhoneChange: (value: string) => void;
  quickPending: boolean;
  canManageParty: boolean;
  onQuickSubmit: FormEventHandler<HTMLFormElement>;
  quickSubmitLabel: string;
  permissionHint: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [quickOpen, setQuickOpen] = useState(false);

  return (
    <section className="document-prototype-section">
      <div className="section-header-compact-row">
        <h3 className="document-prototype-section-title">{title}</h3>
        {canManageParty && (
          <div className="section-header-actions-group">
            <Button
              type="button"
              variant="secondary"
              onClick={() => setQuickOpen((open) => !open)}
              className="section-header-action-btn"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}
            >
              {quickOpen ? <XIcon size={13} /> : <PlusIcon size={13} />}
              <span>{quickOpen ? 'إخفاء الإضافة السريعة' : quickLabel}</span>
            </Button>
          </div>
        )}
      </div>
      <p className="muted small section-header-subtitle">{description}</p>
      <QueryFeedback
        isLoading={isLoading}
        isError={isError}
        error={error}
        isEmpty={isEmpty}
        loadingText={loadingText}
        emptyTitle={emptyTitle}
        emptyHint={emptyHint}
      >
        {quickOpen && canManageParty && (
          <form
            className="inline-create-panel"
            onSubmit={onQuickSubmit}
            style={{ marginBottom: '12px' }}
          >
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.3fr) minmax(0, 1fr) auto', gap: '10px', alignItems: 'end' }}>
              <Field label={quickLabel}>
                <input
                  value={quickName}
                  onChange={(event) => onQuickNameChange(event.target.value)}
                  placeholder={quickLabel}
                  disabled={quickPending || !canManageParty}
                />
              </Field>
              <Field label={t('accounts.accounts_party_card.s0', "الهاتف")}>
                <input
                  value={quickPhone}
                  onChange={(event) => onQuickPhoneChange(event.target.value)}
                  placeholder={t('accounts.accounts_party_card.s1', "اختياري")}
                  disabled={quickPending || !canManageParty}
                />
              </Field>
              <div style={{ marginBottom: '10px' }}>
                <Button type="submit" variant="primary" disabled={quickPending || !quickName.trim() || !canManageParty}>
                  {quickSubmitLabel}
                </Button>
              </div>
            </div>
          </form>
        )}
        {!canManageParty ? <div className="muted small" style={{ marginBottom: '8px' }}>{permissionHint}</div> : null}
        {children}
      </QueryFeedback>
    </section>
  );
}
