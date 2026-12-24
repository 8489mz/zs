import {
  canAccessNavigationItem,
  getRoutePermissionRequirement,
  hasAnyPermission,
  isDesktopOfflineApp,
  isPlatformAdmin,
  tenantHasFeature,
} from '@/app/router/access';
import type { NavigationItemDefinition } from '@/app/router/types';
import { resolveCurrentVertical } from '@/shared/verticals/vertical-scope';
import type { AuthTenant, AuthUser } from '@/types/auth';
import type { AppSettings } from '@/types/domain';

export type NavigationVisibilityContext = {
  user: AuthUser | null;
  tenant: AuthTenant | null;
  settings: AppSettings | undefined;
  isEtaActive: boolean;
  totalOnlineOrdersCount: number;
};

/*
 * The ONE visibility decision for a navigation screen, extracted from
 * the sidebar hook so the sidebar, the global search modal and the
 * mobile hub tiles/bottom-nav can never drift apart: a screen the
 * sidebar hides for activity, plan feature, module switch or
 * permission is hidden everywhere, and an entitled group-less screen
 * (approvals, driver, van-mobile, mobile hub) stays findable.
 */
export function isNavigationItemVisible(
  item: NavigationItemDefinition,
  { user, tenant, settings, isEtaActive, totalOnlineOrdersCount }: NavigationVisibilityContext,
): boolean {
    const currentVertical = resolveCurrentVertical(tenant, settings);
    const isContractingVertical = currentVertical === 'contracting';
    const isMaritimeVertical = currentVertical === 'maritime';
    const isRestaurantVertical = currentVertical === 'restaurant';
    const isPharmacyVertical = currentVertical === 'pharmacy';
    const isManufacturingVertical = currentVertical === 'manufacturing';
    const isElectronicsVertical = currentVertical === 'maintenance';
    const isServicesVertical = currentVertical === 'services';
    const isWholesaleVanVertical = currentVertical === 'wholesale_van';
    const isWarehousingVertical = currentVertical === 'warehousing';
    const isImportVertical = currentVertical === 'import_export';
    const isRetailOrMarketVertical = currentVertical === 'retail_general';

    const isPlatformAdminUser = isPlatformAdmin(user);
    const isEnterpriseCommerceActive = isContractingVertical || isMaritimeVertical || isManufacturingVertical || isImportVertical || settings?.enableEnterpriseFeatures === true || Boolean(tenant?.features?.includes('accounting'));

    const hasFeature = (feat: string) => {
      if (isPlatformAdminUser) return true;
      if (feat === 'import' && (isImportVertical || settings?.importModuleEnabled === true)) return true;

      if (feat === 'deliveryReps') return tenantHasFeature('deliveryReps', tenant, user, settings);
      // Identity features resolve through the same helper as the
      // route guard, so sidebar and route never disagree.
      if (feat === 'maintenance' || feat === 'services') return tenantHasFeature(feat, tenant, user, settings);
      // 1. Strict Plan-Tier Entitlement: if tenant has an explicit features payload from the active plan
      if (Array.isArray(tenant?.features) && tenant.features.length > 0 && !isImportVertical) {
        if (['catalog', 'products', 'sales'].includes(feat)) return true;
        return tenant.features.includes(feat);
      }

      // 2. Fallback & Dedicated Vertical Suite Entitlements:
      if (isContractingVertical) {
        const contractingSuiteFeatures = ['contracting', 'crm', 'purchases', 'inventory', 'products', 'suppliers', 'customers', 'accounting', 'hr', 'fixed_assets', 'vat_declaration', 'reports', 'approvals', 'treasury'];
        if (contractingSuiteFeatures.includes(feat)) return true;
      }
      if (isMaritimeVertical) {
        const maritimeSuiteFeatures = ['maritime_freight', 'crm', 'purchases', 'sales', 'suppliers', 'customers', 'accounting', 'hr', 'vat_declaration', 'reports', 'approvals', 'treasury'];
        if (maritimeSuiteFeatures.includes(feat)) return true;
      }
      if (isManufacturingVertical) {
        const manufacturingSuiteFeatures = ['manufacturing', 'crm', 'purchases', 'inventory', 'products', 'suppliers', 'customers', 'sales', 'pricing', 'accounting', 'hr', 'fixed_assets', 'vat_declaration', 'reports', 'approvals', 'treasury'];
        if (manufacturingSuiteFeatures.includes(feat)) return true;
      }
      if (isImportVertical) {
        const importSuiteFeatures = ['import', 'crm', 'purchases', 'inventory', 'products', 'catalog', 'suppliers', 'customers', 'sales', 'pricing', 'accounting', 'hr', 'fixed_assets', 'vat_declaration', 'reports', 'approvals', 'treasury', 'expenses'];
        if (importSuiteFeatures.includes(feat)) return true;
      }
      if (isWholesaleVanVertical) {
        const wholesaleVanSuiteFeatures = ['deliveryReps', 'sales', 'inventory', 'products', 'catalog', 'purchases', 'suppliers', 'customers', 'treasury', 'expenses', 'reports', 'pricing', 'installments'];
        if (wholesaleVanSuiteFeatures.includes(feat)) return true;
      }
      if (isWarehousingVertical) {
        const warehousingSuiteFeatures = ['inventory', 'products', 'catalog', 'purchases', 'suppliers', 'sales', 'customers', 'treasury', 'expenses', 'reports', 'pricing'];
        if (warehousingSuiteFeatures.includes(feat)) return true;
      }
      if (isRetailOrMarketVertical || isRestaurantVertical || isPharmacyVertical || isElectronicsVertical || (!isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isServicesVertical && !isWarehousingVertical)) {
        const commerceRetailSuiteFeatures = ['pos', 'sales', 'inventory', 'products', 'catalog', 'purchases', 'suppliers', 'customers', 'treasury', 'expenses', 'reports', 'pricing', 'installments'];
        if (isEnterpriseCommerceActive) {
          commerceRetailSuiteFeatures.push('accounting', 'crm');
        }
        if (commerceRetailSuiteFeatures.includes(feat)) return true;
      }
      return Boolean(tenant?.features?.includes(feat));
    };

    // F17 (trial problem 29): a feature granted above the mode pattern
    // (P10 super-admin override, visible in tenant.features, which the
    // backend builds override-aware) gets its menu item. The
    // wholesale_van / warehousing blocks below hide pos/cash-drawer
    // unconditionally and run BEFORE the P10-aware gate at the end of
    // this filter, so an override-granted item never rendered even
    // though /pos works by direct URL (getPosAvailability honours the
    // override and the route guard's P10 escape allows it). The direct
    // features checks (not hasFeature) mirror that gate and keep the
    // platform-admin bypass out. posGrantedByOverride is the settings
    // read-path flag for the same 'pos' grant; the drawer has no such
    // flag, so it follows its own 'cashDrawer' grant only.
    const isPosFeatureGranted = settings?.posGrantedByOverride === true || Boolean(tenant?.features?.includes('pos'));
    const isCashDrawerFeatureGranted = Boolean(tenant?.features?.includes('cashDrawer'));
        if (!user) return false;
        const bypassedByPosOverride =
          item.key === 'pos' && settings?.posGrantedByOverride === true;
        if (bypassedByPosOverride) {
          if (!hasAnyPermission(user, getRoutePermissionRequirement(item.key || item.to))) return false;
        } else if (!canAccessNavigationItem(user, item, settings)) {
          return false;
        }
        if (isDesktopOfflineApp() && (item.key === 'saas-admin-tenants' || item.key === 'saas-admin-plans' || item.key?.startsWith('saas-admin'))) return false;
        if (item.key === 'tax-dispatcher' && !isEtaActive) return false;

        // Strict bidirectional vertical isolation:
        if (isContractingVertical) {
          if (['pos', 'cash-drawer', 'kds', 'displays', 'signage', 'product-modifiers', 'delivery-reps', 'driver-mobile', 'van-sales-mobile', 'van-sales-reports', 'van-sales-admin', 'trade-in', 'imei-history', 'maintenance', 'sales', 'returns', 'sales-orders', 'price-lists'].includes(item.key)) return false;
          if (item.key?.startsWith('maritime-') || item.key === 'maritime' || item.key === 'maritime-freight' || item.key?.startsWith('pharmacy-') || item.key?.startsWith('manufacturing-') || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isMaritimeVertical) {
          const maritimeDisallowed = [
            'pos',
            'cash-drawer',
            'kds',
            'displays',
            'signage',
            'product-modifiers',
            'delivery-reps',
            'driver-mobile',
            'van-sales-mobile',
            'van-sales-reports',
            'van-sales-admin',
            'trade-in',
            'imei-history',
            'maintenance',
            'sales',
            'sales-orders',
            'returns',
            'price-lists',
            'quotations',
            'purchases-rfqs',
            'purchases-orders',
            'purchases-reorder',
            'purchases',
            'purchases-new',
            'purchase-returns',
            'reports-sales',
            'reports-purchases',
            'installments',
          ];
          if (settings?.inventoryModuleEnabled !== true) {
            maritimeDisallowed.push('pricing-center', 'products', 'product-categories', 'inventory', 'inventory-batches', 'inventory-warehouses', 'inventory-bins', 'inventory-tree', 'inventory-issue-orders', 'inventory-issue-order-new', 'reports-inventory');
          }
          if (maritimeDisallowed.includes(item.key)) return false;
          if (item.key?.startsWith('contracting-') || item.key === 'contracting' || item.key?.startsWith('pharmacy-') || item.key?.startsWith('manufacturing-') || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isRetailOrMarketVertical) {
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || (item.key?.startsWith('pharmacy-') && settings?.enablePharmacyModule !== true && settings?.pharmacyModuleEnabled !== true) || ((item.key === 'maintenance' || item.key === 'trade-in' || item.key === 'imei-history') && settings?.enableMobileStoreFeatures !== true) || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isRestaurantVertical) {
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || (item.key?.startsWith('pharmacy-') && settings?.enablePharmacyModule !== true && settings?.pharmacyModuleEnabled !== true) || ((item.key === 'maintenance' || item.key === 'trade-in' || item.key === 'imei-history') && settings?.enableMobileStoreFeatures !== true) || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isPharmacyVertical) {
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || item.key === 'kds' || ((item.key === 'maintenance' || item.key === 'trade-in' || item.key === 'imei-history') && settings?.enableMobileStoreFeatures !== true) || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isElectronicsVertical) {
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || (item.key?.startsWith('pharmacy-') && settings?.enablePharmacyModule !== true && settings?.pharmacyModuleEnabled !== true) || item.key === 'kds' || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isManufacturingVertical) {
          if (['pos', 'cash-drawer', 'kds', 'displays', 'signage', 'product-modifiers', 'delivery-reps', 'driver-mobile', 'van-sales-mobile', 'van-sales-reports', 'van-sales-admin', 'trade-in', 'imei-history', 'maintenance', 'clothing'].includes(item.key)) return false;
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || item.key?.startsWith('pharmacy-') || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isImportVertical) {
          if (['kds', 'displays', 'signage', 'product-modifiers', 'delivery-reps', 'trade-in', 'imei-history', 'maintenance'].includes(item.key)) return false;
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || item.key?.startsWith('pharmacy-') || item.key?.startsWith('manufacturing-')) return false;
        }

        if (isServicesVertical) {
          if (['pos', 'cash-drawer', 'kds', 'displays', 'signage', 'product-modifiers', 'products', 'product-categories', 'inventory', 'inventory-batches', 'inventory-warehouses', 'inventory-bins', 'inventory-tree', 'inventory-issue-orders', 'inventory-issue-order-new', 'reports-inventory', 'delivery-reps', 'trade-in', 'imei-history', 'maintenance', 'purchases-reorder'].includes(item.key)) return false;
          if ((item.key?.startsWith('contracting-') && settings?.contractingModuleEnabled !== true) || (item.key?.startsWith('maritime-') && settings?.maritimeFreightModuleEnabled !== true) || item.key?.startsWith('pharmacy-') || item.key?.startsWith('manufacturing-') || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isWholesaleVanVertical) {
          // F17: pos/cash-drawer show when the effective feature set
          // grants them (P10 override); every other key in this list
          // stays hidden for wholesale_van.
          if (item.key === 'pos' && !isPosFeatureGranted) return false;
          if (item.key === 'cash-drawer' && !isCashDrawerFeatureGranted) return false;
          if (['kds', 'displays', 'signage', 'product-modifiers', 'trade-in', 'imei-history', 'maintenance', 'clothing'].includes(item.key)) return false;
          if (item.key?.startsWith('contracting-') || item.key === 'contracting' || item.key?.startsWith('maritime-') || item.key === 'maritime' || item.key?.startsWith('pharmacy-') || item.key?.startsWith('manufacturing-') || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        if (isWarehousingVertical) {
          // F17: same exemption as wholesale_van above.
          if (item.key === 'pos' && !isPosFeatureGranted) return false;
          if (item.key === 'cash-drawer' && !isCashDrawerFeatureGranted) return false;
          if (['kds', 'displays', 'signage', 'product-modifiers', 'trade-in', 'imei-history', 'maintenance', 'clothing', 'delivery-reps', 'van-sales-admin'].includes(item.key)) return false;
          if (item.key?.startsWith('contracting-') || item.key === 'contracting' || item.key?.startsWith('maritime-') || item.key === 'maritime' || item.key?.startsWith('pharmacy-') || item.key?.startsWith('manufacturing-') || (item.key?.startsWith('import-') && settings?.importModuleEnabled !== true)) return false;
        }

        // Feature & Setting gating:
        if (item.key?.startsWith('import-') && !isImportVertical && (settings?.importModuleEnabled !== true || !hasFeature('import'))) return false;
        if ((item.key === 'maintenance' || item.key === 'trade-in' || item.key === 'imei-history') && ((!isElectronicsVertical && settings?.enableMobileStoreFeatures !== true) || !hasFeature('maintenance'))) return false;
        if (item.key?.startsWith('pharmacy-') && ((!isPharmacyVertical && settings?.enablePharmacyModule !== true && settings?.pharmacyModuleEnabled !== true) || !hasFeature('pharmacy'))) return false;
        if (item.key?.startsWith('manufacturing-') && ((!isManufacturingVertical && settings?.manufacturingModuleEnabled !== true) || !hasFeature('manufacturing'))) return false;
        if (item.key === 'services' && (settings?.servicesModuleEnabled !== true || !hasFeature('services'))) return false;
        // INV-STOREFRONT-ORDERS: /online-orders route stays reachable directly (vertical + 'sales' permission)
        // without requiring the Storefront feature on the route itself, while the sidebar menu entry is shown
        // only if the tenant is entitled to 'storefront' OR already has recorded online orders in the database.
        if (item.key === 'online-orders' && !hasFeature('storefront') && totalOnlineOrdersCount <= 0) return false;
        if (item.key === 'installments' && (!hasFeature('installments') || settings?.installmentsModuleEnabled === false)) return false;
        if (item.key === 'vat-declaration' && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && (!hasFeature('vat_declaration') || settings?.taxDeclarationModuleEnabled === false)) return false;
        // Delivery Reps (Retail / Stores / Last-Mile Courier):
        const isDeliveryRepsEnabled = Boolean(
          settings?.deliveryRepsModuleEnabled !== false &&
          (settings?.deliveryRepsModuleEnabled === true || settings?.deliveryFleetModuleEnabled === true || hasFeature('deliveryReps'))
        );
        if (item.key === 'delivery-reps' && (!isDeliveryRepsEnabled || !hasFeature('deliveryReps'))) return false;

        // Van Sales & Field Fleet (Wholesale / FMCG Distribution):
        const isVanSalesEnabled = Boolean(
          settings?.vanSalesModuleEnabled === true ||
          isWholesaleVanVertical ||
          (settings?.deliveryFleetModuleEnabled === true && isWholesaleVanVertical)
        );
        if (item.key === 'van-sales-admin' && (!isVanSalesEnabled || (!hasFeature('deliveryReps') && !isWholesaleVanVertical))) return false;
        if (item.key === 'van-sales-reports' && (!isVanSalesEnabled || (!hasFeature('deliveryReps') && !isWholesaleVanVertical))) return false;
        if (item.key === 'van-sales-mobile' && (!isVanSalesEnabled || (!hasFeature('deliveryReps') && !isWholesaleVanVertical))) return false;
        if (item.key === 'driver-mobile' && (settings?.deliveryRepsModuleEnabled === false || !hasFeature('deliveryReps'))) return false;
        if (item.key === 'kds' && ((!isRestaurantVertical && settings?.restaurantModuleEnabled !== true) || !hasFeature('restaurant'))) return false;
        if (item.key === 'product-modifiers' && ((!isRestaurantVertical && settings?.restaurantModuleEnabled !== true) || !hasFeature('restaurant'))) return false;
        // kds is accessed via the /displays portal - hide it as a direct item.
        // Signage is a retail screen with no feature requirement and no
        // sidebar group, so it stays findable in search for retail tenants;
        // the vertical blocks above still hide it where it does not belong.
        if (item.key === 'kds') return false;
        // displays portal: open to POS tenants (signage + customer
        // display are retail screens; restaurant tiles filter inside)
        if ((item.key === 'displays' || item.key === 'signage') && ((settings?.posModuleEnabled === false && !isPosFeatureGranted) || (!hasFeature('sales') && !hasFeature('pos')))) return false;
        // POS & Retail Sales gating:
        // P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): a super-admin override
        // grant (visible in tenant.features or settings.posGrantedByOverride)
        // opens the item even where the module switch is off or the vertical
        // blocks it; without a grant the old rules stand.
        if (item.key === 'pos' && (settings?.posModuleEnabled === false || isWholesaleVanVertical || isWarehousingVertical) && !isPosFeatureGranted) return false;
        if (item.key === 'cash-drawer' && (settings?.posModuleEnabled === false || isWholesaleVanVertical || isWarehousingVertical) && !isCashDrawerFeatureGranted) return false;
        if ((item.key === 'sales' || item.key === 'returns') && settings?.posModuleEnabled === false && !isWholesaleVanVertical && !isWarehousingVertical && !isImportVertical && !isEnterpriseCommerceActive) return false;
        if (item.key === 'customers' && settings?.posModuleEnabled === false && !isEnterpriseCommerceActive && settings?.installmentsModuleEnabled === false && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && !isWholesaleVanVertical && !isWarehousingVertical) return false;

        // Enterprise Sales gating (CRM, Sales Orders, Price Lists, Quotations):
        if (item.key === 'crm' && !isMaritimeVertical && !isContractingVertical && !isImportVertical && !isManufacturingVertical && !isServicesVertical && (!isEnterpriseCommerceActive || settings?.crmModuleEnabled !== true)) return false;
        if ((item.key === 'sales-orders' || item.key === 'quotations') && !isMaritimeVertical && !isContractingVertical && !isManufacturingVertical && !isImportVertical && !isWarehousingVertical && !isEnterpriseCommerceActive) return false;
        // INV-VAN-PRICE-LIST-WIRING (F8): price lists are a wholesale/
        // van core need (a named list per customer drives the field
        // price), not an enterprise extra — the trial on test10k
        // found "no price list exists anywhere" only because this
        // gate hid the sidebar entry for wholesale_van tenants
        // (the route itself is 'catalog'-gated and reachable, and
        // the customer form already offers the assignment). Van
        // tenants keep the gate off sales-orders/quotations above.
        if (item.key === 'price-lists' && !isMaritimeVertical && !isContractingVertical && !isManufacturingVertical && !isImportVertical && !isWarehousingVertical && !isWholesaleVanVertical && !isEnterpriseCommerceActive) return false;

        // Purchases gating:
        if ((item.key === 'purchases-orders' || item.key === 'purchases-rfqs' || item.key === 'purchases-reorder') && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && !isWarehousingVertical && (!isEnterpriseCommerceActive || settings?.purchasesModuleEnabled === false || (!hasFeature('purchases') && settings?.purchasesModuleEnabled !== true))) return false;
        if ((item.key === 'purchases-new' || item.key === 'purchases' || item.key === 'purchase-returns' || item.key === 'suppliers' || item.key === 'reports-purchases') && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && !isWarehousingVertical && (settings?.purchasesModuleEnabled === false || (settings?.purchasesModuleEnabled !== true && !hasFeature('purchases')))) return false;

        // Inventory warehouse-specific gating:
        if ((item.key === 'inventory-tree' || item.key === 'inventory-bins' || item.key === 'inventory-issue-orders' || item.key === 'inventory-issue-order-new') && !isContractingVertical && !isManufacturingVertical && !isImportVertical && !isWarehousingVertical && !isEnterpriseCommerceActive) return false;
        if ((item.key === 'inventory' || item.key === 'inventory-batches' || item.key === 'inventory-warehouses' || item.key === 'reports-inventory') && !isContractingVertical && !isManufacturingVertical && !isImportVertical && !isWarehousingVertical && (settings?.inventoryModuleEnabled === false || (!hasFeature('inventory') && settings?.inventoryModuleEnabled !== true))) return false;

        // Products catalog gating (products, product-new, product-categories, pricing-center):
        if ((item.key === 'products' || item.key === 'product-new' || item.key === 'product-categories' || item.key === 'pricing-center') && !isContractingVertical && !isManufacturingVertical && !isImportVertical && !isRetailOrMarketVertical && !isRestaurantVertical && !isPharmacyVertical && !isElectronicsVertical && !isWarehousingVertical && !hasFeature('catalog') && !hasFeature('products') && !hasFeature('inventory')) return false;

        // Reports & Dashboard gating:
        if ((item.key?.startsWith('reports-') || item.key === 'audit' || item.key === 'dashboard' || item.key === 'owner-companion' || item.key === 'owner-mobile') && !isImportVertical && !hasFeature('reports')) return false;
        if (item.key === 'reports-balances' && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && !isEnterpriseCommerceActive) return false;

        // HR gating:
        if ((item.key === 'hr' || item.key === 'hr-settlements' || item.key === 'reports-employees') && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && (!hasFeature('hr') || settings?.hrModuleEnabled === false)) return false;

        // Accounting tree & journal gating:
        if ((item.key?.startsWith('accounting-') || item.key === 'accounts') && !isContractingVertical && !isMaritimeVertical && !isManufacturingVertical && !isImportVertical && (!isEnterpriseCommerceActive || !hasFeature('accounting'))) return false;

        // Maritime Freight gating:
        if (item.key?.startsWith('maritime-') && !isMaritimeVertical && (settings?.maritimeFreightModuleEnabled !== true || !hasFeature('maritime_freight'))) return false;

        // Contracting & Construction gating:
        if (item.key?.startsWith('contracting-') && !isContractingVertical && (settings?.contractingModuleEnabled !== true || !hasFeature('contracting'))) return false;

        return true;
}
