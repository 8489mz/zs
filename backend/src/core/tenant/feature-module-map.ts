/**
 * The one feature-code -> module-switch map. The SaaS plan sync
 * writes switches from it, and the activity-switch path intersects
 * its module patch with it, so a switch can never turn on a paid
 * module the tenant's plan (plus extra features and super-admin
 * overrides) does not grant. Two writers, one map: a feature added
 * here is honoured by both.
 */
export const FEATURE_TO_MODULE_MAP: Record<string, string[]> = {
  sales: ['posModuleEnabled'],
  pos: ['posModuleEnabled'],
  purchases: ['purchasesModuleEnabled'],
  inventory: ['inventoryModuleEnabled'],
  hr: ['hrModuleEnabled'],
  deliveryReps: ['deliveryRepsModuleEnabled', 'deliveryFleetModuleEnabled'],
  vanSales: ['vanSalesModuleEnabled'],
  maintenance: ['enableMobileStoreFeatures'],
  services: ['servicesModuleEnabled'],
  clothing: ['clothingModuleEnabled'],
  restaurant: ['restaurantModuleEnabled', 'posShowCartMeta'],
  accounting: ['enableEnterpriseFeatures'],
  fixed_assets: ['fixedAssetsModuleEnabled'],
  installments: ['installmentsModuleEnabled'],
  taxIntegration: ['taxDeclarationModuleEnabled'],
  vat_declaration: ['taxDeclarationModuleEnabled'],
  manufacturing: ['manufacturingModuleEnabled'],
  import: ['importModuleEnabled'],
  maritime_freight: ['maritimeFreightModuleEnabled'],
  contracting: ['contractingModuleEnabled'],
  pharmacy: ['enablePharmacyModule'],
  storefront: ['storefrontModuleEnabled'],
  weightedBarcode: ['weightedBarcodeEnabled'],
  combo: ['comboModuleEnabled'],
  crm: ['crmModuleEnabled'],
  posShowCartMeta: ['posShowCartMeta'],
  phoneOrders: ['phoneOrdersModuleEnabled'],
  autoParts: ['autoPartsModuleEnabled'],
};

/**
 * Sector-identity features: granted by the activity itself whatever
 * plan level the tenant bought (the same list the plan-feature
 * service treats as core profile defaults). An activity switch may
 * turn these modules on; everything else in the patch must be paid
 * for by the plan, an extra feature, or a super-admin override.
 */
export const IDENTITY_PROFILE_FEATURES = [
  'catalog',
  'products',
  'customers',
  'suppliers',
  'sales',
  'sessions',
  'cashDrawer',
  'pos',
  'contracting',
  'maritime_freight',
  'pharmacy',
  'restaurant',
  'manufacturing',
  'maintenance',
  'services',
  'clothing',
  'import',
  'vanSales',
  'storefront',
  'deliveryReps',
] as const;
