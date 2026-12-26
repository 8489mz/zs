import type { BusinessVertical } from './vertical-scope.types';

function normalizeKey(target: string): string {
  const trimmed = String(target || '').trim();
  if (!trimmed || trimmed === '/') return '/';
  return trimmed.replace(/^\//, '').replace(/\/$/, '') || '/';
}

function isFlagActive(val: any): boolean {
  return val === true || val === 'true' || val === 1 || val === '1';
}

function matchesBase(key: string, bases: string[]): boolean {
  return bases.some((base) => key === base || key.startsWith(`${base}/`) || key.startsWith(`${base}-`));
}

type ModuleGate = {
  bases: string[];
  // The tenant's own activity vertical: its suite stays open even
  // when the module switch is missing/false (dedicated tenants are
  // not add-on tenants), including before settings have loaded.
  home: BusinessVertical[];
  enabled: (settings: any, vertical: BusinessVertical) => boolean;
  // Deep-suite routes wait for the settings snapshot on a cold deep
  // link instead of bouncing; core routes never wait.
  deepSuite: boolean;
};

/*
 * Module gate table, evaluated before the vertical switch so route,
 * sidebar and search agree: a suite whose module switch is off is
 * closed everywhere, and an add-on module switched on (with its plan
 * feature, checked by the caller) opens its suite on a commerce
 * tenant. Before settings load (settings undefined) every deep-suite
 * gate fails closed except the home vertical; core routes keep
 * legacy behaviour. Signage stays a retail screen (open on retail
 * and restaurant, closed by the switch elsewhere).
 */
const MODULE_GATES: ModuleGate[] = [
  {
    bases: ['pharmacy'],
    home: ['pharmacy'],
    // Legacy spelling honoured read-only alongside the current key.
    enabled: (settings) => isFlagActive(settings?.enablePharmacyModule) || isFlagActive(settings?.pharmacyModuleEnabled),
    deepSuite: true,
  },
  {
    bases: ['maintenance', 'trade-in', 'imei-history', 'products/imei-history'],
    home: ['maintenance'],
    enabled: (settings) => isFlagActive(settings?.enableMobileStoreFeatures),
    deepSuite: true,
  },
  {
    bases: [
      'kds',
      'product-modifiers',
      'products/modifiers',
      'restaurant',
      'pos/waiter',
      'pos/order-status',
      'pos/kiosk',
      'pos-waiter',
      'pos-order-status',
      'pos-kiosk',
    ],
    home: ['restaurant'],
    enabled: (settings) => isFlagActive(settings?.restaurantModuleEnabled),
    deepSuite: true,
  },
  {
    // The displays portal is open to POS/commerce tenants; only the
    // restaurant tiles inside it stay restaurant-gated.
    bases: ['displays'],
    home: ['restaurant'],
    enabled: (settings, vertical) =>
      ['retail_general', 'restaurant', 'pharmacy', 'maintenance'].includes(vertical) &&
      settings?.posModuleEnabled !== false,
    deepSuite: false,
  },
  {
    bases: ['signage'],
    home: ['restaurant'],
    enabled: (settings, vertical) =>
      ['retail_general', 'restaurant', 'pharmacy', 'maintenance'].includes(vertical) ||
      isFlagActive(settings?.restaurantModuleEnabled),
    deepSuite: false,
  },
  {
    bases: ['manufacturing'],
    home: ['manufacturing'],
    enabled: (settings) => isFlagActive(settings?.manufacturingModuleEnabled),
    deepSuite: true,
  },
  {
    bases: ['import'],
    home: ['import_export'],
    enabled: (settings) => isFlagActive(settings?.importModuleEnabled),
    deepSuite: true,
  },
  {
    bases: ['maritime'],
    home: ['maritime'],
    enabled: (settings) => isFlagActive(settings?.maritimeFreightModuleEnabled),
    deepSuite: true,
  },
  {
    bases: ['contracting'],
    home: ['contracting'],
    enabled: (settings) => isFlagActive(settings?.contractingModuleEnabled),
    deepSuite: true,
  },
  {
    bases: ['van-sales-admin', 'van-sales-reports', 'van-sales/admin', 'van-sales/management', 'inventory/van-sales'],
    home: ['wholesale_van'],
    enabled: (settings, vertical) => vertical === 'wholesale_van' || isFlagActive(settings?.vanSalesModuleEnabled),
    deepSuite: true,
  },
];

export function isDeepSuiteRoute(target: string): boolean {
  const key = normalizeKey(target);
  return MODULE_GATES.some((gate) => gate.deepSuite && matchesBase(key, gate.bases));
}

/**
 * Universal Vertical Isolation Check:
 * Enforces strict boundaries between business models across desktop, mobile, search, and routes.
 */
export function isRouteAllowedInVertical(vertical: BusinessVertical, target: string, settings?: any, grantedFeatures?: string[]): boolean {
  // The hub spelling of the representative's screen follows the same rule as the screen.
  const rawKey = normalizeKey(target);
  const key = rawKey === 'mobile/van-sales' ? 'van-sales/mobile' : rawKey;

  // INV-STOREFRONT-ORDERS: the recorded-orders list is the tenant's own order record,
  // not a storefront feature — every vertical allows it so an admin can always reach
  // orders recorded while the storefront was on. The store itself, its settings and
  // marketplaces stay blocked per vertical below. The page is still permission-gated
  // to 'sales' by the router (routePermissionMap).
  if (key === 'online-orders') {
    return true;
  }

  // Specific settings routes that belong exclusively to retail e-commerce or retail warehouse management
  if (
    key === 'settings/storefront' ||
    key === 'settings/marketplaces' ||
    key === 'settings/locations' ||
    key === 'settings/reference' ||
    key === 'settings/demo-data' ||
    key.startsWith('settings/storefront/') ||
    key.startsWith('settings/marketplaces/') ||
    key.startsWith('settings/locations/') ||
    key.startsWith('settings/reference/') ||
    key.startsWith('settings/demo-data/')
  ) {
    if (vertical === 'maritime') {
      return false;
    }
    if (vertical === 'contracting' && key !== 'settings/reference' && !key.startsWith('settings/reference/')) {
      return false;
    }
    if (key.includes('storefront') || key.includes('marketplaces')) {
      return settings?.storefrontModuleEnabled !== false;
    }
  }

  // Common universal infrastructure routes (always permitted for all verticals).
  // Settings keep their carve-out: module gates never close settings.
  if (
    key === '/' ||
    key === 'dashboard' ||
    key === 'login' ||
    key === 'onboarding' ||
    key === 'settings' ||
    key.startsWith('settings/') ||
    key.startsWith('settings-') ||
    key === 'audit' ||
    key === 'apps' ||
    key.startsWith('saas-admin') ||
    key.startsWith('hr') ||
    key === 'treasury' ||
    key === 'expenses' ||
    key.startsWith('accounting') ||
    key === 'accounts' ||
    key === 'vat-declaration'
  ) {
    return true;
  }

  // Module gate table (see MODULE_GATES). A gate that passes still
  // faces the vertical switch below, so an add-on suite opens only
  // where the tenant's activity allows it.
  for (const gate of MODULE_GATES) {
    if (!matchesBase(key, gate.bases)) continue;
    if (gate.home.includes(vertical)) break;
    if (!gate.enabled(settings, vertical)) return false;
    break;
  }

  // POS / cash drawer: open unless the module switch is explicitly
  // off, except a super-admin feature grant, which lifts the route
  // even where the vertical blocks it below (wholesale_van blocks
  // 'pos'; warehousing / services block 'pos' and 'cash-drawer').
  // grantedFeatures comes from tenant.features, which the backend
  // builds override-aware. A non-empty list lacking the route
  // feature means hidden/excluded, so close the route instead of
  // falling through to the retail default; an empty/missing list
  // keeps the legacy retail default.
  const posRouteFeature =
    key === 'pos' || key.startsWith('pos/') ? 'pos'
    : key === 'cash-drawer' || key.startsWith('cash-drawer/') ? 'cashDrawer'
    : null;
  if (posRouteFeature) {
    if (grantedFeatures && grantedFeatures.length > 0) {
      return grantedFeatures.includes(posRouteFeature);
    }
    if (settings?.posModuleEnabled === false) return false;
  }

  switch (vertical) {
    case 'maritime': {
      // Strictly block retail POS, barcode, pricing center, general retail stock, other verticals
      const blockedKeys = [
        'pos',
        'cash-drawer',
        'online-orders',
        'kds',
        'displays',
        'signage',
        'product-modifiers',
        'pricing-center',
        'products',
        'products/new',
        'product-new',
        'product-categories',
        'products/categories',
        'inventory',
        'inventory-batches',
        'inventory/batches',
        'inventory-warehouses',
        'inventory/warehouses',
        'inventory-bins',
        'inventory/bins',
        'inventory-tree',
        'inventory/tree',
        'inventory-issue-orders',
        'inventory/issue-orders',
        'inventory-issue-order-new',
        'inventory/issue-orders/new',
        'inventory/van-sales',
        'reports-inventory',
        'reports/inventory',
        'delivery-reps',
        'driver-mobile',
        'van-sales-mobile',
        'van-sales-reports',
        'van-sales-admin',
        'van-sales',
        'trade-in',
        'imei-history',
        'maintenance',
        'clothing',
        'sales',
        'sales/invoices',
        'sales-orders',
        'sales/orders',
        'returns',
        'price-lists',
        'sales/price-lists',
        'quotations',
        'purchases-rfqs',
        'purchases/rfqs',
        'purchases-orders',
        'purchases/orders',
        'purchases-reorder',
        'purchases',
        'purchases-new',
        'purchases/new',
        'purchase-returns',
        'reports-sales',
        'reports/sales',
        'reports-purchases',
        'reports/purchases',
        'installments',
        'contracting',
        'pharmacy',
        'manufacturing',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('contracting-') || key.startsWith('contracting/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;
      if (key.startsWith('manufacturing-') || key.startsWith('manufacturing/')) return false;

      return true;
    }

    case 'contracting': {
      const blockedKeys = [
        'pos',
        'cash-drawer',
        'online-orders',
        'kds',
        'displays',
        'signage',
        'product-modifiers',
        'pricing-center',
        'delivery-reps',
        'driver-mobile',
        'van-sales-mobile',
        'van-sales-reports',
        'van-sales-admin',
        'van-sales',
        'trade-in',
        'imei-history',
        'maintenance',
        'clothing',
        'sales-orders',
        'price-lists',
        'maritime',
        'pharmacy',
        'manufacturing',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('maritime-') || key.startsWith('maritime/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;
      if (key.startsWith('manufacturing-') || key.startsWith('manufacturing/')) return false;

      return true;
    }

    case 'wholesale_van': {
      const blockedKeys = [
        'pos',
        'maritime',
        'contracting',
        'kds',
        'displays',
        'signage',
        'pharmacy',
        'manufacturing',
        'maintenance',
        'trade-in',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('maritime-') || key.startsWith('maritime/')) return false;
      if (key.startsWith('contracting-') || key.startsWith('contracting/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;
      if (key.startsWith('manufacturing-') || key.startsWith('manufacturing/')) return false;

      return true;
    }

    case 'warehousing': {
      const blockedKeys = [
        'pos',
        'cash-drawer',
        'storefront',
        'marketplaces',
        'online-orders',
        'kds',
        'displays',
        'signage',
        'product-modifiers',
        'trade-in',
        'imei-history',
        'maintenance',
        'clothing',
        'maritime',
        'contracting',
        'pharmacy',
        'manufacturing',
        'delivery-reps',
        'driver-mobile',
        'van-sales-mobile',
        'van-sales-reports',
        'van-sales-admin',
        'van-sales',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('maritime-') || key.startsWith('maritime/')) return false;
      if (key.startsWith('contracting-') || key.startsWith('contracting/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;
      if (key.startsWith('manufacturing-') || key.startsWith('manufacturing/')) return false;
      if (key.startsWith('van-sales') || key.startsWith('driver-mobile')) return false;

      return true;
    }

    case 'manufacturing': {
      const blockedKeys = [
        'pos',
        'cash-drawer',
        'online-orders',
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
        'clothing',
        'maritime',
        'contracting',
        'pharmacy',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('maritime-') || key.startsWith('maritime/')) return false;
      if (key.startsWith('contracting-') || key.startsWith('contracting/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;

      return true;
    }

    case 'import_export': {
      if ((key === 'pos' || key === 'cash-drawer') && settings?.posModuleEnabled === false) {
        return false;
      }

      const blockedKeys = [
        'online-orders',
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
        'clothing',
        'maritime',
        'contracting',
        'pharmacy',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('maritime-') || key.startsWith('maritime/')) return false;
      if (key.startsWith('contracting-') || key.startsWith('contracting/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;

      return true;
    }

    case 'services': {
      const blockedKeys = [
        'pos',
        'cash-drawer',
        'online-orders',
        'kds',
        'displays',
        'signage',
        'product-modifiers',
        'delivery-reps',
        'driver-mobile',
        'van-sales-mobile',
        'van-sales-reports',
        'van-sales-admin',
        'van-sales',
        'trade-in',
        'imei-history',
        'maintenance',
        'clothing',
        'maritime',
        'contracting',
        'pharmacy',
        'manufacturing',
        'pricing-center',
        'products',
        'products/new',
        'product-categories',
        'products/categories',
        'inventory',
        'inventory-batches',
        'inventory/batches',
        'inventory-warehouses',
        'inventory/warehouses',
        'inventory-bins',
        'inventory-tree',
        'inventory-issue-orders',
        'inventory-issue-order-new',
        'reports-inventory',
        'purchases-reorder',
      ];

      if (blockedKeys.some((b) => key === b || key.startsWith(`${b}/`))) {
        return false;
      }
      if (key.startsWith('maritime-') || key.startsWith('maritime/')) return false;
      if (key.startsWith('contracting-') || key.startsWith('contracting/')) return false;
      if (key.startsWith('pharmacy-') || key.startsWith('pharmacy/')) return false;
      if (key.startsWith('manufacturing-') || key.startsWith('manufacturing/')) return false;

      return true;
    }

    case 'restaurant': {
      // Mirrors the sidebar/search blocks: other suites open only as
      // switched-on add-ons (the module gate above already enforced
      // the switch; these keep the activity boundary explicit).
      if (matchesBase(key, ['pharmacy']) && !isFlagActive(settings?.enablePharmacyModule) && !isFlagActive(settings?.pharmacyModuleEnabled)) return false;
      if (matchesBase(key, ['maintenance', 'trade-in', 'imei-history']) && !isFlagActive(settings?.enableMobileStoreFeatures)) return false;
      if (matchesBase(key, ['maritime']) && !isFlagActive(settings?.maritimeFreightModuleEnabled)) return false;
      if (matchesBase(key, ['contracting']) && !isFlagActive(settings?.contractingModuleEnabled)) return false;
      if (matchesBase(key, ['import']) && !isFlagActive(settings?.importModuleEnabled)) return false;
      return true;
    }

    case 'pharmacy': {
      if (['kds', 'product-modifiers'].some((b) => key === b || key.startsWith(`${b}/`))) return false;
      if (matchesBase(key, ['maintenance', 'trade-in', 'imei-history']) && !isFlagActive(settings?.enableMobileStoreFeatures)) return false;
      if (matchesBase(key, ['maritime']) && !isFlagActive(settings?.maritimeFreightModuleEnabled)) return false;
      if (matchesBase(key, ['contracting']) && !isFlagActive(settings?.contractingModuleEnabled)) return false;
      if (matchesBase(key, ['import']) && !isFlagActive(settings?.importModuleEnabled)) return false;
      return true;
    }

    case 'maintenance': {
      if (['kds', 'product-modifiers'].some((b) => key === b || key.startsWith(`${b}/`))) return false;
      if (matchesBase(key, ['pharmacy']) && !isFlagActive(settings?.enablePharmacyModule) && !isFlagActive(settings?.pharmacyModuleEnabled)) return false;
      if (matchesBase(key, ['maritime']) && !isFlagActive(settings?.maritimeFreightModuleEnabled)) return false;
      if (matchesBase(key, ['contracting']) && !isFlagActive(settings?.contractingModuleEnabled)) return false;
      if (matchesBase(key, ['import']) && !isFlagActive(settings?.importModuleEnabled)) return false;
      return true;
    }

    case 'retail_general':
    default: {
      // Deep suites were decided by the module gate table above:
      // switched-on add-ons open, switched-off suites stay closed.
      return true;
    }
  }
}
