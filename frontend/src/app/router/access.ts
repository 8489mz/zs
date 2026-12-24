import { isDesktopOfflineApp, isPlatformAdmin, canManagePlatformModules } from '@/shared/system/runtime-environment';
import { normalizeArabicSearchKey } from '@/lib/arabic-normalization';

export { canManagePlatformModules };

import type { NavigationItemDefinition } from '@/app/router/types';
import type { AuthUser } from '@/types/auth';

import { useAuthStore } from '@/stores/auth-store';
import { resolveCurrentVertical, isRouteAllowedInVertical } from '@/shared/verticals/vertical-scope';
import { getSettingsSnapshot } from '@/shared/settings-snapshot-store';
import type { AppSettings } from '@/types/domain';

type RoutePermissionRequirement = string | string[] | { all: string[] } | null;

const CONTRACTING_ROUTE_PERMISSIONS = [
  'contractingProjects',
  'contractingBoq',
  'contractingInvoices',
  'contractingSubcontractors',
  'contractingDailyLogs',
  'contractingChangeOrders',
];

const MARITIME_ROUTE_PERMISSIONS = [
  'maritimeJobs',
  'maritimePolicies',
  'maritimeRfqs',
  'maritimeQuotations',
  'maritimeContainers',
  'maritimeInquiries',
];

