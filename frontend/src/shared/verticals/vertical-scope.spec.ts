import { describe, it, expect } from 'vitest';
import { resolveCurrentVertical, isRouteAllowedInVertical } from './vertical-scope';
import { getMobileBottomNavConfig } from './vertical-scope/get-mobile-bottom-nav-config';
import { getMobileQuickActionsConfig } from './vertical-scope/get-mobile-quick-actions-config';

describe('Vertical Scope & Enterprise Isolation Constitution', () => {
  it('resolves retail_general when activityType is retail or retail_general even if businessName contains contracting words', () => {
    const tenant = {
      id: 'demo-mohandes',
      slug: 'almohandes',
      businessName: 'المهندس للمقاولات والاستشارات الهندسية',
      activityType: 'retail',
    };
    const vertical = resolveCurrentVertical(tenant);
    expect(vertical).toBe('retail_general');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, 'pos')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/sales')).toBe(true);
  });

  it('resolves contracting and strictly hides retail POS when activityType is contracting', () => {
    const tenant = {
      id: 'contracting-co',
      slug: 'binaa',
      businessName: 'شركة البناء والتشييد',
      activityType: 'contracting',
    };
    const vertical = resolveCurrentVertical(tenant);
    expect(vertical).toBe('contracting');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'cash-drawer')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/contracting/projects')).toBe(true);
  });

  it('resolves maritime and strictly hides retail POS, retail sales, retail quotes, and general purchases when activityType is maritime', () => {
    const tenant = {
      id: 'maritime-co',
      slug: 'blue-ocean',
      businessName: 'بلو أوشن للخدمات اللوجستية',
      activityType: 'maritime',
    };
    const vertical = resolveCurrentVertical(tenant);
    expect(vertical).toBe('maritime');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/sales')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'sales')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/quotations')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'quotations')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/purchases')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/purchases/rfqs')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/maritime/jobs')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/customers')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/suppliers')).toBe(true);
  });

  it('resolves wholesale_van and hides retail POS while enabling van sales', () => {
    const tenant = {
      id: 'dist-co',
      slug: 'fast-dist',
      businessName: 'البركة للتوزيع وتجارة الجملة',
      activityType: 'wholesale_van',
    };
    const vertical = resolveCurrentVertical(tenant);
    expect(vertical).toBe('wholesale_van');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/van-sales/admin')).toBe(true);
    // P10 (INV-VAN-GENERAL-FEATURE-OVERRIDES): a super-admin 'pos'
    // override lifts the route (incl. nested pos/...); an unrelated
    // grant does not.
    expect(isRouteAllowedInVertical(vertical, '/pos', undefined, ['pos'])).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/pos/new', undefined, ['pos'])).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/pos', undefined, ['cashDrawer'])).toBe(false);
  });

  it('P10: a super-admin override lifts pos and cash-drawer on warehousing', () => {
    const tenant = {
      id: 'wh-1',
      slug: 'wh-1',
      businessName: 'مخازن البركة',
      activityType: 'warehousing',
    };
    const vertical = resolveCurrentVertical(tenant);
    expect(vertical).toBe('warehousing');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/pos', undefined, ['pos'])).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer', undefined, ['cashDrawer'])).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer', undefined, ['pos'])).toBe(false);
  });

  it('retail + maritime key: activity and POS unchanged, maritime suite opens as an add-on', () => {
    const tenant = {
      id: 'default',
      slug: 'almhnds',
      businessName: 'النظام الأساسي',
      activityType: 'retail_general',
    };
    const settings = {
      maritimeFreightModuleEnabled: true,
      businessIndustry: 'general',
      posModuleEnabled: true,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('retail_general');
    expect(isRouteAllowedInVertical(vertical, '/maritime/jobs', settings)).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/pos', settings)).toBe(true);
    // Key off: the add-on suite closes, the shop does not move.
    const off = { ...settings, maritimeFreightModuleEnabled: false };
    expect(isRouteAllowedInVertical(vertical, '/maritime/jobs', off)).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/pos', off)).toBe(true);
    // Contracting key behaves the same way.
    const contractingOn = { ...settings, maritimeFreightModuleEnabled: false, contractingModuleEnabled: true };
    expect(resolveCurrentVertical(tenant, contractingOn)).toBe('retail_general');
    expect(isRouteAllowedInVertical(vertical, '/contracting/projects', contractingOn)).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/pos', contractingOn)).toBe(true);
  });

  it('resolves wholesale_van even when tenant has omnichannel plan with manufacturing feature', () => {
    const tenant = {
      id: 'blue-dolphin',
      slug: 'blue-dolphin',
      businessName: 'بلو دولفين',
      activityType: 'wholesale_van',
      features: ['manufacturing', 'accounting', 'deliveryReps', 'sales', 'inventory', 'purchases'],
    };
    const settings = {
      businessIndustry: 'wholesale_van',
      manufacturingModuleEnabled: false,
      deliveryFleetModuleEnabled: true,
      posModuleEnabled: false,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('wholesale_van');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/van-sales/admin')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/manufacturing/work-orders')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/contracting/projects')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/maritime/jobs')).toBe(false);
  });

  it('strictly resolves retail_general and enables POS for retail tenant even if servicesModuleEnabled is true', () => {
    const tenant = {
      id: 'almhnds',
      slug: 'almhnds',
      businessName: 'المهندس',
      activityType: 'retail',
      features: ['sales', 'purchases', 'inventory', 'pos', 'accounting'],
    };
    const settings = {
      businessIndustry: 'retail',
      servicesModuleEnabled: true, // simulated legacy plan leak
      posModuleEnabled: true,
      inventoryModuleEnabled: true,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('retail_general');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, 'pos')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/sales')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/inventory')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/products')).toBe(true);
  });

  it('INV-POS-RETAIL-FEATURE-GATE: retail tenants carry pos in the explicit features list, so /pos stays open; a list without pos closes it', () => {
    // The backend builds the session features list from the industry
    // profile defaults (resolvePillarScopedFeatures): every retail
    // profile defaults 'pos' in, while services / wholesale_van /
    // warehousing delete it unless a super-admin grants it explicitly.
    // The negative half below must stay strict: if the sidebar showed
    // POS for a tenant whose list lacks 'pos', the backend sale gate
    // would still refuse the sale (403).
    const retailWithPos = ['sales', 'catalog', 'sessions', 'cashDrawer', 'pos'];
    const retailWithoutPos = ['sales', 'catalog', 'sessions', 'cashDrawer'];
    expect(isRouteAllowedInVertical('retail_general', '/pos', undefined, retailWithPos)).toBe(true);
    expect(isRouteAllowedInVertical('retail_general', '/pos', undefined, retailWithoutPos)).toBe(false);
    expect(isRouteAllowedInVertical('retail_general', '/cash-drawer', undefined, retailWithPos)).toBe(true);
    expect(isRouteAllowedInVertical('services', '/pos', undefined, ['catalog', 'sales', 'customers', 'treasury', 'accounting', 'reports'])).toBe(false);
    expect(isRouteAllowedInVertical('wholesale_van', '/pos', undefined, ['catalog', 'products', 'sales', 'inventory', 'purchases', 'suppliers', 'customers', 'deliveryReps', 'vanSales', 'pricing', 'treasury', 'reports'])).toBe(false);
    expect(isRouteAllowedInVertical('warehousing', '/pos', undefined, ['catalog', 'products', 'inventory', 'purchases', 'suppliers', 'customers', 'sales', 'pricing', 'treasury', 'reports'])).toBe(false);
  });

  it('resolves services only when activityType is explicitly services or consulting and no POS entitlement exists', () => {
    const tenant = {
      id: 'consulting-pro',
      slug: 'consulting-pro',
      businessName: 'استشارات هندسية وإدارية',
      activityType: 'services',
      features: ['services', 'accounting', 'crm'],
    };
    const settings = {
      businessIndustry: 'services',
      servicesModuleEnabled: true,
      posModuleEnabled: false,
      inventoryModuleEnabled: false,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('services');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/sales')).toBe(true);
  });

  it('guarantees tenant almhnds always resolves to retail_general even if settings have services', () => {
    const tenant = {
      id: 'almhnds',
      slug: 'almhnds',
      businessName: 'المهندس',
      activityType: 'services',
      features: ['sales', 'pos', 'cashDrawer'],
    };
    const settings = {
      businessIndustry: 'services',
      activityType: 'services',
      servicesModuleEnabled: true,
      posModuleEnabled: false,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('retail_general');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(true);
  });

  it('resolves warehousing for tenant almhnds when activityType is warehousing and hides POS', () => {
    const tenant = {
      id: 'default',
      slug: 'almhnds',
      businessName: 'مستودعات المهندس للخدمات اللوجستية',
      activityType: 'warehousing',
    };
    const settings = {
      businessIndustry: 'warehousing',
      activityType: 'warehousing',
      posModuleEnabled: false,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('warehousing');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer')).toBe(false);
    // INV-STOREFRONT-ORDERS: the recorded-orders list stays reachable even for a
    // warehousing tenant, so an admin can see orders recorded while the storefront
    // was on; the store itself stays out of this vertical.
    expect(isRouteAllowedInVertical(vertical, '/online-orders')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/inventory-warehouses')).toBe(true);
  });

  it('guarantees any tenant with POS feature never resolves to services', () => {
    const tenant = {
      id: 'retail-shop-1',
      slug: 'retail-shop-1',
      businessName: 'محل تجزئة',
      activityType: 'services',
      features: ['pos', 'sales'],
    };
    const settings = {
      businessIndustry: 'services',
      activityType: 'services',
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('retail_general');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(true);
  });

  it('resolves warehousing and strictly isolates inventory/transfers while hiding POS and retail routes', () => {
    const tenant = {
      id: 'logistics-hub',
      slug: 'logistics-hub',
      businessName: 'مستودعات الإمداد السريع للتخزين والتحويلات',
      activityType: 'warehousing',
      features: ['inventory', 'purchases', 'sales', 'accounting'],
    };
    const settings = {
      businessIndustry: 'warehousing',
      activityType: 'warehousing',
      posModuleEnabled: false,
      inventoryModuleEnabled: true,
      purchasesModuleEnabled: true,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('warehousing');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer')).toBe(false);
    // INV-STOREFRONT-ORDERS: same recorded-orders carve-out as above.
    expect(isRouteAllowedInVertical(vertical, '/online-orders')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/kds')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/displays')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/inventory')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/inventory-warehouses')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/inventory-issue-orders')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/products')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/purchases')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/sales')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/customers')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/suppliers')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/accounting/journal-entries')).toBe(true);
  });

  it('resolves services and strictly hides physical inventory, warehouses, and POS', () => {
    const tenant = {
      id: 'consulting-office',
      slug: 'consulting-office',
      businessName: 'مكتب الخبراء للاستشارات',
      activityType: 'services',
      features: ['sales', 'customers', 'treasury', 'accounting'],
    };
    const settings = {
      businessIndustry: 'services',
      activityType: 'services',
      posModuleEnabled: false,
    };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('services');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/inventory')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/products')).toBe(false);
    expect(isRouteAllowedInVertical(vertical, '/sales')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/customers')).toBe(true);
  });

  it('resolves import_export and allows POS and cash-drawer by default, but respects posModuleEnabled false', () => {
    const tenant = {
      id: 'import-co',
      slug: 'import-co',
      businessName: 'الشرق للاستيراد والتجارة الدولية',
      activityType: 'import_export',
    };
    const vertical = resolveCurrentVertical(tenant);
    expect(vertical).toBe('import_export');
    expect(isRouteAllowedInVertical(vertical, '/pos')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, 'pos')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/cash-drawer')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, 'cash-drawer')).toBe(true);
    expect(isRouteAllowedInVertical(vertical, '/import/shipments')).toBe(true);

    // If posModuleEnabled is explicitly disabled in settings
    expect(isRouteAllowedInVertical(vertical, '/pos', { posModuleEnabled: false })).toBe(false);
    expect(isRouteAllowedInVertical(vertical, 'cash-drawer', { posModuleEnabled: false })).toBe(false);
  });
});

