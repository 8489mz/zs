// Van settings section — blind settlement, rep discount cap and cash
// discount cards, extracted from sales-inventory-rules.tsx where they
// sat inside the POS-settings block: a wholesale/van tenant has POS
// forced off, so its owner could never see or edit them, while
// retail/restaurant/pharmacy tenants saw the van-only cards wrongly.
// The facade computes showVanSettings from the van signals (van or
// delivery-reps module, or a wholesale/distribution activity — the
// same signals as the van printing box) and passes it as a prop.
// All three cards are van-only (owner visibility matrix): hidden
// from every non-van activity, cash discount included — its POS
// application logic is unchanged, only this card follows van.

import { useTranslation } from 'react-i18next';
import { FormSection } from '@/shared/components/form-section';
import { CheckShieldIcon, LockIcon } from '@/shared/components/icons/AppIcons';
import {
  premiumCardStyle,
  iconBadgeStyle,
  premiumCardTextStyle,
} from '@/features/settings/components/forms/tabs/sales-inventory/sales-inventory-shared';
import type { UseFormReturn } from 'react-hook-form';
import type { SettingsFormInput, SettingsFormOutput } from '@/features/settings/schemas/settings.schema';

export interface SalesInventoryVanSettingsProps {
  form: UseFormReturn<SettingsFormInput, undefined, SettingsFormOutput>;
  disabled: boolean;
  showVanSettings: boolean;
}

