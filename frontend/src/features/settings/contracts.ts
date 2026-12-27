import type { AppSettings } from '@/types/domain';
import { isBridgeMachinePrinterConfigActive } from '@/lib/printer-preferences';
import type { BranchFormOutput, LocationFormOutput, SettingsFormOutput } from '@/features/settings/schemas/settings.schema';
import { currencyMoneyDigits, roundMoneyValue, type MoneyDigits } from '@/shared/utils/money';
import { normalizeDisplaySurfaceTheme, DEFAULT_DISPLAY_SURFACE_THEME } from '@/lib/theme';
import { isPrintToggleOn } from '@/lib/pos-printing/shared';
import { cleanTransferNumber } from '@/lib/payment-qr';

function cleanText(value: unknown, fallback = '') {
  const text = String(value ?? '').trim();
  return text || fallback;
}

// INV-TRANSFER-PLACEHOLDER-NEVER-SEEDED: the provider name the old
// schema seeded counts as unset while no genuine wallet number is
// set; with a genuine number it is the tenant's own choice and stays.
function cleanWalletProviderName(provider: unknown, walletNumber: unknown) {
  const name = cleanText(provider);
  return name === 'فودافون كاش' && !cleanTransferNumber(walletNumber) ? '' : name;
}

const WEEK_START_DAYS = ['saturday', 'sunday', 'monday'] as const;
type WeekStartDay = (typeof WEEK_START_DAYS)[number];

// The server stores this setting as week_start_day; weekStartDay is the
// older spelling.
export function readStoredWeekStartDay(settings: unknown): WeekStartDay {
  const current = settings as Record<string, any> | undefined;
  const stored = [current?.week_start_day, current?.weekStartDay].find((day) => WEEK_START_DAYS.includes(day));
  return stored ?? 'saturday';
}

// INV-FE3-FRONTEND-BOOK-DIGITS: taxRate is a PERCENT, not money — it
// keeps 2dp on purpose (renamed from normalizeMoney so the next reader
// does not "fix" it into money rounding). Money below uses normalizeMoney.
function normalizeRate(value: number) {
  return Number(Number(value || 0).toFixed(2));
}

function normalizeMoney(value: number, bookDigits: MoneyDigits) {
  return roundMoneyValue(Number(value || 0), bookDigits);
}

