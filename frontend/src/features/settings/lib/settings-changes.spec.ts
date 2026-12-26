import { describe, expect, it } from 'vitest';
import { buildSettingsUpdatePayload } from '@/features/settings/contracts';
import { settingsFormSchema } from '@/features/settings/schemas/settings.schema';
import { buildSettingsFormValues } from '@/features/settings/lib/settings-form-values';
import { applyVerticalSubmitRules } from '@/features/settings/lib/settings-vertical-rules';
import {
  SETTING_KEY_GROUPS,
  parseSettingsFormValues,
  selectFormChanges,
  selectPatch,
  type SettingsRecord,
} from '@/features/settings/lib/settings-changes';
import type { AppSettings } from '@/types/domain';

const terminal = { id: 'term-1', name: 'ماكينة', provider: 'fawry', ip: '10.0.0.1', port: 8080, enabled: false, isDefault: true };

/** A shop whose every form setting is already stored. */
function fullyStored(extra: SettingsRecord = {}): AppSettings {
  const built = buildSettingsUpdatePayload(undefined, {}).settings as unknown as SettingsRecord;
  const { weekStartDay, ...rest } = built;
  return {
    ...rest,
    week_start_day: weekStartDay,
    currentBranchId: '1',
    currentLocationId: '2',
    clothingModuleEnabled: true,
    activityType: 'retail_general',
    businessIndustry: 'general',
    posTerminals: [terminal],
    country: 'EG',
    enableGuestPagers: false,
    vanSettlementRequireSupervisorPin: false,
    pillar: 'commerce',
    ...extra,
  } as unknown as AppSettings;
}

function open(settings: AppSettings) {
  const values = buildSettingsFormValues(settings);
  return { opened: { settings, values }, untouched: parseSettingsFormValues(values as unknown as SettingsRecord) };
}

function groupOf(key: string): string[] {
  return SETTING_KEY_GROUPS.filter((group) => group.includes(key)).flat().concat(key);
}

// Never written by a change of its own, with the reason.
const NOT_SENT: Record<string, string> = {
  pillar: 'computed by the server from the recorded activity',
  contractingModuleEnabled: 'the payload forces it off for a commerce activity',
  maritimeFreightModuleEnabled: 'the payload forces it off for a commerce activity',
  vanSettlementBlindMode: 'the payload mirrors vanBlindCashMode into it',
};

// Fields whose schema accepts values the payload builder cannot take.
const OWN_CANDIDATES: Record<string, unknown[]> = { currency: ['SAR'] };

const CANDIDATES: unknown[] = [
  true, false, 7, 3, 4, 2, 58, 9, '2', '3', 'changed', 'restaurant', '#123456', '12345', '1234', 'en', 'ar',
  'inclusive', 'exclusive', 'a4', 'receipt', 'off', 'on', 'soft-slate', 'compact', 'wholesale', 'separate_line',
  'fashion', 'standard', 'touch', 'store_fleet', 'mini', 'fixed', 'price', 'english', 'monday', 'yyyy-MM-dd', '24h',
  'web', 'transfer_to_branch_stock', 'sequential', 'geidea', 'http_rest', 'optional_eta', 'EUR', 'by_weight',
  'manual', 'subscription', 'en_only', 'USD', '21x', '31', [{ ...terminal, name: 'أخرى' }],
];