export const routePermissionMap: Record<string, RoutePermissionRequirement> = {
  dashboard: 'dashboard',
  '/': 'dashboard',
  'owner-companion': 'reports',
  '/owner-companion': 'reports',
  'owner-mobile': 'reports',
  '/owner-mobile': 'reports',
  'mobile/owner': 'reports',
  '/mobile/owner': 'reports',
  products: 'products',
  '/products': 'products',
  'product-modifiers': 'products',
  '/products/modifiers': 'products',
  sales: 'sales',
  '/sales': 'sales',
  'sales-subscriptions': 'sales',
  '/sales/subscriptions': 'sales',
  'sales-orders': 'sales',
  '/sales/orders': 'sales',
  crm: ['sales', 'customers', 'crm', 'contracting', 'maritime_freight', 'manufacturing'],
  '/crm': ['sales', 'customers', 'crm', 'contracting', 'maritime_freight', 'manufacturing'],
  'online-orders': 'sales',
  '/online-orders': 'sales',
  installments: 'sales',
  '/installments': 'sales',
  'vat-declaration': 'sales',
  '/vat-declaration': 'sales',
  displays: 'sales',
  '/displays': 'sales',
  // Restaurant display screens: the backend read permission is 'sales'
  // (kitchen write actions keep their own checks), so opening the page
  // requires 'sales' on top of the restaurant feature below.
  kds: 'sales',
  '/kds': 'sales',
  'pos-waiter': 'sales',
  'pos/waiter': 'sales',
  '/pos/waiter': 'sales',
  'pos-order-status': 'sales',
  'pos/order-status': 'sales',
  '/pos/order-status': 'sales',
  'pos-kiosk': 'sales',
  'pos/kiosk': 'sales',
  '/pos/kiosk': 'sales',
  pos: 'sales',
  '/pos': 'sales',
  'cash-drawer': ['cashDrawer', 'treasury'],
  '/cash-drawer': ['cashDrawer', 'treasury'],
  // F12 (trial problem 15): the van supervisor console is NOT the
  // rep's screen. The rep's own ERP flows live on delivery-reps /
  // driver-mobile / van-sales/mobile and require the 'deliveryReps'
  // permission on top of the deliveryReps feature (the public rep
  // portals /driver and /van-sales keep their own driver session);
  // every admin-console path requires the supervisor-only
  // 'deliveryRepsAdmin' key on top of the deliveryReps feature.
  'delivery-reps': 'deliveryReps',
  '/delivery-reps': 'deliveryReps',
  'driver-mobile': 'deliveryReps',
  '/driver-mobile': 'deliveryReps',
  'van-sales-mobile': 'deliveryReps',
  'van-sales/mobile': 'deliveryReps',
  '/van-sales/mobile': 'deliveryReps',
  'mobile/van-sales': 'deliveryReps',
  '/mobile/van-sales': 'deliveryReps',
  'van-sales-admin': 'deliveryRepsAdmin',
  '/van-sales/admin': 'deliveryRepsAdmin',
  'van-sales/management': 'deliveryRepsAdmin',
  '/van-sales/management': 'deliveryRepsAdmin',
  'inventory/van-sales': 'deliveryRepsAdmin',
  '/inventory/van-sales': 'deliveryRepsAdmin',
  // Van reports V1: the read-only distribution report is the ONE
  // van-center surface a 'reports' holder may open. It must not
  // widen into the supervisor console above — every other van path
  // stays deliveryRepsAdmin-only.
  'van-sales-reports': ['deliveryRepsAdmin', 'reports'],
  'inventory/van-sales/reports': ['deliveryRepsAdmin', 'reports'],
  '/inventory/van-sales/reports': ['deliveryRepsAdmin', 'reports'],
  purchases: 'purchases',
  '/purchases': 'purchases',
  'purchases-orders': 'purchases',
  '/purchases/orders': 'purchases',
  'purchases-rfqs': 'purchases',
  '/purchases/rfqs': 'purchases',
  'purchases-reorder': 'purchases',
  '/purchases/reorder': 'purchases',
  'purchases-new': 'purchases',
  '/purchases/new': 'purchases',
  inventory: 'inventory',
  '/inventory': 'inventory',
  'inventory-tree': 'inventory',
  '/inventory-tree': 'inventory',
  'inventory/tree': 'inventory',
  '/inventory/tree': 'inventory',
  'inventory-warehouses': 'inventory',
  '/inventory/warehouses': 'inventory',
  'inventory/warehouses-management': 'inventory',
  '/inventory/warehouses-management': 'inventory',
  'inventory-bins': 'inventory',
  '/inventory/bins': 'inventory',
  'inventory-packages': 'inventory',
  '/inventory/packages': 'inventory',
  'inventory-quality': 'inventory',
  '/inventory/quality': 'inventory',
  'inventory-reordering': 'inventory',
  '/inventory/reordering': 'inventory',
  'inventory-batches': 'inventory',
  '/inventory/batches': 'inventory',
  'inventory-issue-orders': 'inventory',
  '/inventory/issue-orders': 'inventory',
  '/inventory/transfers': 'inventory',
  'inventory-issue-order-new': 'inventory',
  '/inventory/issue-order/new': 'inventory',
  '/inventory/issue-orders/new': 'inventory',
  'price-lists': ['sales', 'products', 'pricingCenterView'],
  '/price-lists': ['sales', 'products', 'pricingCenterView'],
  'sales/price-lists': ['sales', 'products', 'pricingCenterView'],
  '/sales/price-lists': ['sales', 'products', 'pricingCenterView'],
  quotations: ['sales', 'crm'],
  '/quotations': ['sales', 'crm'],
  'quotations/new': ['sales', 'crm'],
  '/quotations/new': ['sales', 'crm'],
  'sales/quotations': ['sales', 'crm'],
  '/sales/quotations': ['sales', 'crm'],
  'sales/quotations/new': ['sales', 'crm'],
  '/sales/quotations/new': ['sales', 'crm'],
  'product-categories': 'products',
  '/product-categories': 'products',
  'products/categories': 'products',
  '/products/categories': 'products',
  'product-new': 'products',
  'products/new': 'products',
  '/products/new': 'products',
  suppliers: 'suppliers',
  '/suppliers': 'suppliers',
  customers: 'customers',
  '/customers': 'customers',
  accounts: 'accounts',
  '/accounts': 'accounts',
  accounting: 'accounting',
  '/accounting': 'accounting',
  'accounting/accounts': 'accounting',
  '/accounting/accounts': 'accounting',
  'accounting/journal-entries': 'accounting',
  '/accounting/journal-entries': 'accounting',
  'accounting-payment-allocation': 'accounting',
  'accounting/payment-allocation': 'accounting',
  '/accounting/payment-allocation': 'accounting',
  'accounting/settings': 'accounting',
  '/accounting/settings': 'accounting',
  'accounting/financial-summary': 'accounting',
  '/accounting/financial-summary': 'accounting',
  'accounting/receivables-payables': 'accounting',
  '/accounting/receivables-payables': 'accounting',
  'accounting/cash-movement': 'accounting',
  '/accounting/cash-movement': 'accounting',
  'accounting/inventory-value': 'accounting',
  '/accounting/inventory-value': 'accounting',
  'accounting/fixed-assets': 'accounting',
  '/accounting/fixed-assets': 'accounting',
  'accounting/cost-centers': 'accounting',
  '/accounting/cost-centers': 'accounting',
  'accounting/balance-sheet': 'accounting',
  '/accounting/balance-sheet': 'accounting',
  'accounting/cash-flow': 'accounting',
  '/accounting/cash-flow': 'accounting',
  'accounting/aged-debts': 'accounting',
  '/accounting/aged-debts': 'accounting',
  'accounting/cheques': 'accounting',
  '/accounting/cheques': 'accounting',
  'accounting/withholding-tax': 'accounting',
  '/accounting/withholding-tax': 'accounting',
  'accounting-accounts': 'accounting',
  'accounting-cost-centers': 'accounting',
  'accounting-journal-entries': 'accounting',
  'accounting-cheques': 'accounting',
  'accounting-withholding-tax': 'accounting',
  'accounting-balance-sheet': 'accounting',
  'accounting-cash-flow': 'accounting',
  'accounting-aged-debts': 'accounting',
  'accounting-fixed-assets': 'accounting',
  'accounting-settings': 'accounting',
  'accounting-financial-summary': 'accounting',
  'accounting-receivables-payables': 'accounting',
  'accounting-cash-movement': 'accounting',
  'accounting-inventory-value': 'accounting',
  returns: 'returns',
  '/returns': 'returns',
  reports: 'reports',
  '/reports': 'reports',
  'reports-overview': 'reports',
  'reports-sales': 'reports',
  'reports-treasury': 'reports',
  'reports-inventory': 'reports',
  'reports-purchases': 'reports',
  'reports-balances': 'reports',
  'reports-employees': 'reports',
  'reports/overview': 'reports',
  '/reports/overview': 'reports',
  'reports/sales': 'reports',
  '/reports/sales': 'reports',
  'reports/treasury': 'reports',
  '/reports/treasury': 'reports',
  'reports/inventory': 'reports',
  '/reports/inventory': 'reports',
  'reports/purchases': 'reports',
  '/reports/purchases': 'reports',
  'reports/balances': 'reports',
  '/reports/balances': 'reports',
  'reports/employees': 'reports',
  '/reports/employees': 'reports',
  audit: 'audit',
  '/audit': 'audit',
  treasury: 'treasury',
  '/treasury': 'treasury',
  expenses: 'treasury',
  '/expenses': 'treasury',
  services: 'services',
  '/services': 'services',
  maintenance: 'sales',
  '/maintenance': 'sales',
  'trade-in': 'purchases',
  '/trade-in': 'purchases',
  'imei-history': 'products',
  '/products/imei-history': 'products',
  hr: ['hr', 'hrEmployees', 'hrAttendance', 'hrContracts', 'hrLoans', 'hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove', 'hrSalaryView', 'hrSalaryManage'],
  '/hr': ['hr', 'hrEmployees', 'hrAttendance', 'hrContracts', 'hrLoans', 'hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove', 'hrSalaryView', 'hrSalaryManage'],
  'hr/employees': 'hrEmployees',
  '/hr/employees': 'hrEmployees',
  'hr/employees/new': 'hrEmployees',
  '/hr/employees/new': 'hrEmployees',
  'hr/employees/:id': 'hrEmployees',
  '/hr/employees/:id': 'hrEmployees',
  'hr/employees/:id/edit': 'hrEmployees',
  '/hr/employees/:id/edit': 'hrEmployees',
  'hr/attendance': 'hrAttendance',
  '/hr/attendance': 'hrAttendance',
  'hr/leaves': 'hrEmployees',
  '/hr/leaves': 'hrEmployees',
  'hr/assets': 'hrEmployees',
  '/hr/assets': 'hrEmployees',
  'hr/documents': 'hrEmployees',
  '/hr/documents': 'hrEmployees',
  'hr/loans': 'hrLoans',
  '/hr/loans': 'hrLoans',
  'hr/payroll': ['hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove'],
  '/hr/payroll': ['hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove'],
  'hr-settlements': ['hrSalaryView', 'hrSalaryManage', 'hrPayrollApprove'],
  'hr/settlements': ['hrSalaryView', 'hrSalaryManage', 'hrPayrollApprove'],
  '/hr/settlements': ['hrSalaryView', 'hrSalaryManage', 'hrPayrollApprove'],
  'hr-recruitment': 'hrEmployees',
  'hr/recruitment': 'hrEmployees',
  '/hr/recruitment': 'hrEmployees',
  'hr/reports': ['hrEmployees', 'hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove', 'hrLoans', 'hrSalaryView', 'hrSalaryManage'],
  '/hr/reports': ['hrEmployees', 'hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove', 'hrLoans', 'hrSalaryView', 'hrSalaryManage'],
  'hr/settings': ['hrEmployees', 'hrPayrollManage', 'hrSalaryManage', 'settings', 'canManageSettings'],
  '/hr/settings': ['hrEmployees', 'hrPayrollManage', 'hrSalaryManage', 'settings', 'canManageSettings'],
  'pricing-center': 'pricingCenterView',
  '/pricing-center': 'pricingCenterView',
  'saas-admin/tenants': null,
  '/saas-admin/tenants': null,
  settings: ['settings', 'canManageSettings'],
  '/settings': ['settings', 'canManageSettings'],
  updates: ['settings', 'canManageSettings'],
  '/updates': ['settings', 'canManageSettings'],
  apps: ['settings', 'canManageSettings'],
  '/apps': ['settings', 'canManageSettings'],
  'apps-store': ['settings', 'canManageSettings'],
  '/apps-store': ['settings', 'canManageSettings'],
  'manufacturing-components': 'manufacturing',
  'manufacturing-boms': 'manufacturing',
  'manufacturing-work-orders': 'manufacturing',
  'manufacturing-settings': 'manufacturing',
  'manufacturing/boms': 'manufacturing',
  '/manufacturing/boms': 'manufacturing',
  'manufacturing/boms/new': 'manufacturing',
  '/manufacturing/boms/new': 'manufacturing',
  'manufacturing/work-orders': 'manufacturing',
  '/manufacturing/work-orders': 'manufacturing',
  'manufacturing/work-orders/new': 'manufacturing',
  '/manufacturing/work-orders/new': 'manufacturing',
  'manufacturing/settings': 'manufacturing',
  '/manufacturing/settings': 'manufacturing',
  'manufacturing/components': 'manufacturing',
  '/manufacturing/components': 'manufacturing',
  'purchase-returns': 'returns',
  '/purchase-returns': 'returns',
  // Dedicated verticals: the suite root opens for any of the
  // vertical's keys; subroutes carry the specific key the backend
  // requires there. Maritime settings mirrors the backend mail
  // settings rule: maritimePolicies AND canManageSettings.
  maritime: MARITIME_ROUTE_PERMISSIONS,
  '/maritime': MARITIME_ROUTE_PERMISSIONS,
  'maritime-freight': MARITIME_ROUTE_PERMISSIONS,
  '/maritime-freight': MARITIME_ROUTE_PERMISSIONS,
  'maritime-inquiries': 'maritimeInquiries',
  'maritime-rfqs': 'maritimeRfqs',
  'maritime-matrix': 'maritimeRfqs',
  'maritime-quotations': 'maritimeQuotations',
  'maritime-jobs': 'maritimeJobs',
  'maritime-containers': 'maritimeContainers',
  'maritime-lines': 'maritimePolicies',
  'maritime-settings': { all: ['maritimePolicies', 'canManageSettings'] },
  contracting: CONTRACTING_ROUTE_PERMISSIONS,
  '/contracting': CONTRACTING_ROUTE_PERMISSIONS,
  'contracting-projects': 'contractingProjects',
  'contracting-boq': 'contractingBoq',
  'contracting-financials': 'contractingInvoices',
  'contracting-procurement': 'contractingProjects',
  'contracting-field': 'contractingDailyLogs',
  'contracting-master-boq': 'contractingBoq',
  'contracting-change-orders': 'contractingChangeOrders',
  'contracting-invoices': 'contractingInvoices',
  'contracting-subcontracts': 'contractingSubcontractors',
  'contracting-daily-logs': 'contractingDailyLogs',
  'contracting-rfis': 'contractingProjects',
  qz: null,
  '/qz': null,
};

