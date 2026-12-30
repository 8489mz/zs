/**
 * INV-CORE4-SAAS-ENTITLEMENT-COVERAGE: every HTTP controller class is
 * classified exactly once — either it carries a class-level
 * @RequireFeature('<code>') gate (enforced by PermissionsGuard, or by
 * FeatureGuard where the controller deliberately has no permission
 * markers), or it is a CORE_BASE_CONTROLLERS entry that must never be
 * plan-gated (health, auth/session, platform administration, tenant
 * self-service settings/users/subscription, public surfaces whose
 * tenant is resolved inside the service, and portal surfaces whose
 * feature is enforced in their token-verification service).
 *
 * The saas-entitlement-coverage spec scans src/**\/*.controller.ts and
 * fails when a class is missing here, when a gated class lacks the
 * literal decorator, or when a core-base class gains one. Adding a
 * controller therefore forces an explicit entitlement decision.
 *
 * Feature codes are plan_features codes. Codes introduced by Core
 * Pack 4 Axis 3 (partners, pricing, returns, treasury, crm, approvals,
 * aiCopilot, ownerAlerts, whatsapp, services, posTerminal,
 * storefrontAdmin) are seeded into
 * features/plan_features by migration 0369, which also backfills a
 * grant override for every pre-existing active/trial tenant so no
 * live screen closes when these gates land. posTerminal/storefrontAdmin
 * are deliberately distinct from the service-level 'pos'/'storefront'
 * entitlements: grandfathering the admin/terminal screens must not
 * silently grant POS sale creation or storefront order entitlement.
 */
export const CONTROLLER_FEATURE_MATRIX: Record<string, string> = {
  // Accounting / finance
  AccountingController: 'accounting',
  ArCollectionsController: 'accounting',
  TreasuryController: 'treasury',
  // Catalog / sales core
  CatalogController: 'catalog',
  AddonsController: 'catalog',
  SalesController: 'sales',
  ReturnsController: 'returns',
  PartnersController: 'partners',
  PricingController: 'pricing',
  PriceListsController: 'pricing',
  QuotationsController: 'sales',
  SalesOrdersController: 'sales',
  PosTerminalController: 'posTerminal',
  CashDrawerController: 'cashDrawer',
  CashierFraudRadarController: 'reports',
  CommercialSubscriptionController: 'sales',
  CustomerInstallmentsController: 'installments',
  DeliveryAggregatorsController: 'deliveryReps',
  ManagerActionsController: 'reports',
  ReportsController: 'reports',
  // Restaurant
  KdsController: 'restaurant',
  KitchenPrintersController: 'restaurant',
  RestaurantAdvancedFnbController: 'restaurant',
  RestaurantFoodWasteController: 'restaurant',
  TableReservationsController: 'restaurant',
  TableServiceCallsController: 'restaurant',
  // Purchases / inventory
  PurchasesController: 'purchases',
  GoodsReceiptController: 'purchases',
  PurchaseOrdersController: 'purchases',
  PurchaseRfqsController: 'purchases',
  InventoryController: 'inventory',
  QualityAssuranceController: 'inventory',
  ReorderingRulesController: 'inventory',
  WarehouseBinsController: 'inventory',
  WarehousePackagesController: 'inventory',
  // Verticals / modules
  ContractingAdminController: 'contracting',
  ContractingAssuranceController: 'contracting',
  ContractingCoreController: 'contracting',
  ContractingExecutionController: 'contracting',
  ContractingFieldController: 'contracting',
  ContractingFinanceController: 'contracting',
  ContractingPlanningController: 'contracting',
  MaritimeFreightController: 'maritime_freight',
  ManufacturingController: 'manufacturing',
  PharmacyController: 'pharmacy',
  MaintenanceController: 'maintenance',
  TradeInController: 'maintenance',
  ImportSalesController: 'import',
  ServicesController: 'services',
  CrmController: 'crm',
  ApprovalWorkflowController: 'approvals',
  AiCopilotController: 'aiCopilot',
  // HR (admin surfaces; portals enforce 'hr' in their token service)
  HrController: 'hr',
  BiometricAttendanceController: 'hr',
  EndOfServiceController: 'hr',
  RecruitmentAtsController: 'hr',
  MobileAttendanceController: 'hr',
  // Delivery / shipping integrations
  DeliveryRepsController: 'deliveryReps',
  VanReportsController: 'deliveryReps',
  VanSalesAdminController: 'deliveryReps',
  VanDiscountOtpController: 'deliveryReps',
  BostaController: 'deliveryReps',
  GccShippingController: 'deliveryReps',
  // Storefront merchant + marketplaces (public storefront is core-base:
  // its tenant is resolved by slug and entitlement + operational
  // status are asserted in the service, never by session plan)
  StorefrontMerchantController: 'storefrontAdmin',
  MarketplaceSyncController: 'storefrontAdmin',
  // Tax
  EtaInvoicesController: 'taxIntegration',
  TaxSettingsController: 'taxIntegration',
  ZatcaController: 'taxIntegration',
  VatDeclarationController: 'vat_declaration',
  // Messaging / alerts / import
  OwnerAlertsController: 'ownerAlerts',
  WhatsAppGatewayController: 'whatsapp',
  DailyDigestController: 'whatsapp',
  SettingsImportController: 'import',
};

/**
 * Controllers that must stay reachable regardless of plan: locking
 * these behind a feature would lock the tenant out of login, settings,
 * users, subscription renewal, data portability, or platform support,
 * and public/portal surfaces have no session plan to gate on (their
 * tenant entitlement/operational checks live in their services).
 */
export const CORE_BASE_CONTROLLERS: ReadonlySet<string> = new Set([
  // Health / runtime / diagnostics
  'HealthController',
  'RuntimeHealthController',
  'LogsController',
  'IdempotencyController',
  'TamperAuditController',
  // Auth / activation / public signup
  'SessionsController',
  'ActivationController',
  'PublicController',
  // Platform administration (super-admin only, never tenant plan)
  'SaasAdminController',
  'DeveloperController',
  'SaasDiagnosticsController',
  'SettingsAdminController',
  'OfflineReleasesAdminController',
  // Tenant self-service that must never close
  'SettingsController',
  'BranchesController',
  'UsersController',
  'TenantSubscriptionController',
  'SettingsBackupController',
  'SettingsSupportController',
  'TenantTransferController',
  'OfflineUpdatesPublicController',
  'OfflineUpdatesProtectedController',
  // Public surfaces: tenant resolved in-service; operational status
  // and entitlement asserted there (assertTenantOperational)
  'StorefrontPublicController',
  'MaritimePublicTrackingController',
  'OwnerAlertsWebhookController',
  'WhatsAppPublicWebhookController',
  'BiometricAdmsWebhookController',
  'BiometricMultiBrandWebhookController',
  // Portal surfaces: feature enforced in token verification
  // (deliveryReps / hr / maritime_freight), not by session guard
  'DriverPortalController',
  'VanSalesController',
  'EmployeePortalController',
  'MaritimeCustomerPortalController',
]);

/** Every distinct feature code the matrix gates on. */
export const CONTROLLER_FEATURE_CODES: readonly string[] = [
  ...new Set(Object.values(CONTROLLER_FEATURE_MATRIX)),
].sort();
