import { useTranslation } from 'react-i18next';
import type { CSSProperties } from 'react';
import type { UseFormReturn } from 'react-hook-form';
import type { SettingsFormInput, SettingsFormOutput } from '@/features/settings/schemas/settings.schema';
import type { AppSettings } from '@/types/domain';
import { FormSection } from '@/shared/components/form-section';

const checkboxGridStyle: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(145px, 1fr))',
  gap: '6px',
};

const checkboxStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  padding: '6px 9px',
  borderRadius: '6px',
  border: '1px solid var(--border-color, #e2e8f0)',
  background: 'var(--surface-color, #ffffff)',
  cursor: 'pointer',
  fontSize: '11.5px',
  fontWeight: 600,
  color: 'var(--text-color, #334155)',
  userSelect: 'none',
  lineHeight: '1.3',
  transition: 'background 0.15s ease, border-color 0.15s ease',
};

const checkboxInputStyle: CSSProperties = {
  margin: 0,
  width: '15px',
  height: '15px',
  accentColor: 'var(--primary-color, #0284c7)',
  cursor: 'pointer',
};

const groupCardStyle: CSSProperties = {
  background: 'var(--panel-subtle, rgba(248, 250, 252, 0.6))',
  border: '1px solid var(--border-color, #e2e8f0)',
  borderRadius: '8px',
  padding: '8px 12px',
  display: 'flex',
  flexDirection: 'column',
  gap: '8px',
};

interface VanPrintingSettingsSectionProps {
  form: UseFormReturn<SettingsFormInput, undefined, SettingsFormOutput>;
  disabled: boolean;
  settings?: AppSettings;
  rawActivity: string;
}

/**
 * Van-rep printing box inside the one general printing-settings place.
 * Extracted from PrintingSettingsTab (file-size cap); behaviour unchanged.
 */
