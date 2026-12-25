import { useTranslation } from 'react-i18next';
import type { UseFormReturn } from 'react-hook-form';
import type { SettingsFormInput, SettingsFormOutput } from '@/features/settings/schemas/settings.schema';
import type { AppSettings } from '@/types/domain';
import type { BridgeLocalPrintersConfig, BridgePrinterConfigResponse, BridgeReceiptWidthOverride } from '@/shared/lib/hardware-bridge-client';
import { saveWorkstationPrinterPreference } from '@/lib/printer-preferences';
import { FormSection } from '@/shared/components/form-section';
import { CustomSelect } from '@/shared/ui/custom-select';
import { AppIcons } from '@/shared/components/icons/AppIcons';

interface BridgeDirectPrintersSectionProps {
  form: UseFormReturn<SettingsFormInput, undefined, SettingsFormOutput>;
  disabled: boolean;
  settings?: AppSettings;
  bridgePrinters: string[] | null;
  bridgeConfig?: BridgePrinterConfigResponse | null;
  isScanning?: boolean;
  isSavingLocalConfig?: boolean;
  onRefreshPrinters: () => void;
  onSaveLocalBridgeConfig?: (patch: Partial<Pick<BridgeLocalPrintersConfig, 'cashier' | 'barcode' | 'document' | 'receiptWidthMm'>>) => void;
  showPosSettings: boolean;
  showBarcodePrinter: boolean;
}

function buildBridgePrinterOptions(
  printers: string[],
  currentValue: string,
  emptyLabel: string,
) {
  return [
    { value: '', label: emptyLabel },
    ...(currentValue && !printers.includes(currentValue)
      ? [{ value: currentValue, label: `${currentValue} (محفوظة)` }]
      : []),
    ...printers.map((name) => ({ value: name, label: name })),
  ];
}

