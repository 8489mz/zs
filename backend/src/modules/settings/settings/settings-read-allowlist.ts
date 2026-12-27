/**
 * Core Pack 1 / Axis 1 — GET /api/settings read allowlist.
 *
 * The settings table is a shared key/value store: operational keys
 * (currency, tax, print/POS/van behaviour, branding, module flags)
 * sit next to live secrets (payment-gateway keys, WhatsApp/Telegram
 * tokens, SMTP/IMAP passwords, the manager PIN hash, AI/shipping API
 * keys). The old read path returned every row except a 14-key
 * denylist, so any authenticated low-privilege account (cashier, van
 * rep) received every secret whose key nobody had remembered to add
 * to the denylist — and every secret added in the future.
 *
 * Read contract now:
 *  - Secret keys (SECRET_SETTING_KEYS or SECRET_SETTING_KEY_PATTERN)
 *    are NEVER returned by getSettings, to any role. Their dedicated
 *    admin endpoints already return masked values and accept writes;
 *    the generic settings form never reads them back (verified:
 *    storefront/whatsapp/telegram/maritime-mail/tax UIs use their own
 *    endpoints). Omitting instead of masking also means a client that
 *    round-trips the whole settings object can never overwrite a real
 *    secret with a mask. The one indicator the settings UI needs is
 *    the boolean `hasManagerPin`, computed in settings-reads.
 *  - Users without settings-management permission additionally get
 *    ONLY PUBLIC_OPERATIONAL_SETTING_KEYS (explicit allowlist,
 *    default-deny): an unknown or newly planted key is invisible to
 *    them until it is deliberately added here.
 *  - Settings managers keep every non-secret key (including
 *    admin-only operational blobs), so no admin screen loses data.
 *
 * The allowlist is the union of every key a non-admin screen reads:
 * the AppSettings contract (frontend/src/types/domain-models/
 * settings.ts + system.ts), the settings form schema, and every
 * `settings.<key>` read across the frontend (POS, van, print,
 * currency/tax, branding, module gates), minus `managerPin`.
 * Adding a new operational key that cashiers/reps must see means
 * adding it here — that friction is the point.
 */