export function buildSettingsUpdatePayload(
  currentSettings: AppSettings | undefined,
  values: SettingsFormOutput | Record<string, any>
) {
  const current = currentSettings as Record<string, any> | undefined;

  // INV-FE3-FRONTEND-BOOK-DIGITS: the currency being saved (new value if
  // the merchant just changed it, otherwise the stored one) decides the
  // book digits for the money fields in this payload. Computed once here
  // because defaultDeliveryFee is built before the settings object below.
  const currency = values.currency !== undefined
    ? cleanText(values.currency, 'EGP').toUpperCase()
    : cleanText(current?.currency, 'EGP').toUpperCase();
  const bookDigits = currencyMoneyDigits(currency);

  // Preserve core branding and store identity safely
  const storeName = values.storeName !== undefined && cleanText(values.storeName)
    ? cleanText(values.storeName)
    : cleanText(current?.storeName, 'Z Systems');

  const brandName = values.brandName !== undefined && cleanText(values.brandName)
    ? cleanText(values.brandName)
    : cleanText(current?.brandName, current?.storeName || 'Z Systems');

  const phone = values.phone !== undefined ? cleanText(values.phone) : cleanText(current?.phone);
  const address = values.address !== undefined ? cleanText(values.address) : cleanText(current?.address);
  const logoData = values.logoData !== undefined ? cleanText(values.logoData) : cleanText(current?.logoData);
  const currentBranchId = values.currentBranchId !== undefined && cleanText(values.currentBranchId)
    ? cleanText(values.currentBranchId)
    : cleanText(current?.currentBranchId);
  const currentLocationId = values.currentLocationId !== undefined && cleanText(values.currentLocationId)
    ? cleanText(values.currentLocationId)
    : cleanText(current?.currentLocationId);

  const lowStockThreshold = values.lowStockThreshold !== undefined
    ? Math.max(0, Number(values.lowStockThreshold || 0))
    : Math.max(0, Number(current?.lowStockThreshold || 0));

  const invoiceFooter = values.invoiceFooter !== undefined ? cleanText(values.invoiceFooter) : cleanText(current?.invoiceFooter);
  const invoiceQR = values.invoiceQR !== undefined ? cleanText(values.invoiceQR) : cleanText(current?.invoiceQR);
  const taxNumber = values.taxNumber !== undefined ? cleanText(values.taxNumber) : cleanText(current?.taxNumber);
  const taxRate = values.taxRate !== undefined
    ? normalizeRate(Number(values.taxRate || 0))
    : normalizeRate(Number(current?.taxRate || 0));
  const taxMode = values.taxMode !== undefined
    ? (values.taxMode === 'inclusive' ? 'inclusive' : 'exclusive')
    : (current?.taxMode === 'inclusive' ? 'inclusive' : 'exclusive');
  const paperSize = values.paperSize !== undefined
    ? (values.paperSize === 'receipt' ? 'receipt' : 'a4')
    : (current?.paperSize === 'a4' ? 'a4' : 'receipt');

  // Only a typed PIN travels; the stored one is never sent back.
  const managerPin = cleanText(values.managerPin);
  const autoBackup = values.autoBackup !== undefined
    ? (values.autoBackup === 'off' ? 'off' : 'on')
    : (current?.autoBackup === 'off' ? 'off' : 'on');
  const accentColor = values.accentColor !== undefined && cleanText(values.accentColor)
    ? cleanText(values.accentColor)
    : cleanText(current?.accentColor, '#170c5c');
  const displaySurfaceTheme = values.displaySurfaceTheme !== undefined
    ? (normalizeDisplaySurfaceTheme(values.displaySurfaceTheme) ?? DEFAULT_DISPLAY_SURFACE_THEME)
    : (normalizeDisplaySurfaceTheme(current?.displaySurfaceTheme) ?? DEFAULT_DISPLAY_SURFACE_THEME);

  // Module configurations
  const clothingModuleEnabled = values.clothingModuleEnabled !== undefined
    ? values.clothingModuleEnabled === true
    : current?.clothingModuleEnabled === true;

  const defaultProductKind = values.defaultProductKind !== undefined
    ? (clothingModuleEnabled && values.defaultProductKind === 'fashion' ? 'fashion' : 'standard')
    : (current?.defaultProductKind || 'standard');

  const defaultPosMode = values.defaultPosMode !== undefined
    ? (values.defaultPosMode === 'touch' ? 'touch' : 'scanner')
    : (current?.defaultPosMode || 'scanner');

  const deliveryFeeMode = values.deliveryFeeMode !== undefined
    ? (values.deliveryFeeMode === 'store_fleet' ? 'store_fleet' : 'freelance_courier')
    : (current?.deliveryFeeMode || 'freelance_courier');

  const storeFleetCommissionRate = values.storeFleetCommissionRate !== undefined
    ? Math.max(0, Math.min(100, Number(values.storeFleetCommissionRate || 0)))
    : Math.max(0, Math.min(100, Number(current?.storeFleetCommissionRate || 0)));

  const defaultDeliveryFee = values.defaultDeliveryFee !== undefined
    ? Math.max(0, normalizeMoney(Number(values.defaultDeliveryFee || 0), bookDigits))
    : Math.max(0, normalizeMoney(Number(current?.defaultDeliveryFee || 0), bookDigits));

  const { managerPin: _storedPin, ...carried } = (currentSettings || {}) as Record<string, any>;
  // Form fields the server takes as they are.
  const passthrough = Object.fromEntries(
    ['country', 'enableGuestPagers', 'vanSettlementRequireSupervisorPin']
      .filter((key) => (values as Record<string, any>)[key] !== undefined)
      .map((key) => [key, (values as Record<string, any>)[key]]),
  );

  const settings = {
    ...(carried as AppSettings),
    ...passthrough,
    storeName,
    brandName,
    phone,
    address,
    lowStockThreshold,
    invoiceFooter,
    invoiceQR,
    taxNumber,
    taxRate,
    taxMode,
    paperSize,
    receiptWidthMm: Number(values.receiptWidthMm ?? current?.receiptWidthMm) === 58 ? 58 : 80,
    ...(managerPin ? { managerPin } : {}),
    autoBackup,
    accentColor,
    displaySurfaceTheme,
    logoData,
    currentBranchId,
    currentLocationId,
    clothingModuleEnabled,
    enableMobileStoreFeatures: values.enableMobileStoreFeatures !== undefined
      ? values.enableMobileStoreFeatures === true
      : current?.enableMobileStoreFeatures === true,
    enablePharmacyModule: values.enablePharmacyModule !== undefined
      ? values.enablePharmacyModule === true
      : current?.enablePharmacyModule === true,
    servicesModuleEnabled: values.servicesModuleEnabled !== undefined
      ? values.servicesModuleEnabled === true
      : current?.servicesModuleEnabled === true,
    maintenanceProfile: values.maintenanceProfile || current?.maintenanceProfile || 'mobile',
    enableEnterpriseFeatures: values.enableEnterpriseFeatures !== undefined
      ? values.enableEnterpriseFeatures === true
      : current?.enableEnterpriseFeatures === true,
    technicianCommissionRate: values.technicianCommissionRate !== undefined
      ? Number(values.technicianCommissionRate ?? 30)
      : Number(current?.technicianCommissionRate ?? 30),
    defaultProductKind,
    defaultPosMode,
    deliveryFeeMode,
    storeFleetCommissionRate,
    defaultDeliveryFee,
    // INV-VAN-REP-DISCOUNT-CAP-RANGE: the edited rep discount cap
    // must travel to the server — the spread of currentSettings above
    // only carries the STORED value, so an edit was silently dropped
    // and the next save kept the old cap. Passed through unclamped:
    // the form schema (0–100) and the server (400 outside 0–100)
    // are the authorities, never a clip here.
    vanRepDiscountCapPercent: values.vanRepDiscountCapPercent !== undefined
      ? Number(values.vanRepDiscountCapPercent ?? 5)
      : Number(current?.vanRepDiscountCapPercent ?? current?.van_rep_discount_cap_percent ?? 5),
    // INV-VAN-SETTINGS-CARDS-VAN-GATED: blind settlement and the cash
    // discount percent travel explicitly like the cap above — the
    // spread only carried the stored values, so edits on their cards
    // were silently lost. Absent preserves stored; the cash percent
    // passes unclamped (form schema and server own the range).
    // Blind count/cash + target visibility (default ON): edited
    // values travel explicitly — the currentSettings spread only
    // carried stored values, so toggling them on the settings page
    // was silently dropped. Absent preserves stored, then the
    // legacy key, then the default-on. The legacy key mirrors the
    // resolved blind-cash value so older readers stay in step.
    vanBlindCountMode:
      values.vanBlindCountMode !== undefined
        ? values.vanBlindCountMode === true
        : (current?.vanBlindCountMode ?? current?.vanSettlementBlindMode ?? current?.van_settlement_blind_mode ?? false) === true,
    vanBlindCashMode:
      values.vanBlindCashMode !== undefined
        ? values.vanBlindCashMode === true
        : (current?.vanBlindCashMode ?? current?.vanSettlementBlindMode ?? current?.van_settlement_blind_mode ?? false) === true,
    vanShowRepTargets:
      values.vanShowRepTargets !== undefined ? values.vanShowRepTargets === true : (current?.vanShowRepTargets ?? true) === true,
    vanSettlementBlindMode:
      values.vanBlindCashMode !== undefined
        ? values.vanBlindCashMode === true
        : values.vanSettlementBlindMode !== undefined
          ? values.vanSettlementBlindMode === true
          : (current?.vanBlindCashMode ?? current?.vanSettlementBlindMode ?? current?.van_settlement_blind_mode ?? false) === true,
    cashDiscountPercent: values.cashDiscountPercent !== undefined
      ? Number(values.cashDiscountPercent ?? 0)
      : Number(current?.cashDiscountPercent ?? current?.cash_discount_percent ?? 0),
    crmModuleEnabled: values.crmModuleEnabled !== undefined
      ? values.crmModuleEnabled === true
      : current?.crmModuleEnabled === true,
    manufacturingModuleEnabled: values.manufacturingModuleEnabled !== undefined
      ? values.manufacturingModuleEnabled === true
      : current?.manufacturingModuleEnabled === true,
    importModuleEnabled: values.importModuleEnabled !== undefined
      ? values.importModuleEnabled === true
      : current?.importModuleEnabled === true,
    autoPartsModuleEnabled: values.autoPartsModuleEnabled !== undefined
      ? values.autoPartsModuleEnabled === true
      : current?.autoPartsModuleEnabled === true,
    maritimeFreightModuleEnabled: values.maritimeFreightModuleEnabled !== undefined
      ? values.maritimeFreightModuleEnabled === true
      : current?.maritimeFreightModuleEnabled === true,
    contractingModuleEnabled: values.contractingModuleEnabled !== undefined
      ? values.contractingModuleEnabled === true
      : current?.contractingModuleEnabled === true,
    comboModuleEnabled: values.comboModuleEnabled !== undefined
      ? values.comboModuleEnabled === true
      : current?.comboModuleEnabled === true,
    restaurantModuleEnabled: values.restaurantModuleEnabled !== undefined
      ? values.restaurantModuleEnabled === true
      : current?.restaurantModuleEnabled === true,
    phoneOrdersModuleEnabled: values.phoneOrdersModuleEnabled !== undefined
      ? values.phoneOrdersModuleEnabled === true
      : current?.phoneOrdersModuleEnabled === true,
    posShowCartMeta: values.posShowCartMeta !== undefined
      ? values.posShowCartMeta === true
      : current?.posShowCartMeta === true,
    posProductCardLayout: values.posProductCardLayout !== undefined
      ? values.posProductCardLayout
      : (current?.posProductCardLayout || 'comfortable'),
    posShowSearchBar: values.posShowSearchBar !== undefined
      ? values.posShowSearchBar === true
      : (current?.posShowSearchBar !== false),
    posShowPriceTierToggle: values.posShowPriceTierToggle !== undefined
      ? values.posShowPriceTierToggle === true
      : (current?.posShowPriceTierToggle !== false),
    posDefaultPriceType: values.posDefaultPriceType !== undefined
      ? (values.posDefaultPriceType === 'wholesale' ? 'wholesale' : 'retail')
      : (current?.posDefaultPriceType === 'wholesale' ? 'wholesale' : 'retail'),
    posShowCategories: values.posShowCategories !== undefined
      ? values.posShowCategories === true
      : (current?.posShowCategories !== false),
    posShowQuickFilters: values.posShowQuickFilters !== undefined
      ? values.posShowQuickFilters === true
      : (current?.posShowQuickFilters !== false),
    posShowDaypartRow: values.posShowDaypartRow !== undefined
      ? values.posShowDaypartRow === true
      : (current?.posShowDaypartRow === true),
    posDuplicateScanMode: values.posDuplicateScanMode !== undefined
      ? (values.posDuplicateScanMode === 'separate_line' ? 'separate_line' : 'merge')
      : (current?.posDuplicateScanMode === 'separate_line' ? 'separate_line' : 'merge'),
    printMergeIdenticalReceiptItems: values.printMergeIdenticalReceiptItems !== undefined
      ? values.printMergeIdenticalReceiptItems === true
      : (current?.printMergeIdenticalReceiptItems === true),
    posMobileGridColumns: values.posMobileGridColumns !== undefined
      ? values.posMobileGridColumns
      : (current?.posMobileGridColumns || 'auto'),
    posAutoHideBottomNav: values.posAutoHideBottomNav !== undefined
      ? values.posAutoHideBottomNav === true
      : (current?.posAutoHideBottomNav !== false),
    printDeliveryRepOnReceipt: values.printDeliveryRepOnReceipt !== undefined
      ? values.printDeliveryRepOnReceipt === true
      : current?.printDeliveryRepOnReceipt === true,
    posModuleEnabled: values.posModuleEnabled !== undefined
      ? values.posModuleEnabled !== false
      : current?.posModuleEnabled !== false,
    purchasesModuleEnabled: values.purchasesModuleEnabled !== undefined
      ? values.purchasesModuleEnabled !== false
      : current?.purchasesModuleEnabled !== false,
    inventoryModuleEnabled: values.inventoryModuleEnabled !== undefined
      ? values.inventoryModuleEnabled !== false
      : current?.inventoryModuleEnabled !== false,
    hrModuleEnabled: values.hrModuleEnabled !== undefined
      ? values.hrModuleEnabled === true
      : current?.hrModuleEnabled === true,
    businessIndustry: values.businessIndustry || current?.businessIndustry || 'general',
    activityType: values.activityType || values.businessIndustry || current?.activityType || undefined,
    onboardingCompleted: values.onboardingCompleted !== undefined
      ? Boolean(values.onboardingCompleted)
      : (current?.onboardingCompleted ?? true),
    storefrontModuleEnabled: values.storefrontModuleEnabled !== undefined
      ? values.storefrontModuleEnabled === true
      : current?.storefrontModuleEnabled === true,
    installmentsModuleEnabled: values.installmentsModuleEnabled !== undefined
      ? values.installmentsModuleEnabled === true
      : current?.installmentsModuleEnabled === true,
    fixedAssetsModuleEnabled: values.fixedAssetsModuleEnabled !== undefined
      ? values.fixedAssetsModuleEnabled === true
      : current?.fixedAssetsModuleEnabled === true,
    taxDeclarationModuleEnabled: values.taxDeclarationModuleEnabled !== undefined
      ? values.taxDeclarationModuleEnabled === true
      : current?.taxDeclarationModuleEnabled === true,
    deliveryFleetModuleEnabled: values.deliveryFleetModuleEnabled !== undefined
      ? values.deliveryFleetModuleEnabled === true
      : current?.deliveryFleetModuleEnabled === true,
    deliveryRepsModuleEnabled: values.deliveryRepsModuleEnabled !== undefined
      ? values.deliveryRepsModuleEnabled === true
      : current?.deliveryRepsModuleEnabled === true,
    vanSalesModuleEnabled: values.vanSalesModuleEnabled !== undefined
      ? values.vanSalesModuleEnabled === true
      : current?.vanSalesModuleEnabled === true,
    loyaltyEnabled: values.loyaltyEnabled !== undefined
      ? values.loyaltyEnabled === true
      : current?.loyaltyEnabled === true,
    loyaltyPointsPer100Egp: values.loyaltyPointsPer100Egp !== undefined
      ? Math.max(0, Number(values.loyaltyPointsPer100Egp ?? 10))
      : Math.max(0, Number(current?.loyaltyPointsPer100Egp ?? 10)),
    loyaltyPointRedeemValue: values.loyaltyPointRedeemValue !== undefined
      ? Math.max(0.01, Number(values.loyaltyPointRedeemValue ?? 0.1))
      : Math.max(0.01, Number(current?.loyaltyPointRedeemValue ?? 0.1)),
    loyaltyMinRedeemPoints: values.loyaltyMinRedeemPoints !== undefined
      ? Math.max(0, Number(values.loyaltyMinRedeemPoints ?? 50))
      : Math.max(0, Number(current?.loyaltyMinRedeemPoints ?? 50)),
    loyaltyMaxDiscountPercentage: values.loyaltyMaxDiscountPercentage !== undefined
      ? Math.max(1, Math.min(100, Number(values.loyaltyMaxDiscountPercentage ?? 50)))
      : Math.max(1, Math.min(100, Number(current?.loyaltyMaxDiscountPercentage ?? 50))),
    printShowLoyaltyPoints: values.printShowLoyaltyPoints !== undefined
      ? values.printShowLoyaltyPoints === true
      : current?.printShowLoyaltyPoints === true,
    allowNegativeStockSales: values.allowNegativeStockSales !== undefined
      ? values.allowNegativeStockSales === true
      : current?.allowNegativeStockSales === true,
    allowSellingBelowStock: values.allowNegativeStockSales !== undefined
      ? values.allowNegativeStockSales === true
      : current?.allowNegativeStockSales === true,
    posHideOutOfStockItems: values.posHideOutOfStockItems !== undefined
      ? values.posHideOutOfStockItems === true
      : current?.posHideOutOfStockItems === true,
    allowZeroPurchaseCost: values.allowZeroPurchaseCost !== undefined
      ? values.allowZeroPurchaseCost === true
      : current?.allowZeroPurchaseCost === true,
    requireCashierShiftForSales: values.requireCashierShiftForSales !== undefined
      ? values.requireCashierShiftForSales !== false
      : current?.requireCashierShiftForSales !== false,
    requirePasswordOnShiftOpen: values.requirePasswordOnShiftOpen !== undefined
      ? values.requirePasswordOnShiftOpen === true
      : current?.requirePasswordOnShiftOpen === true,
    restaurantTablesCount: values.restaurantTablesCount !== undefined
      ? Math.min(200, Math.max(1, Math.floor(Number(values.restaurantTablesCount || 12))))
      : Math.min(200, Math.max(1, Math.floor(Number(current?.restaurantTablesCount || 12)))),
    restaurantServiceChargeEnabled: values.restaurantServiceChargeEnabled !== undefined
      ? values.restaurantServiceChargeEnabled === true
      : current?.restaurantServiceChargeEnabled === true,
    restaurantServiceChargePercent: values.restaurantServiceChargePercent !== undefined
      ? Math.min(100, Math.max(0, Number(values.restaurantServiceChargePercent ?? 12)))
      : Math.min(100, Math.max(0, Number(current?.restaurantServiceChargePercent ?? 12))),
    posMaxDiscountThresholdEnabled: values.posMaxDiscountThresholdEnabled !== undefined
      ? values.posMaxDiscountThresholdEnabled === true
      : current?.posMaxDiscountThresholdEnabled === true,
    posMaxDiscountThresholdType: values.posMaxDiscountThresholdType !== undefined
      ? (values.posMaxDiscountThresholdType === 'fixed' ? 'fixed' : 'percentage')
      : (current?.posMaxDiscountThresholdType === 'fixed' ? 'fixed' : 'percentage'),
    posMaxDiscountThresholdValue: values.posMaxDiscountThresholdValue !== undefined
      ? Math.max(0, Number(values.posMaxDiscountThresholdValue ?? 10))
      : Math.max(0, Number(current?.posMaxDiscountThresholdValue ?? 10)),
    posSmallDiscountFlatAllowance: values.posSmallDiscountFlatAllowance !== undefined
      ? Math.max(0, Number(values.posSmallDiscountFlatAllowance ?? 2))
      : Math.max(0, Number(current?.posSmallDiscountFlatAllowance ?? 2)),
    posLargeCashRefundThreshold: values.posLargeCashRefundThreshold !== undefined
      ? Math.max(0, Number(values.posLargeCashRefundThreshold ?? 500))
      : Math.max(0, Number(current?.posLargeCashRefundThreshold ?? 500)),
    posKitchenPrinterEnabled: values.posKitchenPrinterEnabled !== undefined
      ? values.posKitchenPrinterEnabled === true
      : current?.posKitchenPrinterEnabled === true,
    posAutoPrintReceipt: values.posAutoPrintReceipt !== undefined
      ? values.posAutoPrintReceipt !== false
      : current?.posAutoPrintReceipt !== false,
    posCashDrawerPrinterEnabled: values.posCashDrawerPrinterEnabled !== undefined
      ? values.posCashDrawerPrinterEnabled === true
      : current?.posCashDrawerPrinterEnabled === true,
    posKitchenPrinterAuto: values.posKitchenPrinterAuto !== undefined
      ? values.posKitchenPrinterAuto === true
      : current?.posKitchenPrinterAuto === true,
    posKitchenPrinterMode: values.posKitchenPrinterMode !== undefined
      ? (values.posKitchenPrinterMode === 'mini' ? 'mini' : 'detailed')
      : (current?.posKitchenPrinterMode === 'mini' ? 'mini' : 'detailed'),
    posKitchenLanguage: values.posKitchenLanguage !== undefined
      ? values.posKitchenLanguage
      : (current?.posKitchenLanguage || 'dual'),
    printBilingualItemNames: values.printBilingualItemNames !== undefined
      ? values.printBilingualItemNames === true
      : current?.printBilingualItemNames === true,
    posElectronCashierPrinter: values.posElectronCashierPrinter !== undefined
      ? cleanText(values.posElectronCashierPrinter)
      : cleanText(current?.posElectronCashierPrinter),
    posElectronKitchenPrinter: values.posElectronKitchenPrinter !== undefined
      ? cleanText(values.posElectronKitchenPrinter)
      : cleanText(current?.posElectronKitchenPrinter),
    posElectronBarcodePrinter: values.posElectronBarcodePrinter !== undefined
      ? cleanText(values.posElectronBarcodePrinter)
      : cleanText(current?.posElectronBarcodePrinter),
    posElectronDocumentPrinter: values.posElectronDocumentPrinter !== undefined
      ? cleanText(values.posElectronDocumentPrinter)
      : cleanText(current?.posElectronDocumentPrinter),
    posWindowsPrinterName: isBridgeMachinePrinterConfigActive()
      ? cleanText(current?.posWindowsPrinterName)
      : (values.posWindowsPrinterName !== undefined
        ? cleanText(values.posWindowsPrinterName)
        : cleanText(current?.posWindowsPrinterName)),
    posWindowsBarcodePrinterName: isBridgeMachinePrinterConfigActive()
      ? cleanText(current?.posWindowsBarcodePrinterName)
      : (values.posWindowsBarcodePrinterName !== undefined
        ? cleanText(values.posWindowsBarcodePrinterName)
        : cleanText(current?.posWindowsBarcodePrinterName)),
    posWindowsDocumentPrinterName: isBridgeMachinePrinterConfigActive()
      ? cleanText(current?.posWindowsDocumentPrinterName)
      : (values.posWindowsDocumentPrinterName !== undefined
        ? cleanText(values.posWindowsDocumentPrinterName)
        : cleanText(current?.posWindowsDocumentPrinterName)),
    posNetworkThermalPrinterIp: values.posNetworkThermalPrinterIp !== undefined
      ? cleanText(values.posNetworkThermalPrinterIp)
      : cleanText(current?.posNetworkThermalPrinterIp),
    posNetworkThermalPrinterPort: values.posNetworkThermalPrinterPort !== undefined
      ? Math.min(65535, Math.max(1, Number(values.posNetworkThermalPrinterPort) || 9100))
      : Math.min(65535, Math.max(1, Number(current?.posNetworkThermalPrinterPort) || 9100)),
    weightedBarcodeEnabled: values.weightedBarcodeEnabled !== undefined
      ? values.weightedBarcodeEnabled === true
      : current?.weightedBarcodeEnabled === true,
    weightedBarcodePrefix: values.weightedBarcodePrefix !== undefined
      ? (cleanText(values.weightedBarcodePrefix, '21').replace(/\D/g, '') || '21')
      : (cleanText(current?.weightedBarcodePrefix, '21').replace(/\D/g, '') || '21'),
    weightedBarcodeProductCodeLength: values.weightedBarcodeProductCodeLength !== undefined
      ? Math.min(8, Math.max(3, Math.floor(Number(values.weightedBarcodeProductCodeLength || 5))))
      : Math.min(8, Math.max(3, Math.floor(Number(current?.weightedBarcodeProductCodeLength || 5)))),
    weightedBarcodeWeightDigits: values.weightedBarcodeWeightDigits !== undefined
      ? Math.min(8, Math.max(3, Math.floor(Number(values.weightedBarcodeWeightDigits || 5))))
      : Math.min(8, Math.max(3, Math.floor(Number(current?.weightedBarcodeWeightDigits || 5)))),
    weightedBarcodeWeightDecimals: values.weightedBarcodeWeightDecimals !== undefined
      ? Math.min(3, Math.max(0, Math.floor(Number(values.weightedBarcodeWeightDecimals ?? 3))))
      : Math.min(3, Math.max(0, Math.floor(Number(current?.weightedBarcodeWeightDecimals ?? 3)))),
    weightedBarcodeValueMode: values.weightedBarcodeValueMode !== undefined
      ? (values.weightedBarcodeValueMode === 'price' ? 'price' : 'weight')
      : (current?.weightedBarcodeValueMode === 'price' ? 'price' : 'weight'),
    printShowLogo: isPrintToggleOn(values.printShowLogo !== undefined ? values.printShowLogo : current?.printShowLogo, true),
    printShowDocumentType: isPrintToggleOn(values.printShowDocumentType !== undefined ? values.printShowDocumentType : current?.printShowDocumentType, true),
    printShowDocumentNumber: isPrintToggleOn(values.printShowDocumentNumber !== undefined ? values.printShowDocumentNumber : current?.printShowDocumentNumber, true),
    printShowOrderType: isPrintToggleOn(values.printShowOrderType !== undefined ? values.printShowOrderType : current?.printShowOrderType, true),
    printShowPhone: isPrintToggleOn(values.printShowPhone !== undefined ? values.printShowPhone : current?.printShowPhone, true),
    printShowAddress: isPrintToggleOn(values.printShowAddress !== undefined ? values.printShowAddress : current?.printShowAddress, true),
    printShowTaxNumber: isPrintToggleOn(values.printShowTaxNumber !== undefined ? values.printShowTaxNumber : current?.printShowTaxNumber, false),
    printShowCustomer: isPrintToggleOn(values.printShowCustomer !== undefined ? values.printShowCustomer : current?.printShowCustomer, true),
    printShowDeliveryCustomerDetails: isPrintToggleOn(values.printShowDeliveryCustomerDetails !== undefined ? values.printShowDeliveryCustomerDetails : current?.printShowDeliveryCustomerDetails, true),
    printShowCashier: isPrintToggleOn(values.printShowCashier !== undefined ? values.printShowCashier : current?.printShowCashier, true),
    printShowBranch: isPrintToggleOn(values.printShowBranch !== undefined ? values.printShowBranch : current?.printShowBranch, true),
    printShowLocation: isPrintToggleOn(values.printShowLocation !== undefined ? values.printShowLocation : current?.printShowLocation, true),
    printShowTax: isPrintToggleOn(values.printShowTax !== undefined ? values.printShowTax : current?.printShowTax, true),
    printShowPaymentMethod: isPrintToggleOn(values.printShowPaymentMethod !== undefined ? values.printShowPaymentMethod : current?.printShowPaymentMethod, true),
    printShowItemSummary: isPrintToggleOn(values.printShowItemSummary !== undefined ? values.printShowItemSummary : current?.printShowItemSummary, true),
    printShowItemCount: isPrintToggleOn(values.printShowItemCount !== undefined ? values.printShowItemCount : current?.printShowItemCount, true),
    printShowPiecesCount: isPrintToggleOn(values.printShowPiecesCount !== undefined ? values.printShowPiecesCount : current?.printShowPiecesCount, true),
    printShowPaymentBreakdown: isPrintToggleOn(values.printShowPaymentBreakdown !== undefined ? values.printShowPaymentBreakdown : current?.printShowPaymentBreakdown, true),
    printShowCustomerBalance: isPrintToggleOn(values.printShowCustomerBalance !== undefined ? values.printShowCustomerBalance : current?.printShowCustomerBalance, true),
    printShowDate: isPrintToggleOn(values.printShowDate !== undefined ? values.printShowDate : current?.printShowDate, true),
    printShowHijriDate: isPrintToggleOn(values.printShowHijriDate !== undefined ? values.printShowHijriDate : current?.printShowHijriDate, false),
    printShowItemOffers: isPrintToggleOn(values.printShowItemOffers !== undefined ? values.printShowItemOffers : current?.printShowItemOffers, true),
    // INV-INVOICE-PARITY-CONSUMER-PRICE-1: default OFF — only true when explicitly on.
    printShowConsumerPriceOnReceipt: isPrintToggleOn(values.printShowConsumerPriceOnReceipt !== undefined ? values.printShowConsumerPriceOnReceipt : current?.printShowConsumerPriceOnReceipt, false),
    printShowDiscountBreakdown: isPrintToggleOn(values.printShowDiscountBreakdown !== undefined ? values.printShowDiscountBreakdown : current?.printShowDiscountBreakdown, true),
    printShowSavingsBanner: isPrintToggleOn(values.printShowSavingsBanner !== undefined ? values.printShowSavingsBanner : current?.printShowSavingsBanner, true),
    printShowInvoiceBarcode: isPrintToggleOn(values.printShowInvoiceBarcode !== undefined ? values.printShowInvoiceBarcode : current?.printShowInvoiceBarcode, true),
    printShowFooter: isPrintToggleOn(values.printShowFooter !== undefined ? values.printShowFooter : current?.printShowFooter, true),
    vanPrintShowCustomerBalance: isPrintToggleOn(values.vanPrintShowCustomerBalance !== undefined ? values.vanPrintShowCustomerBalance : current?.vanPrintShowCustomerBalance, true),
    vanPrintShowTransferNumbers: isPrintToggleOn(values.vanPrintShowTransferNumbers !== undefined ? values.vanPrintShowTransferNumbers : current?.vanPrintShowTransferNumbers, true),
    vanPrintShowCustomerAddress: isPrintToggleOn(values.vanPrintShowCustomerAddress !== undefined ? values.vanPrintShowCustomerAddress : current?.vanPrintShowCustomerAddress, true),
    vanPrintShowItemCount: isPrintToggleOn(values.vanPrintShowItemCount !== undefined ? values.vanPrintShowItemCount : current?.vanPrintShowItemCount, true),
    vanPrintShowRepVehicle: isPrintToggleOn(values.vanPrintShowRepVehicle !== undefined ? values.vanPrintShowRepVehicle : current?.vanPrintShowRepVehicle, true),
    vanPrintShowWarehouse: isPrintToggleOn(values.vanPrintShowWarehouse !== undefined ? values.vanPrintShowWarehouse : current?.vanPrintShowWarehouse, true),
    printCompactReceipt: isPrintToggleOn(values.printCompactReceipt !== undefined ? values.printCompactReceipt : current?.printCompactReceipt, true),
    posReceiptTheme: values.posReceiptTheme || current?.posReceiptTheme || 'classic',
    receiptItemLanguageMode: values.receiptItemLanguageMode || current?.receiptItemLanguageMode || 'ar_only',
    printNumberFormat: values.printNumberFormat !== undefined
      ? (values.printNumberFormat === 'english' ? 'english' : 'arabic')
      : (current?.printNumberFormat === 'english' ? 'english' : 'arabic'),
    printDualReceiptForOnlineDelivery: values.printDualReceiptForOnlineDelivery !== undefined
      ? Boolean(values.printDualReceiptForOnlineDelivery)
      : Boolean(current?.printDualReceiptForOnlineDelivery),
    uiLanguage: values.uiLanguage !== undefined
      ? (values.uiLanguage === 'en' ? 'en' : 'ar')
      : (current?.uiLanguage === 'en' ? 'en' : 'ar'),
    currency,
    timezone: values.timezone !== undefined
      ? cleanText(values.timezone, 'Africa/Cairo')
      : cleanText(current?.timezone, 'Africa/Cairo'),
    weekStartDay: WEEK_START_DAYS.includes(values.weekStartDay)
      ? (values.weekStartDay as WeekStartDay)
      : readStoredWeekStartDay(current),
    dateFormat: values.dateFormat !== undefined
      ? (values.dateFormat === 'yyyy-MM-dd' ? 'yyyy-MM-dd' : 'dd/MM/yyyy')
      : (current?.dateFormat === 'yyyy-MM-dd' ? 'yyyy-MM-dd' : 'dd/MM/yyyy'),
    timeFormat: values.timeFormat !== undefined
      ? (values.timeFormat === '24h' ? '24h' : '12h')
      : (current?.timeFormat === '24h' ? '24h' : '12h'),
    whatsappLinkMode: values.whatsappLinkMode !== undefined
      ? (values.whatsappLinkMode === 'web' ? 'web' : values.whatsappLinkMode === 'app' ? 'app' : 'wa_me')
      : (current?.whatsappLinkMode || 'wa_me'),
    invoiceNumberingScheme: values.invoiceNumberingScheme !== undefined
      ? (values.invoiceNumberingScheme === 'sequential' ? 'sequential' : 'daily')
      : (current?.invoiceNumberingScheme === 'sequential' ? 'sequential' : 'daily'),
    defaultBranchIssueMode: values.defaultBranchIssueMode !== undefined
      ? (values.defaultBranchIssueMode === 'transfer_to_branch_stock' ? 'transfer_to_branch_stock' : 'final_issue')
      : (current?.defaultBranchIssueMode || 'final_issue'),
    expiryAlertDays: values.expiryAlertDays !== undefined
      ? Math.max(1, Number(values.expiryAlertDays || 60))
      : Math.max(1, Number(current?.expiryAlertDays || 60)),
    stagnantProductDays: values.stagnantProductDays !== undefined
      ? Math.max(1, Number(values.stagnantProductDays || 60))
      : Math.max(1, Number(current?.stagnantProductDays || 60)),
    posTerminalEnabled: values.posTerminalEnabled !== undefined
      ? values.posTerminalEnabled === true
      : current?.posTerminalEnabled === true,
    posTerminalProvider: values.posTerminalProvider !== undefined
      ? values.posTerminalProvider
      : (current?.posTerminalProvider || 'mock_sandbox'),
    posTerminalName: values.posTerminalName !== undefined
      ? cleanText(values.posTerminalName, 'جهاز الكاشير الرئيسي (EDC)')
      : cleanText(current?.posTerminalName, 'جهاز الكاشير الرئيسي (EDC)'),
    posTerminalIp: values.posTerminalIp !== undefined
      ? cleanText(values.posTerminalIp, '192.168.1.150')
      : cleanText(current?.posTerminalIp, '192.168.1.150'),
    posTerminalPort: values.posTerminalPort !== undefined
      ? Number(values.posTerminalPort || 8080)
      : Number(current?.posTerminalPort || 8080),
    posTerminalProtocol: values.posTerminalProtocol !== undefined
      ? values.posTerminalProtocol
      : (current?.posTerminalProtocol || 'tcp_ip'),
    posTerminalAutoFinalize: values.posTerminalAutoFinalize !== undefined
      ? values.posTerminalAutoFinalize === true
      : current?.posTerminalAutoFinalize === true,
    posTerminals: Array.isArray(values.posTerminals)
      ? values.posTerminals
      : Array.isArray(current?.posTerminals)
      ? current.posTerminals
      : [],
    // INV-TRANSFER-PLACEHOLDER-NEVER-SEEDED: empty stays empty and a
    // stored legacy placeholder cleans to empty on this save; only a
    // genuine typed number/provider travels.
    instapayAddress: cleanTransferNumber(
      values.instapayAddress !== undefined ? values.instapayAddress : current?.instapayAddress,
    ),
    walletNumber: cleanTransferNumber(
      values.walletNumber !== undefined ? values.walletNumber : current?.walletNumber,
    ),
    walletProviderName: cleanWalletProviderName(
      values.walletProviderName !== undefined ? values.walletProviderName : current?.walletProviderName,
      values.walletNumber !== undefined ? values.walletNumber : current?.walletNumber,
    ),
    paymentLinkBaseUrl: values.paymentLinkBaseUrl !== undefined
      ? cleanText(values.paymentLinkBaseUrl, '')
      : cleanText(current?.paymentLinkBaseUrl, ''),
    enableDynamicPaymentQr: values.enableDynamicPaymentQr !== undefined
      ? values.enableDynamicPaymentQr !== false
      : current?.enableDynamicPaymentQr !== false,
    printPaymentQrOnReceipt: values.printPaymentQrOnReceipt !== undefined
      ? values.printPaymentQrOnReceipt === true
      : current?.printPaymentQrOnReceipt === true,
    taxComplianceMode: values.taxComplianceMode || current?.taxComplianceMode || 'disabled',
    contractingRetentionPercent: values.contractingRetentionPercent !== undefined
      ? Number(values.contractingRetentionPercent ?? 5)
      : Number(current?.contractingRetentionPercent ?? 5),
    contractingAdvanceRecoveryMode: values.contractingAdvanceRecoveryMode || current?.contractingAdvanceRecoveryMode || 'proportional',
    contractingDefaultProfitMargin: values.contractingDefaultProfitMargin !== undefined
      ? Number(values.contractingDefaultProfitMargin ?? 15)
      : Number(current?.contractingDefaultProfitMargin ?? 15),
    contractingDefaultOverhead: values.contractingDefaultOverhead !== undefined
      ? Number(values.contractingDefaultOverhead ?? 7)
      : Number(current?.contractingDefaultOverhead ?? 7),
    contractingDefaultWaste: values.contractingDefaultWaste !== undefined
      ? Number(values.contractingDefaultWaste ?? 5)
      : Number(current?.contractingDefaultWaste ?? 5),
    contractingRequireBoqLinkForIssue: values.contractingRequireBoqLinkForIssue !== undefined
      ? values.contractingRequireBoqLinkForIssue === true
      : current?.contractingRequireBoqLinkForIssue === true,
    maritimeDemurrageFreeDays: values.maritimeDemurrageFreeDays !== undefined
      ? Number(values.maritimeDemurrageFreeDays ?? 14)
      : Number(current?.maritimeDemurrageFreeDays ?? 14),
    maritimeDefaultCurrency: values.maritimeDefaultCurrency || current?.maritimeDefaultCurrency || 'USD',
    importLandedCostMethod: values.importLandedCostMethod || current?.importLandedCostMethod || 'by_value',
    importAutoLinkBankExpenses: values.importAutoLinkBankExpenses || current?.importAutoLinkBankExpenses || 'auto_link',
    servicesBillingMethod: values.servicesBillingMethod || current?.servicesBillingMethod || 'deliverable',
    servicesContractRenewalNoticeDays: values.servicesContractRenewalNoticeDays !== undefined
      ? Number(values.servicesContractRenewalNoticeDays ?? 30)
      : Number(current?.servicesContractRenewalNoticeDays ?? 30),
    antiTheftRequirePinForNoSale: values.antiTheftRequirePinForNoSale !== undefined
      ? values.antiTheftRequirePinForNoSale === true
      : current?.antiTheftRequirePinForNoSale === true,
    antiTheftEnforceMandatoryReceiptPrint: values.antiTheftEnforceMandatoryReceiptPrint !== undefined
      ? values.antiTheftEnforceMandatoryReceiptPrint === true
      : current?.antiTheftEnforceMandatoryReceiptPrint === true,
    antiTheftLockWeightedManualEdit: values.antiTheftLockWeightedManualEdit !== undefined
      ? values.antiTheftLockWeightedManualEdit === true
      : current?.antiTheftLockWeightedManualEdit === true,
    antiTheftRequireElectronicPaymentRef: values.antiTheftRequireElectronicPaymentRef !== undefined
      ? values.antiTheftRequireElectronicPaymentRef === true
      : current?.antiTheftRequireElectronicPaymentRef === true,
    antiTheftCartClearAlertThreshold: values.antiTheftCartClearAlertThreshold !== undefined
      ? Math.max(0, Number(values.antiTheftCartClearAlertThreshold ?? 200))
      : Math.max(0, Number(current?.antiTheftCartClearAlertThreshold ?? 200)),
    antiTheftStrictTwoStepTransfers: values.antiTheftStrictTwoStepTransfers !== undefined
      ? values.antiTheftStrictTwoStepTransfers === true
      : current?.antiTheftStrictTwoStepTransfers === true,
    antiTheftInTransitAlertHours: values.antiTheftInTransitAlertHours !== undefined
      ? Math.max(0.5, Number(values.antiTheftInTransitAlertHours ?? 4))
      : Math.max(0.5, Number(current?.antiTheftInTransitAlertHours ?? 4)),
    antiTheftRequireManagerForWriteOff: values.antiTheftRequireManagerForWriteOff !== undefined
      ? values.antiTheftRequireManagerForWriteOff === true
      : current?.antiTheftRequireManagerForWriteOff === true,
    antiTheftWriteOffAlertThreshold: values.antiTheftWriteOffAlertThreshold !== undefined
      ? Math.max(0, Number(values.antiTheftWriteOffAlertThreshold ?? 500))
      : Math.max(0, Number(current?.antiTheftWriteOffAlertThreshold ?? 500)),
    antiTheftEnforceBlindStockCount: values.antiTheftEnforceBlindStockCount !== undefined
      ? values.antiTheftEnforceBlindStockCount === true
      : current?.antiTheftEnforceBlindStockCount === true,
    antiTheftEnforceBlindPurchaseReceiving: values.antiTheftEnforceBlindPurchaseReceiving !== undefined
      ? values.antiTheftEnforceBlindPurchaseReceiving === true
      : current?.antiTheftEnforceBlindPurchaseReceiving === true,
    antiTheftBlockOverdueDeliveryRep: values.antiTheftBlockOverdueDeliveryRep !== undefined
      ? values.antiTheftBlockOverdueDeliveryRep === true
      : current?.antiTheftBlockOverdueDeliveryRep === true,
    antiTheftDefaultDeliveryCustodyCap: values.antiTheftDefaultDeliveryCustodyCap !== undefined
      ? Math.max(0, Number(values.antiTheftDefaultDeliveryCustodyCap ?? 0))
      : Math.max(0, Number(current?.antiTheftDefaultDeliveryCustodyCap ?? 0)),
    antiTheftDeliveryOverdueHours: values.antiTheftDeliveryOverdueHours !== undefined
      ? Math.max(1, Number(values.antiTheftDeliveryOverdueHours ?? 20))
      : Math.max(1, Number(current?.antiTheftDeliveryOverdueHours ?? 20)),
  };

  const rawActivity = String(values.businessIndustry || values.activityType || (current as any)?.activityType || (current as any)?.pillar || current?.businessIndustry || 'retail_general').trim().toLowerCase();
  const isContractingVertical = rawActivity === 'contracting' || rawActivity === 'construction' || rawActivity === 'مقاولات';
  const isMaritimeVertical = rawActivity === 'maritime_freight' || rawActivity === 'maritime' || rawActivity === 'freight' || rawActivity === 'shipping' || rawActivity === 'شحن';
  const isManufacturingVertical = rawActivity === 'manufacturing' || rawActivity === 'production' || rawActivity === 'تصنيع' || rawActivity === 'مصنع';

  if (isContractingVertical) {
    settings.contractingModuleEnabled = true;
    settings.crmModuleEnabled = true;
    settings.purchasesModuleEnabled = true;
    settings.inventoryModuleEnabled = true;
    settings.hrModuleEnabled = true;
    settings.enableEnterpriseFeatures = true;
    settings.fixedAssetsModuleEnabled = true;
    settings.taxDeclarationModuleEnabled = true;
    settings.posModuleEnabled = false;
    settings.maritimeFreightModuleEnabled = false;
    settings.manufacturingModuleEnabled = false;
  } else if (isMaritimeVertical) {
    settings.maritimeFreightModuleEnabled = true;
    settings.crmModuleEnabled = true;
    settings.purchasesModuleEnabled = true;
    settings.hrModuleEnabled = true;
    settings.enableEnterpriseFeatures = true;
    settings.fixedAssetsModuleEnabled = true;
    settings.taxDeclarationModuleEnabled = true;
    settings.contractingModuleEnabled = false;
    settings.manufacturingModuleEnabled = false;
    settings.inventoryModuleEnabled = false;
    settings.posModuleEnabled = false;
  } else if (isManufacturingVertical) {
    settings.manufacturingModuleEnabled = true;
    settings.crmModuleEnabled = true;
    settings.purchasesModuleEnabled = true;
    settings.inventoryModuleEnabled = true;
    settings.hrModuleEnabled = true;
    settings.enableEnterpriseFeatures = true;
    settings.fixedAssetsModuleEnabled = true;
    settings.taxDeclarationModuleEnabled = true;
    settings.contractingModuleEnabled = false;
    settings.maritimeFreightModuleEnabled = false;
    settings.posModuleEnabled = false;
  } else {
    settings.contractingModuleEnabled = false;
    settings.maritimeFreightModuleEnabled = false;
  }

  return { settings };
}