export function SalesInventoryVanSettings({ form, disabled, showVanSettings }: SalesInventoryVanSettingsProps) {
  const { t } = useTranslation();
  // The cap range error, read live so the inline message and the
  // save-button disable react while typing.
  const capError = form.formState.errors.vanRepDiscountCapPercent;
  if (!showVanSettings) return null;
  return (
    <FormSection
      title={t(
        'settings.forms.tabs.sales_inventory_settings_tab.van_settings_title',
        'إعدادات مناديب الفان والخصم النقدي',
      )}
      description={t(
        'settings.forms.tabs.sales_inventory_settings_tab.van_settings_desc',
        'ضوابط تصفية المناديب وسقف خصمهم وخصم الدفع النقدي الفوري.',
      )}
    >
      <div
        className="settings-two-col-grid"
        style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '12px' }}
      >
        {showVanSettings && (
          <>
            {/* Card 8.6: Van Sales Blind Settlement (الجرد والتوريد العمياني) */}
            <div style={{ ...premiumCardStyle, cursor: 'default' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
                <div style={iconBadgeStyle}>
                  <LockIcon size={20} color="#170e5e" />
                </div>
                <div style={premiumCardTextStyle}>
                  <strong style={{ fontSize: '0.88rem', color: '#0f172a', fontWeight: 800 }}>
                    {t(
                      'settings.forms.tabs.sales_inventory_settings_tab.s162',
                      'إلزام التوريد العمياني لكاش المناديب (Blind Settlement)',
                    )}
                  </strong>
                  <small className="muted" style={{ fontSize: '0.76rem', color: '#64748b' }}>
                    {form.watch('vanSettlementBlindMode')
                      ? t(
                          'settings.forms.tabs.sales_inventory_settings_tab.s163',
                          'مفعل: إخفاء صافي النقدية المتوقعة وزر المطابقة؛ يُجبر المندوب على عد الكاش الفعلي واحتساب الفروقات رقابياً',
                        )
                      : t(
                          'settings.forms.tabs.sales_inventory_settings_tab.s164',
                          'معطل: يظهر صافي النقدية المتوقعة وزر المطابقة أمام المندوب بشفافية لتسريع التصفية',
                        )}
                  </small>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center' }}>
                <input
                  type="checkbox"
                  id="vanSettlementBlindMode"
                  {...form.register('vanSettlementBlindMode')}
                  disabled={disabled}
                  style={{ width: '18px', height: '18px', cursor: 'pointer', accentColor: '#170e5e' }}
                />
              </div>
            </div>
            {/* Card 8.7: Van Rep Discount Cap (INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING) */}
            <div style={{ ...premiumCardStyle, cursor: 'default' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
                <div style={iconBadgeStyle}>
                  <CheckShieldIcon size={20} color="#170e5e" />
                </div>
                <div style={premiumCardTextStyle}>
                  <strong style={{ fontSize: '0.88rem', color: '#0f172a', fontWeight: 800 }}>
                    {t('settings.forms.tabs.sales_inventory_settings_tab.van_rep_discount_cap', 'سقف خصم المناديب %')}
                  </strong>
                  <small className="muted" style={{ fontSize: '0.76rem', color: '#64748b' }}>
                    {t(
                      'settings.forms.tabs.sales_inventory_settings_tab.van_rep_discount_cap_desc',
                      'الحد الأقصى للخصم الإجمالي (خصم السطور + خصم الفاتورة) الذي يمنحه أي مندوب. الافتراضي 5%. فوق الحد الفاتورة بتتقفل والمندوب يقلل الخصم. صفر يعني منع الخصم تماماً.',
                    )}
                  </small>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '2px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <input
                    type="number"
                    id="vanRepDiscountCapPercent"
                    min={0}
                    max={100}
                    {...form.register('vanRepDiscountCapPercent', {
                      valueAsNumber: true,
                      // INV-VAN-REP-DISCOUNT-CAP-RANGE: validate on
                      // every change so the inline error and the
                      // save-button disable react while typing
                      // (the form validates on submit only).
                      onChange: () => {
                        void form.trigger('vanRepDiscountCapPercent');
                      },
                    })}
                    disabled={disabled}
                    style={{
                      width: '64px',
                      height: '30px',
                      padding: '0 6px',
                      fontSize: '0.85rem',
                      fontWeight: 800,
                      textAlign: 'center',
                      border: capError ? '1px solid #dc2626' : '1px solid #cbd5e1',
                      borderRadius: '6px',
                    }}
                  />
                  <span style={{ fontSize: '0.85rem', fontWeight: 800, color: '#170e5e' }}>%</span>
                </div>
                {capError ? (
                  <span style={{ fontSize: '0.72rem', color: '#dc2626', fontWeight: 700 }}>{capError.message}</span>
                ) : null}
              </div>
            </div>
          </>
        )}
        {showVanSettings && (
          <>
            {/* Card 8.8: Cash Discount % (INV-VAN-PRICE-LIST-WIRING) */}
            <div style={{ ...premiumCardStyle, cursor: 'default' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flex: 1, minWidth: 0 }}>
                <div style={iconBadgeStyle}>
                  <CheckShieldIcon size={20} color="#170e5e" />
                </div>
                <div style={premiumCardTextStyle}>
                  <strong style={{ fontSize: '0.88rem', color: '#0f172a', fontWeight: 800 }}>
                    {t('settings.forms.tabs.sales_inventory_settings_tab.cash_discount_percent', 'خصم الدفع النقدي %')}
                  </strong>
                  <small className="muted" style={{ fontSize: '0.76rem', color: '#64748b' }}>
                    {t(
                      'settings.forms.tabs.sales_inventory_settings_tab.cash_discount_percent_desc',
                      'خصم النظام على الدفع النقدي الفوري فقط (لا يسري على الآجل أو البطاقة أو المقسّط). يُحسب من سعر البيع بعد خصم المندوب، ولا يحتاج رمز مشرف. صفر يعني إيقافه.',
                    )}
                  </small>
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                <input
                  type="number"
                  id="cashDiscountPercent"
                  min={0}
                  max={100}
                  {...form.register('cashDiscountPercent', { valueAsNumber: true })}
                  disabled={disabled}
                  style={{
                    width: '64px',
                    height: '30px',
                    padding: '0 6px',
                    fontSize: '0.85rem',
                    fontWeight: 800,
                    textAlign: 'center',
                    border: '1px solid #cbd5e1',
                    borderRadius: '6px',
                  }}
                />
                <span style={{ fontSize: '0.85rem', fontWeight: 800, color: '#170e5e' }}>%</span>
              </div>
            </div>
          </>
        )}
      </div>
    </FormSection>
  );
}