export const PUBLIC_OPERATIONAL_SETTING_KEYS: ReadonlySet<string> = new Set([
  'accentColor',
  'activityType',
  'address',
  'alertOnBelowCost',
  'alertOnManualDiscount',
  'alertOnNegativeStock',
  'alertOnReturn',
  'alertOnSaleCancel',
  'alertOnSaleEdit',
  'alertOnShiftCloseDigest',
  'alertOnShiftShortage',
  'alertOnVelocity',
  'allowNegativeStockSales',
  'allowSellingBelowStock',
  'allowZeroPurchaseCost',
  'antiTheftBlockOverdueDeliveryRep',
  'antiTheftCartClearAlertThreshold',
  'antiTheftDefaultDeliveryCustodyCap',
  'antiTheftDeliveryOverdueHours',
  'antiTheftEnforceBlindPurchaseReceiving',
  'antiTheftEnforceBlindStockCount',
  'antiTheftEnforceMandatoryReceiptPrint',
  'antiTheftInTransitAlertHours',
  'antiTheftLockWeightedManualEdit',
  'antiTheftRequireElectronicPaymentRef',
  'antiTheftRequireManagerForWriteOff',
  'antiTheftRequirePinForNoSale',
  'antiTheftStrictTwoStepTransfers',
  'antiTheftWriteOffAlertThreshold',
  'autoBackup',
  'autoPartsModuleEnabled',
  'baseCurrency',
  'brandName',
  'businessIndustry',
  'cashDiscountPercent',
  'cash_discount_percent',
  'cashierShortageTolerance',
  'clothingModuleEnabled',
  'comboModuleEnabled',
  'companyName',
  'contractingAdvanceRecoveryMode',
  'contractingDefaultOverhead',
  'contractingDefaultProfitMargin',
  'contractingDefaultWaste',
  'contractingModuleEnabled',
  'contractingRequireBoqLinkForIssue',
  'contractingRetentionPercent',
  'country',
  'crmModuleEnabled',
  'currency',
  'currentBranchId',
  'currentLocationId',
  'customColor',
  'dailyDigestEnabled',
  'dateFormat',
  'defaultBranchIssueMode',
  'defaultDeliveryFee',
  'defaultPosMode',
  'defaultProductKind',
  'default_receiving_location_id',
  'deliveryFeeMode',
  'deliveryFleetModuleEnabled',
  'deliveryRepsModuleEnabled',
  'displaySurfaceTheme',
  'email',
  'etaActivityCode',
  'etaBranchId',
  'etaBuildingNumber',
  'etaGovernate',
  'etaRegionCity',
  'enableDynamicPaymentQr',
  'enableEnterpriseFeatures',
  'enableGuestPagers',
  'enableMobileStoreFeatures',
  'enablePharmacyModule',
  'expiryAlertDays',
  'fixedAssetsModuleEnabled',
  'globalCurrency',
  'hasManagerPin',
  'hrDelayPenalty1st',
  'hrDelayPenalty2nd',
  'hrDelayPenalty3rd',
  'hrDelayPenalty4th',
  'hrDelayPolicyEnabled',
  'hrModuleEnabled',
  'hrSalesCommissionTarget',
  'hrSalesCommissionType',
  'hrSalesCommissionValue',
  'importAutoLinkBankExpenses',
  'importLandedCostMethod',
  'importModuleEnabled',
  'industryProfile',
  'installmentsModuleEnabled',
  'instapayAddress',
  'inventoryModuleEnabled',
  'invoiceFooter',
  'invoiceNumberingScheme',
  'invoiceQR',
  'isEtaActive',
  'lateShiftOpenEnabled',
  'logo',
  'logoData',
  'lowStockThreshold',
  'loyaltyEnabled',
  'loyaltyMaxDiscountPercentage',
  'loyaltyMinRedeemPoints',
  'loyaltyPointRedeemValue',
  'loyaltyPointsPer100Egp',
  'maintenanceProfile',
  'manufacturing.default_production_location',
  'manufacturingModuleEnabled',
  'maritimeDefaultCurrency',
  'maritimeDemurrageFreeDays',
  'maritimeFreightModuleEnabled',
  'morningBriefEnabled',
  'onboardingCompleted',
  'ownerName',
  'paperSize',
  'paymentLinkBaseUrl',
  'pharmacyModuleEnabled',
  'phone',
  'phoneOrdersModuleEnabled',
  'pillar',
  'posAutoHideBottomNav',
  'posAutoPrintKitchenReceipt',
  'posAutoPrintReceipt',
  'posCashDrawerPrinterEnabled',
  'posCheckoutMode',
  'posDefaultPaymentChannel',
  'posDefaultPriceType',
  'posDuplicateScanMode',
  'posElectronBarcodePrinter',
  'posElectronCashierPrinter',
  'posElectronDocumentPrinter',
  'posElectronKitchenPrinter',
  'posGrantedByOverride',
  'posHideOutOfStockItems',
  'posKitchenLanguage',
  'posKitchenPrinterAuto',
  'posKitchenPrinterEnabled',
  'posKitchenPrinterMode',
  'posLargeCashRefundThreshold',
  'posMaxDiscountThresholdEnabled',
  'posMaxDiscountThresholdType',
  'posMaxDiscountThresholdValue',
  'posMobileCardLayout',
  'posMobileGridColumns',
  'posModuleEnabled',
  'posNetworkThermalPrinterIp',
  'posNetworkThermalPrinterPort',
  'posProductCardLayout',
  'posReceiptTheme',
  'posShowCartMeta',
  'posShowCategories',
  'posShowDaypartRow',
  'posShowPriceTierToggle',
  'posShowQuickFilters',
  'posShowSearchBar',
  'posSmallDiscountFlatAllowance',
  'posTerminalAutoFinalize',
  'posTerminalEnabled',
  'posTerminalIp',
  'posTerminalName',
  'posTerminalPort',
  'posTerminalProtocol',
  'posTerminalProvider',
  'posTerminals',
  'posWindowsBarcodePrinterName',
  'posWindowsDocumentPrinterName',
  'posWindowsPrinterName',
  'printBilingualItemNames',
  'printCompactReceipt',
  'printDeliveryRepOnReceipt',
  'printDualReceiptForOnlineDelivery',
  'printMergeIdenticalReceiptItems',
  'printNumberFormat',
  'printPaymentQrOnReceipt',
  'printShowAddress',
  'printShowBranch',
  'printShowCashier',
  'printShowConsumerPriceOnReceipt',
  'printShowCustomer',
  'printShowDate',
  'printShowDeliveryCustomerDetails',
  'printShowDiscountBreakdown',
  'printShowDocumentNumber',
  'printShowDocumentType',
  'printShowFooter',
  'printShowHijriDate',
  'printShowInvoiceBarcode',
  'printShowItemCount',
  'printShowItemOffers',
  'printShowItemSummary',
  'printShowLocation',
  'printShowLogo',
  'printShowLoyaltyPoints',
  'printShowOrderType',
  'printShowPaymentBreakdown',
  'printShowCustomerBalance',
  'printShowPaymentMethod',
  'printShowPhone',
  'printShowPiecesCount',
  'printShowSavingsBanner',
  'printShowTax',
  'printShowTaxNumber',
  'purchaseThreeWayTolerancePercent',
  'purchasesModuleEnabled',
  'receiptItemLanguageMode',
  'receiptWidthMm',
  'requireCashierShiftForSales',
  'requirePasswordOnShiftOpen',
  'restaurantModuleEnabled',
  'restaurantServiceChargeEnabled',
  'restaurantServiceChargePercent',
  'restaurantTablesCount',
  'servicesBillingMethod',
  'servicesContractRenewalNoticeDays',
  'servicesModuleEnabled',
  'showIcons',
  'silentMonitoringPresetActive',
  'stagnantProductDays',
  'stockImminentAlertEnabled',
  'stockPurchaseAlertEnabled',
  'stockReplenishAlertEnabled',
  'storeFleetCommissionRate',
  'storeName',
  'storefrontModuleEnabled',
  'taxComplianceMode',
  'taxDeclarationModuleEnabled',
  'taxMode',
  'taxNumber',
  'taxRate',
  'tax_rate',
  'technicianCommissionRate',
  'theme',
  'themeId',
  'timeFormat',
  'timezone',
  'uiLanguage',
  'vanAutoCommissionEnabled',
  'vanPrintShowCustomerAddress',
  'vanPrintShowCustomerBalance',
  'vanPrintShowItemCount',
  'vanPrintShowRepVehicle',
  'vanPrintShowTransferNumbers',
  'vanPrintShowWarehouse',
  'vanBogoEnabled',
  'vanPreSalesEnabled',
  'vanRepDiscountCapPercent',
  'vanSalesModuleEnabled',
  'vanSettlementBlindMode',
  'vanBlindCountMode',
  'vanBlindCashMode',
  'vanShowRepTargets',
  'vanSettlementRequireSupervisorPin',
  'walletNumber',
  'walletProviderName',
  'weekStartDay',
  'week_start_day',
  'weeklyPulseEnabled',
  'weightedBarcodeEnabled',
  'weightedBarcodePrefix',
  'weightedBarcodeProductCodeLength',
  'weightedBarcodeValueMode',
  'weightedBarcodeWeightDecimals',
  'weightedBarcodeWeightDigits',
  'whatsappLinkMode',
  'zeroSaleGapEnabled',
]);