export function BridgeDirectPrintersSection({
  form,
  disabled,
  settings,
  bridgePrinters,
  bridgeConfig,
  isScanning,
  isSavingLocalConfig,
  onRefreshPrinters,
  onSaveLocalBridgeConfig,
  showPosSettings,
  showBarcodePrinter,
}: BridgeDirectPrintersSectionProps) {
  const { t } = useTranslation();
  if (typeof window !== 'undefined' && (window as any).electronPrinter) return null;
  if (!showPosSettings && !showBarcodePrinter) return null;

  const hasBridgeList = bridgePrinters !== null && bridgePrinters.length > 0;
  const supportsMachineConfig = Boolean(bridgeConfig?.success && bridgeConfig?.supported && bridgeConfig?.printers);
  const isLegacyBridge = hasBridgeList && bridgeConfig !== undefined && bridgeConfig !== null && !supportsMachineConfig;
  const machineName = String(bridgeConfig?.machineName || '').trim();
  const bridgePrintersMap = bridgeConfig?.printers;

  const currentCashier = supportsMachineConfig
    ? String(bridgePrintersMap?.cashier || '').trim()
    : String(form.watch('posWindowsPrinterName') || settings?.posWindowsPrinterName || '').trim();
  const currentBarcode = supportsMachineConfig
    ? String(bridgePrintersMap?.barcode || '').trim()
    : String(form.watch('posWindowsBarcodePrinterName') || settings?.posWindowsBarcodePrinterName || '').trim();
  const currentDocument = supportsMachineConfig
    ? String(bridgePrintersMap?.document || '').trim()
    : String(form.watch('posWindowsDocumentPrinterName') || settings?.posWindowsDocumentPrinterName || '').trim();
  const currentReceiptWidth: BridgeReceiptWidthOverride =
    bridgePrintersMap?.receiptWidthMm === 58 ? 58 : bridgePrintersMap?.receiptWidthMm === 80 ? 80 : 0;

  const defaultOptionLabel = t('settings.forms.tabs.printing_settings_tab.s180', '- الطباعة العادية (نافذة المتصفح) -');
  const controlsDisabled = disabled || Boolean(isSavingLocalConfig);

  const handlePrinterRoleChange = (role: 'cashier' | 'barcode' | 'document', val: string) => {
    const clean = String(val || '').trim();
    const formField =
      role === 'cashier'
        ? 'posWindowsPrinterName'
        : role === 'barcode'
          ? 'posWindowsBarcodePrinterName'
          : 'posWindowsDocumentPrinterName';

    if (supportsMachineConfig && onSaveLocalBridgeConfig) {
      form.setValue(formField, clean, { shouldDirty: false, shouldValidate: false });
      onSaveLocalBridgeConfig({ [role]: clean });
      return;
    }

    if (isLegacyBridge) {
      saveWorkstationPrinterPreference('bridge', role, clean);
      form.setValue(formField, clean, { shouldDirty: true, shouldValidate: true });
      return;
    }

    form.setValue(formField, clean, { shouldDirty: true, shouldValidate: true });
  };

  const handleMachineReceiptWidthChange = (rawVal: string) => {
    if (!supportsMachineConfig || !onSaveLocalBridgeConfig) return;
    const parsed: BridgeReceiptWidthOverride = rawVal === '58' ? 58 : rawVal === '80' ? 80 : 0;
    onSaveLocalBridgeConfig({ receiptWidthMm: parsed });
  };

  return (
    <FormSection
      title={t('settings.forms.tabs.printing_settings_tab.s177', 'الطابعات المحفوظة والطباعة الصامتة عبر الجسر (نسخة المتصفح SaaS)')}
      description={
        supportsMachineConfig
          ? 'تُحفظ طابعات هذا الجهاز محلياً داخل جسر Z-Systems على هذا الكمبيوتر فقط، فتبقى مستقلة تماماً عن باقي أجهزة الكاشير ولا تتأثر بتبديل المتصفح أو حساب الكاشير.'
          : t(
              'settings.forms.tabs.printing_settings_tab.s178',
              'اختر طابعات ويندوز مرة واحدة عبر جسر Z-Systems المحلي ليحفظها النظام ويرسل الفواتير والباركود إليها تلقائياً دون اختيارها في كل مرة.',
            )
      }
    >
      {supportsMachineConfig && (
        <div
          style={{
            marginBottom: '12px',
            padding: '10px 12px',
            borderRadius: '8px',
            background: '#f0fdf4',
            border: '1px solid #bbf7d0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '8px',
            fontSize: '0.78rem',
            color: '#166534',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 700 }}>
            <AppIcons.CheckCircle size={15} />
            <span>
              إعدادات مستقلة لهذا الجهاز فقط{machineName ? `: ${machineName}` : ''} — تُحفظ فورياً في الجسر المحلي دون التأثير على أجهزة الكاشير الأخرى.
            </span>
          </span>
          {disabled && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.72rem', color: '#475569', fontWeight: 600 }}>
              <AppIcons.Lock size={12} />
              <span>التعديل متاح للمدير فقط</span>
            </span>
          )}
        </div>
      )}

      {isLegacyBridge && (
        <div
          style={{
            marginBottom: '12px',
            padding: '10px 12px',
            borderRadius: '8px',
            background: '#fffbeb',
            border: '1px solid #fde68a',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            fontSize: '0.76rem',
            color: '#92400e',
          }}
        >
          <AppIcons.AlertTriangle size={15} />
          <span>
            تستخدم إصداراً سابقاً من جسر Z-Systems؛ حدّث الجسر إلى الإصدار 1.3.0 لحفظ طابعات كل جهاز كاشير بشكل مستقل تماماً عن المتصفح وحسابات المستخدمين.
          </span>
        </div>
      )}

      <div className="document-prototype-grid compact-grid-2">
        {showPosSettings && (
          <div className="field">
            <label>{t('settings.forms.tabs.printing_settings_tab.s179', 'اسم طابعة ويندوز للكاشير (الريسيت)')}</label>
            {hasBridgeList ? (
              <CustomSelect
                value={currentCashier}
                onChange={(val) => handlePrinterRoleChange('cashier', val)}
                options={buildBridgePrinterOptions(bridgePrinters, currentCashier, defaultOptionLabel)}
                disabled={controlsDisabled}
              />
            ) : (
              <input
                className="purchase-prototype-field-input"
                {...form.register('posWindowsPrinterName')}
                disabled={disabled}
                placeholder={t('settings.forms.tabs.printing_settings_tab.s181', 'مثال: EPSON WF-C5290BA — اكتب الاسم كما يظهر في ويندوز')}
              />
            )}
          </div>
        )}

        {showBarcodePrinter && (
          <div className="field">
            <label>طابعة الباركود عبر الجسر المحلي (الاستيكر — اختياري)</label>
            {hasBridgeList ? (
              <CustomSelect
                value={currentBarcode}
                onChange={(val) => handlePrinterRoleChange('barcode', val)}
                options={buildBridgePrinterOptions(bridgePrinters, currentBarcode, defaultOptionLabel)}
                disabled={controlsDisabled}
              />
            ) : (
              <input
                className="purchase-prototype-field-input"
                {...form.register('posWindowsBarcodePrinterName')}
                disabled={disabled}
                placeholder="مثال: Xprinter XP-246B — كما يظهر في طابعات ويندوز"
              />
            )}
          </div>
        )}

        <div className="field">
          <label>طابعة الفواتير والمستندات (A4 — عبر الجسر، اختياري)</label>
          {hasBridgeList ? (
            <CustomSelect
              value={currentDocument}
              onChange={(val) => handlePrinterRoleChange('document', val)}
              options={buildBridgePrinterOptions(bridgePrinters, currentDocument, '- نفس طابعة الكاشير / نافذة المتصفح -')}
              disabled={controlsDisabled}
            />
          ) : (
            <input
              className="purchase-prototype-field-input"
              {...form.register('posWindowsDocumentPrinterName')}
              disabled={disabled}
              placeholder="مثال: HP LaserJet Pro — اتركه فارغاً للافتراضي"
            />
          )}
        </div>

        {showPosSettings && supportsMachineConfig && (
          <div className="field">
            <label>عرض ورق الإيصال لهذا الجهاز (اختياري)</label>
            <CustomSelect
              value={String(currentReceiptWidth)}
              onChange={handleMachineReceiptWidthChange}
              options={[
                { value: '0', label: `نفس إعداد المنشأة (${Number(form.watch('receiptWidthMm') || settings?.receiptWidthMm) === 58 ? '58' : '80'} مم)` },
                { value: '80', label: '80 مم (مخصص لهذا الجهاز)' },
                { value: '58', label: '58 مم (مخصص لهذا الجهاز)' },
              ]}
              disabled={controlsDisabled}
            />
          </div>
        )}

        <div className="field" style={{ display: 'flex', flexDirection: 'column', justifyContent: 'flex-end' }}>
          <button
            type="button"
            onClick={onRefreshPrinters}
            disabled={disabled || isScanning}
            style={{
              height: '36px',
              padding: '0 12px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: '6px',
              border: '1px solid #cbd5e1',
              borderRadius: '8px',
              background: '#f8fafc',
              color: '#170e5e',
              fontSize: '0.8rem',
              fontWeight: 700,
              cursor: isScanning ? 'wait' : 'pointer',
              alignSelf: 'flex-start',
            }}
          >
            <AppIcons.RefreshCw size={14} />
            <span>{isScanning ? 'جارٍ فحص طابعات الجسر...' : 'تحديث طابعات الجسر المحلي'}</span>
          </button>
          <small style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '4px', display: 'block' }}>
            {supportsMachineConfig
              ? 'القائمة محدثة من جسر Z-Systems على هذا الجهاز؛ أي اختيار يُحفظ محلياً فوراً لهذا الكمبيوتر فقط.'
              : hasBridgeList
                ? t('settings.forms.tabs.printing_settings_tab.s182', 'القائمة محدثة من جسر Z-Systems على هذا الجهاز وتُحفظ تلقائياً بعد حفظ الإعدادات.')
                : t('settings.forms.tabs.printing_settings_tab.s183', 'الجسر غير متصل حالياً — شغّل جسر Z-Systems للاختيار من القائمة أو اكتب اسم الطابعة يدوياً.')}
          </small>
        </div>

        {showPosSettings && (
          <>
            <div className="field">
              <label>{t('settings.forms.tabs.printing_settings_tab.s184', 'عنوان IP لطابعة الشبكة الحرارية')}</label>
              <input
                className="purchase-prototype-field-input"
                {...form.register('posNetworkThermalPrinterIp')}
                disabled={disabled}
                placeholder={t('settings.forms.tabs.printing_settings_tab.s185', 'مثال: 192.168.1.50')}
              />
            </div>

            <div className="field">
              <label>{t('settings.forms.tabs.printing_settings_tab.s186', 'منفذ طابعة الشبكة الحرارية')}</label>
              <input inputMode="decimal"
                type="number"
                className="purchase-prototype-field-input"
                {...form.register('posNetworkThermalPrinterPort', { valueAsNumber: true })}
                disabled={disabled}
                placeholder="9100"
              />
            </div>
          </>
        )}
      </div>
    </FormSection>
  );
}
