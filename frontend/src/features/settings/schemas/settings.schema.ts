import { z } from 'zod';

const accentColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'اكتب لونًا صحيحًا مثل #170c5c');

const emptyOrNanToDefault = (fallback: number) => (val: unknown) => {
  if (val === '' || val === null || val === undefined || typeof val === 'boolean') return fallback;
  const num = Number(val);
  return Number.isNaN(num) ? fallback : num;
};

export const settingsFormSchema = z.object({
  storeName: z.string().min(2, 'اسم النشاط / المتجر مطلوب'),
  brandName: z.string().optional(),
  phone: z.string().optional(),
  address: z.string().optional(),
  lowStockThreshold: z.coerce.number().min(0, 'الحد الأدنى يجب أن يكون موجبًا أو صفرًا'),
  expiryAlertDays: z.coerce.number().int().min(1, 'المدة يجب أن تكون يوم واحد على الأقل').default(60),
  stagnantProductDays: z.coerce.number().int().min(1, 'المدة يجب أن تكون يوم واحد على الأقل').default(60),
  invoiceFooter: z.string().optional(),
  invoiceQR: z.string().optional(),
  taxNumber: z.string().optional(),
  taxRate: z.coerce.number().min(0),
  taxMode: z.enum(['exclusive', 'inclusive']),
  paperSize: z.enum(['a4', 'receipt']).default('receipt'),
  receiptWidthMm: z.coerce.number().int().refine((value) => value === 58 || value === 80).default(80),
  managerPin: z.string().optional().nullable().transform((val) => (val ? String(val).trim() : '')).refine((val) => {
    if (!val) return true;
    return /^\d{4,10}$/.test(val);
  }, {
    message: 'الرقم السري يجب أن يكون من 4 إلى 10 أرقام',
  }).default(''),
  autoBackup: z.enum(['on', 'off']),
  accentColor: accentColorSchema,
  displaySurfaceTheme: z
    .enum(['standard', 'high-contrast', 'soft-slate', 'warm-paper'])
    .optional()
    .default('standard'),
  logoData: z.string().optional(),
  businessIndustry: z.string().optional().default('retail_general'),
  activityType: z.string().optional(),
  pillar: z.string().optional(),
  currentBranchId: z.string().optional(),
  currentLocationId: z.string().optional(),
  onboardingCompleted: z.boolean().optional().default(false),
  posModuleEnabled: z.boolean().default(true),
  purchasesModuleEnabled: z.boolean().default(true),
  inventoryModuleEnabled: z.boolean().default(true),
  hrModuleEnabled: z.boolean().default(false),
  crmModuleEnabled: z.boolean().optional().default(false),
  manufacturingModuleEnabled: z.boolean().default(false),
  importModuleEnabled: z.boolean().default(false),
  autoPartsModuleEnabled: z.boolean().default(false),
  maritimeFreightModuleEnabled: z.boolean().default(false),
  contractingModuleEnabled: z.boolean().default(false),
  comboModuleEnabled: z.boolean().default(false),
  restaurantModuleEnabled: z.boolean().default(false),
  phoneOrdersModuleEnabled: z.boolean().default(false),
  posShowCartMeta: z.boolean().default(false),
  posProductCardLayout: z.enum(['comfortable', 'compact', 'gallery']).optional().default('comfortable'),
  posShowSearchBar: z.boolean().optional().default(true),
  posShowPriceTierToggle: z.boolean().optional().default(true),
  posDefaultPriceType: z.enum(['retail', 'wholesale']).optional().default('retail'),
  posShowCategories: z.boolean().optional().default(true),
  posShowQuickFilters: z.boolean().optional().default(true),
  posShowDaypartRow: z.boolean().optional().default(false),
  posDuplicateScanMode: z.enum(['merge', 'separate_line']).optional().default('merge'),
  printMergeIdenticalReceiptItems: z.boolean().optional().default(false),
  posMobileGridColumns: z.enum(['2', '3', 'auto']).optional().default('auto'),
  posAutoHideBottomNav: z.boolean().optional().default(true),
  printDeliveryRepOnReceipt: z.boolean().default(false),
  enableGuestPagers: z.boolean().default(false),
  clothingModuleEnabled: z.boolean().default(false),
  enableMobileStoreFeatures: z.boolean().default(false),
  enablePharmacyModule: z.boolean().default(false),
  servicesModuleEnabled: z.boolean().default(false),
  storefrontModuleEnabled: z.boolean().default(false),
  installmentsModuleEnabled: z.boolean().default(false),
  fixedAssetsModuleEnabled: z.boolean().default(false),
  taxDeclarationModuleEnabled: z.boolean().default(false),
  deliveryFleetModuleEnabled: z.boolean().default(false),
  deliveryRepsModuleEnabled: z.boolean().default(false),
  vanSalesModuleEnabled: z.boolean().default(false),
  maintenanceProfile: z.string().optional().default('mobile'),
  enableEnterpriseFeatures: z.boolean().default(false),
  technicianCommissionRate: z.coerce.number().min(0).max(100).default(30),
  defaultProductKind: z.enum(['standard', 'fashion']).default('standard'),
  defaultPosMode: z.enum(['scanner', 'touch']).default('scanner'),
  deliveryFeeMode: z.enum(['freelance_courier', 'store_fleet']).default('freelance_courier'),
  storeFleetCommissionRate: z.coerce.number().min(0).max(100).default(0),
  defaultDeliveryFee: z.coerce.number().min(0).default(0),
  vanSettlementRequireSupervisorPin: z.boolean().default(false).optional(),
  vanSettlementBlindMode: z.boolean().default(false).optional(),
  vanBlindCountMode: z.boolean().default(false).optional(),
  vanBlindCashMode: z.boolean().default(false).optional(),
  vanShowRepTargets: z.boolean().default(true).optional(),
  // INV-VAN-REP-DISCOUNT-CAP-TENANT-SETTING: the ONE tenant-level
  // rep discount cap % (default 5, applies to all reps).
  vanRepDiscountCapPercent: z.preprocess(
    emptyOrNanToDefault(5),
    z.coerce.number().min(0, 'سقف خصم المناديب يجب أن يكون بين 0 و 100%').max(100, 'سقف خصم المناديب يجب أن يكون بين 0 و 100%')
  ).default(5).optional(),
  // INV-VAN-PRICE-LIST-WIRING: the tenant cash-discount % off the
  // selling price on immediate cash payment (default 0 = off). A
  // SYSTEM discount: the van/POS sale paths compute it server-side
  // from this setting after the rep-cap check — it never travels
  // through the rep-entered cashDiscountAmount channel.
  cashDiscountPercent: z.preprocess(
    emptyOrNanToDefault(0),
    z.coerce.number().min(0, 'خصم الدفع النقدي يجب أن يكون بين 0 و 100%').max(100, 'خصم الدفع النقدي يجب أن يكون بين 0 و 100%')
  ).default(0).optional(),
  allowNegativeStockSales: z.boolean().default(false),
  posHideOutOfStockItems: z.boolean().default(false),
  allowZeroPurchaseCost: z.boolean().default(false),
  requireCashierShiftForSales: z.boolean().default(true),
  requirePasswordOnShiftOpen: z.boolean().default(false).optional(),
  restaurantTablesCount: z.preprocess(
    (val) => (val === '' || val === null || val === undefined || Number.isNaN(Number(val)) || Number(val) < 1 ? 12 : Number(val)),
    z.coerce.number().int().min(1, 'يجب تحديد طاولة واحدة على الأقل').max(200, 'الحد الأقصى 200 طاولة').default(12)
  ),
  restaurantServiceChargeEnabled: z.boolean().default(false),
  restaurantServiceChargePercent: z.coerce.number().min(0).max(100).default(12),
  loyaltyEnabled: z.boolean().optional().default(false),
  loyaltyPointsPer100Egp: z.coerce.number().min(0, 'معدل اكتساب النقاط يجب أن يكون رقماً موجباً أو صفراً').default(10),
  loyaltyPointRedeemValue: z.coerce.number().min(0.01, 'قيمة استبدال النقطة يجب أن تكون 0.01 ج.م على الأقل').default(0.1),
  loyaltyMinRedeemPoints: z.coerce.number().min(0, 'الحد الأدنى للنقاط يجب أن يكون رقماً موجباً أو صفراً').default(50),
  loyaltyMaxDiscountPercentage: z.coerce.number().min(1, 'أقصى نسبة خصم يجب ألا تقل عن 1%').max(100, 'أقصى نسبة خصم يجب ألا تزيد عن 100%').default(50),
  printShowLoyaltyPoints: z.boolean().default(false),
  posMaxDiscountThresholdEnabled: z.boolean().default(false),
  posMaxDiscountThresholdType: z.enum(['percentage', 'fixed']).default('percentage'),
  posMaxDiscountThresholdValue: z.coerce.number().min(0).default(10),
  posSmallDiscountFlatAllowance: z.coerce.number().min(0).default(2),
  posLargeCashRefundThreshold: z.coerce.number().min(0).default(500),
  posKitchenPrinterEnabled: z.boolean().default(false),
  posAutoPrintReceipt: z.boolean().optional(),
  posCashDrawerPrinterEnabled: z.boolean().default(false),
  posKitchenPrinterAuto: z.boolean().default(false),
  posKitchenPrinterMode: z.enum(['detailed', 'mini']).optional().default('detailed'),
  posKitchenLanguage: z.enum(['dual', 'en', 'ar']).optional().default('dual'),
  printBilingualItemNames: z.boolean().default(false),
  posElectronCashierPrinter: z.string().optional(),
  posElectronKitchenPrinter: z.string().optional(),
  posElectronBarcodePrinter: z.string().optional(),
  posElectronDocumentPrinter: z.string().optional(),
  posWindowsPrinterName: z.string().optional(),
  posWindowsBarcodePrinterName: z.string().optional(),
  posWindowsDocumentPrinterName: z.string().optional(),
  posNetworkThermalPrinterIp: z.string().optional(),
  posNetworkThermalPrinterPort: z.preprocess(
    emptyOrNanToDefault(9100),
    z.coerce.number().int().min(1, 'منفذ طابعة الشبكة يجب أن يكون بين 1 و 65535').max(65535, 'منفذ طابعة الشبكة يجب أن يكون بين 1 و 65535')
  ).default(9100),
  weightedBarcodeEnabled: z.boolean().default(false),
  weightedBarcodePrefix: z.string().regex(/^\d{1,4}$/, 'اكتب بادئة أرقام فقط مثل 21').default('21'),
  weightedBarcodeProductCodeLength: z.coerce.number().int().min(3).max(8).default(5),
  weightedBarcodeWeightDigits: z.coerce.number().int().min(3).max(8).default(5),
  weightedBarcodeWeightDecimals: z.coerce.number().int().min(0).max(3).default(3),
  weightedBarcodeValueMode: z.enum(['weight', 'price']).default('weight'),
  printShowLogo: z.boolean().default(true),
  printShowDocumentType: z.boolean().default(true),
  printShowDocumentNumber: z.boolean().default(true),
  printShowOrderType: z.boolean().default(true),
  printShowPhone: z.boolean().default(true),
  printShowAddress: z.boolean().default(true),
  printShowTaxNumber: z.boolean().default(false),
  printShowCustomer: z.boolean().default(true),
  printShowDeliveryCustomerDetails: z.boolean().default(true),
  printShowCashier: z.boolean().default(true),
  printShowBranch: z.boolean().default(true),
  printShowLocation: z.boolean().default(true),
  printShowTax: z.boolean().default(true),
  printShowPaymentMethod: z.boolean().default(true),
  printShowItemSummary: z.boolean().default(true),
  printShowItemCount: z.boolean().default(true),
  printShowPiecesCount: z.boolean().default(true),
  printShowPaymentBreakdown: z.boolean().default(true),
  printShowCustomerBalance: z.boolean().default(true),
  printShowDate: z.boolean().default(true),
  printShowHijriDate: z.boolean().default(false),
  printShowItemOffers: z.boolean().default(true),
  // INV-INVOICE-PARITY-CONSUMER-PRICE-1: default OFF (hidden).
  printShowConsumerPriceOnReceipt: z.boolean().default(false),
  printShowDiscountBreakdown: z.boolean().default(true),
  printShowSavingsBanner: z.boolean().default(true),
  printShowInvoiceBarcode: z.boolean().default(true),
  printShowFooter: z.boolean().default(true),
  // INV-VAN-PRINT-SETTINGS-SECTION: van-rep receipt toggles inside the
  // one printing-settings place, shown only for van tenants. All
  // default ON (today's receipt content); unchecking hides the item
  // from van printing only, never from the cashier receipt.
  vanPrintShowCustomerBalance: z.boolean().default(true),
  vanPrintShowTransferNumbers: z.boolean().default(true),
  vanPrintShowCustomerAddress: z.boolean().default(true),
  vanPrintShowItemCount: z.boolean().default(true),
  vanPrintShowRepVehicle: z.boolean().default(true),
  vanPrintShowWarehouse: z.boolean().default(true),
  printCompactReceipt: z.boolean().default(true),
  posReceiptTheme: z.string().default('classic'),
  receiptItemLanguageMode: z.enum(['ar_primary', 'en_primary', 'ar_only', 'en_only']).default('ar_only'),
  printNumberFormat: z.enum(['arabic', 'english']).default('arabic'),
  printDualReceiptForOnlineDelivery: z.boolean().default(false),
  uiLanguage: z.enum(['ar', 'en']).default('ar'),
  country: z.string().trim().optional().default('EG'),
  currency: z.string().trim().min(2).default('EGP'),
  timezone: z.string().trim().min(2).default('Africa/Cairo'),
  weekStartDay: z.enum(['saturday', 'sunday', 'monday']).default('saturday'),
  dateFormat: z.enum(['yyyy-MM-dd', 'dd/MM/yyyy']).default('dd/MM/yyyy'),
  timeFormat: z.enum(['24h', '12h']).default('12h'),
  whatsappLinkMode: z.enum(['wa_me', 'web', 'app']).default('wa_me'),
  defaultBranchIssueMode: z.enum(['final_issue', 'transfer_to_branch_stock']).default('final_issue'),
  invoiceNumberingScheme: z.enum(['daily', 'sequential']).default('daily'),
  posTerminalEnabled: z.boolean().optional().default(false),
  posTerminalProvider: z.enum(['geidea', 'paymob', 'fawry', 'network_international', 'knet_pos', 'mock_sandbox']).optional().default('mock_sandbox'),
  posTerminalProtocol: z.enum(['tcp_ip', 'http_rest']).optional().default('tcp_ip'),
  posTerminalAutoFinalize: z.boolean().optional().default(false),
  posTerminalName: z.string().optional().default('جهاز الكاشير الرئيسي (EDC)'),
  posTerminalIp: z.string().optional().default('192.168.1.150'),
  posTerminalPort: z.coerce.number().int().min(1).max(65535).optional().default(8080),
  posTerminals: z.array(
    z.object({
      id: z.string(),
      name: z.string().default('جهاز الدفع الإلكتروني'),
      provider: z.enum(['geidea', 'paymob', 'fawry', 'network_international', 'knet_pos', 'mock_sandbox']).default('fawry'),
      ip: z.string().default('192.168.1.150'),
      port: z.coerce.number().int().min(1).max(65535).default(8080),
      enabled: z.boolean().default(false),
      isDefault: z.boolean().optional().default(false),
      pairingKey: z.string().optional().default(''),
      terminalTid: z.string().optional().default(''),
    })
  ).optional().default([]),

  // Z-Pay Smart Payment Hub & QR Settings
  // INV-TRANSFER-PLACEHOLDER-NEVER-SEEDED: transfer fields start
  // empty; a seeded number/provider would be saved and printed as if
  // the tenant typed it.
  instapayAddress: z.string().optional().default(''),
  walletNumber: z.string().optional().default(''),
  walletProviderName: z.string().optional().default(''),
  paymentLinkBaseUrl: z.string().optional().default(''),
  enableDynamicPaymentQr: z.boolean().default(true),
  printPaymentQrOnReceipt: z.boolean().default(false),
  taxComplianceMode: z.enum(['disabled', 'optional_eta', 'mandatory']).default('disabled'),

  // Contracting & Projects Dedicated Settings
  contractingRetentionPercent: z.coerce.number().min(0).max(100).default(5),
  contractingAdvanceRecoveryMode: z.enum(['proportional', 'fixed']).default('proportional'),
  contractingDefaultProfitMargin: z.coerce.number().min(0).max(100).default(15),
  contractingDefaultOverhead: z.coerce.number().min(0).max(100).default(7),
  contractingDefaultWaste: z.coerce.number().min(0).max(100).default(5),
  contractingRequireBoqLinkForIssue: z.boolean().default(false),

  // Maritime Logistics Dedicated Settings
  maritimeDemurrageFreeDays: z.coerce.number().min(0).max(120).default(14),
  maritimeDefaultCurrency: z.enum(['USD', 'EUR', 'EGP']).default('USD'),

  // Import / Export Dedicated Settings
  importLandedCostMethod: z.enum(['by_value', 'by_weight', 'by_volume', 'by_quantity']).default('by_value'),
  importAutoLinkBankExpenses: z.enum(['auto_link', 'manual']).default('auto_link'),

  // Services & Maintenance Dedicated Settings
  servicesBillingMethod: z.enum(['deliverable', 'subscription', 'hourly']).default('deliverable'),
  servicesContractRenewalNoticeDays: z.coerce.number().min(0).max(180).default(30),

  // Enterprise Loss Prevention & Anti-Theft Shield Settings
  antiTheftRequirePinForNoSale: z.boolean().optional(),
  antiTheftEnforceMandatoryReceiptPrint: z.boolean().optional(),
  antiTheftLockWeightedManualEdit: z.boolean().optional(),
  antiTheftRequireElectronicPaymentRef: z.boolean().optional(),
  antiTheftCartClearAlertThreshold: z.preprocess(emptyOrNanToDefault(200), z.coerce.number().min(0)).optional(),
  antiTheftStrictTwoStepTransfers: z.boolean().optional(),
  antiTheftInTransitAlertHours: z.preprocess(emptyOrNanToDefault(4), z.coerce.number().min(0.5).max(168)).optional(),
  antiTheftRequireManagerForWriteOff: z.boolean().optional(),
  antiTheftWriteOffAlertThreshold: z.preprocess(emptyOrNanToDefault(500), z.coerce.number().min(0)).optional(),
  antiTheftEnforceBlindStockCount: z.boolean().optional(),
  antiTheftEnforceBlindPurchaseReceiving: z.boolean().optional(),
  antiTheftBlockOverdueDeliveryRep: z.boolean().optional(),
  antiTheftDefaultDeliveryCustodyCap: z.preprocess(emptyOrNanToDefault(0), z.coerce.number().min(0)).optional(),
  antiTheftDeliveryOverdueHours: z.preprocess(emptyOrNanToDefault(20), z.coerce.number().min(1).max(168)).optional(),
});

export const branchFormSchema = z.object({
  name: z.string().min(2, 'اسم الفرع مطلوب'),
  code: z.string().optional(),
  defaultStockLocationId: z.string().optional(),
  salesStockMode: z.enum(['single_location', 'all_operational_locations']).default('single_location'),
  allowExternalSalesStock: z.boolean().default(false),
});

export const locationFormSchema = z.object({
  name: z.string().min(2, 'اسم المخزن مطلوب'),
  code: z.string().optional(),
  branchId: z.string().optional(),
  locationType: z.enum(['internal_warehouse', 'branch_stock', 'quarantine']).default('internal_warehouse'),
});

export type SettingsFormInput = z.input<typeof settingsFormSchema>;
export type SettingsFormOutput = z.output<typeof settingsFormSchema>;
export type BranchFormInput = z.input<typeof branchFormSchema>;
export type BranchFormOutput = z.output<typeof branchFormSchema>;
export type LocationFormInput = z.input<typeof locationFormSchema>;
export type LocationFormOutput = z.output<typeof locationFormSchema>;
