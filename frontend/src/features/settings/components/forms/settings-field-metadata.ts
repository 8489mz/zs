export type SettingsTabId = 'general' | 'sales_inventory' | 'modules' | 'printing';

export const SETTINGS_FIELD_METADATA: Record<
  string,
  { tab: SettingsTabId; label: string }
> = {
  // General Tab
  storeName: { tab: 'general', label: 'اسم النشاط / المتجر' },
  brandName: { tab: 'general', label: 'الاسم التجاري' },
  phone: { tab: 'general', label: 'رقم الهاتف' },
  address: { tab: 'general', label: 'العنوان' },
  currentBranchId: { tab: 'general', label: 'الفرع الرئيسي' },
  currentLocationId: { tab: 'general', label: 'مكان الاستلام الافتراضي' },
  accentColor: { tab: 'general', label: 'لون الواجهة الرئيسي' },
  displaySurfaceTheme: { tab: 'general', label: 'وضوح العرض وتباين الخلفية' },
  logoData: { tab: 'general', label: 'شعار المؤسسة' },
  businessIndustry: { tab: 'general', label: 'طبيعة النشاط التجاري' },
  country: { tab: 'general', label: 'دولة المقر والنشاط' },
  currency: { tab: 'general', label: 'العملة الافتراضية' },
  timezone: { tab: 'general', label: 'المنطقة الزمنية' },
  dateFormat: { tab: 'general', label: 'تنسيق التاريخ' },
  timeFormat: { tab: 'general', label: 'تنسيق الوقت' },
  uiLanguage: { tab: 'general', label: 'لغة النظام' },
  whatsappLinkMode: { tab: 'general', label: 'طريقة فتح روابط واتساب' },

  // Sales & Inventory Tab
  lowStockThreshold: { tab: 'sales_inventory', label: 'حد المخزون الأدنى' },
  expiryAlertDays: { tab: 'sales_inventory', label: 'تنبيه قرب الصلاحية (أيام)' },
  stagnantProductDays: { tab: 'sales_inventory', label: 'تنبيه ركود الأصناف (أيام)' },
  taxNumber: { tab: 'sales_inventory', label: 'الرقم الضريبي' },
  taxRate: { tab: 'sales_inventory', label: 'نسبة الضريبة' },
  taxMode: { tab: 'sales_inventory', label: 'طريقة احتساب الضريبة' },
  allowNegativeStockSales: { tab: 'sales_inventory', label: 'البيع بالسالب عند نفاد المخزون' },
  posHideOutOfStockItems: { tab: 'sales_inventory', label: 'إخفاء الأصناف النافذة من شاشة الكاشير' },
  allowZeroPurchaseCost: { tab: 'sales_inventory', label: 'السماح بتكلفة شراء صفرية' },
  requireCashierShiftForSales: { tab: 'sales_inventory', label: 'إلزام فتح وردية كاشير' },
  requirePasswordOnShiftOpen: { tab: 'sales_inventory', label: 'طلب كلمة المرور عند فتح الوردية' },
  defaultProductKind: { tab: 'sales_inventory', label: 'نوع المنتج الافتراضي' },
  defaultPosMode: { tab: 'sales_inventory', label: 'نمط شاشة البيع السريع' },
  deliveryFeeMode: { tab: 'sales_inventory', label: 'نمط خدمة التوصيل' },
  storeFleetCommissionRate: { tab: 'sales_inventory', label: 'عمولة مناديب المتجر' },
  defaultDeliveryFee: { tab: 'sales_inventory', label: 'رسوم التوصيل الافتراضية' },
  vanSettlementRequireSupervisorPin: { tab: 'sales_inventory', label: 'إلزامية رمز المشرف (PIN) لتصفية المناديب' },
  vanSettlementBlindMode: { tab: 'sales_inventory', label: 'إلزام التوريد العمياني لكاش المناديب' },
  vanRepDiscountCapPercent: { tab: 'sales_inventory', label: 'سقف خصم المناديب %' },
  cashDiscountPercent: { tab: 'sales_inventory', label: 'خصم الدفع النقدي %' },
  defaultBranchIssueMode: { tab: 'sales_inventory', label: 'طريقة صرف بضاعة الفرع الافتراضية' },
  posMaxDiscountThresholdEnabled: { tab: 'sales_inventory', label: 'تفعيل حد أقصى للخصم' },
  posMaxDiscountThresholdType: { tab: 'sales_inventory', label: 'نوع سقف الخصم' },
  posMaxDiscountThresholdValue: { tab: 'sales_inventory', label: 'قيمة سقف الخصم' },
  posSmallDiscountFlatAllowance: { tab: 'sales_inventory', label: 'الخصم الصغير المسموح لأي كاشير' },
  posLargeCashRefundThreshold: { tab: 'sales_inventory', label: 'حد المرتجع النقدي الكبير الذي يتطلب اعتماد المدير' },
  weightedBarcodeEnabled: { tab: 'sales_inventory', label: 'تفعيل باركود الميزان' },
  weightedBarcodePrefix: { tab: 'sales_inventory', label: 'بادئة باركود الميزان' },
  weightedBarcodeProductCodeLength: { tab: 'sales_inventory', label: 'طول كود الصنف بالميزان' },
  weightedBarcodeWeightDigits: { tab: 'sales_inventory', label: 'خانات الوزن في باركود الميزان' },
  weightedBarcodeWeightDecimals: { tab: 'sales_inventory', label: 'الخانات العشرية لوزن الميزان' },
  weightedBarcodeValueMode: { tab: 'sales_inventory', label: 'محتوى باركود الميزان' },
  loyaltyEnabled: { tab: 'sales_inventory', label: 'برنامج نقاط مكافآت العملاء' },
  loyaltyPointsPer100Egp: { tab: 'sales_inventory', label: 'معدل اكتساب النقاط لكل 100 ج.م' },
  loyaltyPointRedeemValue: { tab: 'sales_inventory', label: 'قيمة استبدال النقطة (ج.م)' },
  loyaltyMinRedeemPoints: { tab: 'sales_inventory', label: 'الحد الأدنى للنقاط للاستبدال' },
  loyaltyMaxDiscountPercentage: { tab: 'sales_inventory', label: 'أقصى نسبة خصم بالنقاط' },
  printShowLoyaltyPoints: { tab: 'sales_inventory', label: 'إظهار رصيد النقاط في الفاتورة' },
  posTerminalEnabled: { tab: 'sales_inventory', label: 'تفعيل ماكينات نقاط البيع الذكية (POS Terminal)' },
  posTerminalProvider: { tab: 'sales_inventory', label: 'مزود خدمة ماكينة الدفع البنكي' },
  posTerminalName: { tab: 'sales_inventory', label: 'اسم ماكينة الدفع' },
  posTerminalIp: { tab: 'sales_inventory', label: 'عنوان IP الماكينة' },
  posTerminalPort: { tab: 'sales_inventory', label: 'منفذ الاتصال بالماكينة' },
  restaurantTablesCount: { tab: 'sales_inventory', label: 'عدد طاولات الصالة' },

  // Modules Tab
  onboardingCompleted: { tab: 'modules', label: 'حالة إكمال التهيئة الأولية' },
  posModuleEnabled: { tab: 'modules', label: 'موديول نقاط البيع السريعة والكاشير' },
  purchasesModuleEnabled: { tab: 'modules', label: 'موديول المشتريات والموردين' },
  inventoryModuleEnabled: { tab: 'modules', label: 'موديول المخازن والمستودعات المتقدمة' },
  hrModuleEnabled: { tab: 'modules', label: 'موديول الموارد البشرية والرواتب' },
  manufacturingModuleEnabled: { tab: 'modules', label: 'موديول التصنيع والتجميع' },
  importModuleEnabled: { tab: 'modules', label: 'موديول الاستيراد والشحن الدولي' },
  maritimeFreightModuleEnabled: { tab: 'modules', label: 'موديول الشحن واللوجستيات' },
  contractingModuleEnabled: { tab: 'modules', label: 'موديول المقاولات والمشاريع' },
  comboModuleEnabled: { tab: 'modules', label: 'موديول باقات وعروض الأصناف' },
  restaurantModuleEnabled: { tab: 'modules', label: 'موديول المطاعم والكافيهات' },
  phoneOrdersModuleEnabled: { tab: 'modules', label: 'مكتب طلبات الهاتف والتوصيل السريع' },
  clothingModuleEnabled: { tab: 'modules', label: 'موديول الملابس والمقاسات والألوان' },
  enableMobileStoreFeatures: { tab: 'modules', label: 'ميزات متجر الموبايل والإلكترونيات' },
  enablePharmacyModule: { tab: 'modules', label: 'موديول الصيدليات وتواريخ الصلاحية' },
  servicesModuleEnabled: { tab: 'modules', label: 'موديول مراكز الصيانة والخدمات' },
  maintenanceProfile: { tab: 'modules', label: 'ملف الصيانة والتشغيل' },
  storefrontModuleEnabled: { tab: 'modules', label: 'المتجر الإلكتروني والطلبات أونلاين' },
  installmentsModuleEnabled: { tab: 'modules', label: 'موديول التقسيط وإدارة الديون' },
  fixedAssetsModuleEnabled: { tab: 'modules', label: 'موديول الأصول الثابتة والإهلاك' },
  taxDeclarationModuleEnabled: { tab: 'modules', label: 'موديول الإقرار الضريبي' },
  deliveryFleetModuleEnabled: { tab: 'modules', label: 'موديول أسطول التوصيل والمناديب' },
  deliveryRepsModuleEnabled: { tab: 'modules', label: 'موديول مناديب التوصيل والدليفري' },
  vanSalesModuleEnabled: { tab: 'modules', label: 'موديول مبيعات وتوزيع الفان' },
  enableEnterpriseFeatures: { tab: 'modules', label: 'الميزات المتقدمة للمؤسسات' },
  technicianCommissionRate: { tab: 'modules', label: 'نسبة عمولة فنيي الصيانة' },

  // Printing Tab
  paperSize: { tab: 'printing', label: 'مقاس الورق' },
  receiptWidthMm: { tab: 'printing', label: 'عرض الإيصال الحراري' },
  invoiceNumberingScheme: { tab: 'printing', label: 'نمط ترقيم الفواتير' },
  invoiceFooter: { tab: 'printing', label: 'تذييل الفاتورة' },
  invoiceQR: { tab: 'printing', label: 'رمز الاستجابة السريعة (QR)' },
  posReceiptTheme: { tab: 'printing', label: 'تصميم وسِمة الإيصال' },
  printNumberFormat: { tab: 'printing', label: 'لغة كتابة الأرقام' },
  printShowLogo: { tab: 'printing', label: 'طباعة شعار المتجر' },
  printShowDocumentType: { tab: 'printing', label: 'طباعة نوع المستند' },
  printShowDocumentNumber: { tab: 'printing', label: 'طباعة رقم المستند' },
  printShowOrderType: { tab: 'printing', label: 'طباعة نوع الطلب' },
  printShowPhone: { tab: 'printing', label: 'طباعة رقم الهاتف' },
  printShowAddress: { tab: 'printing', label: 'طباعة العنوان' },
  printShowTaxNumber: { tab: 'printing', label: 'طباعة الرقم الضريبي' },
  printShowCustomer: { tab: 'printing', label: 'طباعة بيانات العميل' },
  printShowDeliveryCustomerDetails: { tab: 'printing', label: 'طباعة تفاصيل توصيل العميل' },
  printShowCashier: { tab: 'printing', label: 'طباعة اسم الكاشير' },
  printShowBranch: { tab: 'printing', label: 'طباعة اسم الفرع' },
  printShowLocation: { tab: 'printing', label: 'طباعة مكان الاستلام' },
  printShowTax: { tab: 'printing', label: 'طباعة تفاصيل الضريبة' },
  printShowPaymentMethod: { tab: 'printing', label: 'طباعة طريقة الدفع' },
  printShowPaymentBreakdown: { tab: 'printing', label: 'طباعة تفاصيل الدفعات' },
  printShowItemSummary: { tab: 'printing', label: 'طباعة ملخص الأصناف' },
  printShowItemCount: { tab: 'printing', label: 'طباعة عدد الأصناف' },
  printShowPiecesCount: { tab: 'printing', label: 'طباعة إجمالي القطع' },
  printShowDate: { tab: 'printing', label: 'طباعة التاريخ والوقت' },
  printShowItemOffers: { tab: 'printing', label: 'طباعة عروض الأصناف' },
  printShowConsumerPriceOnReceipt: { tab: 'printing', label: 'طباعة سعر المستهلك وهامش المحل في فاتورة المندوب' },
  printShowDiscountBreakdown: { tab: 'printing', label: 'طباعة تفاصيل الخصومات' },
  printShowSavingsBanner: { tab: 'printing', label: 'طباعة شريط التوفير' },
  printShowInvoiceBarcode: { tab: 'printing', label: 'طباعة باركود الفاتورة' },
  printShowFooter: { tab: 'printing', label: 'طباعة عبارة تذييل الفاتورة' },
  printCompactReceipt: { tab: 'printing', label: 'تنسيق الإيصال المدمج' },
  printDeliveryRepOnReceipt: { tab: 'printing', label: 'طباعة اسم مندوب التوصيل' },
  printDualReceiptForOnlineDelivery: { tab: 'printing', label: 'طباعة نسختين لطلبات الدليفري' },
  posShowCartMeta: { tab: 'printing', label: 'إظهار تفاصيل السلة الإضافية' },
  posProductCardLayout: { tab: 'sales_inventory', label: 'النمط الافتراضي لكروت المنتجات بالكاشير' },
  posShowSearchBar: { tab: 'sales_inventory', label: 'إظهار مربع البحث بالكاشير' },
  posShowPriceTierToggle: { tab: 'sales_inventory', label: 'إظهار شريط اختيار السعر بالكاشير' },
  posDefaultPriceType: { tab: 'sales_inventory', label: 'السعر الافتراضي للبيع بالكاشير' },
  posShowCategories: { tab: 'sales_inventory', label: 'إظهار شريط الأقسام بالكاشير' },
  posShowQuickFilters: { tab: 'sales_inventory', label: 'إظهار شريط الفلاتر السريعة بالكاشير' },
  posShowDaypartRow: { tab: 'sales_inventory', label: 'إظهار تقسيم الوجبات بالكاشير' },
  posMobileGridColumns: { tab: 'sales_inventory', label: 'أعمدة عرض الأصناف على الموبايل' },
  posAutoHideBottomNav: { tab: 'sales_inventory', label: 'إخفاء شريط التنقل السفلي وتثبيت السلة' },
  posKitchenPrinterEnabled: { tab: 'printing', label: 'طابعة المطبخ' },
  posAutoPrintReceipt: { tab: 'printing', label: 'الطباعة التلقائية لفاتورة الكاشير' },
  posCashDrawerPrinterEnabled: { tab: 'printing', label: 'طابعة الكاشير (فتح الدرج)' },
  posKitchenPrinterAuto: { tab: 'printing', label: 'طباعة المطبخ التلقائية' },
  posKitchenPrinterMode: { tab: 'printing', label: 'تنسيق طباعة المطبخ' },
  posKitchenLanguage: { tab: 'printing', label: 'لغة طباعة بون المطبخ' },
  printBilingualItemNames: { tab: 'printing', label: 'طباعة أسماء الأصناف ثنائية اللغة' },
  posElectronCashierPrinter: { tab: 'printing', label: 'طابعة الكاشير الافتراضية' },
  posElectronKitchenPrinter: { tab: 'printing', label: 'طابعة المطبخ الافتراضية' },
  posElectronBarcodePrinter: { tab: 'printing', label: 'طابعة الباركود الافتراضية' },
  posElectronDocumentPrinter: { tab: 'printing', label: 'طابعة المستندات والفواتير (Electron)' },
  posWindowsPrinterName: { tab: 'printing', label: 'اسم طابعة ويندوز (الطباعة الصامتة)' },
  posWindowsBarcodePrinterName: { tab: 'printing', label: 'اسم طابعة الباركود (ويندوز)' },
  posWindowsDocumentPrinterName: { tab: 'printing', label: 'اسم طابعة المستندات (ويندوز)' },
  posNetworkThermalPrinterIp: { tab: 'printing', label: 'عنوان IP لطابعة الشبكة الحرارية' },
  posNetworkThermalPrinterPort: { tab: 'printing', label: 'منفذ طابعة الشبكة الحرارية' },

  managerPin: { tab: 'sales_inventory', label: 'الرمز السري للمدير (PIN)' },
  autoBackup: { tab: 'general', label: 'النسخ الاحتياطي التلقائي' },

  // Contracting Dedicated Metadata
  contractingRetentionPercent: { tab: 'sales_inventory', label: 'نسبة ضمان الأعمال المحتجزة (Retention %)' },
  contractingAdvanceRecoveryMode: { tab: 'sales_inventory', label: 'طريقة استقطاع الدفعة المقدمة' },
  contractingDefaultProfitMargin: { tab: 'sales_inventory', label: 'هامش الربح الافتراضي في المقايسة (%)' },
  contractingDefaultOverhead: { tab: 'sales_inventory', label: 'المصاريف الإدارية والعمومية الافتراضية (%)' },
  contractingDefaultWaste: { tab: 'sales_inventory', label: 'نسبة الهالك التقديري الافتراضي للخامات (%)' },
  contractingRequireBoqLinkForIssue: { tab: 'sales_inventory', label: 'إلزام ربط إذن الصرف بمشروع وبند مقايسة' },

  // Maritime Dedicated Metadata
  maritimeDemurrageFreeDays: { tab: 'sales_inventory', label: 'أيام السماح للحاويات (Demurrage Free Days)' },
  maritimeDefaultCurrency: { tab: 'sales_inventory', label: 'عملة تسعير النولون الافتراضية' },

  // Import / Export Dedicated Metadata
  importLandedCostMethod: { tab: 'sales_inventory', label: 'أساس توزيع تكلفة الاستيراد (Landed Cost)' },
  importAutoLinkBankExpenses: { tab: 'sales_inventory', label: 'ربط المصاريف البنكية والاعتمادات المستندية' },

  // Services Dedicated Metadata
  servicesBillingMethod: { tab: 'sales_inventory', label: 'نمط احتساب فواتير الخدمات' },
  servicesContractRenewalNoticeDays: { tab: 'sales_inventory', label: 'فترة السماح لتجديد عقود الخدمات (أيام)' },
};

export function parseBoundedNumber(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

// INV-VAN-REP-DISCOUNT-CAP-RANGE: like parseBoundedNumber but WITHOUT
// the clamp — an out-of-range stored value must reach the form
// untouched so the schema range error fires instead of the value
// being silently rewritten to 100 on load.
export function parseRawNumber(raw: unknown, fallback: number): number {
  if (raw === '' || raw === null || raw === undefined || typeof raw === 'boolean') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return num;
}
