import { buildZPayFormValues, buildAntiTheftFormValues, readStoredWeekStartDay } from '@/features/settings/contracts';
import { parseBoundedNumber, parseRawNumber } from '@/features/settings/components/forms/settings-field-metadata';
import { buildPrintToggleFormValues } from '@/features/settings/lib/settings-form-print-values';
import { resolveBridgePrinter, resolveElectronPrinter } from '@/lib/printer-preferences';
import { DEFAULT_DISPLAY_SURFACE_THEME, normalizeDisplaySurfaceTheme } from '@/lib/theme';
import type { SettingsFormInput } from '@/features/settings/schemas/settings.schema';
import type { AppSettings } from '@/types/domain';
import type { AuthTenant } from '@/types/auth';

/**
 * The values the general settings form opens with. The same mapping is the
 * comparison snapshot for the save, so only edited keys are sent.
 */
export function buildSettingsFormValues(settings: AppSettings, tenant?: AuthTenant | null): SettingsFormInput {
  const clothingEnabled = settings.clothingModuleEnabled === true;
  const rawActivity = String(tenant?.activityType || tenant?.pillar || settings.activityType || (settings as any)?.businessIndustry || tenant?.businessName || settings?.storeName || 'retail_general').trim().toLowerCase();
  const isContractingVertical = rawActivity === 'contracting' || rawActivity === 'construction' || rawActivity === 'مقاولات';
  const isMaritimeVertical = rawActivity === 'maritime_freight' || rawActivity === 'maritime' || rawActivity === 'freight' || rawActivity === 'shipping' || rawActivity === 'شحن';
  const isWholesaleVertical = rawActivity === 'wholesale_van' || rawActivity === 'wholesale' || rawActivity === 'distribution' || rawActivity.includes('توزيع') || rawActivity.includes('فان') || rawActivity.includes('جمل');
  const isWarehousingVertical = rawActivity === 'warehousing' || rawActivity === 'warehouse' || rawActivity === 'wms' || rawActivity.includes('مخازن') || rawActivity.includes('مستودع');

  return {
    storeName: settings.storeName || 'Z Systems',
    brandName: settings.brandName || settings.storeName || 'Z Systems',
    phone: settings.phone || '',
    address: settings.address || '',
    lowStockThreshold: Number(settings.lowStockThreshold || 5),
    invoiceFooter: settings.invoiceFooter || '',
    invoiceQR: settings.invoiceQR || '',
    taxNumber: settings.taxNumber || '',
    taxRate: Number(settings.taxRate || 0),
    taxMode: settings.taxMode === 'inclusive' ? 'inclusive' : 'exclusive',
    paperSize: settings.paperSize === 'receipt' ? 'receipt' : 'a4',
    receiptWidthMm: settings.receiptWidthMm === 58 ? 58 : 80,
    managerPin: '',
    autoBackup: settings.autoBackup === 'off' ? 'off' : 'on',
    accentColor: settings.accentColor || '#170c5c',
    displaySurfaceTheme: normalizeDisplaySurfaceTheme(settings.displaySurfaceTheme) ?? DEFAULT_DISPLAY_SURFACE_THEME,
    logoData: settings.logoData || '',
    businessIndustry: ((settings as any)?.businessIndustry as any) || (isWholesaleVertical ? 'wholesale' : 'general'),
    currentBranchId: settings.currentBranchId || '',
    currentLocationId: settings.currentLocationId || '',
    clothingModuleEnabled: clothingEnabled,
    enableMobileStoreFeatures: settings.enableMobileStoreFeatures === true,
    enablePharmacyModule: settings.enablePharmacyModule === true,
    servicesModuleEnabled: settings.servicesModuleEnabled === true,
    maintenanceProfile: settings.maintenanceProfile || 'mobile',
    enableEnterpriseFeatures: isContractingVertical || isMaritimeVertical || isWholesaleVertical || isWarehousingVertical ? true : (settings.enableEnterpriseFeatures === true),
    technicianCommissionRate: Number(settings.technicianCommissionRate ?? 30),
    defaultProductKind: clothingEnabled && settings.defaultProductKind === 'fashion' ? 'fashion' : 'standard',
    defaultPosMode: settings.defaultPosMode === 'touch' ? 'touch' : 'scanner',
    deliveryFeeMode: settings.deliveryFeeMode === 'store_fleet' ? 'store_fleet' : 'freelance_courier',
    storeFleetCommissionRate: Number(settings.storeFleetCommissionRate ?? 0),
    defaultDeliveryFee: Number(settings.defaultDeliveryFee ?? 0),
    vanSettlementRequireSupervisorPin: settings.vanSettlementRequireSupervisorPin === true,
    vanSettlementBlindMode: settings.vanSettlementBlindMode === true,
    vanBlindCountMode: settings.vanBlindCountMode ?? settings.vanSettlementBlindMode ?? false,
    vanBlindCashMode: settings.vanBlindCashMode ?? settings.vanSettlementBlindMode ?? false,
    vanShowRepTargets: settings.vanShowRepTargets ?? true,
    // INV-VAN-REP-DISCOUNT-CAP-RANGE: no clamp here — a stored
    // out-of-range value must reach the form so the schema range
    // error fires instead of the value being silently rewritten.
    vanRepDiscountCapPercent: parseRawNumber(
      (settings as any).vanRepDiscountCapPercent ?? (settings as any).van_rep_discount_cap_percent,
      5,
    ),
    cashDiscountPercent: parseBoundedNumber(
      (settings as any).cashDiscountPercent ?? (settings as any).cash_discount_percent,
      0,
      0,
      100,
    ),
    manufacturingModuleEnabled: settings.manufacturingModuleEnabled === true,
    importModuleEnabled: settings.importModuleEnabled === true,
    maritimeFreightModuleEnabled: isMaritimeVertical ? true : (settings.maritimeFreightModuleEnabled === true),
    contractingModuleEnabled: isContractingVertical ? true : (settings.contractingModuleEnabled === true),
    comboModuleEnabled: settings.comboModuleEnabled === true,
    restaurantModuleEnabled: settings.restaurantModuleEnabled === true,
    phoneOrdersModuleEnabled: settings.phoneOrdersModuleEnabled === true,
    posShowCartMeta: settings.posShowCartMeta === true,
    posProductCardLayout: (settings.posProductCardLayout as any) || 'comfortable',
    posShowSearchBar: settings.posShowSearchBar !== false,
    posShowPriceTierToggle: settings.posShowPriceTierToggle !== false,
    posDefaultPriceType: settings.posDefaultPriceType === 'wholesale' ? 'wholesale' : 'retail',
    posShowCategories: settings.posShowCategories !== false,
    posShowQuickFilters: settings.posShowQuickFilters !== false,
    posShowDaypartRow: settings.posShowDaypartRow === true,
    posDuplicateScanMode: settings.posDuplicateScanMode === 'separate_line' ? 'separate_line' : 'merge',
    printMergeIdenticalReceiptItems: settings.printMergeIdenticalReceiptItems === true,
    posMobileGridColumns: settings.posMobileGridColumns === '3' ? '3' : settings.posMobileGridColumns === '2' ? '2' : 'auto',
    posAutoHideBottomNav: settings.posAutoHideBottomNav !== false,
    printDeliveryRepOnReceipt: settings.printDeliveryRepOnReceipt === true,
    posModuleEnabled: isContractingVertical || isMaritimeVertical || isWholesaleVertical || isWarehousingVertical ? false : (settings.posModuleEnabled !== false),
    purchasesModuleEnabled: isContractingVertical || isMaritimeVertical ? true : (settings.purchasesModuleEnabled !== false),
    inventoryModuleEnabled: isContractingVertical ? true : (isMaritimeVertical ? false : (settings.inventoryModuleEnabled !== false)),
    hrModuleEnabled: isContractingVertical || isMaritimeVertical ? true : (settings.hrModuleEnabled === true),
    storefrontModuleEnabled: isWarehousingVertical || isContractingVertical || isMaritimeVertical || isWholesaleVertical ? false : (settings.storefrontModuleEnabled === true),
    installmentsModuleEnabled: isWholesaleVertical ? true : (settings.installmentsModuleEnabled === true),
    fixedAssetsModuleEnabled: isContractingVertical || isMaritimeVertical ? true : (settings.fixedAssetsModuleEnabled === true),
    taxDeclarationModuleEnabled: isContractingVertical || isMaritimeVertical ? true : (settings.taxDeclarationModuleEnabled === true),
    deliveryFleetModuleEnabled: isWholesaleVertical ? true : (settings.deliveryFleetModuleEnabled === true),
    deliveryRepsModuleEnabled: settings.deliveryRepsModuleEnabled !== undefined
      ? settings.deliveryRepsModuleEnabled === true
      : (!isWholesaleVertical && settings.deliveryFleetModuleEnabled === true),
    vanSalesModuleEnabled: isWholesaleVertical
      ? true
      : (settings.vanSalesModuleEnabled !== undefined
        ? settings.vanSalesModuleEnabled === true
        : (isWholesaleVertical && settings.deliveryFleetModuleEnabled === true)),
    allowNegativeStockSales: settings.allowNegativeStockSales === true || settings.allowSellingBelowStock === true,
    posHideOutOfStockItems: settings.posHideOutOfStockItems === true,
    allowZeroPurchaseCost: settings.allowZeroPurchaseCost === true,
    requireCashierShiftForSales: isWholesaleVertical || isWarehousingVertical || isContractingVertical || isMaritimeVertical ? false : (settings.requireCashierShiftForSales !== false),
    requirePasswordOnShiftOpen: settings.requirePasswordOnShiftOpen === true,
    restaurantTablesCount: Math.min(200, Math.max(1, Math.floor(Number(settings.restaurantTablesCount || 12)))),
    loyaltyEnabled: (settings as any)?.loyaltyEnabled === true,
    loyaltyPointsPer100Egp: Number((settings as any)?.loyaltyPointsPer100Egp ?? 10),
    loyaltyPointRedeemValue: Number((settings as any)?.loyaltyPointRedeemValue ?? 0.1),
    loyaltyMinRedeemPoints: Number((settings as any)?.loyaltyMinRedeemPoints ?? 50),
    loyaltyMaxDiscountPercentage: Number((settings as any)?.loyaltyMaxDiscountPercentage ?? 50),
    printShowLoyaltyPoints: (settings as any)?.printShowLoyaltyPoints === true,
    posMaxDiscountThresholdEnabled: settings.posMaxDiscountThresholdEnabled === true,
    posMaxDiscountThresholdType: (settings.posMaxDiscountThresholdType as any) || 'percentage',
    posMaxDiscountThresholdValue: Number(settings.posMaxDiscountThresholdValue ?? 10),
    posSmallDiscountFlatAllowance: Number((settings as any).posSmallDiscountFlatAllowance ?? 2),
    posLargeCashRefundThreshold: Number((settings as any).posLargeCashRefundThreshold ?? 500),
    posKitchenPrinterEnabled: settings.posKitchenPrinterEnabled === true,
    posAutoPrintReceipt: settings.posAutoPrintReceipt !== false,
    posCashDrawerPrinterEnabled: settings.posCashDrawerPrinterEnabled === true,
    posKitchenPrinterAuto: settings.posKitchenPrinterAuto === true,
    posKitchenPrinterMode: settings.posKitchenPrinterMode || 'detailed',
    posKitchenLanguage: (settings as any).posKitchenLanguage || 'dual',
    printBilingualItemNames: (settings as any).printBilingualItemNames === true,
    posElectronCashierPrinter: resolveElectronPrinter('cashier', settings), posElectronKitchenPrinter: resolveElectronPrinter('kitchen', settings), posElectronBarcodePrinter: resolveElectronPrinter('barcode', settings), posElectronDocumentPrinter: resolveElectronPrinter('document', settings),
    posWindowsPrinterName: resolveBridgePrinter('cashier', settings), posWindowsBarcodePrinterName: resolveBridgePrinter('barcode', settings), posWindowsDocumentPrinterName: resolveBridgePrinter('document', settings),
    posNetworkThermalPrinterIp: settings.posNetworkThermalPrinterIp || '',
    posNetworkThermalPrinterPort: Number((settings as any).posNetworkThermalPrinterPort ?? 9100) || 9100,
    weightedBarcodeEnabled: settings.weightedBarcodeEnabled === true,
    weightedBarcodePrefix: String(settings.weightedBarcodePrefix || '21').replace(/\D/g, '') || '21',
    weightedBarcodeProductCodeLength: Math.min(8, Math.max(3, Math.floor(Number(settings.weightedBarcodeProductCodeLength || 5)))),
    weightedBarcodeWeightDigits: Math.min(8, Math.max(3, Math.floor(Number(settings.weightedBarcodeWeightDigits || 5)))),
    weightedBarcodeWeightDecimals: Math.min(3, Math.max(0, Math.floor(Number(settings.weightedBarcodeWeightDecimals ?? 3)))),
    weightedBarcodeValueMode: settings.weightedBarcodeValueMode === 'price' ? 'price' : 'weight',
    ...buildPrintToggleFormValues(settings),
    uiLanguage: settings.uiLanguage === 'en' ? 'en' : 'ar',
    currency: String(settings.currency || 'EGP').trim() || 'EGP',
    timezone: String(settings.timezone || 'Africa/Cairo').trim() || 'Africa/Cairo',
    // The server stores this one as week_start_day.
    weekStartDay: readStoredWeekStartDay(settings),
    dateFormat: settings.dateFormat === 'dd/MM/yyyy' ? 'dd/MM/yyyy' : 'yyyy-MM-dd',
    timeFormat: settings.timeFormat === '12h' ? '12h' : '24h',
    whatsappLinkMode: settings.whatsappLinkMode === 'app' ? 'app' : settings.whatsappLinkMode === 'web' ? 'web' : 'wa_me',
    defaultBranchIssueMode: settings.defaultBranchIssueMode === 'transfer_to_branch_stock' ? 'transfer_to_branch_stock' : 'final_issue',
    invoiceNumberingScheme: settings.invoiceNumberingScheme === 'sequential' ? 'sequential' : 'daily',
    expiryAlertDays: Math.max(1, Number(settings.expiryAlertDays || 60)),
    stagnantProductDays: Math.max(1, Number(settings.stagnantProductDays || 60)),
    posTerminalEnabled: settings.posTerminalEnabled === true,
    posTerminalProvider: (['geidea', 'paymob', 'fawry', 'network_international', 'mock_sandbox'].includes(settings.posTerminalProvider as any) ? settings.posTerminalProvider : 'mock_sandbox') as any,
    posTerminalName: settings.posTerminalName || 'جهاز الكاشير الرئيسي (EDC)',
    posTerminalIp: settings.posTerminalIp || '192.168.1.150',
    posTerminalPort: Number(settings.posTerminalPort || 8080),
    posTerminals: (Array.isArray(settings.posTerminals) && settings.posTerminals.length > 0)
      ? settings.posTerminals.map((t: any, idx: number) => ({
          id: t.id || `term-${idx + 1}`,
          name: t.name || `ماكينة ${idx + 1}`,
          provider: (['geidea', 'paymob', 'fawry', 'network_international', 'mock_sandbox'].includes(t.provider) ? t.provider : 'fawry') as any,
          ip: t.ip || '192.168.1.150',
          port: Number(t.port || 8080),
          enabled: Boolean(t.enabled),
          isDefault: t.isDefault ?? (idx === 0),
        }))
      : [
          {
            id: 'term-1',
            name: settings.posTerminalName || 'جهاز الكاشير الرئيسي (EDC)',
            provider: (['geidea', 'paymob', 'fawry', 'network_international', 'mock_sandbox'].includes(settings.posTerminalProvider as any) ? settings.posTerminalProvider : 'fawry') as any,
            ip: settings.posTerminalIp || '192.168.1.150',
            port: Number(settings.posTerminalPort || 8080),
            enabled: settings.posTerminalEnabled === true,
            isDefault: true,
          },
        ],
    contractingRetentionPercent: Number((settings as any).contractingRetentionPercent ?? 5),
    contractingAdvanceRecoveryMode: ((settings as any).contractingAdvanceRecoveryMode as any) || 'proportional',
    contractingDefaultProfitMargin: Number((settings as any).contractingDefaultProfitMargin ?? 15),
    contractingDefaultOverhead: Number((settings as any).contractingDefaultOverhead ?? 7),
    contractingDefaultWaste: Number((settings as any).contractingDefaultWaste ?? 5),
    contractingRequireBoqLinkForIssue: (settings as any).contractingRequireBoqLinkForIssue === true,
    maritimeDemurrageFreeDays: Number((settings as any).maritimeDemurrageFreeDays ?? 14),
    maritimeDefaultCurrency: (['EGP', 'USD', 'EUR'].includes((settings as any).maritimeDefaultCurrency) ? (settings as any).maritimeDefaultCurrency : 'USD') as 'EGP' | 'USD' | 'EUR',
    importLandedCostMethod: ((settings as any).importLandedCostMethod as any) || 'by_value',
    importAutoLinkBankExpenses: ((settings as any).importAutoLinkBankExpenses as any) || 'auto_link',
    servicesBillingMethod: ((settings as any).servicesBillingMethod as any) || 'deliverable',
    servicesContractRenewalNoticeDays: Number((settings as any).servicesContractRenewalNoticeDays ?? 30),
    ...buildZPayFormValues(settings),
    ...buildAntiTheftFormValues(settings),
    // Shown by the tabs as well, so they open with the stored value and
    // not with a schema default (same fallbacks as the payload builder).
    country: settings.country || 'EG',
    onboardingCompleted: settings.onboardingCompleted ?? true,
    crmModuleEnabled: settings.crmModuleEnabled === true,
    autoPartsModuleEnabled: settings.autoPartsModuleEnabled === true,
    enableGuestPagers: (settings as any).enableGuestPagers === true,
    restaurantServiceChargeEnabled: (settings as any).restaurantServiceChargeEnabled === true,
    restaurantServiceChargePercent: Number((settings as any).restaurantServiceChargePercent ?? 12),
    receiptItemLanguageMode: (settings as any).receiptItemLanguageMode || 'ar_only',
    posTerminalProtocol: (settings as any).posTerminalProtocol || 'tcp_ip',
    posTerminalAutoFinalize: (settings as any).posTerminalAutoFinalize === true,
  };
}
