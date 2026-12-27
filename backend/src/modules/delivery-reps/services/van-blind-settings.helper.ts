/**
 * Blind count / blind cash / rep-target visibility settings
 * (owner order 2026-12-25).
 *
 * Census: one legacy toggle existed (vanSettlementBlindMode,
 * default OFF) covering cash+count together, and the cashier shift
 * close is already blind by role. This splits van into two owner
 * toggles, both DEFAULT OFF (visible; owner opts in to hide):
 * - vanBlindCountMode (حجب كمية الجرد): item names only, counter from 0.
 * - vanBlindCashMode (حجب كاش اليومية): empty field, rep writes;
 *   expected totals/variance manager-only. Day history rows stay
 *   visible; only expected totals/variance hide.
 * Legacy key, when explicitly stored and a new key is absent, is
 * honoured for that side so an owner who turned blind off stays
 * off. vanShowRepTargets defaults ON (show monthly target bars).
 */
export interface VanBlindSettings {
  blindCount: boolean;
  blindCash: boolean;
  showRepTargets: boolean;
}

function parseBool(value: unknown): boolean | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed === true || parsed === 'true' || parsed === 1 || parsed === '1') return true;
    if (parsed === false || parsed === 'false' || parsed === 0 || parsed === '0') return false;
    return null;
  } catch {
    if (value === 'true' || value === '1') return true;
    if (value === 'false' || value === '0') return false;
    return null;
  }
}

export function resolveVanBlindSettings(rows: Record<string, unknown>): VanBlindSettings {
  const legacy = parseBool(rows.vanSettlementBlindMode ?? rows.van_settlement_blind_mode);
  const count = parseBool(rows.vanBlindCountMode);
  const cash = parseBool(rows.vanBlindCashMode);
  const show = parseBool(rows.vanShowRepTargets);
  return {
    blindCount: count ?? legacy ?? false,
    blindCash: cash ?? legacy ?? false,
    showRepTargets: show ?? true,
  };
}

export async function loadVanBlindSettings(anyDb: any, tenantId: string): Promise<VanBlindSettings> {
  const rows = await anyDb
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', tenantId)
    .where('key', 'in', [
      'vanBlindCountMode',
      'vanBlindCashMode',
      'vanShowRepTargets',
      'vanSettlementBlindMode',
      'van_settlement_blind_mode',
    ])
    .execute()
    .catch(() => []);
  const map: Record<string, unknown> = {};
  for (const row of rows) map[row.key] = row.value;
  return resolveVanBlindSettings(map);
}