export type ZPayFormValues = Pick<
  SettingsFormOutput,
  | 'instapayAddress'
  | 'walletNumber'
  | 'walletProviderName'
  | 'paymentLinkBaseUrl'
  | 'enableDynamicPaymentQr'
  | 'printPaymentQrOnReceipt'
  | 'taxComplianceMode'
>;

/* Z-Pay Smart Payment Hub: map the saved settings back into the settings
 * form. The main form's reset() maps every field by hand, and these seven
 * fields were missing from that mapping, so a saved InstaPay IPA rendered
 * empty after reload and the next save overwrote it with the schema
 * default. Unset stays empty: a stored legacy placeholder prefills as
 * empty, never as a number the tenant did not type. */
export function buildZPayFormValues(settings: AppSettings | undefined): ZPayFormValues {
  const current = settings as Record<string, any> | undefined;
  const taxComplianceMode = current?.taxComplianceMode;
  return {
    instapayAddress: cleanTransferNumber(current?.instapayAddress),
    walletNumber: cleanTransferNumber(current?.walletNumber),
    walletProviderName: cleanWalletProviderName(current?.walletProviderName, current?.walletNumber),
    paymentLinkBaseUrl: cleanText(current?.paymentLinkBaseUrl, ''),
    enableDynamicPaymentQr: current?.enableDynamicPaymentQr !== false,
    printPaymentQrOnReceipt: current?.printPaymentQrOnReceipt === true,
    taxComplianceMode:
      taxComplianceMode === 'optional_eta' || taxComplianceMode === 'mandatory' || taxComplianceMode === 'disabled'
        ? taxComplianceMode
        : 'disabled',
  };
}