export const routeFeatureMap: Record<string, string | null> = {
  dashboard: 'reports',
  '/': 'reports',
  'owner-companion': 'reports',
  '/owner-companion': 'reports',
  'owner-mobile': 'reports',
  '/owner-mobile': 'reports',
  'mobile/owner': 'reports',
  '/mobile/owner': 'reports',
  catalog: 'catalog',
  products: 'catalog',
  'product-new': 'catalog',
  'products/new': 'catalog',
  '/products/new': 'catalog',
  'product-categories': 'catalog',
  services: 'services',
  '/services': 'services',
  'sales-orders': 'sales',
  '/sales-orders': 'sales',
  '/sales/orders': 'sales',
  'price-lists': 'catalog',
  '/price-lists': 'catalog',
  '/sales/price-lists': 'catalog',
  crm: null,
  '/crm': null,
  quotations: 'sales',
  '/quotations': 'sales',
  'quotations/new': 'sales',
  '/quotations/new': 'sales',
  'sales/quotations/new': 'sales',
  '/sales/quotations/new': 'sales',
  installments: 'installments',
  '/installments': 'installments',
  'vat-declaration': 'vat_declaration',
  '/vat-declaration': 'vat_declaration',
  displays: 'sales',
  '/displays': 'sales',
  kds: 'restaurant',
  '/kds': 'restaurant',
  'pos-waiter': 'restaurant',
  'pos/waiter': 'restaurant',
  '/pos/waiter': 'restaurant',
  'pos-order-status': 'restaurant',
  'pos/order-status': 'restaurant',
  '/pos/order-status': 'restaurant',
  'pos-kiosk': 'restaurant',
  'pos/kiosk': 'restaurant',
  '/pos/kiosk': 'restaurant',
  // Signage and the customer-facing display are retail screens too:
  // the sales feature (every POS tenant carries it), never the
  // restaurant feature, so a retail tenant keeps them.
  signage: 'sales',
  '/signage': 'sales',
  'customer-display': 'sales',
  'pos/customer-display': 'sales',
  '/pos/customer-display': 'sales',
  pos: 'sales',
  '/pos': 'sales',
  returns: 'sales',
  '/returns': 'sales',
  customers: 'sales',
  '/customers': 'sales',
  'pricing-center': 'catalog',
  '/pricing-center': 'catalog',
  'cash-drawer': 'cashDrawer',
  '/cash-drawer': 'cashDrawer',
  treasury: 'cashDrawer',
  '/treasury': 'cashDrawer',
  expenses: 'cashDrawer',
  '/expenses': 'cashDrawer',

  // Purchases
  purchases: 'purchases',
  '/purchases': 'purchases',
  'purchases-orders': 'purchases',
  '/purchases/orders': 'purchases',
  'purchases-rfqs': 'purchases',
  '/purchases/rfqs': 'purchases',
  'purchases-new': 'purchases',
  '/purchases/new': 'purchases',
  'purchases-reorder': 'purchases',
  '/purchases/reorder': 'purchases',
  'purchase-returns': 'purchases',
  '/purchase-returns': 'purchases',
  suppliers: 'purchases',
  '/suppliers': 'purchases',

  // Inventory
  inventory: 'inventory',
  '/inventory': 'inventory',
  'inventory-batches': 'inventory',
  '/inventory/batches': 'inventory',
  'inventory-bins': 'inventory',
  '/inventory/bins': 'inventory',
  'inventory-issue-orders': 'inventory',
  '/inventory/transfers': 'inventory',
  'inventory-warehouses': 'inventory',
  '/inventory/warehouses': 'inventory',
  'inventory-tree': 'inventory',
  '/inventory-tree': 'inventory',
  '/inventory/tree': 'inventory',
  'inventory-issue-order-new': 'inventory',
  '/inventory/issue-order/new': 'inventory',

  // Reports
  reports: 'reports',
  '/reports': 'reports',
  'reports-overview': 'reports',
  '/reports/overview': 'reports',
  'reports-sales': 'reports',
  '/reports/sales': 'reports',
  'reports-treasury': 'reports',
  '/reports/treasury': 'reports',
  'reports-inventory': 'reports',
  '/reports/inventory': 'reports',
  'reports-purchases': 'reports',
  '/reports/purchases': 'reports',
  'reports-balances': 'accounting',
  '/reports/balances': 'accounting',
  'reports-employees': 'hr',
  '/reports/employees': 'hr',
  audit: 'reports',
  '/audit': 'reports',

  // HR
  hr: 'hr',
  '/hr': 'hr',
  'hr-settlements': 'hr',
  '/hr/settlements': 'hr',

  // Manufacturing
  manufacturing: 'manufacturing',
  '/manufacturing': 'manufacturing',
  'manufacturing-components': 'manufacturing',
  '/manufacturing/components': 'manufacturing',
  'manufacturing-boms': 'manufacturing',
  '/manufacturing/boms': 'manufacturing',
  'manufacturing-work-orders': 'manufacturing',
  '/manufacturing/work-orders': 'manufacturing',
  'manufacturing-work-centers': 'manufacturing',
  '/manufacturing/work-centers': 'manufacturing',
  'manufacturing-settings': 'manufacturing',
  '/manufacturing/settings': 'manufacturing',

  // Accounting
  accounting: 'accounting',
  '/accounting': 'accounting',
  accounts: 'accounting',
  '/accounts': 'accounting',
  'accounting-accounts': 'accounting',
  '/accounting/accounts': 'accounting',
  'accounting-cost-centers': 'accounting',
  '/accounting/cost-centers': 'accounting',
  'accounting-journal-entries': 'accounting',
  '/accounting/journal-entries': 'accounting',
  'accounting-payment-allocation': 'accounting',
  '/accounting/payment-allocation': 'accounting',
  'accounting-bank-reconciliation': 'accounting',
  '/accounting/bank-reconciliation': 'accounting',
  'accounting-cheques': 'accounting',
  '/accounting/cheques': 'accounting',
  'accounting-withholding-tax': 'accounting',
  '/accounting/withholding-tax': 'accounting',
  'accounting-balance-sheet': 'accounting',
  '/accounting/balance-sheet': 'accounting',
  'accounting-cash-flow': 'accounting',
  '/accounting/cash-flow': 'accounting',
  'accounting-aged-debts': 'accounting',
  '/accounting/aged-debts': 'accounting',
  'accounting-fixed-assets': 'fixed_assets',
  '/accounting-fixed-assets': 'fixed_assets',
  '/accounting/fixed-assets': 'fixed_assets',
  'accounting-settings': 'accounting',
  '/accounting/settings': 'accounting',
  'accounting-financial-summary': 'accounting',
  '/accounting/financial-summary': 'accounting',
  'accounting-receivables-payables': 'accounting',
  '/accounting/receivables-payables': 'accounting',
  'accounting-cash-movement': 'accounting',
  '/accounting/cash-movement': 'accounting',
  'accounting-inventory-value': 'accounting',
  '/accounting/inventory-value': 'accounting',

  // Delivery & Van Sales
  'delivery-reps': 'deliveryReps',
  '/delivery-reps': 'deliveryReps',
  'driver-mobile': 'deliveryReps',
  '/driver-mobile': 'deliveryReps',
  'van-sales-admin': 'deliveryReps',
  '/van-sales/admin': 'deliveryReps',
  '/inventory/van-sales': 'deliveryReps',
  'van-sales-reports': 'deliveryReps',
  'inventory/van-sales/reports': 'deliveryReps',
  '/inventory/van-sales/reports': 'deliveryReps',
  'van-sales-mobile': 'deliveryReps',
  'van-sales/mobile': 'deliveryReps',
  '/van-sales/mobile': 'deliveryReps',
  'mobile/van-sales': 'deliveryReps',
  '/mobile/van-sales': 'deliveryReps',

  // Approvals center: plan feature here, manager role in canAccess*.
  approvals: 'approvals',
  '/approvals': 'approvals',

  // Mobile hub is the native landing screen: open to any signed-in
  // user, its tiles carry their own gates.
  mobile: null,
  '/mobile': null,
  'mobile-hub': null,

  // Tax & Reference
  'tax-dispatcher': 'taxIntegration',
  '/tax-dispatcher': 'taxIntegration',
  'settings/reference': null,
  'settings/tax-integration': 'taxIntegration',

  // Online Storefront (the store itself and its settings stay feature-gated).
  // INV-STOREFRONT-ORDERS: the recorded-orders list is NOT a storefront feature —
  // it is the tenant's own order record, and the backend list endpoint already
  // allows it to 'sales'. A tenant whose storefront is off (or was never on)
  // must still reach its recorded orders here, so this route carries no feature
  // requirement; the 'sales' permission in routePermissionMap still applies.
  storefront: 'storefront',
  '/storefront': 'storefront',
  'settings/storefront': 'storefront',
  '/settings/storefront': 'storefront',
  'settings/marketplaces': 'storefront',
  '/settings/marketplaces': 'storefront',

  // Mobile / Maintenance
  maintenance: 'maintenance',
  '/maintenance': 'maintenance',
  'trade-in': 'maintenance',
  '/trade-in': 'maintenance',
  'imei-history': 'maintenance',
  '/imei-history': 'maintenance',
  '/products/imei-history': 'maintenance',

  // Pharmacy
  pharmacy: 'pharmacy',
  '/pharmacy': 'pharmacy',
  'pharmacy-dashboard': 'pharmacy',
  '/pharmacy/dashboard': 'pharmacy',
  'pharmacy-drugs': 'pharmacy',
  '/pharmacy/drugs': 'pharmacy',
  'pharmacy-prescriptions': 'pharmacy',
  '/pharmacy/prescriptions': 'pharmacy',
  'pharmacy-shortages': 'pharmacy',
  '/pharmacy/shortages': 'pharmacy',
  'pharmacy-batches': 'pharmacy',
  '/pharmacy/batches': 'pharmacy',
  'pharmacy-clinical': 'pharmacy',
  '/pharmacy/clinical': 'pharmacy',

  // Import
  import: 'import',
  '/import': 'import',
  'import-sales': 'import',
  '/import-sales': 'import',
  'import-command-center': 'import',
  '/import-sales/command-center': 'import',
  'import-projects': 'import',
  '/import-sales/projects': 'import',
  'import-china-sourcing': 'import',
  '/import-sales/china-sourcing': 'import',
  'import-shipments': 'import',
  '/import/shipments': 'import',
  '/import-sales/shipments': 'import',
  'import-compliance': 'import',
  '/import-sales/compliance': 'import',
  'import-customs-brokers': 'import',
  '/import-sales/customs-brokers': 'import',
  'import-container-deposits': 'import',
  '/import-sales/container-deposits': 'import',
  'import-supplier-credit': 'import',
  '/import/supplier-credit': 'import',
  '/import-sales/supplier-credit': 'import',
  'import-fx-treasury': 'import',
  '/import-sales/fx-treasury': 'import',
  'import-approvals': 'import',
  '/import-sales/approvals': 'import',
  'import-reconciliation': 'import',
  '/import-sales/reconciliation': 'import',
  'import-profit-pool': 'import',
  '/import/profit-pool': 'import',
  '/import-sales/profit-pool': 'import',

  // Other modules
  restaurant: 'restaurant',
  '/restaurant': 'restaurant',
  'product-modifiers': 'restaurant',
  '/products/modifiers': 'restaurant',
  clothing: 'clothing',
  '/clothing': 'clothing',

  // Maritime Freight
  maritime: 'maritime_freight',
  '/maritime': 'maritime_freight',
  'maritime-freight': 'maritime_freight',
  '/maritime-freight': 'maritime_freight',
  'maritime-inquiries': 'maritime_freight',
  'maritime-rfqs': 'maritime_freight',
  'maritime-matrix': 'maritime_freight',
  'maritime-quotations': 'maritime_freight',
  'maritime-jobs': 'maritime_freight',
  'maritime-containers': 'maritime_freight',
  'maritime-lines': 'maritime_freight',
  'maritime-settings': 'maritime_freight',

  // Contracting & Construction
  contracting: 'contracting',
  '/contracting': 'contracting',
  'contracting-projects': 'contracting',
  'contracting-boq': 'contracting',
  'contracting-financials': 'contracting',
  'contracting-procurement': 'contracting',
  'contracting-field': 'contracting',
  'contracting-master-boq': 'contracting',
  'contracting-change-orders': 'contracting',
  'contracting-invoices': 'contracting',
  'contracting-subcontracts': 'contracting',
  'contracting-daily-logs': 'contracting',
  'contracting-rfis': 'contracting',
};

