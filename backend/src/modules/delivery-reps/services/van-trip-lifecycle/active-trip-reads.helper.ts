import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';

/**
 * Reads split out of GetActiveTripService (file-size cap): the tenant
 * tax resolution the driver checkout declares against, and the rep's
 * assigned vehicle.
 */

// INV-VAN-TAX-CASH-PAID-TOTAL: same settings keys and parsing as
// execute-field-sale-internal (taxRate wins over tax_rate; taxMode
// 'inclusive'/true means shelf prices include tax), so the driver
// checkout charges and declares the tax-inclusive total the server
// gates on. Fail-closed: a settings read failure or a configured
// but invalid rate (non-numeric, empty, negative) throws instead of
// silently reading as taxRate 0 — a silent 0 would make the driver
// declare the pre-tax total and the server refuse the cash sale (or
// under-collect tax). No tax row at all, or an explicit 0, is the
// legitimate no-tax tenant and still reads as 0, matching the
// field-sale resolver.
export async function getVanTenantTax(
  queryable: any,
  tenantId: string,
): Promise<{ taxRate: number; taxMode: 'inclusive' | 'exclusive' }> {
  let taxRows: Array<{ key: string; value: unknown }>;
  try {
    taxRows = await queryable
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', ['taxRate', 'tax_rate', 'taxMode'])
      .execute();
  } catch {
    throw new AppError(
      'تعذر قراءة إعدادات ضريبة الشركة — لا يمكن بدء رحلة الفان حتى تُقرأ نسبة الضريبة بشكل صحيح',
      'VAN_TAX_SETTINGS_UNAVAILABLE',
      503,
    );
  }
  let taxMode: 'inclusive' | 'exclusive' = 'exclusive';
  let configuredTaxRate: unknown;
  let taxRateConfigured = false;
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
      taxRateConfigured = true;
    } else if (!taxRateConfigured) {
      configuredTaxRate = parsedValue;
      taxRateConfigured = true;
    }
  }
  if (!taxRateConfigured) return { taxRate: 0, taxMode };
  const rawRate = typeof configuredTaxRate === 'string' ? configuredTaxRate.trim() : configuredTaxRate;
  const parsedRate =
    typeof rawRate === 'number' || (typeof rawRate === 'string' && rawRate !== '') ? Number(rawRate) : NaN;
  if (!Number.isFinite(parsedRate) || parsedRate < 0) {
    throw new AppError(
      'نسبة ضريبة الشركة المُعدة غير صالحة — يجب تصحيح نسبة الضريبة في الإعدادات قبل بدء رحلة الفان',
      'VAN_TAX_RATE_INVALID',
      422,
    );
  }
  return { taxRate: parsedRate, taxMode };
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
