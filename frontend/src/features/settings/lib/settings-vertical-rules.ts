import type { AppSettings } from '@/types/domain';
import type { AuthTenant } from '@/types/auth';

/**
 * What the general form's submit forces for the tenant's vertical. The save
 * applies it to the opened snapshot too, so a forced value counts as a change
 * only when the user changed what forces it.
 */
export function classifySubmitVertical(
  values: Record<string, any>,
  tenant: AuthTenant | null | undefined,
  settings: AppSettings | undefined,
) {
  const rawActivity = String(values.businessIndustry || tenant?.activityType || tenant?.pillar || settings?.activityType || tenant?.businessName || settings?.storeName || 'retail_general').trim().toLowerCase();
  return {
    isContractingVertical: rawActivity === 'contracting' || rawActivity === 'construction' || rawActivity === 'مقاولات',
    isMaritimeVertical: rawActivity === 'maritime_freight' || rawActivity === 'maritime' || rawActivity === 'freight' || rawActivity === 'shipping' || rawActivity === 'شحن',
    isManufacturingVertical: rawActivity === 'manufacturing' || rawActivity === 'production' || rawActivity === 'تصنيع' || rawActivity === 'مصنع',
    isServicesVertical: rawActivity === 'services' || rawActivity === 'consulting' || rawActivity === 'استشارات',
    isWholesaleVertical: rawActivity === 'wholesale_van' || rawActivity === 'wholesale' || rawActivity === 'distribution' || rawActivity.includes('توزيع') || rawActivity.includes('فان') || rawActivity.includes('جمل'),
    isWarehousingVertical: rawActivity === 'warehousing' || rawActivity === 'warehouse' || rawActivity === 'wms' || rawActivity.includes('مخازن') || rawActivity.includes('مستودع'),
  };
}

/** Mutates `values`, as the form's submit always has. */
export function applyVerticalSubmitRules(
  values: Record<string, any>,
  tenant: AuthTenant | null | undefined,
  settings: AppSettings | undefined,
): void {
  const vertical = classifySubmitVertical(values, tenant, settings);

  if (vertical.isContractingVertical) {
    Object.assign(values, {
      contractingModuleEnabled: true,
      purchasesModuleEnabled: true,
      inventoryModuleEnabled: true,
      hrModuleEnabled: true,
      enableEnterpriseFeatures: true,
      fixedAssetsModuleEnabled: true,
      taxDeclarationModuleEnabled: true,
      posModuleEnabled: false,
      maritimeFreightModuleEnabled: false,
      manufacturingModuleEnabled: false,
      servicesModuleEnabled: false,
    });
  } else if (vertical.isMaritimeVertical) {
    Object.assign(values, {
      maritimeFreightModuleEnabled: true,
      purchasesModuleEnabled: true,
      hrModuleEnabled: true,
      enableEnterpriseFeatures: true,
      fixedAssetsModuleEnabled: true,
      taxDeclarationModuleEnabled: true,
      contractingModuleEnabled: false,
      manufacturingModuleEnabled: false,
      inventoryModuleEnabled: false,
      posModuleEnabled: false,
      servicesModuleEnabled: false,
    });
  } else if (vertical.isManufacturingVertical) {
    Object.assign(values, {
      manufacturingModuleEnabled: true,
      purchasesModuleEnabled: true,
      inventoryModuleEnabled: true,
      hrModuleEnabled: true,
      enableEnterpriseFeatures: true,
      fixedAssetsModuleEnabled: true,
      taxDeclarationModuleEnabled: true,
      contractingModuleEnabled: false,
      maritimeFreightModuleEnabled: false,
      servicesModuleEnabled: false,
      posModuleEnabled: false,
    });
  } else if (vertical.isWholesaleVertical) {
    Object.assign(values, {
      posModuleEnabled: false,
      requireCashierShiftForSales: false,
      requirePasswordOnShiftOpen: false,
      vanSalesModuleEnabled: true,
      deliveryFleetModuleEnabled: true,
      deliveryRepsModuleEnabled: false,
      enableEnterpriseFeatures: true,
      installmentsModuleEnabled: true,
      contractingModuleEnabled: false,
      maritimeFreightModuleEnabled: false,
      manufacturingModuleEnabled: false,
      servicesModuleEnabled: false,
    });
  } else if (vertical.isWarehousingVertical) {
    Object.assign(values, {
      posModuleEnabled: false,
      requireCashierShiftForSales: false,
      requirePasswordOnShiftOpen: false,
      inventoryModuleEnabled: true,
      purchasesModuleEnabled: true,
      enableEnterpriseFeatures: true,
      contractingModuleEnabled: false,
      maritimeFreightModuleEnabled: false,
      manufacturingModuleEnabled: false,
      servicesModuleEnabled: false,
      deliveryRepsModuleEnabled: false,
      deliveryFleetModuleEnabled: false,
      vanSalesModuleEnabled: false,
      storefrontModuleEnabled: false,
    });
  } else {
    values.contractingModuleEnabled = false;
    values.maritimeFreightModuleEnabled = false;
    values.manufacturingModuleEnabled = false;
    if (!vertical.isServicesVertical) {
      values.servicesModuleEnabled = false;
    }
  }

  values.activityType = values.businessIndustry;
}