function normalizeAccessKey(value: string) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '/';
  if (trimmed === '/') return '/';
  return trimmed.replace(/^\//, '').replace(/\/$/, '') || '/';
}

function normalizePermissionList(input: RoutePermissionRequirement): string[] {
  if (!input) return [];
  if (typeof input === 'object' && !Array.isArray(input)) {
    return input.all.map((entry) => String(entry || '').trim()).filter(Boolean);
  }
  return Array.isArray(input) ? input.map((entry) => String(entry || '').trim()).filter(Boolean) : [String(input).trim()].filter(Boolean);
}

export function hasAnyPermission(user: AuthUser | null | undefined, required: RoutePermissionRequirement) {
  if (!required) return true;
  if (!user) return false;
  // Only super_admin bypasses granular permissions. An 'admin' must respect the permissions
  // actually granted to them, matching the backend PermissionsGuard (which never exempted
  // 'admin'). The blanket admin bypass added in e5b0bc14 is a regression; see O29.
  if (user.role === 'super_admin') return true;
  const needed = normalizePermissionList(required);
  if (!needed.length) return true;
  const userPermissions = new Set((user.permissions || []).map((permission) => String(permission || '').trim()).filter(Boolean));
  if (userPermissions.has('*')) return true;
  if (typeof required === 'object' && !Array.isArray(required)) {
    return needed.every((permission) => userPermissions.has(permission));
  }
  return needed.some((permission) => userPermissions.has(permission));
}