describe('the general settings form sends only what changed', () => {
  it('sends nothing for an untouched form', () => {
    const { opened, untouched } = open(fullyStored());
    expect(selectFormChanges({ opened, submitted: untouched })).toEqual({});
  });

  it('keeps the submit rules of a vertical out of an untouched save', () => {
    for (const activityType of ['wholesale_van', 'warehousing', 'contracting', 'maritime_freight', 'manufacturing']) {
      const settings = fullyStored({ activityType, businessIndustry: activityType });
      const { opened, untouched } = open(settings);
      const baseline = { ...opened.values } as SettingsRecord;
      const submitted = { ...untouched };
      applyVerticalSubmitRules(baseline, null, settings);
      applyVerticalSubmitRules(submitted, null, settings);
      expect(selectFormChanges({ opened: { settings, values: baseline as never }, submitted }), activityType).toEqual({});
    }
  });

  it.each(Object.keys(settingsFormSchema.shape))('changing %s sends only that key and its group', (key) => {
    const { opened, untouched } = open(fullyStored());
    const field = settingsFormSchema.shape[key as keyof typeof settingsFormSchema.shape];
    const results = (OWN_CANDIDATES[key] ?? CANDIDATES).map((candidate) => field.safeParse(candidate))
      .filter((result) => result.success)
      .map((result) => selectFormChanges({ opened, submitted: { ...untouched, [key]: result.data } }))
      .filter((sent) => Object.keys(sent).length > 0);

    if (NOT_SENT[key]) {
      expect(results.filter((sent) => key in sent)).toEqual([]);
      return;
    }
    expect(results.length, `no candidate value changed ${key}`).toBeGreaterThan(0);
    for (const sent of results) {
      expect(sent).toHaveProperty(key);
      expect(Object.keys(sent).filter((other) => !groupOf(key).includes(other))).toEqual([]);
    }
  });

  it('sends the blind keys, the branch pair and the wallet pair together', () => {
    const { opened, untouched } = open(fullyStored());
    const sent = (patch: SettingsRecord) =>
      Object.keys(selectFormChanges({ opened, submitted: { ...untouched, ...patch } })).sort();
    expect(sent({ vanBlindCountMode: false })).toEqual(['vanBlindCashMode', 'vanBlindCountMode', 'vanSettlementBlindMode']);
    expect(sent({ currentLocationId: '9' })).toEqual(['currentBranchId', 'currentLocationId']);
    expect(sent({ walletProviderName: 'محفظة' })).toEqual(['walletNumber', 'walletProviderName']);
  });

  it('opens with the stored week start day', () => {
    const settings = fullyStored({ week_start_day: 'monday' });
    const { opened, untouched } = open(settings);
    expect(opened.values.weekStartDay).toBe('monday');
    expect(selectFormChanges({ opened, submitted: untouched })).toEqual({});
  });

  it('compares with the snapshot the form opened with, not with newer settings', () => {
    const { opened, untouched } = open(fullyStored({ phone: '0100' }));
    const sent = selectFormChanges({ opened, submitted: { ...untouched, address: 'جديد' } });
    expect(sent).toEqual({ address: 'جديد' });
  });

  it('stores a shown default the server would not assume, and no other', () => {
    const settings = fullyStored() as unknown as SettingsRecord;
    delete settings.dateFormat;
    delete settings.uiLanguage;
    const { opened, untouched } = open(settings as unknown as AppSettings);
    expect(selectFormChanges({ opened, submitted: untouched })).toEqual({ dateFormat: 'yyyy-MM-dd' });
    expect(selectFormChanges({ opened, submitted: untouched, setupMode: true })).toEqual({
      dateFormat: 'yyyy-MM-dd',
      uiLanguage: 'ar',
    });
  });

  it('sends the manager PIN only when typed', () => {
    const { opened, untouched } = open(fullyStored({ managerPin: '$2a$stored' }));
    expect(selectFormChanges({ opened, submitted: { ...untouched, phone: '1' } })).toEqual({ phone: '1' });
    expect(selectFormChanges({ opened, submitted: { ...untouched, managerPin: '4321' } })).toEqual({ managerPin: '4321' });
    expect(selectPatch({ managerPin: '$2a$stored' } as unknown as AppSettings, { phone: '1' })).toEqual({ phone: '1' });
  });
});

describe('a patch writes the keys it names', () => {
  const stored = { storeName: 'متجر', phone: '0100', vanSalesModuleEnabled: true } as unknown as AppSettings;

  it('leaves every other setting out, the van switch included', () => {
    expect(selectPatch(stored, { phone: '0111' })).toEqual({ phone: '0111' });
  });

  it('widens to the group', () => {
    expect(Object.keys(selectPatch(stored, { allowNegativeStockSales: true })).sort()).toEqual([
      'allowNegativeStockSales',
      'allowSellingBelowStock',
    ]);
  });
});