export type AntiTheftFormValues = Pick<
  SettingsFormOutput,
  | 'antiTheftRequirePinForNoSale'
  | 'antiTheftEnforceMandatoryReceiptPrint'
  | 'antiTheftLockWeightedManualEdit'
  | 'antiTheftRequireElectronicPaymentRef'
  | 'antiTheftCartClearAlertThreshold'
  | 'antiTheftStrictTwoStepTransfers'
  | 'antiTheftInTransitAlertHours'
  | 'antiTheftRequireManagerForWriteOff'
  | 'antiTheftWriteOffAlertThreshold'
  | 'antiTheftEnforceBlindStockCount'
  | 'antiTheftEnforceBlindPurchaseReceiving'
  | 'antiTheftBlockOverdueDeliveryRep'
  | 'antiTheftDefaultDeliveryCustodyCap'
  | 'antiTheftDeliveryOverdueHours'
>;

export function buildAntiTheftFormValues(settings: AppSettings | undefined): AntiTheftFormValues {
  const current = settings as Record<string, any> | undefined;
  return {
    antiTheftRequirePinForNoSale: current?.antiTheftRequirePinForNoSale === true,
    antiTheftEnforceMandatoryReceiptPrint: current?.antiTheftEnforceMandatoryReceiptPrint === true,
    antiTheftLockWeightedManualEdit: current?.antiTheftLockWeightedManualEdit === true,
    antiTheftRequireElectronicPaymentRef: current?.antiTheftRequireElectronicPaymentRef === true,
    antiTheftCartClearAlertThreshold: Math.max(0, Number(current?.antiTheftCartClearAlertThreshold ?? 200)),
    antiTheftStrictTwoStepTransfers: current?.antiTheftStrictTwoStepTransfers === true,
    antiTheftInTransitAlertHours: Math.max(0.5, Number(current?.antiTheftInTransitAlertHours ?? 4)),
    antiTheftRequireManagerForWriteOff: current?.antiTheftRequireManagerForWriteOff === true,
    antiTheftWriteOffAlertThreshold: Math.max(0, Number(current?.antiTheftWriteOffAlertThreshold ?? 500)),
    antiTheftEnforceBlindStockCount: current?.antiTheftEnforceBlindStockCount === true,
    antiTheftEnforceBlindPurchaseReceiving: current?.antiTheftEnforceBlindPurchaseReceiving === true,
    antiTheftBlockOverdueDeliveryRep: current?.antiTheftBlockOverdueDeliveryRep === true,
    antiTheftDefaultDeliveryCustodyCap: Math.max(0, Number(current?.antiTheftDefaultDeliveryCustodyCap ?? 0)),
    antiTheftDeliveryOverdueHours: Math.max(1, Number(current?.antiTheftDeliveryOverdueHours ?? 20)),
  };
}

export function buildBranchPayload(values: BranchFormOutput) {
  return {
    name: cleanText(values.name),
    code: cleanText(values.code),
    defaultStockLocationId: cleanText(values.defaultStockLocationId) || null,
    salesStockMode: values.salesStockMode || 'single_location',
    allowExternalSalesStock: values.allowExternalSalesStock === true
  };
}

export function buildLocationPayload(values: LocationFormOutput) {
  const branchId = cleanText(values.branchId);
  const payload: { name: string; code: string; locationType: string; branchId?: number } = {
    name: cleanText(values.name),
    code: cleanText(values.code),
    locationType: values.locationType || 'internal_warehouse',
  };
  if (branchId && branchId !== '0' && !Number.isNaN(Number(branchId))) {
    payload.branchId = Number(branchId);
  }
  return payload;
}