// التعريف انتقل إلى الطبقة المشتركة كي تستطيع مكوّنات الميزات استخدامه بلا اختراق
// طبقة الـapp (حارس frontend-import-layers). يُعاد تصديره هنا لتبقى الاستيرادات القائمة.
export { isDesktopOfflineApp, isPlatformAdmin };



export function getRoutePermissionRequirement(target: string) {
  const normalized = normalizeAccessKey(target);
  const directMatch = routePermissionMap[normalized] ?? routePermissionMap[`/${normalized}`];
  if (directMatch) return directMatch;
  if (normalized.startsWith('hr/')) {
    if (normalized.startsWith('hr/employees')) return routePermissionMap['hr/employees'] ?? 'hrEmployees';
    if (normalized.startsWith('hr/attendance')) return routePermissionMap['hr/attendance'] ?? 'hrAttendance';
    if (normalized.startsWith('hr/leaves')) return routePermissionMap['hr/leaves'] ?? 'hrEmployees';
    if (normalized.startsWith('hr/assets')) return routePermissionMap['hr/assets'] ?? 'hrEmployees';
    if (normalized.startsWith('hr/documents')) return routePermissionMap['hr/documents'] ?? 'hrEmployees';
    if (normalized.startsWith('hr/loans')) return routePermissionMap['hr/loans'] ?? 'hrLoans';
    if (normalized.startsWith('hr/payroll')) return routePermissionMap['hr/payroll'] ?? ['hrPayrollView', 'hrPayrollManage', 'hrPayrollApprove'];
    if (normalized.startsWith('hr/settlements')) return routePermissionMap['hr/settlements'] ?? ['hrSalaryView', 'hrSalaryManage', 'hrPayrollApprove'];
    if (normalized.startsWith('hr/recruitment')) return routePermissionMap['hr/recruitment'] ?? 'hrEmployees';
    if (normalized.startsWith('hr/reports')) return routePermissionMap['hr/reports'];
    if (normalized.startsWith('hr/settings')) return routePermissionMap['hr/settings'];
    return routePermissionMap.hr ?? 'hr';
  }
  const [rootSegment] = normalized.split('/').filter(Boolean);
  if (!rootSegment) return routePermissionMap['/'] ?? null;
  return routePermissionMap[rootSegment] ?? routePermissionMap[`/${rootSegment}`] ?? null;
}

