import { buildSettingsUpdatePayload } from '@/features/settings/contracts';
import { settingsFormSchema, type SettingsFormInput } from '@/features/settings/schemas/settings.schema';
import type { AppSettings } from '@/types/domain';

/**
 * The server upserts only the keys it receives. A settings screen therefore
 * sends only what it changed, so a save never writes an older copy over what
 * another screen stored.
 */

export type SettingsRecord = Record<string, unknown>;

export interface SettingsFormSnapshot {
  settings: AppSettings;
  values: SettingsFormInput;
}

/** Keys the server or its readers take together: one changed sends them all. */
export const SETTING_KEY_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
  // A missing blind key falls back to the legacy one, which can flip another.
  ['vanBlindCountMode', 'vanBlindCashMode', 'vanSettlementBlindMode'],
  // A branch without a location moves the location to the branch default.
  ['currentBranchId', 'currentLocationId'],
  // The server clears a seeded provider name that arrives without a number.
  ['walletNumber', 'walletProviderName'],
  // One switch stored under two names.
  ['allowNegativeStockSales', 'allowSellingBelowStock'],
  // The recorded activity identity.
  ['activityType', 'businessIndustry'],
  // Readers fall back from the terminal list to the primary-terminal fields.
  ['posTerminals', 'posTerminalEnabled', 'posTerminalName', 'posTerminalProvider', 'posTerminalIp', 'posTerminalPort'],
];

const LEGACY_SPELLINGS: Record<string, string> = {
  weekStartDay: 'week_start_day',
  vanRepDiscountCapPercent: 'van_rep_discount_cap_percent',
  cashDiscountPercent: 'cash_discount_percent',
  vanSettlementBlindMode: 'van_settlement_blind_mode',
};

const differs = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);

const isStored = (settings: SettingsRecord | undefined, key: string) =>
  settings?.[key] != null || (LEGACY_SPELLINGS[key] !== undefined && settings?.[LEGACY_SPELLINGS[key]] != null);

/** The keys of `next` named by `keys`, widened to their groups. */
function pickWithGroups(next: SettingsRecord, keys: Iterable<string>): SettingsRecord {
  const wanted = new Set(keys);
  for (const group of SETTING_KEY_GROUPS) {
    if (group.some((key) => wanted.has(key))) group.forEach((key) => wanted.add(key));
  }
  return Object.fromEntries(Object.entries(next).filter(([key]) => wanted.has(key)));
}

/** Keys of `next` that differ from `baseline`, with their groups. */
export function dropUnchangedSettings(next: SettingsRecord, baseline: SettingsRecord): SettingsRecord {
  return pickWithGroups(next, Object.keys(next).filter((key) => differs(next[key], baseline[key])));
}

/** The opened values as the form's resolver would have returned them untouched. */
export function parseSettingsFormValues(values: SettingsRecord): SettingsRecord {
  const parsed: SettingsRecord = { ...values };
  for (const [key, field] of Object.entries(settingsFormSchema.shape)) {
    const result = field.safeParse(values[key]);
    if (result.success && result.data !== undefined) parsed[key] = result.data;
  }
  return parsed;
}

/**
 * The payload of the general form: what differs from the snapshot it opened
 * with, plus a default it shows for a key that was never stored and that the
 * server would not assume on its own. First-run setup also stores every shown
 * key that has no stored value, since the user is confirming them.
 */
export function selectFormChanges(input: {
  opened: SettingsFormSnapshot;
  submitted: SettingsRecord;
  setupMode?: boolean;
  build?: typeof buildSettingsUpdatePayload;
}): SettingsRecord {
  const build = input.build ?? buildSettingsUpdatePayload;
  const { settings } = input.opened;
  const stored = settings as unknown as SettingsRecord;
  const shown = input.opened.values as unknown as SettingsRecord;
  const next = build(settings, input.submitted).settings as unknown as SettingsRecord;
  const baseline = build(settings, parseSettingsFormValues(shown)).settings as unknown as SettingsRecord;
  const assumed = build(settings, {}).settings as unknown as SettingsRecord;

  const keys = Object.keys(next).filter((key) => {
    if (differs(next[key], baseline[key])) return true;
    if (shown[key] === undefined || isStored(stored, key)) return false;
    // A key the builder has no default for reads the same absent or default.
    return input.setupMode === true || (key in assumed && differs(next[key], assumed[key]));
  });
  return pickWithGroups(next, keys.filter((key) => key !== 'managerPin' || Boolean(input.submitted.managerPin)));
}

/** The payload of a caller that passes only the keys it means to write. */
export function selectPatch(
  current: AppSettings | undefined,
  patch: SettingsRecord,
  build: typeof buildSettingsUpdatePayload = buildSettingsUpdatePayload,
): SettingsRecord {
  const next = build(current, patch).settings as unknown as SettingsRecord;
  const keys = Object.keys(patch).filter((key) => patch[key] !== undefined && (key !== 'managerPin' || Boolean(patch[key])));
  return pickWithGroups(next, keys);
}
