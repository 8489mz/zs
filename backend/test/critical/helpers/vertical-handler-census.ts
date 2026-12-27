/** Exact census read by vertical-handler-census.spec.ts. */

export interface VerticalHandlerGate {
  vertical: string;
  /** class: controller feature; handler: decorator on the method; service: checked in the service. */
  gate: 'class' | 'handler' | 'service' | 'none' | 'shared';
  reason: string;
  /** For 'service' gates: file under src/modules and a text it must contain. */
  check?: [string, string];
}

const row = (vertical: string, gate: VerticalHandlerGate['gate'], reason: string, check?: [string, string]) => ({
  vertical,
  gate,
  reason,
  check,
});

const MODIFIER_WRITE = 'restaurant menu setup, on top of the shared catalog feature';
const MODIFIER_READ = 'read by the point of sale for every activity; empty without linked groups';
const SERIALS = 'serial tracking has no plan feature of its own';
const UPKEEP = 'system upkeep for every tenant, not the maintenance activity';
const TABLES: [string, string] = ['storefront/services/storefront-table-bill.service.ts', 'isTableOrderingActivity'];

export const VERTICAL_HANDLER_CENSUS: Record<string, VerticalHandlerGate> = {
  'AddonsController.createModifierGroup': row('restaurant', 'handler', MODIFIER_WRITE),
  'AddonsController.updateModifierGroup': row('restaurant', 'handler', MODIFIER_WRITE),
  'AddonsController.deleteModifierGroup': row('restaurant', 'handler', MODIFIER_WRITE),
  'AddonsController.linkProductModifiers': row('restaurant', 'handler', MODIFIER_WRITE),
  'AddonsController.listModifierGroups': row('restaurant', 'shared', MODIFIER_READ),
  'AddonsController.getProductModifiers': row('restaurant', 'shared', MODIFIER_READ),
  'CatalogController.saveFashionGroup': row('clothing', 'none', 'controller feature is the shared catalog one'),
  'CatalogController.lookupSerial': row('electronics', 'none', SERIALS),
  'CatalogController.listProductSerials': row('electronics', 'none', SERIALS),
  'CatalogController.addProductSerials': row('electronics', 'none', SERIALS),
  'DeliveryAggregatorsController.listAggregators': row('deliveryReps', 'class', 'delivery platforms'),
  'DeliveryAggregatorsController.updateAggregator': row('deliveryReps', 'class', 'delivery platforms'),
  'ReportsController.foodCostVarianceReport': row('restaurant', 'handler', 'restaurant analytics, on top of reports'),
  'ReportsController.menuEngineeringReport': row('restaurant', 'handler', 'restaurant analytics, on top of reports'),
  'SettingsAdminController.getMaintenanceReport': row('maintenance', 'shared', UPKEEP),
  'SettingsAdminController.cleanupExpiredSessions': row('maintenance', 'shared', UPKEEP),
  'SettingsAdminController.reconcileBalances': row('maintenance', 'shared', UPKEEP),
  'SettingsAdminController.reconcileCustomers': row('maintenance', 'shared', UPKEEP),
  'SettingsAdminController.reconcileSuppliers': row('maintenance', 'shared', UPKEEP),
  'StorefrontMerchantController.getTablesQr': row('restaurant', 'service', 'table ordering activities only', [
    'storefront/services/storefront-settings.service.ts',
    'isTableOrderingActivity',
  ]),
  'StorefrontPublicController.getTableBill': row('restaurant', 'service', 'table ordering activities only', TABLES),
  'StorefrontPublicController.payTableBill': row(
    'restaurant',
    'service',
    'refuses every call while table payment is off',
    [TABLES[0], 'ServiceUnavailableException'],
  ),
  'StorefrontPublicController.getProductModifiers': row('restaurant', 'shared', 'public menu read of linked groups'),
};