export function getRouteFeatureRequirement(target: string) {
  const normalized = normalizeAccessKey(target);
  const directMatch = routeFeatureMap[normalized] ?? routeFeatureMap[`/${normalized}`];
  if (directMatch !== undefined) return directMatch;
  const [rootSegment] = normalized.split('/').filter(Boolean);
  if (!rootSegment) return null;
  const rootMatch = routeFeatureMap[rootSegment] ?? routeFeatureMap[`/${rootSegment}`];
  if (rootMatch !== undefined) return rootMatch;

  // Prefix fallbacks to prevent any unmapped nested route or hyphenated subroute from leaking
  if (rootSegment.startsWith('purchases')) return 'purchases';
  if (rootSegment.startsWith('inventory')) return 'inventory';
  if (rootSegment.startsWith('reports')) return 'reports';
  if (rootSegment.startsWith('accounting')) return 'accounting';
  if (rootSegment.startsWith('hr')) return 'hr';
  if (rootSegment.startsWith('manufacturing')) return 'manufacturing';
  if (rootSegment.startsWith('pharmacy')) return 'pharmacy';
  if (rootSegment.startsWith('import')) return 'import';
  if (rootSegment.startsWith('maritime')) return 'maritime_freight';
  if (rootSegment.startsWith('contracting')) return 'contracting';
  if (rootSegment.startsWith('van-sales') || rootSegment.startsWith('driver-mobile')) return 'deliveryReps';
  return null;
}

