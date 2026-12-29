import { resolveCurrentVertical } from './resolve-current-vertical';
import type { BusinessVertical } from './vertical-scope.types';

export interface PartnerVerticalGates {
  vertical: BusinessVertical;
  showImportFields: boolean;
  showMaritimeFields: boolean;
  showContractingFields: boolean;
  showDistributionFields: boolean;
  showCrmLink: boolean;
}

function isFlagActive(val: unknown): boolean {
  return val === true || val === 'true' || val === 1 || val === '1';
}

const NON_IMPORT_DEDICATED_VERTICALS = new Set<BusinessVertical>([
  'wholesale_van',
  'maritime',
  'contracting',
  'restaurant',
  'pharmacy',
  'services',
  'maintenance',
  'warehousing',
]);

/**
 * Single source of truth for vertical/module-scoped fields inside
 * shared partner screens (Customers, Suppliers, Accounts).
 *
 * Ensures import/USD/factory fields, maritime B/L & freight-portal PIN
 * fields, contracting project/certificate wording, and van-distribution
 * route schedules only appear for tenants whose vertical or explicit
 * plan entitlements actually include those workflows.
 */
export function resolvePartnerVerticalGates(tenant?: any, settings?: any): PartnerVerticalGates {
  const vertical = resolveCurrentVertical(tenant, settings);
  const features: string[] = Array.isArray(tenant?.features) ? tenant.features : [];
  const hasExplicitFeatures = features.length > 0;
  const hasFeature = (key: string) => !hasExplicitFeatures || features.includes(key);

  const showImportFields =
    vertical === 'import_export' ||
    (!NON_IMPORT_DEDICATED_VERTICALS.has(vertical) &&
      isFlagActive(settings?.importModuleEnabled) &&
      hasFeature('import'));

  const showMaritimeFields =
    vertical === 'maritime' ||
    (vertical === 'retail_general' &&
      isFlagActive(settings?.maritimeFreightModuleEnabled) &&
      hasFeature('maritime_freight'));

  const showContractingFields =
    vertical === 'contracting' ||
    (vertical === 'retail_general' &&
      isFlagActive(settings?.contractingModuleEnabled) &&
      hasFeature('contracting'));

  const showDistributionFields =
    vertical === 'wholesale_van' ||
    (vertical === 'retail_general' && isFlagActive(settings?.vanSalesModuleEnabled));

  const isEnterpriseCommerceActive =
    vertical === 'contracting' ||
    vertical === 'maritime' ||
    vertical === 'manufacturing' ||
    vertical === 'import_export' ||
    isFlagActive(settings?.enableEnterpriseFeatures) ||
    features.includes('accounting');

  const showCrmLink =
    vertical === 'maritime' ||
    vertical === 'contracting' ||
    vertical === 'import_export' ||
    vertical === 'manufacturing' ||
    vertical === 'services' ||
    (vertical !== 'wholesale_van' &&
      isEnterpriseCommerceActive &&
      isFlagActive(settings?.crmModuleEnabled) &&
      hasFeature('crm'));

  return {
    vertical,
    showImportFields,
    showMaritimeFields,
    showContractingFields,
    showDistributionFields,
    showCrmLink,
  };
}
