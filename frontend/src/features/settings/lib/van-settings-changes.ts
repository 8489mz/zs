/**
 * The server upserts only the keys it receives. A van setting is therefore
 * sent only when this screen changed it, so a save never writes an older
 * copy over what the other settings screen stored.
 */

// Sent together: the server falls back to the legacy key when a new one is
// missing, so one of them alone can flip another.
const BLIND_MODE_KEYS = ['vanBlindCountMode', 'vanBlindCashMode', 'vanSettlementBlindMode'];

// The module switch keeps travelling on every general save, as before.
const ALWAYS_SENT_KEYS = ['vanSalesModuleEnabled'];

function isVanOwnedKey(key: string) {
  return key.startsWith('van') || key === 'cashDiscountPercent' || key === 'cash_discount_percent';
}

export function dropUnchangedVanSettings(
  next: Record<string, unknown>,
  baseline: Record<string, unknown>,
): Record<string, unknown> {
  const changed = (key: string) => JSON.stringify(next[key]) !== JSON.stringify(baseline[key]);
  const blindModesChanged = BLIND_MODE_KEYS.some((key) => key in next && changed(key));
  return Object.fromEntries(
    Object.entries(next).filter(([key]) => {
      if (!isVanOwnedKey(key) || ALWAYS_SENT_KEYS.includes(key)) return true;
      return BLIND_MODE_KEYS.includes(key) ? blindModesChanged : changed(key);
    }),
  );
}
