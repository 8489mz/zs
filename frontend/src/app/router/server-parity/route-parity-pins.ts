/*
 * Exact lists for route-server-parity.spec.ts. They only shrink: an entry that
 * no longer matches the code fails the guard, so remove it with the fix.
 */

/** '<route> feature|permission' -> [current difference, why it stays]. */
export const PARITY_PINS: Record<string, [string, string]> = {
  "products permission": [
    "ui=any:products server=any:canAdjustInventory,inventory,manufacturing,products,purchases",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "products/categories permission": [
    "ui=any:products server=any:products,sales",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "product-categories permission": [
    "ui=any:products server=any:products,sales",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "products/imei-history feature": [
    "ui=maintenance server=catalog",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "products/imei-history permission": [
    "ui=any:products server=any:sales",
    "to be aligned with the server",
  ],
  "products/modifiers feature": [
    "ui=restaurant server=catalog",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "sales feature": ["ui=none server=sales", "to be aligned with the server"],
  "sales/orders/new feature": [
    "ui=none server=sales",
    "to be aligned with the server",
  ],
  "sales-orders-new feature": [
    "ui=none server=sales",
    "to be aligned with the server",
  ],
  "sales-orders-new permission": [
    "ui=open server=any:sales",
    "to be aligned with the server",
  ],
  "sales/price-lists feature": [
    "ui=catalog server=pricing",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "sales/price-lists permission": [
    "ui=any:pricingCenterView,products,sales server=any:canEditPrice,pricingCenterManage,pricingCenterView,products,sales",
    "to be aligned with the server",
  ],
  "sales/quotations/new permission": [
    "ui=any:crm,sales server=any:sales",
    "to be aligned with the server",
  ],
  "quotations/new permission": [
    "ui=any:crm,sales server=any:sales",
    "to be aligned with the server",
  ],
  "quotations permission": [
    "ui=any:crm,sales server=any:sales",
    "to be aligned with the server",
  ],
  "online-orders feature": [
    "ui=none server=storefrontAdmin",
    "to be aligned with the server",
  ],
  "online-orders permission": [
    "ui=any:sales server=any:sales,storefront",
    "to be aligned with the server",
  ],
  "tax-dispatcher permission": [
    "ui=open server=any:sales",
    "to be aligned with the server",
  ],
  "installments permission": [
    "ui=any:sales server=any:customers,sales",
    "to be aligned with the server",
  ],
  "vat-declaration permission": [
    "ui=any:sales server=any:accounting,reports",
    "to be aligned with the server",
  ],
  "sales/subscriptions feature": [
    "ui=none server=sales",
    "to be aligned with the server",
  ],
  "crm feature": ["ui=none server=crm", "to be aligned with the server"],
  "crm permission": [
    "ui=any:contracting,crm,customers,manufacturing,maritime_freight,sales server=any:crm,customers,sales",
    "to be aligned with the server",
  ],
  "cash-drawer permission": [
    "ui=any:cashDrawer,treasury server=any:accounting,cashDrawer,hr,hrPayroll,hrPayrollManage",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "purchases-orders-new permission": [
    "ui=open server=any:purchases",
    "to be aligned with the server",
  ],
  "inventory/bins permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "inventory/warehouses permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "inventory/warehouses-management permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "inventory/warehouses/:id permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "inventory/issue-order/new permission": [
    "ui=any:inventory server=any:canAdjustInventory",
    "to be aligned with the server",
  ],
  "inventory-bins permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "inventory-warehouses permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "suppliers feature": [
    "ui=purchases server=partners",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "suppliers permission": [
    "ui=any:suppliers server=any:purchases,suppliers",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "suppliers/new-prototype feature": [
    "ui=purchases server=partners",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "suppliers/new-prototype permission": [
    "ui=any:suppliers server=any:purchases,suppliers",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "customers feature": [
    "ui=sales server=partners",
    "to be aligned with the server",
  ],
  "accounts feature": [
    "ui=accounting server=reports",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "accounts permission": [
    "ui=any:accounts server=any:accounts,reports",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "returns feature": [
    "ui=sales server=returns",
    "to be aligned with the server",
  ],
  "purchase-returns feature": [
    "ui=purchases server=returns",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "reports/pivot-builder permission": [
    "ui=any:reports server=any:accounting,dashboard,reports,sales",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "treasury feature": [
    "ui=cashDrawer server=reports",
    "the movement list also needs reports; recording transfers needs treasury only",
  ],
  "expenses feature": [
    "ui=cashDrawer server=treasury",
    "to be aligned with the server",
  ],
  "maintenance permission": [
    "ui=any:sales server=any:sales,services",
    "to be aligned with the server",
  ],
  "pharmacy permission": [
    "ui=open server=any:dashboard,pharmacy,reports",
    "to be aligned with the server",
  ],
  "pharmacy/drugs permission": [
    "ui=open server=any:pharmacy,products,sales",
    "to be aligned with the server",
  ],
  "pharmacy/batches permission": [
    "ui=open server=any:inventory,pharmacy,sales",
    "to be aligned with the server",
  ],
  "pharmacy/prescriptions permission": [
    "ui=open server=any:pharmacy,sales",
    "to be aligned with the server",
  ],
  "pharmacy/shortages permission": [
    "ui=open server=any:pharmacy,purchases,sales",
    "to be aligned with the server",
  ],
  "pharmacy/clinical-services permission": [
    "ui=open server=any:pharmacy,sales",
    "to be aligned with the server",
  ],
  "services permission": [
    "ui=any:services server=any:sales,services",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "hr permission": [
    "ui=any:hr,hrAttendance,hrContracts,hrEmployees,hrLoans,hrPayrollApprove,hrPayrollManage,hrPayrollView,hrSalaryManage,hrSalaryView server=any:hr,hrAttendance,hrEmployees,hrLoans,hrPayrollApprove,hrPayrollManage,hrPayrollView",
    "hub screen: each part inside carries its own key",
  ],
  "hr/employees permission": [
    "ui=any:hrEmployees server=any:hrAttendance,hrEmployees",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "hr/settings permission": [
    "ui=any:canManageSettings,hrEmployees,hrPayrollManage,hrSalaryManage,settings server=any:hrPayrollManage,hrPayrollView,hrSalaryManage,hrSalaryView",
    "hub screen: each part inside carries its own key",
  ],
  "hr/payroll permission": [
    "ui=any:hrPayrollApprove,hrPayrollManage,hrPayrollView server=any:hrPayrollView",
    "hub screen: each part inside carries its own key",
  ],
  "hr/mobile-punch permission": [
    "ui=any:hr,hrAttendance,hrContracts,hrEmployees,hrLoans,hrPayrollApprove,hrPayrollManage,hrPayrollView,hrSalaryManage,hrSalaryView server=open",
    "self-service punch screen: signs in with its own PIN token",
  ],
  "mobile/punch feature": [
    "ui=none server=hr",
    "self-service punch screen: signs in with its own PIN token",
  ],
  "accounting/fixed-assets feature": [
    "ui=fixed_assets server=accounting",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "finance/collections feature": [
    "ui=none server=accounting",
    "to be aligned with the server",
  ],
  "finance/collections permission": [
    "ui=open server=any:accounting",
    "to be aligned with the server",
  ],
  "pricing-center feature": [
    "ui=catalog server=pricing",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "updates permission": [
    "ui=any:canManageSettings,settings server=any:canManageSettings",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "manufacturing/components permission": [
    "ui=any:manufacturing server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/boms permission": [
    "ui=any:manufacturing server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/boms/new permission": [
    "ui=any:manufacturing server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/boms/:id/edit permission": [
    "ui=open server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/work-orders permission": [
    "ui=any:manufacturing server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/work-orders/new permission": [
    "ui=any:manufacturing server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/work-centers permission": [
    "ui=open server=any:inventory,products",
    "to be aligned with the server",
  ],
  "manufacturing/settings permission": [
    "ui=any:manufacturing server=any:inventory,products",
    "to be aligned with the server",
  ],
  "driver-mobile permission": [
    "ui=any:deliveryReps server=open",
    "the representative's own screen: the UI asks for the delivery key as well",
  ],
  "van-sales/mobile permission": [
    "ui=any:deliveryReps server=open",
    "the representative's own screen: the UI asks for the delivery key as well",
  ],
  "mobile/van-sales permission": [
    "ui=any:deliveryReps server=open",
    "the representative's own screen: the UI asks for the delivery key as well",
  ],
  "import-sales permission": [
    "ui=open server=any:accounting,inventory,purchases,reports",
    "to be aligned with the server",
  ],
  "import/shipments permission": [
    "ui=open server=any:accounting,inventory,purchases,reports",
    "to be aligned with the server",
  ],
  "import-sales/command-center permission": [
    "ui=open server=any:accounting,inventory,purchases,reports",
    "to be aligned with the server",
  ],
  "import-sales/projects permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/china-sourcing permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/shipments permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/shipments/:id permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/compliance permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/customs-brokers permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/container-deposits permission": [
    "ui=open server=any:accounting,inventory,purchases",
    "to be aligned with the server",
  ],
  "import-sales/supplier-credit permission": [
    "ui=open server=any:accounting,purchases",
    "to be aligned with the server",
  ],
  "import-sales/fx-treasury permission": [
    "ui=open server=any:accounting,treasury",
    "to be aligned with the server",
  ],
  "import-sales/approvals permission": [
    "ui=open server=any:accounting,purchases",
    "to be aligned with the server",
  ],
  "import-sales/reconciliation permission": [
    "ui=open server=any:accounting,reports",
    "to be aligned with the server",
  ],
  "import-sales/profit-pool permission": [
    "ui=open server=any:accounting,canViewProfit",
    "to be aligned with the server",
  ],
  "contracting/master-boq permission": [
    "ui=any:contractingBoq,contractingChangeOrders,contractingDailyLogs,contractingInvoices,contractingProjects,contractingSubcontractors server=any:contractingBoq",
    "to be aligned with the server",
  ],
  "contracting permission": [
    "ui=any:contractingBoq,contractingChangeOrders,contractingDailyLogs,contractingInvoices,contractingProjects,contractingSubcontractors server=any:contractingProjects",
    "hub screen: each part inside carries its own key",
  ],
  "contracting/* permission": [
    "ui=any:contractingBoq,contractingChangeOrders,contractingDailyLogs,contractingInvoices,contractingProjects,contractingSubcontractors server=any:contractingProjects",
    "hub screen: each part inside carries its own key",
  ],
};

/** Routes with no explicit, non-null entry in routeFeatureMap. */
export const NO_FEATURE_ENTRY: Record<string, string> = {
  apps: "tenant self-service that no plan may close",
  "apps-store": "tenant self-service that no plan may close",
  mobile: "native hub, each tile carries its own gates",
  "products/categories": "to be aligned with the server",
  "products/:id/edit": "to be aligned with the server",
  sales: "to be aligned with the server",
  "sales/orders/new": "to be aligned with the server",
  "sales-orders-new": "to be aligned with the server",
  "online-orders":
    "the tenant's own order record stays open without the storefront module",
  "sales/subscriptions": "to be aligned with the server",
  crm: "to be aligned with the server",
  "purchases/orders/new": "to be aligned with the server",
  "purchases-orders-new": "to be aligned with the server",
  "inventory/reordering": "to be aligned with the server",
  "inventory/quality": "to be aligned with the server",
  "inventory/packages": "to be aligned with the server",
  "inventory/warehouses-management": "to be aligned with the server",
  "inventory/warehouses/:id": "to be aligned with the server",
  "inventory-reordering": "to be aligned with the server",
  "inventory-packages": "to be aligned with the server",
  "inventory-quality": "to be aligned with the server",
  "inventory/issue-orders": "to be aligned with the server",
  "inventory/counts": "to be aligned with the server",
  "inventory/:section": "to be aligned with the server",
  "suppliers/new-prototype": "to be aligned with the server",
  "reports/pivot-builder": "to be aligned with the server",
  "reports/:section": "to be aligned with the server",
  "pharmacy/clinical-services": "to be aligned with the server",
  "hr/employees": "to be aligned with the server",
  "hr/employees/new": "to be aligned with the server",
  "hr/employees/:id/edit": "to be aligned with the server",
  "hr/employees/:id": "to be aligned with the server",
  "hr/employees/:id/print-contract": "to be aligned with the server",
  "hr/settings": "to be aligned with the server",
  "hr/documents": "to be aligned with the server",
  "hr/loans": "to be aligned with the server",
  "hr/payroll": "to be aligned with the server",
  "hr/attendance": "to be aligned with the server",
  "hr/leaves": "to be aligned with the server",
  "hr/assets": "to be aligned with the server",
  "hr/recruitment": "to be aligned with the server",
  "hr/reports": "to be aligned with the server",
  "hr/mobile-punch": "to be aligned with the server",
  "mobile/punch": "self-service punch screen with its own sign-in",
  "accounting/trial-balance": "to be aligned with the server",
  "accounting/collections": "to be aligned with the server",
  "finance/collections": "to be aligned with the server",
  "accounting/fiscal-years": "to be aligned with the server",
  "accounting/forex": "to be aligned with the server",
  "saas-admin/tenants": "platform tenant only, gated by canAccessPath",
  "saas-admin/offline-releases": "platform tenant only, gated by canAccessPath",
  "saas-admin/plans": "platform tenant only, gated by canAccessPath",
  "saas-admin/diagnostics": "platform tenant only, gated by canAccessPath",
  "saas-admin/seasonal-theme": "platform tenant only, gated by canAccessPath",
  settings: "tenant self-service that no plan may close",
  "settings/overview": "tenant self-service that no plan may close",
  "settings/locations": "tenant self-service that no plan may close",
  "settings/:section": "tenant self-service that no plan may close",
  updates: "tenant self-service that no plan may close",
  "manufacturing/boms/new": "to be aligned with the server",
  "manufacturing/boms/:id/edit": "to be aligned with the server",
  "manufacturing/work-orders/new": "to be aligned with the server",
  "van-sales/management": "to be aligned with the server",
  "import-sales/shipments/:id": "to be aligned with the server",
  "maritime/*": "to be aligned with the server",
  "maritime-freight/*": "to be aligned with the server",
  "contracting/master-boq": "to be aligned with the server",
  "contracting/*": "to be aligned with the server",
};

/** Routes with no explicit, non-null entry in routePermissionMap. */
export const NO_PERMISSION_ENTRY: Record<string, string> = {
  mobile: "native hub, each tile carries its own gates",
  approvals:
    "manager role rule in canAccessPath, as the workflow service requires",
  "products/:id/edit": "to be aligned with the server",
  "sales/orders/new": "to be aligned with the server",
  "sales-orders-new": "to be aligned with the server",
  "tax-dispatcher": "to be aligned with the server",
  "purchases/orders/new": "to be aligned with the server",
  "purchases-orders-new": "to be aligned with the server",
  "inventory/warehouses/:id": "to be aligned with the server",
  "inventory/counts": "to be aligned with the server",
  "inventory/:section": "to be aligned with the server",
  "suppliers/new-prototype": "to be aligned with the server",
  "reports/pivot-builder": "to be aligned with the server",
  "reports/:section": "to be aligned with the server",
  pharmacy: "to be aligned with the server",
  "pharmacy/drugs": "to be aligned with the server",
  "pharmacy/batches": "to be aligned with the server",
  "pharmacy/prescriptions": "to be aligned with the server",
  "pharmacy/shortages": "to be aligned with the server",
  "pharmacy/clinical-services": "to be aligned with the server",
  "hr/employees/:id/print-contract": "to be aligned with the server",
  "hr/mobile-punch": "to be aligned with the server",
  "mobile/punch": "self-service punch screen with its own sign-in",
  "accounting/bank-reconciliation": "to be aligned with the server",
  "accounting/trial-balance": "to be aligned with the server",
  "accounting/collections": "to be aligned with the server",
  "finance/collections": "to be aligned with the server",
  "accounting/fiscal-years": "to be aligned with the server",
  "accounting/forex": "to be aligned with the server",
  "saas-admin/tenants": "platform tenant only, gated by canAccessPath",
  "saas-admin/offline-releases": "platform tenant only, gated by canAccessPath",
  "saas-admin/plans": "platform tenant only, gated by canAccessPath",
  "saas-admin/diagnostics": "platform tenant only, gated by canAccessPath",
  "saas-admin/seasonal-theme": "platform tenant only, gated by canAccessPath",
  "settings/overview": "to be aligned with the server",
  "settings/locations": "to be aligned with the server",
  "settings/:section": "to be aligned with the server",
  "manufacturing/boms/:id/edit": "to be aligned with the server",
  "manufacturing/work-centers": "to be aligned with the server",
  "import-sales": "to be aligned with the server",
  "import/shipments": "to be aligned with the server",
  "import-sales/command-center": "to be aligned with the server",
  "import-sales/projects": "to be aligned with the server",
  "import-sales/china-sourcing": "to be aligned with the server",
  "import-sales/shipments": "to be aligned with the server",
  "import-sales/shipments/:id": "to be aligned with the server",
  "import-sales/compliance": "to be aligned with the server",
  "import-sales/customs-brokers": "to be aligned with the server",
  "import-sales/container-deposits": "to be aligned with the server",
  "import-sales/supplier-credit": "to be aligned with the server",
  "import-sales/fx-treasury": "to be aligned with the server",
  "import-sales/approvals": "to be aligned with the server",
  "import-sales/reconciliation": "to be aligned with the server",
  "import-sales/profit-pool": "to be aligned with the server",
  "maritime/*": "to be aligned with the server",
  "maritime-freight/*": "to be aligned with the server",
  "contracting/master-boq": "to be aligned with the server",
  "contracting/*": "to be aligned with the server",
};

/** Navigation keys whose rule is wider than the rule of the path they open. */
export const NAVIGATION_KEY_PINS: Record<string, string> = {
  "reports-pivot-builder": "to be aligned with the server",
  "accounting-fiscal-years": "to be aligned with the server",
  "accounting-forex": "to be aligned with the server",
  "accounting-trial-balance": "to be aligned with the server",
  "accounting-collections": "to be aligned with the server",
  "accounting-bank-reconciliation": "to be aligned with the server",
  "maritime-dashboard": "to be aligned with the server",
  "maritime-radar": "to be aligned with the server",
  "maritime-audit": "to be aligned with the server",
  "maritime-agents": "to be aligned with the server",
  "maritime-trucking": "to be aligned with the server",
  "maritime-settings": "to be aligned with the server",
  "contracting-tender": "to be aligned with the server",
  "contracting-planning": "to be aligned with the server",
  "contracting-closeout": "to be aligned with the server",
};

/** Routes whose rule names no key in the user permission catalog. */
export const UNGRANTABLE_PERMISSION_ROUTES: readonly string[] = [
  "manufacturing/components",
  "manufacturing/boms",
  "manufacturing/boms/new",
  "manufacturing/work-orders",
  "manufacturing/work-orders/new",
  "manufacturing/settings",
];
