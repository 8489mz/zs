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
  "products/modifiers feature": [
    "ui=restaurant server=catalog",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "sales/price-lists feature": [
    "ui=catalog+pricing server=pricing",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "online-orders feature": [
    "ui=none server=storefrontAdmin",
    "the tenant's own order record stays open: every plan level carries the server feature",
  ],
  "cash-drawer permission": [
    "ui=any:cashDrawer,treasury server=any:accounting,cashDrawer,hr,hrPayroll,hrPayrollManage",
    "management screen: its actions need this key, the list is also read by other screens",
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
  "inventory-bins permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "inventory-warehouses permission": [
    "ui=any:inventory server=open",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "suppliers feature": [
    "ui=partners+purchases server=partners",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "suppliers permission": [
    "ui=any:suppliers server=any:purchases,suppliers",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "suppliers/new-prototype feature": [
    "ui=partners+purchases server=partners",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "suppliers/new-prototype permission": [
    "ui=any:suppliers server=any:purchases,suppliers",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "customers feature": [
    "ui=partners+sales server=partners",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "accounts feature": [
    "ui=accounting+reports server=reports",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "accounts permission": [
    "ui=any:accounts server=any:accounts,reports",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "returns feature": [
    "ui=returns+sales server=returns",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "purchase-returns feature": [
    "ui=purchases+returns server=returns",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "reports/pivot-builder permission": [
    "ui=any:reports server=any:accounting,dashboard,reports,sales",
    "management screen: its actions need this key, the list is also read by other screens",
  ],
  "treasury feature": [
    "ui=treasury server=reports",
    "the movement list also needs reports; recording transfers needs treasury only",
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
    "ui=accounting+fixed_assets server=accounting",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "pricing-center feature": [
    "ui=catalog+pricing server=pricing",
    "the UI also asks for the feature of the activity that owns the screen",
  ],
  "updates permission": [
    "ui=any:canManageSettings,settings server=any:canManageSettings",
    "management screen: its actions need this key, the list is also read by other screens",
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
  "online-orders":
    "the tenant's own order record stays open without the storefront module",
  "mobile/punch": "self-service punch screen with its own sign-in",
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
};

/** Routes with no explicit, non-null entry in routePermissionMap. */
export const NO_PERMISSION_ENTRY: Record<string, string> = {
  mobile: "native hub, each tile carries its own gates",
  approvals:
    "manager role rule in canAccessPath, as the workflow service requires",
  "mobile/punch": "self-service punch screen with its own sign-in",
  "saas-admin/tenants": "platform tenant only, gated by canAccessPath",
  "saas-admin/offline-releases": "platform tenant only, gated by canAccessPath",
  "saas-admin/plans": "platform tenant only, gated by canAccessPath",
  "saas-admin/diagnostics": "platform tenant only, gated by canAccessPath",
  "saas-admin/seasonal-theme": "platform tenant only, gated by canAccessPath",
};

/** Navigation keys whose rule is wider than the rule of the path they open. */
export const NAVIGATION_KEY_PINS: Record<string, string> = {};

/** Routes whose rule names no key in the user permission catalog. */
export const UNGRANTABLE_PERMISSION_ROUTES: readonly string[] = [];