export function VanPrintingSettingsSection({ form, disabled, settings, rawActivity }: VanPrintingSettingsSectionProps) {
  const { t } = useTranslation();
  // INV-VAN-PRINT-SETTINGS-SECTION: the van-rep printing box lives inside
  // this one printing-settings place and renders only for van tenants —
  // delivery-reps/van module on, or a wholesale/distribution activity
  // (same signals SettingsMainForm uses for the wholesale vertical).
  const isWholesaleVertical = rawActivity === 'wholesale_van' || rawActivity === 'wholesale' || rawActivity === 'distribution' || rawActivity.includes('توزيع') || rawActivity.includes('فان') || rawActivity.includes('جمل');
  const showVanPrintSettings =
    Boolean(form.watch('deliveryRepsModuleEnabled') ?? settings?.deliveryRepsModuleEnabled) ||
    Boolean(form.watch('vanSalesModuleEnabled') ?? (settings as any)?.vanSalesModuleEnabled) ||
    isWholesaleVertical;
  const vanTransferNumbersOn = form.watch('vanPrintShowTransferNumbers') !== false;
  // The schema/contracts seed walletNumber/instapayAddress with this
  // placeholder when unset; it is NOT the tenant's number, so the fields
  // below show empty until he types his own (and it never prints).
  const transferPlaceholders = ['01018017523']; // 522 is a genuine typed number, never hidden
  const genuineTransferValue = (value: unknown) => {
    const text = String(value || '').trim();
    const digits = text.replace(/[^0-9]/g, '');
    const local = digits.startsWith('0020') ? `0${digits.slice(4)}` : digits.startsWith('20') && digits.length === 12 ? `0${digits.slice(2)}` : digits;
    return text && !transferPlaceholders.includes(local) ? text : '';
  };
  const vanWalletNumber = genuineTransferValue(form.watch('walletNumber'));
  const vanInstapayAddress = genuineTransferValue(form.watch('instapayAddress'));
  const vanWalletProviderRaw = String(form.watch('walletProviderName') || '').trim();
  const vanWalletProvider =
    vanWalletProviderRaw === 'فودافون كاش' && !vanWalletNumber ? '' : vanWalletProviderRaw;
  if (!showVanPrintSettings) return null;
  return (
    <FormSection
      title={t('settings.forms.tabs.printing_settings_tab.van_print_title', "إعدادات طباعة مندوب الفان")}
      description={t('settings.forms.tabs.printing_settings_tab.van_print_desc', "البيانات اللي تظهر في فاتورة المندوب وسندات التحصيل والتسوية. كلها شغالة افتراضياً، وشيل العلامة يخفي البند من طباعة المندوب بس من غير ما يأثر على فاتورة الكاشير.")}
    >
      <div className="settings-print-options-grid" style={checkboxGridStyle}>
        <label className="settings-print-option" style={checkboxStyle}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('vanPrintShowCustomerBalance')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.van_print_customer_balance', "إظهار كشف حساب العميل (رصيد سابق / حالي)")}
        </label>
        <label className="settings-print-option" style={checkboxStyle}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('vanPrintShowCustomerAddress')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.van_print_customer_address', "إظهار عنوان العميل")}
        </label>
        <label className="settings-print-option" style={checkboxStyle}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('vanPrintShowItemCount')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.van_print_item_count', "عدد الأصناف في فاتورة المندوب")}
        </label>
        <label className="settings-print-option" style={checkboxStyle}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('vanPrintShowRepVehicle')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.van_print_rep_vehicle', "إظهار سيارة المندوب")}
        </label>
        <label className="settings-print-option" style={checkboxStyle}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('vanPrintShowWarehouse')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.van_print_warehouse', "إظهار المستودع")}
        </label>
        <label className="settings-print-option" style={{ ...checkboxStyle, gridColumn: '1 / -1' }}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('printShowConsumerPriceOnReceipt')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.print_show_consumer_price_on_receipt', "إظهار سعر المستهلك وهامش المحل في فاتورة المندوب")}
        </label>
        <label className="settings-print-option" style={{ ...checkboxStyle, gridColumn: '1 / -1' }}>
          <input type="checkbox" style={checkboxInputStyle} {...form.register('vanPrintShowTransferNumbers')} disabled={disabled} />
          {t('settings.forms.tabs.printing_settings_tab.van_print_transfer_numbers', "إظهار أرقام التحويل (إنستاباي / محفظة) في آخر الفاتورة")}
        </label>
      </div>
      {vanTransferNumbersOn && (
        <div style={{ ...groupCardStyle, marginTop: '8px' }}>
          <div className="document-prototype-grid compact-grid-2">
            <div className="field">
              <label>
                {t('settings.forms.tabs.printing_settings_tab.van_print_instapay', "إنستاباي")}
                <input
                  className="purchase-prototype-field-input"
                  type="text"
                  dir="ltr"
                  value={vanInstapayAddress}
                  onChange={(event) => form.setValue('instapayAddress', event.target.value, { shouldDirty: true, shouldValidate: true })}
                  disabled={disabled}
                  placeholder={t('settings.forms.tabs.printing_settings_tab.van_print_instapay_placeholder', "رقم أو عنوان إنستاباي بتاعك")}
                />
              </label>
            </div>
            <div className="field">
              <label>
                {t('settings.forms.tabs.printing_settings_tab.van_print_wallet', "محفظة")}
                <input
                  className="purchase-prototype-field-input"
                  type="text"
                  dir="ltr"
                  value={vanWalletNumber}
                  onChange={(event) => form.setValue('walletNumber', event.target.value, { shouldDirty: true, shouldValidate: true })}
                  disabled={disabled}
                  placeholder={t('settings.forms.tabs.printing_settings_tab.van_print_wallet_placeholder', "رقم المحفظة بتاعك")}
                />
              </label>
            </div>
            <div className="field">
              <label>
                {t('settings.forms.tabs.printing_settings_tab.van_print_wallet_provider', "اسم المحفظة (اختياري)")}
                <input
                  className="purchase-prototype-field-input"
                  type="text"
                  value={vanWalletProvider}
                  onChange={(event) => form.setValue('walletProviderName', event.target.value, { shouldDirty: true, shouldValidate: true })}
                  disabled={disabled}
                  placeholder={t('settings.forms.tabs.printing_settings_tab.van_print_wallet_provider_placeholder', "محفظة إلكترونية")}
                />
              </label>
            </div>
          </div>
          <small style={{ fontSize: '0.72rem', color: '#64748b', display: 'block' }}>
            {t('settings.forms.tabs.printing_settings_tab.van_print_transfer_help', "أدخل أرقام التحويل واحفظ الإعدادات لتظهر أسفل فاتورة المندوب، أو اترك الحقل فارغاً لإخفائه.")}
          </small>
        </div>
      )}
    </FormSection>
  );
}