const VERTICAL_SUITE_FEATURES: Partial<Record<ReturnType<typeof resolveCurrentVertical>, readonly string[]>> = {
  import_export: ['import', 'inventory', 'catalog', 'products', 'purchases', 'suppliers', 'sales', 'pos', 'cashDrawer', 'customers', 'accounting', 'treasury', 'hr', 'crm', 'pricing', 'reports', 'approvals', 'fixed_assets', 'vat_declaration', 'expenses'],
  warehousing: ['inventory', 'catalog', 'products', 'purchases', 'suppliers', 'sales', 'customers', 'accounting', 'hr', 'crm', 'pricing', 'reports', 'treasury', 'expenses'],
  wholesale_van: ['deliveryReps', 'catalog', 'products', 'sales', 'pos', 'purchases', 'inventory', 'accounting', 'hr', 'crm', 'pricing', 'suppliers', 'customers', 'treasury', 'expenses', 'reports', 'installments'],
  contracting: ['contracting', 'purchases', 'inventory', 'catalog', 'products', 'suppliers', 'customers', 'crm', 'accounting', 'hr', 'fixed_assets', 'vat_declaration', 'reports', 'approvals', 'treasury'],
  maritime: ['maritime_freight', 'purchases', 'suppliers', 'customers', 'crm', 'sales', 'accounting', 'hr', 'vat_declaration', 'reports', 'approvals', 'treasury'],
  manufacturing: ['manufacturing', 'purchases', 'inventory', 'catalog', 'products', 'suppliers', 'customers', 'crm', 'sales', 'pricing', 'accounting', 'hr', 'fixed_assets', 'vat_declaration', 'reports', 'approvals', 'treasury'],
};

const COMMERCE_CORE_FEATURES = new Set([
  'pos',
  'catalog',
  'products',
  'sales',
  'crm',
  'pricing',
  'customers',
  'treasury',
  'expenses',
  // INV-DELIVERY-REPS-RETAIL-CORE: delivery + rep settlement is a daily money flow for any
  // retail shop, so deliveryReps is retail core, default-on, on every plan (starter included).
  'deliveryReps',
]);

const LEGACY_COMMERCE_FALLBACK_FEATURES = new Set([
  ...COMMERCE_CORE_FEATURES,
  'purchases',
  'suppliers',
  'inventory',
  'reports',
  'installments',
]);

/**
 * Shared plan & vertical feature resolver used by both router guards (`hasRequiredFeature`)
 * and React hooks (`useHasFeature`) so plan tiers enforce modules identically everywhere.
 */
export function tenantHasFeature(
  feature: string,
  tenant: ReturnType<typeof useAuthStore.getState>['tenant'],
  user?: AuthUser | null,
  settingsOverride?: AppSettings,
): boolean {
  if (isPlatformAdmin(user)) return true;
  if (!tenant) return true;

  // Real settings, synchronously: the caller's object when it has
  // one (sidebar/search predicate), else the snapshot written by
  // every settings fetch/mutation. Never tenant-only.
  const vertical = resolveCurrentVertical(tenant, settingsOverride ?? getSettingsSnapshot());
  const verticalFeatures = VERTICAL_SUITE_FEATURES[vertical];
  const hasExplicitFeatures = Array.isArray(tenant.features) && tenant.features.length > 0;
  if (verticalFeatures) {
    // Band 5 (contracting / maritime) is an all-inclusive suite.
    // Band 4 (manufacturing / warehousing / wholesale_van / import_export) is tier-scoped
    // whenever the server supplied tenant.features; only fall back to the full suite when absent.
    const isAllInclusiveVertical = vertical === 'contracting' || vertical === 'maritime';
    if ((isAllInclusiveVertical || !hasExplicitFeatures) && verticalFeatures.includes(feature)) {
      return true;
    }
    if (vertical === 'manufacturing' && feature === 'manufacturing') return true;
    if (vertical === 'import_export' && feature === 'import') return true;
    // P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): the wholesale_van
    // deliveryReps grant is a LEGACY fallback only — once the server
    // supplies an explicit features list, a super-admin hide override on
    // deliveryReps must be respected (the old hardcoded grant ignored
    // tenant.features entirely and defeated the hide).
    if (vertical === 'wholesale_van' && feature === 'deliveryReps' && (!hasExplicitFeatures || (tenant.features?.includes('deliveryReps') ?? false))) return true;
  }
  // Identity features: maintenance and services tenants carry the
  // maintenance/services features by activity, not by plan. Legacy
  // fallback only — once the server supplies tenant.features, a
  // hide override there is respected.
  if (
    (vertical === 'maintenance' && (feature === 'maintenance' || feature === 'services')) ||
    (vertical === 'services' && feature === 'services')
  ) {
    if (!hasExplicitFeatures || (tenant.features?.includes(feature) ?? false)) return true;
  }
  if (!verticalFeatures) {
    // Retail/commerce tiers retain core selling primitives while keeping tier-gated modules
    // (hr, accounting, purchases, inventory, reports, installments, storefront) strictly bound to tenant.features.
    if (COMMERCE_CORE_FEATURES.has(feature)) return true;
    if (!hasExplicitFeatures && LEGACY_COMMERCE_FALLBACK_FEATURES.has(feature)) {
      return true;
    }
  }

  if (!Array.isArray(tenant.features) || tenant.features.length === 0) return false;
  if (feature === 'catalog' && (tenant.features.includes('inventory') || tenant.features.includes('products'))) {
    return true;
  }
  if (feature === 'products' && (tenant.features.includes('catalog') || tenant.features.includes('inventory'))) {
    return true;
  }
  return tenant.features.includes(feature);
}

