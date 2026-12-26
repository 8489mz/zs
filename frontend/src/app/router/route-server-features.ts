/*
 * A second feature the server asks of a screen's data, beside the one above that says which
 * activity owns the screen. Checked against the features the session lists.
 */
export const routeServerFeatureMap: Record<string, string> = {
  returns: 'returns',
  'purchase-returns': 'returns',
  customers: 'partners',
  suppliers: 'partners',
  'suppliers/new-prototype': 'partners',
  'pricing-center': 'pricing',
  'price-lists': 'pricing',
  'sales/price-lists': 'pricing',
  treasury: 'treasury',
  expenses: 'treasury',
  accounts: 'reports',
  crm: 'crm',
  'accounting-fixed-assets': 'accounting',
  'accounting/fixed-assets': 'accounting',
};

/** Matches a target against map keys such as 'a/:id/edit' or 'a/*'. */
export function matchRoutePattern<T>(map: Record<string, T>, target: string): T | undefined {
  const parts = target.split('/');
  for (const [key, value] of Object.entries(map)) {
    if (!key.includes(':') && !key.endsWith('/*')) continue;
    const pattern = key.replace(/^\//, '').split('/');
    const open = pattern[pattern.length - 1] === '*';
    if (open ? parts.length < pattern.length : parts.length !== pattern.length) continue;
    if (pattern.every((part, i) => part === '*' || part.startsWith(':') || part === parts[i])) return value;
  }
  return undefined;
}
