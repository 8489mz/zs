import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';

/**
 * Reads split out of GetActiveTripService (file-size cap): the tenant
 * tax resolution the driver checkout declares against, the rep's
 * assigned vehicle, and the whitelisted receipt settings the rep
 * device prints with.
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

/**
 * INV-VAN-RECEIPT-SETTINGS-TO-REP: the ONLY settings keys that ride
 * the active-trip response to the rep device — shop identity, the
 * general print toggles/theme the van receipt honours, the van-only
 * print toggles, transfer numbers and paper width. Every key here is
 * already in the public operational settings allowlist; anything
 * else in the settings table (secrets, module flags, admin blobs)
 * never leaves the server on this path. The rep phone cannot read
 * the settings endpoint (driver token, settings query excluded on
 * the van routes), so without this the receipt printed the generic
 * field-sales title with default theme/toggles while the owner's
 * POS preview showed the real shop identity.
 */
export const VAN_RECEIPT_SETTINGS_KEYS = [
  'brandName',
  'storeName',
  'logoData',
  'address',
  'phone',
  'taxNumber',
  'currency',
  'printShowLogo',
  'printShowAddress',
  'printShowPhone',
  'printShowTaxNumber',
  'posReceiptTheme',
  'printCompactReceipt',
  'printNumberFormat',
  'printMergeIdenticalReceiptItems',
  'printShowDocumentType',
  'printShowDocumentNumber',
  'printShowDate',
  'printShowBranch',
  'printShowLocation',
  'printShowCashier',
  'printShowCustomer',
  'printShowDeliveryCustomerDetails',
  'printShowItemSummary',
  'printShowItemCount',
  'printShowPiecesCount',
  'printShowItemOffers',
  'printShowDiscountBreakdown',
  'printShowSavingsBanner',
  'printShowPaymentMethod',
  'printShowPaymentBreakdown',
  'printShowCustomerBalance',
  'printShowInvoiceBarcode',
  'printShowFooter',
  'printShowConsumerPriceOnReceipt',
  'invoiceFooter',
  'walletNumber',
  'walletProviderName',
  'instapayAddress',
  'vanPrintShowCustomerBalance',
  'vanPrintShowTransferNumbers',
  'vanPrintShowCustomerAddress',
  'vanPrintShowItemCount',
  'vanPrintShowRepVehicle',
  'vanPrintShowWarehouse',
  'receiptWidthMm',
] as const;

export type VanReceiptSettings = Record<string, string | boolean | number>;

/**
 * Tenant-scoped whitelist read from the settings key/value rows,
 * JSON-parsing stored values like the other settings slices. Only
 * scalar values pass (a planted object/array under a whitelisted key
 * is dropped, never shipped). A read failure returns {} — receipt
 * identity is cosmetic next to the trip load itself, and the rep
 * must never be blocked from working over it; the next successful
 * active-trip load re-sends the settings.
 */
export async function loadVanReceiptSettings(queryable: any, tenantId: string): Promise<VanReceiptSettings> {
  try {
    const rows = await queryable
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', [...VAN_RECEIPT_SETTINGS_KEYS])
      .execute();
    const settings: VanReceiptSettings = {};
    for (const row of rows) {
      const key = String(row.key);
      let parsed: unknown = row.value;
      // Settings rows are JSON-encoded, but older/imported rows can be
      // double-encoded (\"false\") or carry a bare boolean string.
      // A van toggle saved OFF must never reach the rep as the truthy
      // string "false" (owner photo 2026-12-24: إظهار المستودع
      // unchecked, general warehouse/branch on, warehouse still
      // printed), so unwrap and coerce boolean print keys here.
      for (let depth = 0; depth < 3 && typeof parsed === 'string'; depth += 1) {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          break;
        }
      }
      if (/^(printShow|vanPrintShow|printCompactReceipt$|printMergeIdenticalReceiptItems$)/.test(key)) {
        if (parsed === 'false' || parsed === '0' || parsed === 0) parsed = false;
        else if (parsed === 'true' || parsed === '1' || parsed === 1) parsed = true;
      }
      if (typeof parsed === 'string' || typeof parsed === 'boolean' || typeof parsed === 'number') {
        settings[key] = parsed;
      }
    }
    return settings;
  } catch {
    return {};
  }
}