export function hasRequiredFeature(target: string, user?: AuthUser | null, settingsOverride?: AppSettings): boolean {
  if (isPlatformAdmin(user)) return true;

  const tenant = useAuthStore.getState().tenant;
  const settings = settingsOverride ?? getSettingsSnapshot();
  const vertical = resolveCurrentVertical(tenant, settings);
  // P10: tenant.features is built override-aware by the backend, so the
  // granted features ride along as the route guard's 4th argument.
  if (!isRouteAllowedInVertical(vertical, target, settings, tenant?.features)) {
    return false;
  }

  const requiredFeature = getRouteFeatureRequirement(target);
  if (!requiredFeature) return true;

  return tenantHasFeature(requiredFeature, tenant, user, settings);
}

// The approvals center has no permission key of its own: the backend
// workflow service admits only admin / super_admin (requireManager),
// so the frontend mirrors that role rule instead of inventing a key.
export function isApprovalsManager(user: AuthUser | null | undefined): boolean {
  return user?.role === 'admin' || user?.role === 'super_admin';
}

function isApprovalsTarget(target: string): boolean {
  const normalized = normalizeAccessKey(target);
  return normalized === 'approvals' || normalized.startsWith('approvals/');
}

export function canAccessPath(user: AuthUser | null | undefined, target: string, settingsOverride?: AppSettings) {
  const normalized = normalizeAccessKey(target);
  if (normalized === 'saas-admin' || normalized === 'saas-admin/tenants' || normalized.startsWith('saas-admin/')) {
    if (isDesktopOfflineApp()) return false;
    return isPlatformAdmin(user);
  }
  if (isPlatformAdmin(user)) return true;
  if (!hasRequiredFeature(target, user, settingsOverride)) return false;
  if (isApprovalsTarget(target) && !isApprovalsManager(user)) return false;
  return hasAnyPermission(user, getRoutePermissionRequirement(target));
}

export function canAccessNavigationItem(user: AuthUser | null | undefined, item: NavigationItemDefinition, settingsOverride?: AppSettings) {
  if (item.platformOnly) return isPlatformAdmin(user);
  if (isPlatformAdmin(user)) return true;
  if (!hasRequiredFeature(item.to, user, settingsOverride) || (item.key && !hasRequiredFeature(item.key, user, settingsOverride))) return false;
  if ((item.key === 'approvals' || isApprovalsTarget(item.to)) && !isApprovalsManager(user)) return false;
  return hasAnyPermission(user, getRoutePermissionRequirement(item.key || item.to));
}

// INV-IMPORT-FX-RATE-REGISTRATION (I9-E): one search predicate for
// every place that filters navigation items (global search modal,
// sidebar search). The label alone is not enough: the forex screen's
// label is "تقييم العملات وفروق الصرف" while users search for
// "سعر الصرف" — without the item's keywords the screen is
// unfindable even though it exists. `normalizedQuery` must already
// be passed through normalizeArabicSearchKey by the caller.
export function matchesNavigationSearch(item: NavigationItemDefinition, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true;
  if (normalizeArabicSearchKey(item.label).includes(normalizedQuery)) return true;
  return (item.keywords || []).some((keyword) => normalizeArabicSearchKey(keyword).includes(normalizedQuery));
}

export function findFirstAccessibleRoute(user: AuthUser | null | undefined, navigationItems: NavigationItemDefinition[], settingsOverride?: AppSettings) {
  return navigationItems.find((item) => canAccessNavigationItem(user, item, settingsOverride))?.to ?? null;
}

export function getFirstAccessibleRoute(user: AuthUser | null | undefined, navigationItems: NavigationItemDefinition[], settingsOverride?: AppSettings) {
  return findFirstAccessibleRoute(user, navigationItems, settingsOverride) || '/';
}

const HR_MANAGEMENT_PERMISSIONS = [
  'hrEmployees',
  'hrContracts',
  'hrLoans',
  'hrPayrollView',
  'hrPayrollManage',
  'hrPayrollApprove',
  'hrSalaryView',
  'hrSalaryManage',
] as const;

export function isAttendanceOnlyHrUser(user: AuthUser | null | undefined): boolean {
  if (!user) return false;
  if (user.role === 'super_admin') return false;
  const perms = new Set((user.permissions || []).map((permission) => String(permission || '').trim()).filter(Boolean));
  if (perms.has('*')) return false;
  return perms.has('hrAttendance') && !HR_MANAGEMENT_PERMISSIONS.some((permission) => perms.has(permission));
}

export function getHrHomePath(user: AuthUser | null | undefined): string {
  return isAttendanceOnlyHrUser(user) ? '/hr/attendance' : '/hr';
}

const NON_WORKSPACE_FALLBACK_KEYS = new Set([
  'owner-companion',
  'owner-mobile',
  'mobile-hub',
]);

const ROLE_WORKSPACE_FALLBACKS: Record<AuthUser['role'], string[]> = {
  cashier: ['/pos', '/cash-drawer', '/sales', '/customers', '/hr/attendance', '/services', '/expenses', '/'],
  admin: ['/', '/pos', '/sales', '/inventory', '/accounts', '/treasury', '/purchases', '/reports/overview', '/hr', '/hr/attendance', '/settings'],
  super_admin: ['/', '/pos', '/settings', '/sales', '/inventory', '/reports/overview', '/accounts', '/treasury', '/purchases'],
};

export function findWorkspaceFallbackRoute(user: AuthUser | null | undefined, navigationItems: NavigationItemDefinition[], settingsOverride?: AppSettings): string | null {
  if (!user) return null;
  const preferred = ROLE_WORKSPACE_FALLBACKS[user.role] || ROLE_WORKSPACE_FALLBACKS.admin;
  const preferredMatch = preferred.find((route) => canAccessPath(user, route, settingsOverride));
  if (preferredMatch) return preferredMatch;

  const workspaceNavItems = navigationItems.filter((item) => !NON_WORKSPACE_FALLBACK_KEYS.has(item.key));
  return findFirstAccessibleRoute(user, workspaceNavItems, settingsOverride);
}
