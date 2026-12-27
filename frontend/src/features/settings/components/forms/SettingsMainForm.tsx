import { useTranslation } from 'react-i18next';
import { useState, useEffect, useMemo, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { settingsFormSchema, type SettingsFormInput, type SettingsFormOutput } from '@/features/settings/schemas/settings.schema';
import { useUnsavedChangesGuard } from '@/shared/hooks/use-unsaved-changes-guard';
import { SINGLE_STORE_MODE } from '@/config/product-scope';
import { normalizeText, type SettingsMainFormProps } from '@/features/settings/components/forms/settings-forms.shared';
import { useLocalePreference } from '@/shared/locale/LocaleProvider';
import { useSettingsUpdateMutation } from '@/features/settings/hooks/useSettingsMutations';
import { buildZPayFormValues, buildAntiTheftFormValues } from '@/features/settings/contracts';
import { buildSettingsFormValues } from '@/features/settings/lib/settings-form-values';
import { applyVerticalSubmitRules, classifySubmitVertical } from '@/features/settings/lib/settings-vertical-rules';
import type { SettingsFormSnapshot } from '@/features/settings/lib/settings-changes';
import { resolveElectronPrinter } from '@/lib/printer-preferences';
import { useAuthStore } from '@/stores/auth-store';
import { isSettingsVerticalVisible } from '@/shared/verticals/activity-subtype';

import { SETTINGS_FIELD_METADATA } from './settings-field-metadata';
import { SettingsMainFormSetupBanner } from './settings-main-form/settings-main-form-setup-banner';
import { SettingsMainFormNotices } from './settings-main-form/settings-main-form-notices';
import { SettingsMainFormTabs } from './settings-main-form/settings-main-form-tabs';
import { DEFAULT_DISPLAY_SURFACE_THEME } from '@/lib/theme';
import { SettingsMainFormActions } from './settings-main-form/settings-main-form-actions';
export { SETTINGS_FIELD_METADATA };

export function SettingsMainForm({ settings, branches, locations, canManageSettings, setupMode = false, onSetupAdvance, onUpdateBranch }: SettingsMainFormProps) {
  const { t: __t } = useTranslation();
  const navigate = useNavigate();
  const locale = useLocalePreference();
  const setLocaleLanguage = locale.setLanguage;
  const [activeTab, setActiveTab] = useState<'general' | 'sales_inventory' | 'modules' | 'printing'>('general');
  const form = useForm<SettingsFormInput, undefined, SettingsFormOutput>({
    resolver: zodResolver(settingsFormSchema),
    mode: 'onSubmit',
    reValidateMode: 'onBlur',
    defaultValues: {
      storeName: '',
      brandName: 'Z Systems',
      phone: '',
      address: '',
      lowStockThreshold: 5,
      expiryAlertDays: 60,
      stagnantProductDays: 60,
      invoiceFooter: '',
      invoiceQR: '',
      taxNumber: '',
      taxRate: 0,
      taxMode: 'exclusive',
      paperSize: 'receipt',
      receiptWidthMm: 80,
      managerPin: '',
      autoBackup: 'on',
      accentColor: '#170c5c',
      displaySurfaceTheme: DEFAULT_DISPLAY_SURFACE_THEME,
      logoData: '',
      businessIndustry: 'general',
      currentBranchId: '',
      currentLocationId: '',
      posModuleEnabled: true,
      purchasesModuleEnabled: true,
      inventoryModuleEnabled: true,
      hrModuleEnabled: false,
      manufacturingModuleEnabled: false,
      importModuleEnabled: false,
      maritimeFreightModuleEnabled: false,
      contractingModuleEnabled: false,
      comboModuleEnabled: false,
      restaurantModuleEnabled: false,
      phoneOrdersModuleEnabled: false,
      posShowCartMeta: false,
      posProductCardLayout: 'comfortable',
      posShowSearchBar: true,
      posShowPriceTierToggle: true,
      posDefaultPriceType: 'retail',
      posShowCategories: true,
      posShowQuickFilters: true,
      posShowDaypartRow: false,
      posDuplicateScanMode: 'merge',
      printMergeIdenticalReceiptItems: false,
      posMobileGridColumns: 'auto',
      posAutoHideBottomNav: true,
      printDeliveryRepOnReceipt: false,
      storefrontModuleEnabled: false,
      installmentsModuleEnabled: false,
      fixedAssetsModuleEnabled: false,
      taxDeclarationModuleEnabled: false,
      deliveryFleetModuleEnabled: false,
      deliveryRepsModuleEnabled: false,
      vanSalesModuleEnabled: false,
      clothingModuleEnabled: false,
      enableMobileStoreFeatures: false,
      enablePharmacyModule: false,
      servicesModuleEnabled: false,
      maintenanceProfile: 'mobile',
      enableEnterpriseFeatures: false,
      technicianCommissionRate: 30,
      defaultProductKind: 'standard',
      defaultPosMode: 'scanner',
      deliveryFeeMode: 'freelance_courier',
      storeFleetCommissionRate: 0,
      defaultDeliveryFee: 0,
      vanSettlementRequireSupervisorPin: false,
      vanSettlementBlindMode: false,
      vanBlindCountMode: false,
      vanBlindCashMode: false,
      vanShowRepTargets: true,
      vanRepDiscountCapPercent: 5,
      cashDiscountPercent: 0,
      allowNegativeStockSales: false,
      posHideOutOfStockItems: false,
      allowZeroPurchaseCost: false,
      requireCashierShiftForSales: true,
      requirePasswordOnShiftOpen: false,
      restaurantTablesCount: 12,
      loyaltyEnabled: false,
      loyaltyPointsPer100Egp: 10,
      loyaltyPointRedeemValue: 0.1,
      loyaltyMinRedeemPoints: 50,
      loyaltyMaxDiscountPercentage: 50,
      printShowLoyaltyPoints: false,
      posMaxDiscountThresholdEnabled: false,
      posMaxDiscountThresholdType: 'percentage',
      posMaxDiscountThresholdValue: 10,
      posSmallDiscountFlatAllowance: 2,
      posLargeCashRefundThreshold: 500,
      posKitchenPrinterEnabled: false,
      posAutoPrintReceipt: true,
      posCashDrawerPrinterEnabled: false,
      posKitchenPrinterAuto: false,
      posKitchenPrinterMode: 'detailed',
      posKitchenLanguage: 'dual',
      printBilingualItemNames: false,
      posElectronCashierPrinter: '', posElectronKitchenPrinter: '', posElectronBarcodePrinter: '', posElectronDocumentPrinter: '',
      posWindowsPrinterName: '', posWindowsBarcodePrinterName: '', posWindowsDocumentPrinterName: '',
      posNetworkThermalPrinterIp: '',
      posNetworkThermalPrinterPort: 9100,
      weightedBarcodeEnabled: false,
      weightedBarcodePrefix: '21',
      weightedBarcodeProductCodeLength: 5,
      weightedBarcodeWeightDigits: 5,
      weightedBarcodeWeightDecimals: 3,
      weightedBarcodeValueMode: 'weight',
      printShowLogo: true,
      printShowDocumentType: true,
      printShowDocumentNumber: true,
      printShowOrderType: true,
      printShowPhone: true,
      printShowAddress: true,
      printShowTaxNumber: false,
      printShowCustomer: true,
      printShowDeliveryCustomerDetails: true,
      printShowCashier: true,
      printShowBranch: true,
      printShowLocation: true,
      printShowTax: true,
      printShowPaymentMethod: true,
      printShowItemSummary: true,
      printShowItemCount: true,
      printShowPiecesCount: true,
      printShowPaymentBreakdown: true,
      printShowCustomerBalance: true,
      printShowDate: true,
      printShowHijriDate: false,
      printShowItemOffers: true,
      printShowConsumerPriceOnReceipt: false,
      printShowDiscountBreakdown: true,
      printShowSavingsBanner: true,
      printShowInvoiceBarcode: true,
      printShowFooter: true,
      vanPrintShowCustomerBalance: true,
      vanPrintShowTransferNumbers: true,
      vanPrintShowCustomerAddress: true,
      vanPrintShowItemCount: true,
      vanPrintShowRepVehicle: true,
      vanPrintShowWarehouse: true,
      printCompactReceipt: true,
      posReceiptTheme: 'classic',
      printNumberFormat: 'arabic',
      printDualReceiptForOnlineDelivery: false,
      uiLanguage: locale.language,
      currency: 'EGP',
      timezone: 'Africa/Cairo',
      weekStartDay: 'saturday',
      dateFormat: 'dd/MM/yyyy',
      timeFormat: '12h',
      whatsappLinkMode: 'wa_me',
      defaultBranchIssueMode: 'final_issue',
      invoiceNumberingScheme: 'daily',
      posTerminalEnabled: false,
      posTerminalProvider: 'mock_sandbox',
      posTerminalName: 'جهاز الكاشير الرئيسي (EDC)',
      posTerminalIp: '192.168.1.150',
      posTerminalPort: 8080,
      posTerminals: [],
      contractingRetentionPercent: 5,
      contractingAdvanceRecoveryMode: 'proportional',
      contractingDefaultProfitMargin: 15,
      contractingDefaultOverhead: 7,
      contractingDefaultWaste: 5,
      contractingRequireBoqLinkForIssue: false,
      maritimeDemurrageFreeDays: 14,
      maritimeDefaultCurrency: 'USD',
      importLandedCostMethod: 'by_value',
      importAutoLinkBankExpenses: 'auto_link',
      servicesBillingMethod: 'deliverable',
      servicesContractRenewalNoticeDays: 30,
      ...buildZPayFormValues(undefined),
      ...buildAntiTheftFormValues(undefined),
    },
  });

  const tenant = useAuthStore((s) => s.tenant);
  // The settings and values the form currently compares against.
  const openedRef = useRef<SettingsFormSnapshot | null>(null);
  const mutation = useSettingsUpdateMutation(settings, setupMode ? onSetupAdvance : undefined, {
    setupMode,
    getOpened: () => {
      const opened = openedRef.current;
      if (!opened) return null;
      const values = { ...opened.values };
      applyVerticalSubmitRules(values, tenant, opened.settings);
      return { settings: opened.settings, values };
    },
    onSaved: (saved) => form.reset({ ...saved, managerPin: '' } as SettingsFormInput),
  });
  const [showSaveSuccess, setShowSaveSuccess] = useState(false);

  useEffect(() => {
    if (mutation.isSuccess && mutation.data) {
      setShowSaveSuccess(true);
      const timer = window.setTimeout(() => setShowSaveSuccess(false), 3500);
      return () => window.clearTimeout(timer);
    }
  }, [mutation.isSuccess, mutation.data]);

  const [showBranchQuickAdd, setShowBranchQuickAdd] = useState(false);
  const [branchQuery, setBranchQuery] = useState('');
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [branchPrefillName, setBranchPrefillName] = useState('');
  const currentBranchId = form.watch('currentBranchId');

  const clothingModuleEnabled = form.watch('clothingModuleEnabled');
  const canNavigateAway = useUnsavedChangesGuard(form.formState.isDirty && !mutation.isPending);

  const rawActivity = String(form.watch('businessIndustry') || tenant?.activityType || settings?.activityType || (settings as any)?.businessIndustry || 'retail_general').trim().toLowerCase();
  const settingsLike = { activityType: tenant?.activityType || settings?.activityType, businessIndustry: rawActivity, contractingModuleEnabled: form.watch('contractingModuleEnabled'), maritimeFreightModuleEnabled: form.watch('maritimeFreightModuleEnabled'), manufacturingModuleEnabled: form.watch('manufacturingModuleEnabled'), restaurantModuleEnabled: form.watch('restaurantModuleEnabled') };
  const isContractingVertical = isSettingsVerticalVisible('contracting', settingsLike);
  const isMaritimeVertical = isSettingsVerticalVisible('maritime', settingsLike);
  const isManufacturingVertical = isSettingsVerticalVisible('manufacturing', settingsLike);
  const isServicesVertical = rawActivity === 'services' || rawActivity === 'consulting' || rawActivity === 'استشارات';
  const isImportVertical = rawActivity === 'import_export' || rawActivity === 'import';
  const isRestaurantVertical = isSettingsVerticalVisible('restaurant', settingsLike);

  const isEn = locale.language === 'en';
  const salesInventoryTabLabel = isContractingVertical
    ? (isEn ? 'Contracting & Projects Controls' : 'ضوابط المقاولات والمشاريع')
    : isMaritimeVertical
    ? (isEn ? 'Freight & Shipping Controls' : 'ضوابط الشحن والعمليات الملاحية')
    : isManufacturingVertical
    ? (isEn ? 'Manufacturing & Production Controls' : 'ضوابط التصنيع والإنتاج')
    : isServicesVertical
    ? (isEn ? 'Services & Maintenance Controls' : 'ضوابط الخدمات وعقود الصيانة')
    : isImportVertical
    ? (isEn ? 'Import & POS Controls' : 'ضوابط الاستيراد ونقاط البيع')
    : isRestaurantVertical
    ? (isEn ? 'Restaurant, Sales & Inventory' : 'إعدادات المطاعم والمبيعات والمخزون')
    : (isEn ? 'POS, Sales & Inventory Settings' : 'إعدادات نقطة البيع والمبيعات والمخزون');

  const printingTabLabel = isContractingVertical || isMaritimeVertical || isServicesVertical || isManufacturingVertical
    ? (isEn ? 'Print Templates & Letterheads' : 'نماذج المطبوعات والترويسة')
    : (isEn ? 'Printing & Receipts' : 'الطباعة والإيصالات');

  const resolvedBranchId = SINGLE_STORE_MODE ? (currentBranchId || settings?.currentBranchId || branches[0]?.id || '') : currentBranchId;
  const visibleLocations = useMemo(() => locations, [locations]);

  const selectedBranch = branches.find((branch) => String(branch.id) === String(resolvedBranchId)) || branches[0] || null;

  // Branch stock settings state
  const [stockMode, setStockMode] = useState<'single_location' | 'all_operational_locations'>('single_location');
  const [defaultStockLocationId, setDefaultStockLocationId] = useState<string>('');
  const [allowExternalSalesStock, setAllowExternalSalesStock] = useState<boolean>(false);
  const [branchStockSaving, setBranchStockSaving] = useState(false);
  const [branchStockSaved, setBranchStockSaved] = useState(false);
  const [branchStockError, setBranchStockError] = useState<string | null>(null);
  const [branchStockDirty, setBranchStockDirty] = useState(false);

  const [systemPrinters, setSystemPrinters] = useState<{name: string, displayName: string}[]>([]);
  useEffect(() => {
    if (typeof window !== 'undefined' && (window as any).electronPrinter) {
      (window as any).electronPrinter.getPrinters().then((printers: any[]) => {
        if (printers && Array.isArray(printers)) {
          setSystemPrinters(printers);
        }
      }).catch(() => undefined);
    }
  }, []);

  // Re-apply saved printer values after system printers list loads,
  // because the <select> loses its value if the matching <option> wasn't rendered yet during form.reset()
  useEffect(() => {
    if (!systemPrinters.length || !settings) return;
    for (const key of ['posElectronCashierPrinter', 'posElectronKitchenPrinter', 'posElectronBarcodePrinter', 'posElectronDocumentPrinter'] as const) {
      const saved = resolveElectronPrinter(key === 'posElectronCashierPrinter' ? 'cashier' : key === 'posElectronKitchenPrinter' ? 'kitchen' : key === 'posElectronBarcodePrinter' ? 'barcode' : 'document', settings);
      if (saved && form.getValues(key) !== saved) form.setValue(key, saved, { shouldDirty: false });
    }
  }, [systemPrinters, settings, form]);

  // Sync branch stock state when selected branch changes
  useEffect(() => {
    if (!selectedBranch) return;
    setStockMode((selectedBranch as any).salesStockMode === 'all_operational_locations' ? 'all_operational_locations' : 'single_location');
    setDefaultStockLocationId((selectedBranch as any).defaultStockLocationId || '');
    setAllowExternalSalesStock((selectedBranch as any).allowExternalSalesStock === true);
    setBranchStockDirty(false);
    setBranchStockSaved(false);
    setBranchStockError(null);
  }, [selectedBranch?.id]);

  const filteredBranches = useMemo(
    () => branches.filter((branch) => !normalizeText(branchQuery) || normalizeText(String(branch.name || '')).includes(normalizeText(branchQuery))),
    [branchQuery, branches]
  );
  
  const branchHasExactMatch = useMemo(
    () => branches.some((branch) => normalizeText(String(branch.name || '')) === normalizeText(branchQuery)),
    [branchQuery, branches]
  );
  
  const branchCreateOptionVisible = Boolean(normalizeText(branchQuery) && !branchHasExactMatch);
  
  const branchMenuHasContent = filteredBranches.length > 0 || branchCreateOptionVisible;

  const commitSelectedBranch = (branchId: string, branchName?: string) => {
    const normalizedBranchId = String(branchId || '').trim();
    if (!normalizedBranchId) return;
    form.setValue('currentBranchId', normalizedBranchId, { shouldDirty: true, shouldValidate: true });
    form.clearErrors('currentBranchId');
    form.clearErrors('currentLocationId');
    form.clearErrors('root.serverError');
    if (typeof branchName === 'string' && branchName.trim()) {
      setBranchQuery(branchName.trim());
    }
    setBranchMenuOpen(false);
  };

  useEffect(() => {
    if (!settings) return;
    const values = buildSettingsFormValues(settings, tenant);
    // Another screen saved while this one is open: untouched fields take the
    // new values, edited ones stay, and both are compared with this snapshot.
    const edited = Object.keys(form.formState.dirtyFields).length > 0;
    form.reset(values, edited ? { keepDirtyValues: true } : undefined);
    openedRef.current = { settings, values };
  }, [settings, form, branches]);

  useEffect(() => {
    const selectedLocationId = form.getValues('currentLocationId');
    if (selectedLocationId && visibleLocations.length > 0 && !visibleLocations.some((location) => String(location.id) === String(selectedLocationId))) {
      form.setValue('currentLocationId', '', { shouldDirty: false });
    }
  }, [visibleLocations, form]);

  useEffect(() => {
    if (SINGLE_STORE_MODE) {
      const currentId = form.getValues('currentBranchId');
      const branchExists = currentId ? branches.some((b) => String(b.id) === String(currentId)) : false;
      
      if ((!currentId || !branchExists) && branches[0]?.id) {
        form.setValue('currentBranchId', String(branches[0].id), { shouldDirty: false });
      }
    }
  }, [branches, form]);

  useEffect(() => {
    if (!form.getValues('currentLocationId')) {
      const currentBranchId = form.getValues('currentBranchId');
      const branch = branches.find(b => String(b.id) === String(currentBranchId)) || branches[0];
      if (branch?.defaultStockLocationId) {
        form.setValue('currentLocationId', String(branch.defaultStockLocationId), { shouldDirty: false });
      } else if (SINGLE_STORE_MODE && visibleLocations[0]?.id) {
        form.setValue('currentLocationId', String(visibleLocations[0].id), { shouldDirty: false });
      }
    }
  }, [visibleLocations, branches, form]);

  useEffect(() => {
    if (!clothingModuleEnabled && form.getValues('defaultProductKind') !== 'standard') {
      form.setValue('defaultProductKind', 'standard', { shouldDirty: false });
    }
  }, [clothingModuleEnabled, form]);

  useEffect(() => {
    if (!branchMenuOpen) setBranchQuery(selectedBranch?.name || '');
  }, [branchMenuOpen, selectedBranch?.name]);

  useEffect(() => {
    if (!form.getValues('currentBranchId') && branches.length === 1 && branches[0]?.id) {
      form.setValue('currentBranchId', String(branches[0].id), { shouldDirty: false });
    }
  }, [branches, form]);

  useEffect(() => {
    if (!form.getValues('currentLocationId') && visibleLocations.length === 1 && visibleLocations[0]?.id) {
      form.setValue('currentLocationId', String(visibleLocations[0].id), { shouldDirty: false });
    }
  }, [visibleLocations, form]);


  const disabled = mutation.isPending || !canManageSettings;
  const watchedLanguage = form.watch('uiLanguage');

  useEffect(() => {
    if (form.formState.dirtyFields.uiLanguage) {
      setLocaleLanguage(watchedLanguage === 'en' ? 'en' : 'ar');
    }
  }, [setLocaleLanguage, watchedLanguage, form.formState.dirtyFields.uiLanguage]);

  const navigateToFieldAndHighlight = (fieldKey: string) => {
    const meta = SETTINGS_FIELD_METADATA[fieldKey];
    const targetTab = meta ? meta.tab : 'general';

    setActiveTab(targetTab);

    setTimeout(() => {
      // 1. Search for input element by name, id or data-field
      const input =
        document.querySelector<HTMLElement>(`[name="${fieldKey}"]`) ||
        document.getElementById(fieldKey) ||
        document.querySelector<HTMLElement>(`#${fieldKey}`) ||
        document.querySelector<HTMLElement>(`[data-field="${fieldKey}"]`);

      let highlightTarget: HTMLElement | null = input;

      if (input) {
        // Walk up to find the enclosing card, label, or field row
        let curr: HTMLElement | null = input.parentElement;
        while (
          curr &&
          curr !== document.body &&
          !curr.classList.contains('settings-two-col-grid') &&
          !curr.classList.contains('settings-tab-content-wrapper') &&
          !curr.classList.contains('document-prototype-section') &&
          !curr.classList.contains('page-stack')
        ) {
          if (
            curr.tagName === 'LABEL' ||
            curr.style.border ||
            curr.style.borderRadius ||
            curr.classList.contains('field') ||
            curr.classList.contains('form-group') ||
            curr.classList.contains('form-row')
          ) {
            highlightTarget = curr;
            break;
          }
          curr = curr.parentElement;
        }
      }

      if (highlightTarget) {
        highlightTarget.scrollIntoView({ behavior: 'smooth', block: 'center' });

        document.querySelectorAll('.settings-error-highlight').forEach((el) => {
          el.classList.remove('settings-error-highlight');
        });

        void highlightTarget.offsetWidth;
        highlightTarget.classList.add('settings-error-highlight');

        if (input && typeof input.focus === 'function') {
          try {
            input.focus({ preventScroll: true });
          } catch {
            // Ignore focus errors
          }
        }

        setTimeout(() => {
          highlightTarget?.classList.remove('settings-error-highlight');
        }, 3600);
      } else {
        const wrapper = document.querySelector('.settings-tab-content-wrapper');
        wrapper?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 120);
  };

  const submit = form.handleSubmit(
    async (values) => {
      let branchIdToUse = String(values.currentBranchId || '').trim();
      const locationIdToUse = String(values.currentLocationId || '').trim();

      if (!branchIdToUse && branchQuery.trim()) {
        const existingBranch = branches.find((b) => normalizeText(String(b.name || '')) === normalizeText(branchQuery));
        if (existingBranch) {
          branchIdToUse = String(existingBranch.id);
        } else {
          try {
            // Fallback dynamic import if settingsApi is not at the top
            const { settingsApi } = await import('@/features/settings/api/settings.api');
            const res = await settingsApi.createBranch({ name: branchQuery.trim() });
            const newId = res.branchId || res.branch?.id;
            if (res.ok && newId) branchIdToUse = String(newId);
          } catch (err) {
            console.error(err);
          }
        }
      }

      values.currentBranchId = branchIdToUse;
      values.currentLocationId = locationIdToUse;

      const { isMaritimeVertical } = classifySubmitVertical(values, tenant, settings);

      const isBranchMissing = !String(values.currentBranchId || '').trim();
      const isLocationMissing = !isMaritimeVertical && !String(values.currentLocationId || '').trim();

      if (isBranchMissing) {
        form.setError('currentBranchId', { type: 'manual', message: 'يجب اختيار الفرع الرئيسي قبل حفظ الإعدادات.' });
      }
      
      if (isLocationMissing) {
        form.setError('currentLocationId', { type: 'manual', message: 'يجب اختيار مكان الاستلام الافتراضي قبل حفظ الإعدادات.' });
      }

      const missingCoreFields =
        !String(values.storeName || '').trim() ||
        !String(values.defaultPosMode || '').trim() ||
        !String(values.paperSize || '').trim();

      if (missingCoreFields) {
        form.setError('storeName', {
          type: 'manual',
          message: form.formState.errors.storeName?.message || 'يرجى إكمال الحقول المطلوبة قبل حفظ الإعدادات.',
        });
      }

      if (isBranchMissing || isLocationMissing || missingCoreFields) {
        form.setError('root.serverError', { type: 'manual', message: 'يرجى إكمال الحقول المطلوبة قبل حفظ الإعدادات.' });
        if (isBranchMissing) navigateToFieldAndHighlight('currentBranchId');
        else if (isLocationMissing) navigateToFieldAndHighlight('currentLocationId');
        else if (missingCoreFields) navigateToFieldAndHighlight('storeName');
        return;
      }

      form.clearErrors('root.serverError');

      applyVerticalSubmitRules(values, tenant, settings);

      mutation.mutate(values);
    },
    (errors) => {
      // Auto navigate to the first invalid field and highlight it with glow
      const errorKeys = Object.keys(errors).filter((k) => k !== 'root');
      if (errorKeys.length > 0) {
        navigateToFieldAndHighlight(errorKeys[0]);
      }
    }
  );

  const tabErrors = useMemo(() => {
    const errors = form.formState.errors;
    const map: Record<
      'general' | 'sales_inventory' | 'modules' | 'printing',
      { fieldKey: string; label: string; message?: string }[]
    > = {
      general: [],
      sales_inventory: [],
      modules: [],
      printing: [],
    };

    for (const [field, err] of Object.entries(errors)) {
      if (!err || field === 'root') continue;
      const meta = SETTINGS_FIELD_METADATA[field];
      const label = meta ? meta.label : field;
      const tab = meta ? meta.tab : 'general';
      const rawMessage = (err as any)?.message;
      const message = typeof rawMessage === 'string' && rawMessage.trim() ? rawMessage.trim() : undefined;

      map[tab].push({
        fieldKey: field,
        label,
        message,
      });
    }
    return map;
  }, [form.formState.errors]);

  return (
    <form id="settings-main-form" className="page-stack settings-core-form" autoComplete="off" onSubmit={submit} noValidate>
      <style>{`
        @keyframes settingsErrorGlowPulse {
          0% {
            box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.7), inset 0 0 0 1px rgba(239, 68, 68, 0.5);
            border-color: #ef4444 !important;
            background-color: #fef2f2 !important;
          }
          50% {
            box-shadow: 0 0 0 10px rgba(239, 68, 68, 0.25), inset 0 0 0 2px rgba(239, 68, 68, 0.8);
            border-color: #dc2626 !important;
            background-color: #fee2e2 !important;
          }
          100% {
            box-shadow: 0 0 0 0 rgba(239, 68, 68, 0), inset 0 0 0 1px rgba(239, 68, 68, 0.5);
            border-color: #ef4444 !important;
            background-color: #fef2f2 !important;
          }
        }

        .settings-error-highlight {
          animation: settingsErrorGlowPulse 1.1s ease-in-out 3 !important;
          border-color: #ef4444 !important;
          outline: 2.5px solid #ef4444 !important;
          outline-offset: 3px !important;
          border-radius: 10px !important;
          transition: all 0.25s ease-in-out !important;
        }
      `}</style>

        <SettingsMainFormSetupBanner
          setupMode={setupMode}
          __t={__t}
          onSetupAdvance={onSetupAdvance}
          navigate={navigate}
        />

        <SettingsMainFormNotices
          form={form}
          mutation={mutation}
          __t={__t}
          canManageSettings={canManageSettings}
          tabErrors={tabErrors}
          navigateToFieldAndHighlight={navigateToFieldAndHighlight}
        />
        <SettingsMainFormTabs
          __t={__t}
          salesInventoryTabLabel={salesInventoryTabLabel}
          printingTabLabel={printingTabLabel}
          setActiveTab={setActiveTab}
          activeTab={activeTab}
          tabErrors={tabErrors}
          form={form}
          branches={branches}
          locations={locations}
          canManageSettings={canManageSettings}
          disabled={disabled}
          branchQuery={branchQuery}
          setBranchQuery={setBranchQuery}
          filteredBranches={filteredBranches}
          selectedBranch={selectedBranch || undefined}
          stockMode={stockMode}
          setStockMode={setStockMode}
          defaultStockLocationId={defaultStockLocationId}
          setDefaultStockLocationId={setDefaultStockLocationId}
          allowExternalSalesStock={allowExternalSalesStock}
          setAllowExternalSalesStock={setAllowExternalSalesStock}
          branchStockSaving={branchStockSaving}
          setBranchStockSaving={setBranchStockSaving}
          branchStockSaved={branchStockSaved}
          setBranchStockSaved={setBranchStockSaved}
          branchStockError={branchStockError}
          setBranchStockError={setBranchStockError}
          branchStockDirty={branchStockDirty}
          setBranchStockDirty={setBranchStockDirty}
          branchMenuOpen={branchMenuOpen}
          setBranchMenuOpen={setBranchMenuOpen}
          branchMenuHasContent={branchMenuHasContent}
          branchCreateOptionVisible={branchCreateOptionVisible}
          commitSelectedBranch={commitSelectedBranch}
          setBranchPrefillName={setBranchPrefillName}
          setShowBranchQuickAdd={setShowBranchQuickAdd}
          visibleLocations={visibleLocations}
          onUpdateBranch={onUpdateBranch}
          settings={settings}
          systemPrinters={systemPrinters}
        />

      <SettingsMainFormActions
        canManageSettings={canManageSettings}
        __t={__t}
        mutation={mutation}
        setupMode={setupMode}
        canNavigateAway={canNavigateAway}
        form={form}
        showSaveSuccess={showSaveSuccess}
        showBranchQuickAdd={showBranchQuickAdd}
        setShowBranchQuickAdd={setShowBranchQuickAdd}
        onSetupAdvance={onSetupAdvance}
        locations={locations}
        branchPrefillName={branchPrefillName}
        commitSelectedBranch={commitSelectedBranch}
        branches={branches}
        setBranchQuery={setBranchQuery}
      />


    </form>
  );
}