/** Exact secret keys, including every key the old denylist named. */
export const SECRET_SETTING_KEYS: ReadonlySet<string> = new Set([
  'managerPin',
  'managerApprovalPin',
  'manager_pin',
  'pos_manager_pin',
  'shared_manager_pin',
  'supervisorOverridePin',
  'electronicInvoiceSecret',
  'electronicInvoiceClientId',
  'taxToken',
  'tax_api_token',
  'smtpPassword',
  'smtp_password',
  'imapPassword',
  'backupEncryptionKey',
  'cloudBackupSecret',
  'developerMasterPassword',
  // Bcrypt hash of the developer master password: set ONLY via the
  // guarded developer endpoint (INV-DEVELOPER-MASTER-PASSWORD) and
  // never readable through the generic settings read.
  'developerMasterPasswordHash',
  // Credential blobs whose key name carries no secret marker: the
  // maritime mail config embeds SMTP/IMAP passwords and is managed
  // only through its dedicated mail-settings endpoint.
  'maritime_mail_config',
  // Prompt 3 [SA6]: credential blobs whose key name carries no
  // secret marker — cloudBackupConfig embeds the S3 secretAccessKey
  // and the marketplace_*_config blobs embed marketplace API keys.
  // Both are managed only through dedicated masked endpoints, so the
  // generic settings read must never return them to any role.
  'cloudBackupConfig',
  'marketplace_amazon_config',
  'marketplace_noon_config',
  'marketplace_jumia_config',
  'marketplace_trendyol_config',
]);

