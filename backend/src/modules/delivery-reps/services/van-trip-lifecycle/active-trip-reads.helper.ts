import { sql } from '../../../../database/kysely';

/**
 * Reads split out of GetActiveTripService (file-size cap): the tenant
 * tax resolution the driver checkout declares against, and the rep's
 * assigned vehicle. Pure move, no behavior change.
 */

// INV-VAN-TAX-CASH-PAID-TOTAL: same settings keys and parsing as
// execute-field-sale-internal (taxRate wins over tax_rate; taxMode
// 'inclusive'/true means shelf prices include tax), so the driver
// checkout charges and declares the tax-inclusive total the server
// gates on. A settings read failure reads as no tax.
export async function getVanTenantTax(
  queryable: any,
  tenantId: string,
): Promise<{ taxRate: number; taxMode: 'inclusive' | 'exclusive' }> {
  let taxRate = 0;
  let taxMode: 'inclusive' | 'exclusive' = 'exclusive';
  try {
    const taxRows = await queryable
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', ['taxRate', 'tax_rate', 'taxMode'])
      .execute();
    let configuredTaxRate: unknown;
    for (const row of taxRows) {
      let parsedValue: unknown = row.value;
      try {
        parsedValue = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
      } catch {
        parsedValue = row.value;
      }
      if (row.key === 'taxMode') {
        taxMode = parsedValue === 'inclusive' || parsedValue === true ? 'inclusive' : 'exclusive';
      } else if (row.key === 'taxRate') {
        configuredTaxRate = parsedValue;
      } else if (configuredTaxRate === undefined) {
        configuredTaxRate = parsedValue;
      }
    }
    const parsedRate = Number(configuredTaxRate ?? 0);
    taxRate = Number.isFinite(parsedRate) ? Math.max(0, parsedRate) : 0;
  } catch {
    taxRate = 0;
    taxMode = 'exclusive';
  }
  return { taxRate, taxMode };
}

export async function loadAssignedVehicle(queryable: any, tenantId: string, repId: number, vanLocationId: number) {
  const assignedVehicleRow = await queryable
    .selectFrom('fleet_vehicles')
    .select([
      'id',
      'plate_number as plateNumber',
      'model_name as modelName',
      'vehicle_type as vehicleType',
      sql<number>`cast(coalesce(current_odometer, 0) as numeric)`.as('currentOdometer'),
      'fuel_type as fuelType',
      'license_expires_at as licenseExpiresAt',
      'status',
    ])
    .where('tenant_id', '=', tenantId)
    .where((eb: any) => eb.or([eb('assigned_rep_id', '=', repId), eb('van_location_id', '=', vanLocationId)]))
    .orderBy('id', 'desc')
    .executeTakeFirst();

  return assignedVehicleRow
    ? {
        id: Number(assignedVehicleRow.id),
        plateNumber: String(assignedVehicleRow.plateNumber || ''),
        modelName: assignedVehicleRow.modelName || '',
        vehicleType: assignedVehicleRow.vehicleType || 'van',
        currentOdometer: Number(assignedVehicleRow.currentOdometer || 0),
        fuelType: assignedVehicleRow.fuelType || 'petrol_92',
        licenseExpiresAt: assignedVehicleRow.licenseExpiresAt ? String(assignedVehicleRow.licenseExpiresAt) : undefined,
        status: String(assignedVehicleRow.status || 'assigned'),
      }
    : null;
}
