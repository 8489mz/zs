/**
 * Parses the field sale's tax setting rows (taxRate / tax_rate /
 * taxMode), split out of executeFieldSaleInternal (file-size cap).
 * taxRate wins over tax_rate whatever the row order; taxMode
 * 'inclusive' or true means shelf prices include tax. The rate is
 * returned raw: the caller resolves it through resolveSaleTaxRate.
 * Deliberately NOT getVanTenantTax, whose failure behaviour and
 * error messages differ.
 */
export function parseVanSaleTaxSettings(rows: Array<{ key?: unknown; value?: unknown }>): {
  configuredTaxRate: unknown;
  vanPricesIncludeTax: boolean;
} {
  let configuredTaxRate: unknown;
  let vanPricesIncludeTax = false;
  for (const row of rows) {
    const rawValue = row.value;
    let parsedValue: unknown = rawValue;
    try {
      parsedValue = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
    } catch {
      parsedValue = rawValue;
    }
    if (row.key === 'taxMode') {
      vanPricesIncludeTax = parsedValue === 'inclusive' || parsedValue === true;
      continue;
    }
    if (row.key === 'taxRate') {
      configuredTaxRate = parsedValue;
      continue;
    }
    if (configuredTaxRate === undefined) configuredTaxRate = parsedValue;
  }
  return { configuredTaxRate, vanPricesIncludeTax };
}
