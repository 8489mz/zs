import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { navigationItems } from '@/app/router/registry';
import { getHrHomePath } from '@/app/router/access';
import { isNavigationItemVisible } from '@/app/router/navigation-visibility';
import { getMaintenanceSidebarLabels } from '@/features/maintenance/constants/maintenance-sidebar-labels';
import { resolveCurrentVertical } from '@/shared/verticals/vertical-scope';
import type { AuthTenant, AuthUser } from '@/types/auth';
import type { AppSettings } from '@/types/domain';
import { contractingOrder, maritimeOrder, warehousingOrder, wholesaleVanOrder } from '@/shared/layout/app-shell/app-shell-navigation-orders-a';
import { importOrder, manufacturingOrder, servicesOrder, standardOrder } from '@/shared/layout/app-shell/app-shell-navigation-orders-b';

export type UseVisibleNavigationItemsParams = {
  user: AuthUser | null;
  tenant: AuthTenant | null;
  settings: AppSettings | undefined;
  isEtaActive: boolean;
  totalOnlineOrdersCount: number;
};

export function useVisibleNavigationItems({
  user,
  tenant,
  settings,
  isEtaActive,
  totalOnlineOrdersCount,
}: UseVisibleNavigationItemsParams) {
  const { t } = useTranslation();

  return useMemo(() => {
    const currentVertical = resolveCurrentVertical(tenant, settings);
    const isContractingVertical = currentVertical === 'contracting';
    const isMaritimeVertical = currentVertical === 'maritime';
    const isManufacturingVertical = currentVertical === 'manufacturing';
    const isServicesVertical = currentVertical === 'services';
    const isWholesaleVanVertical = currentVertical === 'wholesale_van';
    const isWarehousingVertical = currentVertical === 'warehousing';
    const isImportVertical = currentVertical === 'import_export';

    const preferredOrder = isContractingVertical
      ? contractingOrder
      : isMaritimeVertical
      ? maritimeOrder
      : isManufacturingVertical
      ? manufacturingOrder
      : isImportVertical
      ? importOrder
      : isServicesVertical
      ? servicesOrder
      : isWholesaleVanVertical
      ? wholesaleVanOrder
      : isWarehousingVertical
      ? warehousingOrder
      : standardOrder;

    const maintenanceProfile = getMaintenanceSidebarLabels(settings?.maintenanceProfile);
    const labelOverrides: Record<string, string> = {
      dashboard: t('sidebar.dashboard', 'الرئيسية'),
      'cash-drawer': t('sidebar.cash-drawer', 'الوردية والدرج النقدي'),
      pos: t('sidebar.pos', 'نقطة البيع'),
      crm: t('sidebar.crm', 'إدارة علاقات العملاء (CRM)'),
      'sales-orders': t('sidebar.sales-orders', 'أوامر البيع وحجز المخزون'),
      'price-lists': t('sidebar.price-lists', 'قوائم الأسعار والشرائح'),
      sales: t('sidebar.sales', 'سجل الفواتير'),
      quotations: t('sidebar.quotations', 'عروض الأسعار'),
      'online-orders': t('sidebar.online-orders', 'طلبات الأونلاين'),
      returns: t('sidebar.returns', 'مرتجعات المبيعات'),
      customers: t('sidebar.customers', 'العملاء'),
      'delivery-reps': t('sidebar.delivery-reps', 'مناديب التوصيل والدليفري'),
      'van-sales-admin': t('sidebar.van-sales-admin', 'مبيعات وتوزيع الفان'),
      'van-sales-reports': t('sidebar.van-sales-reports', 'تقارير التوزيع والفان'),
      'tax-dispatcher': t('sidebar.tax-dispatcher', 'الفاتورة الإلكترونية'),
      installments: t('sidebar.installments', 'مبيعات التقسيط'),
      'vat-declaration': t('sidebar.vat-declaration', 'الإقرار الضريبي'),
      kds: t('sidebar.kds', 'شاشات المطبخ'),
      displays: t('sidebar.displays', 'شاشات العرض'),
      approvals: t('sidebar.approvals', 'مركز الموافقات والاعتماد'),
      signage: t('sidebar.signage', 'شاشات العروض'),
      'purchases-orders': t('sidebar.purchases-orders', 'أوامر الشراء'),
      'purchases-rfqs': t('sidebar.purchases-rfqs', 'عروض الأسعار (RFQ)'),
      'purchases-reorder': t('sidebar.purchases-reorder', 'مقترح إعادة الطلب'),
      purchases: t('sidebar.purchases', 'فواتير المشتريات'),
      'purchases-new': t('sidebar.purchases-new', 'إنشاء فاتورة شراء'),
      'purchase-returns': t('sidebar.purchase-returns', 'مرتجعات المشتريات'),
      suppliers: t('sidebar.suppliers', 'الموردين'),
      products: t('sidebar.products', 'دليل الأصناف'),
      'product-new': t('sidebar.product-new', 'إضافة صنف جديد'),
      'product-categories': t('sidebar.product-categories', 'أقسام الأصناف'),
      'product-modifiers': t('sidebar.product-modifiers', 'خيارات الأصناف'),
      'pricing-center': t('sidebar.pricing-center', 'مركز التسعير'),
      'inventory-warehouses': t('sidebar.inventory-warehouses', 'المستودعات والفروع'),
      'inventory-batches': t('sidebar.inventory-batches', 'دفعات الصلاحية (FEFO)'),
      'inventory-bins': t('sidebar.inventory-bins', 'الأرفف والتخزين'),
      'inventory-tree': t('sidebar.inventory-tree', 'شجرة المخازن'),
      inventory: t('sidebar.inventory', 'جرد وتسويات المخزون'),
      'inventory-issue-orders': t('sidebar.inventory-issue-orders', 'أذونات الصرف والتحويل'),
      'inventory-issue-order-new': t('sidebar.inventory-issue-order-new', 'إذن صرف جديد'),
      services: t('sidebar.services', 'الخدمات'),
      treasury: t('sidebar.treasury', 'الخزينة والبنوك'),
      expenses: t('sidebar.expenses', 'المصروفات'),
      accounts: t('sidebar.accounts', 'أرصدة الحسابات'),
      'accounting-accounts': t('sidebar.accounting-accounts', 'شجرة الحسابات'),
      'accounting-cost-centers': t('sidebar.accounting-cost-centers', 'مراكز التكلفة'),
      'accounting-journal-entries': t('sidebar.accounting-journal-entries', 'القيود وسندات اليومية'),
      'accounting-payment-allocation': t('sidebar.accounting-payment-allocation', 'تسوية المدفوعات'),
      'accounting-bank-reconciliation': t('sidebar.accounting-bank-reconciliation', 'التسويات البنكية'),
      'accounting-cheques': t('sidebar.accounting-cheques', 'حافظة الشيكات'),
      'accounting-withholding-tax': t('sidebar.accounting-withholding-tax', 'الخصم والإضافة'),
      'accounting-balance-sheet': t('sidebar.accounting-balance-sheet', 'التقارير والقوائم المالية'),
      'accounting-cash-flow': t('sidebar.accounting-cash-flow', 'التدفقات النقدية'),
      'accounting-aged-debts': t('sidebar.accounting-aged-debts', 'أعمار الديون'),
      'accounting-fixed-assets': t('sidebar.accounting-fixed-assets', 'الأصول والإهلاك'),
      'accounting-settings': t('sidebar.accounting-settings', 'إعدادات الحسابات'),
      maintenance: t('sidebar.maintenance', 'تذاكر الصيانة'),
      'trade-in': t('sidebar.trade-in', 'شراء واستبدال الأجهزة'),
      'imei-history': t('sidebar.imei-history', maintenanceProfile.sidebarSerialLabel),
      'pharmacy-dashboard': t('sidebar.pharmacy-dashboard', 'لوحة تحكم الصيدلية'),
      'pharmacy-drugs': t('sidebar.pharmacy-drugs', 'دليل الأدوية والبدائل'),
      'pharmacy-prescriptions': t('sidebar.pharmacy-prescriptions', 'الروشتات والتأمين'),
      'pharmacy-shortages': t('sidebar.pharmacy-shortages', 'كشكول النواقص'),
      'pharmacy-batches': t('sidebar.pharmacy-batches', 'الصلاحيات والمرتجعات'),
      'pharmacy-clinical': t('sidebar.pharmacy-clinical', 'الفحوصات والخدمات'),
      'import-command-center': t('sidebar.import-command-center', 'مركز قيادة الاستيراد'),
      'import-projects': t('sidebar.import-projects', 'مشاريع الاستيراد والجدوى'),
      'import-china-sourcing': t('sidebar.import-china-sourcing', 'توريد ومصانع الصين'),
      'import-fx-treasury': t('sidebar.import-fx-treasury', 'خزينة العملات الأجنبية'),
      'import-supplier-credit': t('sidebar.import-supplier-credit', 'حوالات وسداد الموردين'),
      'import-compliance': t('sidebar.import-compliance', 'الجمارك ومنظومة ACI'),
      'import-shipments': t('sidebar.import-shipments', 'إدارة الشحنات والحاويات'),
      'import-customs-brokers': t('sidebar.import-customs-brokers', 'المخلصون والعهد الجمركية'),
      'import-container-deposits': t('sidebar.import-container-deposits', 'تأمينات وغرامات الحاويات'),
      'import-approvals': t('sidebar.import-approvals', 'اعتمادات الاستيراد والحوكمة'),
      'import-reconciliation': t('sidebar.import-reconciliation', 'مطابقة وتسوية الاستيراد'),
      'import-profit-pool': t('sidebar.import-profit-pool', 'أرباح الشركاء والإقفال'),
      'manufacturing-components': t('sidebar.manufacturing-components', 'مكونات التصنيع'),
      'manufacturing-work-orders': t('sidebar.manufacturing-work-orders', 'أوامر الإنتاج'),
      'manufacturing-boms': t('sidebar.manufacturing-boms', 'قوائم المكونات'),
      'manufacturing-work-centers': t('sidebar.manufacturing-work-centers', 'مراكز العمل والماكينات'),
      'manufacturing-settings': t('sidebar.manufacturing-settings', 'إعدادات التصنيع'),
      'maritime-inquiries': t('sidebar.maritime-inquiries', 'استفسارات الشحن'),
      'maritime-rfqs': t('sidebar.maritime-rfqs', 'عروض تسعير الخطوط'),
      'maritime-matrix': t('sidebar.maritime-matrix', 'مقارنة عروض الخطوط'),
      'maritime-quotations': t('sidebar.maritime-quotations', 'عروض أسعار العملاء'),
      'maritime-jobs': t('sidebar.maritime-jobs', 'أوامر تشغيل الشحنات'),
      'maritime-radar': t('sidebar.maritime-radar', 'رادار الغرامات وفترات السماح'),
      'maritime-audit': t('sidebar.maritime-audit', 'تدقيق فواتير النواقل'),
      'maritime-agents': t('sidebar.maritime-agents', 'مقاصة الوكلاء (SOA)'),
      'maritime-trucking': t('sidebar.maritime-trucking', 'النقل البري والترحيل'),
      'maritime-containers': t('sidebar.maritime-containers', 'تتبع الحاويات والطرود'),
      'maritime-lines': t('sidebar.maritime-lines', 'دليل النواقل والموانئ والمطارات'),
      'maritime-portal': t('sidebar.maritime-portal', 'بوابة عملاء الشحن (B2B)'),
      'maritime-settings': t('sidebar.maritime-settings', 'إعدادات وسياسات الشحن'),
      'contracting-projects': t('sidebar.contracting-projects', 'سجل المشاريع'),
      'contracting-boq': t('sidebar.contracting-boq', 'جداول الكميات'),
      'contracting-change-orders': t('sidebar.contracting-change-orders', 'الأوامر التغييرية'),
      'contracting-invoices': t('sidebar.contracting-invoices', 'المستخلصات'),
      'contracting-financials': t('sidebar.contracting-financials', 'المالية والمستخلصات'),
      'contracting-procurement': t('sidebar.contracting-procurement', 'مقاولو الباطن والتوريد'),
      'contracting-field': t('sidebar.contracting-field', 'الميدان والجدول الزمني'),
      'contracting-master-boq': t('sidebar.contracting-master-boq', 'بنك بنود المقاولات'),
      'contracting-subcontracts': t('sidebar.contracting-subcontracts', 'عقود مقاولي الباطن'),
      'contracting-daily-logs': t('sidebar.contracting-daily-logs', 'اليوميات الميدانية'),
      'contracting-rfis': t('sidebar.contracting-rfis', 'استفسارات الموقع'),
      'reports-overview': t('sidebar.reports-overview', 'ملخص الأداء'),
      'reports-sales': t('sidebar.reports-sales', 'تقارير المبيعات'),
      'reports-purchases': t('sidebar.reports-purchases', 'تقارير المشتريات'),
      'reports-inventory': t('sidebar.reports-inventory', 'تقارير المخزون'),
      'reports-treasury': t('sidebar.reports-treasury', 'الخزينة والمصروفات'),
      'reports-balances': t('sidebar.reports-balances', 'أرصدة الحسابات'),
      'reports-employees': t('sidebar.reports-employees', 'تقارير الموظفين'),
      hr: t('sidebar.hr', 'الموارد البشرية'),
      'hr-settlements': t('sidebar.hr-settlements', 'مخالصات نهاية الخدمة'),
      audit: t('sidebar.audit', 'سجل النشاط'),
      apps: t('sidebar.apps', 'متجر التطبيقات'),
      settings: t('sidebar.settings', 'الإعدادات العامة'),
      'saas-admin-tenants': t('sidebar.saas-admin-tenants', 'إدارة المشتركين'),
      'saas-admin-plans': t('sidebar.saas-admin-plans', 'باقات الاشتراكات'),
      'saas-admin-seasonal-theme': t('sidebar.saas-admin-seasonal-theme', 'الثيمات الموسمية'),
    };
    if (isMaritimeVertical) {
      labelOverrides['customers'] = t('sidebar.maritime-customers', 'الشاحنون والمستوردون');
      labelOverrides['suppliers'] = t('sidebar.maritime-suppliers', 'النواقل ومقدمو الخدمات');
    }
    if (isWholesaleVanVertical) {
      labelOverrides['delivery-reps'] = t('sidebar.delivery-reps', 'مناديب التوصيل والدليفري');
      labelOverrides['van-sales-admin'] = t('sidebar.van-fleet', 'مبيعات وتوزيع الفان');
      labelOverrides['sales'] = t('sidebar.van-sales', 'فواتير المبيعات والتوزيع');
      labelOverrides['returns'] = t('sidebar.van-returns', 'مرتجعات التوزيع');
      labelOverrides['inventory-warehouses'] = t('sidebar.van-warehouses', 'المستودعات وسيارات الفان');
      labelOverrides['inventory-issue-orders'] = t('sidebar.van-issue', 'تحويل وصرف سيارات الفان');
    }
    return navigationItems
      .filter((item) => isNavigationItemVisible(item, { user, tenant, settings, isEtaActive, totalOnlineOrdersCount }))
      .map((item) => ({ ...item, to: item.key === 'hr' ? getHrHomePath(user) : item.to, label: labelOverrides[item.key] || t(`sidebar.${item.key}`, item.label) }))
      .sort((a, b) => {
        const aIndex = preferredOrder.indexOf(a.key);
        const bIndex = preferredOrder.indexOf(b.key);
        return (aIndex === -1 ? 999 : aIndex) - (bIndex === -1 ? 999 : bIndex);
      });
  }, [user, tenant?.features, tenant?.activityType, tenant?.pillar, t, isEtaActive, totalOnlineOrdersCount, settings?.activityType, settings?.businessIndustry, settings?.posModuleEnabled, settings?.posGrantedByOverride, settings?.importModuleEnabled, settings?.enableMobileStoreFeatures, settings?.maintenanceProfile, settings?.enablePharmacyModule, settings?.manufacturingModuleEnabled, settings?.servicesModuleEnabled, settings?.storefrontModuleEnabled, settings?.installmentsModuleEnabled, settings?.fixedAssetsModuleEnabled, settings?.taxDeclarationModuleEnabled, settings?.deliveryFleetModuleEnabled, settings?.deliveryRepsModuleEnabled, settings?.vanSalesModuleEnabled, settings?.purchasesModuleEnabled, settings?.inventoryModuleEnabled, settings?.hrModuleEnabled, settings?.enableEnterpriseFeatures, settings?.restaurantModuleEnabled, settings?.maritimeFreightModuleEnabled, settings?.contractingModuleEnabled]);
}