describe('visibility batch 3: activity is not a module key (route matrix)', () => {
  const retailTenant = { id: 'r1', slug: 'r1', businessName: 'محل', activityType: 'retail_general' };

  it('retail core unchanged; module-off suites closed, add-on module on opens', () => {
    const off = { businessIndustry: 'retail_general', posModuleEnabled: true };
    const vertical = resolveCurrentVertical(retailTenant, off);
    expect(vertical).toBe('retail_general');
    for (const core of ['/pos', '/cash-drawer', '/sales', '/products', '/inventory', '/customers', '/delivery-reps', '/driver-mobile', '/online-orders', '/settings', '/signage', '/displays']) {
      expect(isRouteAllowedInVertical(vertical, core, off)).toBe(true);
    }
    for (const suite of ['/pharmacy/drugs', '/maintenance', '/trade-in', '/imei-history', '/kds', '/product-modifiers', '/manufacturing/work-orders', '/import/shipments', '/maritime/jobs', '/contracting/projects', '/van-sales/admin', '/inventory/van-sales/reports']) {
      expect(isRouteAllowedInVertical(vertical, suite, off)).toBe(false);
    }
    const on = {
      ...off,
      enablePharmacyModule: true,
      enableMobileStoreFeatures: true,
      restaurantModuleEnabled: true,
      manufacturingModuleEnabled: true,
      importModuleEnabled: true,
      maritimeFreightModuleEnabled: true,
      contractingModuleEnabled: true,
      vanSalesModuleEnabled: true,
    };
    for (const suite of ['/pharmacy/drugs', '/maintenance', '/trade-in', '/imei-history', '/displays', '/kds', '/product-modifiers', '/manufacturing/work-orders', '/import/shipments', '/maritime/jobs', '/contracting/projects', '/van-sales/admin', '/inventory/van-sales/reports']) {
      expect(isRouteAllowedInVertical(vertical, suite, on)).toBe(true);
    }
    // Legacy pharmacy key spelling opens the suite read-only.
    expect(isRouteAllowedInVertical(vertical, '/pharmacy/drugs', { ...off, pharmacyModuleEnabled: true })).toBe(true);
  });

  it('before settings load: core legacy, deep suites fail closed, home suite open', () => {
    expect(isRouteAllowedInVertical('retail_general', '/pos')).toBe(true);
    expect(isRouteAllowedInVertical('retail_general', '/sales')).toBe(true);
    expect(isRouteAllowedInVertical('retail_general', '/pharmacy/drugs')).toBe(false);
    expect(isRouteAllowedInVertical('retail_general', '/maritime/jobs')).toBe(false);
    expect(isRouteAllowedInVertical('retail_general', '/van-sales/admin')).toBe(false);
    expect(isRouteAllowedInVertical('pharmacy', '/pharmacy/drugs')).toBe(true);
    expect(isRouteAllowedInVertical('maritime', '/maritime/jobs')).toBe(true);
    expect(isRouteAllowedInVertical('wholesale_van', '/van-sales/admin')).toBe(true);
    expect(isRouteAllowedInVertical('restaurant', '/kds')).toBe(true);
    expect(isRouteAllowedInVertical('maintenance', '/maintenance')).toBe(true);
  });

  it('restaurant: displays/modifiers open at home, other suites need their add-on', () => {
    const tenant = { id: 'rest', slug: 'rest', businessName: 'مطعم النور', activityType: 'restaurant' };
    const settings = { businessIndustry: 'restaurant', posModuleEnabled: true };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('restaurant');
    for (const route of ['/pos', '/displays', '/kds', '/signage', '/product-modifiers', '/delivery-reps', '/online-orders']) {
      expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(true);
    }
    for (const route of ['/pharmacy/drugs', '/maintenance', '/maritime/jobs', '/contracting/projects', '/import/shipments']) {
      expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(false);
    }
    expect(isRouteAllowedInVertical(vertical, '/pharmacy/drugs', { ...settings, enablePharmacyModule: true })).toBe(true);
  });

  it('pharmacy: own screens open at home even with the module switch off', () => {
    const tenant = { id: 'ph', slug: 'ph', businessName: 'صيدلية الشفا', activityType: 'pharmacy' };
    const settings = { businessIndustry: 'pharmacy', posModuleEnabled: true, enablePharmacyModule: false };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('pharmacy');
    for (const route of ['/pos', '/pharmacy', '/pharmacy/drugs', '/pharmacy/prescriptions', '/delivery-reps', '/online-orders', '/displays', '/signage']) {
      expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(true);
    }
    for (const route of ['/kds', '/maintenance', '/trade-in']) {
      expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(false);
    }
    expect(isRouteAllowedInVertical(vertical, '/maintenance', { ...settings, enableMobileStoreFeatures: true })).toBe(true);
  });

  it('maintenance: own screens open at home, restaurant/pharmacy suites gated', () => {
    const tenant = { id: 'mt', slug: 'mt', businessName: 'صيانة موبايل', activityType: 'maintenance' };
    const settings = { businessIndustry: 'maintenance', posModuleEnabled: true, enableMobileStoreFeatures: false };
    const vertical = resolveCurrentVertical(tenant, settings);
    expect(vertical).toBe('maintenance');
    for (const route of ['/pos', '/maintenance', '/trade-in', '/imei-history', '/delivery-reps', '/displays', '/signage']) {
      expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(true);
    }
    for (const route of ['/kds', '/pharmacy/drugs']) {
      expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(false);
    }
    expect(isRouteAllowedInVertical(vertical, '/pharmacy/drugs', { ...settings, enablePharmacyModule: true })).toBe(true);
  });

  it('dedicated maritime/contracting: POS closed, own suite open, delivery family closed', () => {
    for (const [activity, suite] of [['maritime', '/maritime/jobs'], ['contracting', '/contracting/projects']] as const) {
      const tenant = { id: activity, slug: activity, businessName: activity, activityType: activity };
      const settings = { businessIndustry: activity, posModuleEnabled: false };
      const vertical = resolveCurrentVertical(tenant, settings);
      expect(vertical).toBe(activity);
      expect(isRouteAllowedInVertical(vertical, suite, settings)).toBe(true);
      expect(isRouteAllowedInVertical(vertical, '/pos', settings)).toBe(false);
      for (const route of ['/delivery-reps', '/driver-mobile', '/van-sales-mobile', '/van-sales-reports', '/van-sales/admin']) {
        expect(isRouteAllowedInVertical(vertical, route, settings)).toBe(false);
      }
      expect(isRouteAllowedInVertical(vertical, '/online-orders', settings)).toBe(true);
      expect(isRouteAllowedInVertical(vertical, '/settings', settings)).toBe(true);
    }
  });

  it('manufacturing: delivery family closed, own suite open at home', () => {
    const settings = { businessIndustry: 'manufacturing', posModuleEnabled: false, manufacturingModuleEnabled: false };
    expect(isRouteAllowedInVertical('manufacturing', '/manufacturing/work-orders', settings)).toBe(true);
    for (const route of ['/delivery-reps', '/driver-mobile', '/van-sales-mobile', '/van-sales-reports', '/van-sales/admin', '/pos']) {
      expect(isRouteAllowedInVertical('manufacturing', route, settings)).toBe(false);
    }
  });

  it('wholesale_van: POS closed, P10 grant opens it, van admin/reports open at home', () => {
    const settings = { businessIndustry: 'wholesale_van', posModuleEnabled: false };
    expect(isRouteAllowedInVertical('wholesale_van', '/pos', settings)).toBe(false);
    expect(isRouteAllowedInVertical('wholesale_van', '/pos', settings, ['pos'])).toBe(true);
    expect(isRouteAllowedInVertical('wholesale_van', '/van-sales/admin', settings)).toBe(true);
    expect(isRouteAllowedInVertical('wholesale_van', '/inventory/van-sales/reports', settings)).toBe(true);
    expect(isRouteAllowedInVertical('wholesale_van', '/delivery-reps', settings)).toBe(true);
  });

  it('pos module off closes pos/cash-drawer unless granted', () => {
    const settings = { businessIndustry: 'retail_general', posModuleEnabled: false };
    expect(isRouteAllowedInVertical('retail_general', '/pos', settings)).toBe(false);
    expect(isRouteAllowedInVertical('retail_general', '/cash-drawer', settings)).toBe(false);
    expect(isRouteAllowedInVertical('retail_general', '/pos', settings, ['pos'])).toBe(true);
    expect(isRouteAllowedInVertical('retail_general', '/cash-drawer', settings, ['cashDrawer'])).toBe(true);
  });

  it('shop-name guessing only when activity is empty, with token traps', () => {
    // Recorded activity wins over the name, always.
    expect(resolveCurrentVertical({ businessName: 'مطعم النور', activityType: 'retail_general' })).toBe('retail_general');
    expect(resolveCurrentVertical({ businessName: 'مطعم النور', activityType: 'unknown_activity_xyz' })).toBe('retail_general');
    // Empty activity: the fallback still runs.
    expect(resolveCurrentVertical({ businessName: 'مطعم النور', activityType: '' })).toBe('restaurant');
    expect(resolveCurrentVertical({ businessName: 'مطاعم الشام', activityType: null })).toBe('restaurant');
    // A derived generic pillar is not a recorded activity.
    expect(resolveCurrentVertical({ businessName: 'مطعم النور', activityType: null, pillar: 'commerce' })).toBe('restaurant');
    expect(resolveCurrentVertical({ businessName: 'توزيع فان البركة', activityType: null })).toBe('wholesale_van');
    expect(resolveCurrentVertical({ businessName: 'تجارة جملة', activityType: null })).toBe('wholesale_van');
    // Traps: the letters inside a longer word guess nothing.
    expect(resolveCurrentVertical({ businessName: 'فانوس رمضان', activityType: null })).toBe('retail_general');
    expect(resolveCurrentVertical({ businessName: 'فانيليا للحلويات', activityType: null })).toBe('retail_general');
    expect(resolveCurrentVertical({ businessName: 'إيفان للملابس', activityType: null })).toBe('retail_general');
    expect(resolveCurrentVertical({ businessName: 'جمل الصحراء', activityType: null })).toBe('retail_general');
  });
});


describe('visibility batch 4: dead mobile entries', () => {
  it('maritime bottom nav secondary opens quotations, never the blocked sales list', () => {
    const config = getMobileBottomNavConfig('maritime' as any);
    expect(config.secondary.to).toBe('/maritime/quotations');
    expect(isRouteAllowedInVertical('maritime' as any, config.secondary.to)).toBe(true);
  });

  it('quick actions keep ?action=new only where a layout honours it', () => {
    const maritime = getMobileQuickActionsConfig('maritime' as any).map((a: any) => a.to);
    expect(maritime).toContain('/maritime/inquiries?action=new');
    expect(maritime).toContain('/maritime/jobs?action=new');
    expect(maritime).toContain('/maritime/quotations');
    const contracting = getMobileQuickActionsConfig('contracting' as any).map((a: any) => a.to);
    expect(contracting).toContain('/contracting/projects?action=new');
    expect(contracting).toContain('/contracting/invoices');
    expect(contracting).toContain('/contracting/daily-logs');
    expect(contracting).toContain('/contracting/change-orders');
  });
});
