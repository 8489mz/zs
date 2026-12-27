export interface AppSettings {
  storeName: string;
  brandName?: string;
  phone?: string;
  address?: string;
  lowStockThreshold?: number;
  expiryAlertDays?: number;
  stagnantProductDays?: number;
  invoiceFooter?: string;
  invoiceQR?: string;
  taxNumber?: string;
  taxRate?: number;
  taxMode?: string;
  paperSize?: "a4" | "receipt" | string;
  receiptWidthMm?: 58 | 80;
  invoiceNumberingScheme?: "daily" | "sequential" | string;
  managerPin?: string;
  hasManagerPin?: boolean;
  autoBackup?: "on" | "off" | string;
  accentColor?: string;
  displaySurfaceTheme?:
    "standard" | "high-contrast" | "soft-slate" | "warm-paper" | string;
  logoData?: string;
  businessIndustry?: string;
  activityType?: string;
  pillar?: string;
  /** Computed by the backend settings read: the recorded activity is
   * not a recognized profile (behaviour stays retail). Never persisted. */
  activityProfileUnknown?: boolean;
  activitySwitchAllowed?: boolean;
  activitySwitchReason?: string | null;
  /** Legacy pharmacy switch spelling, still honoured read-only by the
   * route guard alongside enablePharmacyModule. */
  pharmacyModuleEnabled?: boolean;
  currentBranchId?: string;
  currentLocationId?: string;
  printShowDocumentType?: boolean;
  printShowLogo?: boolean;
  printShowPhone?: boolean;
  printShowAddress?: boolean;
  printShowTaxNumber?: boolean;
  printShowCustomer?: boolean;
  printShowDocumentNumber?: boolean;
  printShowOrderType?: boolean;
  printShowDeliveryCustomerDetails?: boolean;
  printShowCashier?: boolean;
  printShowBranch?: boolean;
  printShowLocation?: boolean;
  printShowTax?: boolean;
  printShowPaymentMethod?: boolean;
  printShowItemSummary?: boolean;
  printShowItemCount?: boolean;
  printShowPiecesCount?: boolean;
  printShowPaymentBreakdown?: boolean;
  printShowCustomerBalance?: boolean;
  printShowDate?: boolean;
  printShowHijriDate?: boolean;
  printShowItemOffers?: boolean;
  // INV-INVOICE-PARITY-CONSUMER-PRICE-1: show consumer price + shop margin
  // on the van sale receipt. Default OFF (hidden) unless the owner turns it on.
  printShowConsumerPriceOnReceipt?: boolean;
  printShowDiscountBreakdown?: boolean;
  printShowSavingsBanner?: boolean;
  printShowInvoiceBarcode?: boolean;
  printShowFooter?: boolean;
  // INV-VAN-PRINT-SETTINGS-SECTION: van-rep receipt toggles, default ON.
  vanPrintShowCustomerBalance?: boolean;
  vanPrintShowTransferNumbers?: boolean;
  vanPrintShowCustomerAddress?: boolean;
  vanPrintShowItemCount?: boolean;
  vanPrintShowRepVehicle?: boolean;
  vanPrintShowWarehouse?: boolean;
  printCompactReceipt?: boolean;
  posReceiptTheme?: "boxed" | "classic" | "ultra-compact" | string;
  printNumberFormat?: "arabic" | "english" | string;
  printDualReceiptForOnlineDelivery?: boolean;
  posModuleEnabled?: boolean;
  /**
   * P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): computed by the backend
   * (getSettings) — true when a super-admin granted the 'pos' override
   * for this tenant. Never persisted; the settings save strips it.
   */
  posGrantedByOverride?: boolean;
  purchasesModuleEnabled?: boolean;
  inventoryModuleEnabled?: boolean;
  hrModuleEnabled?: boolean;
  crmModuleEnabled?: boolean;
  onboardingCompleted?: boolean;
  manufacturingModuleEnabled?: boolean;
  importModuleEnabled?: boolean;
  autoPartsModuleEnabled?: boolean;
  maritimeFreightModuleEnabled?: boolean;
  contractingModuleEnabled?: boolean;
  comboModuleEnabled?: boolean;
  restaurantModuleEnabled?: boolean;
  restaurantTablesCount?: number;
  restaurantServiceChargeEnabled?: boolean;
  restaurantServiceChargePercent?: number;
  enableGuestPagers?: boolean;
  phoneOrdersModuleEnabled?: boolean;
  posShowCartMeta?: boolean;
  posProductCardLayout?: "comfortable" | "compact" | "gallery";
  posShowSearchBar?: boolean;
  posShowPriceTierToggle?: boolean;
  posDefaultPriceType?: "retail" | "wholesale";
  posShowCategories?: boolean;
  posShowQuickFilters?: boolean;
  posShowDaypartRow?: boolean;
  posDuplicateScanMode?: "merge" | "separate_line";
  printMergeIdenticalReceiptItems?: boolean;
  posMobileGridColumns?: "2" | "3" | "auto";
  posAutoHideBottomNav?: boolean;
  printDeliveryRepOnReceipt?: boolean;
  clothingModuleEnabled?: boolean;
  enableMobileStoreFeatures?: boolean;
  enablePharmacyModule?: boolean;
  servicesModuleEnabled?: boolean;
  storefrontModuleEnabled?: boolean;
  installmentsModuleEnabled?: boolean;
  fixedAssetsModuleEnabled?: boolean;
  taxDeclarationModuleEnabled?: boolean;
  deliveryFleetModuleEnabled?: boolean;
  deliveryRepsModuleEnabled?: boolean;
  vanSalesModuleEnabled?: boolean;
  maintenanceProfile?: string;
  enableEnterpriseFeatures?: boolean;
  technicianCommissionRate?: number;
  defaultProductKind?: "standard" | "fashion" | string;
  defaultPosMode?: "scanner" | "touch" | string;
  deliveryFeeMode?: "freelance_courier" | "store_fleet" | string;
  storeFleetCommissionRate?: number;
  defaultDeliveryFee?: number;
  vanSettlementRequireSupervisorPin?: boolean;
  vanSettlementBlindMode?: boolean;
  vanBlindCountMode?: boolean;
  vanBlindCashMode?: boolean;
  vanShowRepTargets?: boolean;
  // Week-1 van feature lock: default off, admin enables explicitly.
  vanPreSalesEnabled?: boolean;
  vanBogoEnabled?: boolean;
  vanAutoCommissionEnabled?: boolean;
  allowNegativeStockSales?: boolean;
  allowSellingBelowStock?: boolean;
  posHideOutOfStockItems?: boolean;
  allowZeroPurchaseCost?: boolean;
  requireCashierShiftForSales?: boolean;
  requirePasswordOnShiftOpen?: boolean;
  posMaxDiscountThresholdEnabled?: boolean;
  posMaxDiscountThresholdType?: "percentage" | "fixed";
  posMaxDiscountThresholdValue?: number;
  posKitchenPrinterEnabled?: boolean;
  posAutoPrintReceipt?: boolean;
  posCashDrawerPrinterEnabled?: boolean;
  posKitchenPrinterAuto?: boolean;
  posAutoPrintKitchenReceipt?: boolean;
  posKitchenPrinterMode?: "detailed" | "mini";
  posKitchenLanguage?: "dual" | "en" | "ar" | string;
  printBilingualItemNames?: boolean;
  posElectronCashierPrinter?: string;
  posElectronKitchenPrinter?: string;
  posElectronBarcodePrinter?: string;
  posWindowsPrinterName?: string;
  posNetworkThermalPrinterIp?: string;
  posNetworkThermalPrinterPort?: number;
  weightedBarcodeEnabled?: boolean;
  weightedBarcodePrefix?: string;
  weightedBarcodeProductCodeLength?: number;
  weightedBarcodeWeightDigits?: number;
  weightedBarcodeWeightDecimals?: number;
  weightedBarcodeValueMode?: "weight" | "price";
  theme?: string;
  uiLanguage?: "ar" | "en" | string;
  country?: string;
  currency?: string;
  timezone?: string;
  dateFormat?: string;
  weekStartDay?: "saturday" | "sunday" | "monday" | string;
  timeFormat?: "12h" | "24h" | string;
  defaultBranchIssueMode?: "final_issue" | "transfer_to_branch_stock";
  hrSalesCommissionType?: "none" | "percentage" | "target_bonus" | string;
  hrSalesCommissionValue?: number;
  hrSalesCommissionTarget?: number;
  hrDelayPolicyEnabled?: boolean;
  hrDelayPenalty1st?: number;
  hrDelayPenalty2nd?: number;
  hrDelayPenalty3rd?: number;
  hrDelayPenalty4th?: number;
  posTerminalEnabled?: boolean;
  posTerminalProvider?:
    | "geidea"
    | "paymob"
    | "fawry"
    | "network_international"
    | "knet_pos"
    | "mock_sandbox"
    | string;
  posTerminalProtocol?: "tcp_ip" | "http_rest";
  posTerminalAutoFinalize?: boolean;
  posTerminalName?: string;
  posTerminalIp?: string;
  posTerminalPort?: number;
  posTerminals?: PosTerminalDeviceConfig[];
  instapayAddress?: string;
  walletNumber?: string;
  walletProviderName?: string;
  paymentLinkBaseUrl?: string;
  enableDynamicPaymentQr?: boolean;
  printPaymentQrOnReceipt?: boolean;
  taxComplianceMode?: "disabled" | "optional_eta" | string;
  // Enterprise Loss Prevention & Anti-Theft Shield Settings
  antiTheftRequirePinForNoSale?: boolean;
  antiTheftEnforceMandatoryReceiptPrint?: boolean;
  antiTheftLockWeightedManualEdit?: boolean;
  antiTheftRequireElectronicPaymentRef?: boolean;
  antiTheftCartClearAlertThreshold?: number;
  antiTheftStrictTwoStepTransfers?: boolean;
  antiTheftInTransitAlertHours?: number;
  antiTheftRequireManagerForWriteOff?: boolean;
  antiTheftWriteOffAlertThreshold?: number;
  antiTheftEnforceBlindStockCount?: boolean;
  antiTheftEnforceBlindPurchaseReceiving?: boolean;
  antiTheftBlockOverdueDeliveryRep?: boolean;
  antiTheftDefaultDeliveryCustodyCap?: number;
  antiTheftDeliveryOverdueHours?: number;
}

export interface PosTerminalDeviceConfig {
  id: string;
  name: string;
  provider:
    | "geidea"
    | "paymob"
    | "fawry"
    | "network_international"
    | "mock_sandbox"
    | string;
  ip: string;
  port: number;
  enabled: boolean;
  isDefault?: boolean;
  pairingKey?: string;
  terminalTid?: string;
}