/**
 * Future-proofing: a secret planted tomorrow under an unlisted key
 * (stripe_secret_key, xpay_api_key, webhook_secret, ...) is still
 * withheld from every role. Operational boolean flags that merely
 * mention a PIN/password gate (vanSettlementRequireSupervisorPin,
 * antiTheftRequirePinForNoSale, requirePasswordOnShiftOpen) do not
 * match: the pattern requires a credential noun, not a gate verb.
 */
export const SECRET_SETTING_KEY_PATTERN =
  /(secret|token|passkey|api[_-]?key|private[_-]?key|credential|hmac|encryption[_-]?key)|(^|_)(password|passwd)(_|$)|((password|passwd)(hash)?)$|^marketplace_.+_config$|^cloudBackup(Config|Secret)$/i;

export function isSecretSettingKey(key: string): boolean {
  return SECRET_SETTING_KEYS.has(key) || SECRET_SETTING_KEY_PATTERN.test(key);
}

/** Manager-PIN spellings, for the hasManagerPin indicator. */
export const MANAGER_PIN_READ_KEYS: ReadonlySet<string> = new Set([
  'managerPin',
  'managerApprovalPin',
  'manager_pin',
  'pos_manager_pin',
  'shared_manager_pin',
]);

/**
 * Archive-retention bookkeeping keys. The 30-day tenant archive
 * record lives in the settings table under tenantArchiveRetention
 * (written only by the SaaS-admin archive flow); the snake_case
 * spellings are the names a crafted payload would use to fake an
 * archive/purge state. These keys are platform bookkeeping, never
 * tenant settings: getSettings never returns them (so a settings
 * round-trip can never carry one back) and saveSettings refuses
 * any payload that tries to write one.
 */
export { ARCHIVE_RETENTION_SETTING_KEYS } from '../../../core/tenant-transfer/protected-setting-keys';
import { ARCHIVE_RETENTION_SETTING_KEYS } from '../../../core/tenant-transfer/protected-setting-keys';

/**
 * Whether one stored settings row may leave through getSettings.
 * Secrets: nobody. Non-secret keys: settings managers always,
 * everyone else only when explicitly allowlisted.
 */
export function isSettingKeyReadable(key: string, canManageSettings: boolean): boolean {
  if (ARCHIVE_RETENTION_SETTING_KEYS.has(key)) return false;
  if (isSecretSettingKey(key)) return false;
  if (canManageSettings) return true;
  return PUBLIC_OPERATIONAL_SETTING_KEYS.has(key);
}
