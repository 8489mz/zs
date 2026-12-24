import { AppError } from '../../../common/errors/app-error';
import { PLAN_MANAGED_MODULES_SETTING_KEY } from '../../../common/constants/platform-settings-keys';
import { MANAGER_PIN_SETTING_KEYS } from '../../../common/utils/manager-approval';
import { normalizeIndustryProfileKey, type IndustryProfile } from '../../../core/tenant/industry-profiles';
import { PROTECTED_MODULE_KEYS, canTenantAdminSelfInstallModule } from '../settings-module-entitlement.engine';
import { PUBLIC_OPERATIONAL_SETTING_KEYS, isSecretSettingKey } from './settings-read-allowlist';

/**
 * Write-side allowlist for PUT /api/settings, three tiers.
 *
 * The settings table mixes operational keys with live secrets and
 * platform bookkeeping, and the generic save used to persist
 * whatever object it was handed. The read path already default-
 * denies; this is the matching write contract:
 *
 * Tier A — refused or stripped outright, whoever sends it:
 *  - Secret keys (the read allowlist's secret set + pattern:
 *    smtpPassword, maritime_mail_config, cloudBackupConfig,
 *    marketplace config blobs, electronicInvoiceSecret, any
 *    token/secret spelling, and the other dedicated credential
 *    blobs) are REFUSED loudly. Their dedicated masked endpoints
 *    own them; the generic form never reads them back, so a
 *    round-trip can never carry one. The manager PIN spellings are
 *    the one exception: the settings form is their write path and
 *    the save hashes them.
 *  - Computed read-path flags (pillar, industryProfile,
 *    activityProfileUnknown, posGrantedByOverride, hasManagerPin,
 *    activitySwitchAllowed/Reason, scope) and platform bookkeeping
 *    (the plan-managed-modules marker, the developer master
 *    password hash) are stripped silently — a full-form round-trip
 *    carries them legitimately.
 *  - activityType / businessIndustry / onboardingCompleted are
 *    stripped unless the actor is switch-eligible (initial-setup
 *    window, platform, or desktop super_admin): the recorded
 *    activity is not a form field an established tenant can flip.
 *  - Protected module keys (plus hrModuleEnabled) are stripped for
 *    non-platform actors; the weighted-barcode owner carve-out
 *    survives.
 *
 * Tier B — activity-scoped keys (van*, restaurant*, contracting*,
 * maritime*, pharmacy*, maintenance*): an unchanged round-trip is
 * allowed for every tenant (the full form sends them all), but a
 * CHANGED value from a tenant whose activity does not own the
 * prefix is stripped and reported in overriddenKeys, so feedback
 * stays truthful. The owning activity edits freely.
 *
 * Tier C — the common allowlist: the read allowlist (already the
 * union of the AppSettings contract, the settings form schema and
 * every operational read) plus the write-only keys below (manager
 * PIN, accounting account-map ids, legacy aliases, onboarding and
 * partial-writer keys). Unknown keys are stripped and audit-logged,
 * not refused yet: older Electron copies may still send keys this
 * build does not know, and refusing would break their whole save.
 */

const COMPUTED_OR_PLATFORM_KEYS: ReadonlySet<string> = new Set([
  'pillar',
  'industryProfile',
  'activityProfileUnknown',
  'posGrantedByOverride',
  'hasManagerPin',
  'activitySwitchAllowed',
  'activitySwitchReason',
  'overriddenKeys',
  'scope',
  'developerMasterPasswordHash',
  PLAN_MANAGED_MODULES_SETTING_KEY,
]);

/** Dedicated credential/config blobs whose names carry no secret marker. */
const DEDICATED_BLOB_KEYS: ReadonlySet<string> = new Set([
  'maritime_mail_config',
  'maritime_pipeline_config',
  'cloudBackupConfig',
  'platform_seasonal_theme_config',
]);

const ACTIVITY_IDENTITY_KEYS: ReadonlySet<string> = new Set([
  'activityType',
  'businessIndustry',
  'onboardingCompleted',
]);

/**
 * Write-only keys beyond the read allowlist: the manager PIN (its
 * form write path), the accounting accounts-map ids (partial
 * writer), legacy alias spellings a round-trip may carry, and the
 * onboarding preset keys.
 */
const WRITE_ONLY_SETTING_KEYS: ReadonlySet<string> = new Set([
  ...MANAGER_PIN_SETTING_KEYS,
  'arAccountId',
  'apAccountId',
  'salesAccountId',
  'salesReturnsAccountId',
  'purchasesAccountId',
  'purchaseReturnsAccountId',
  'inventoryAccountId',
  'cogsAccountId',
  'vatOutputAccountId',
  'vatInputAccountId',
  'cashAccountId',
  'bankAccountId',
  'openingBalanceEquityAccountId',
  'retainedEarningsAccountId',
  'currentYearEarningsAccountId',
  'inventoryAdjustmentLossAccountId',
  'inventoryAdjustmentGainAccountId',
  'business_name',
  'store_name',
  'language',
  'van_rep_discount_cap_percent',
  'van_settlement_blind_mode',
  'invoicePrefix',
]);

export const COMMON_WRITE_SETTING_KEYS: ReadonlySet<string> = new Set([
  ...PUBLIC_OPERATIONAL_SETTING_KEYS,
  ...WRITE_ONLY_SETTING_KEYS,
]);

/** Tier B prefix -> the activity keys that own it. */
const ACTIVITY_SCOPED_PREFIXES: Array<{ prefix: string; owners: string[] }> = [
  { prefix: 'van', owners: ['wholesale_van'] },
  { prefix: 'restaurant', owners: ['restaurant'] },
  { prefix: 'contracting', owners: ['contracting'] },
  { prefix: 'maritime', owners: ['maritime_freight'] },
  { prefix: 'pharmacy', owners: ['pharmacy'] },
  { prefix: 'maintenance', owners: ['maintenance'] },
];

export function activityScopedOwners(key: string): string[] | null {
  for (const { prefix, owners } of ACTIVITY_SCOPED_PREFIXES) {
    if (key.startsWith(prefix)) return owners;
  }
  return null;
}

export function isRefusedSecretWriteKey(key: string): boolean {
  if ((MANAGER_PIN_SETTING_KEYS as readonly string[]).includes(key)) return false;
  return DEDICATED_BLOB_KEYS.has(key) || isSecretSettingKey(key);
}

/** Tier A refusal: a secret in the generic payload fails the whole save, naming the remedy. */
export function assertNoSecretWriteKeys(payload: Record<string, unknown>): void {
  for (const key of Object.keys(payload)) {
    if (isRefusedSecretWriteKey(key)) {
      throw new AppError(
        `المفتاح ${key} من مفاتيح الأسرار ولا يُحفظ من الإعدادات العامة — عدّله من شاشته المخصصة`,
        'SETTINGS_SECRET_WRITE_FORBIDDEN',
        403,
      );
    }
  }
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const boolish = (value: unknown): boolean | null => {
    if (value === true || value === 'true' || value === 1 || value === '1') return true;
    if (value === false || value === 'false' || value === 0 || value === '0') return false;
    return null;
  };
  const ba = boolish(a);
  const bb = boolish(b);
  if (ba !== null && bb !== null) return ba === bb;
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  if (a === null || a === undefined || b === null || b === undefined) return false;
  return String(a) === String(b);
}

export interface SettingsWriteFilterContext {
  /** Recorded tenant activity (normalized profile key). */
  activityKey: string;
  /** Stored settings rows, parsed, for Tier B unchanged detection. */
  stored: Record<string, unknown>;
  /** Platform actor or desktop super_admin: may flip protected module keys. */
  isPlatformOperator: boolean;
  /** May this actor switch the recorded activity right now? */
  switchEligible: boolean;
  /** Keys the caller actually sent (server-injected forcing keys are not reported). */
  sentKeys: ReadonlySet<string>;
  profile: IndustryProfile;
}

export interface SettingsWriteFilterResult {
  /** Sent keys whose changed value was stripped (Tier A identity/module + Tier B foreign). */
  overriddenKeys: string[];
  /** Unknown keys stripped for the audit log (Tier C). */
  unknownKeys: string[];
}

/**
 * Apply the three tiers in place to the normalized payload. Secret
 * refusal happens earlier (assertNoSecretWriteKeys) so it can fail
 * before any other work; everything here strips.
 */
export function filterSettingsWritePayload(
  payload: Record<string, unknown>,
  context: SettingsWriteFilterContext,
): SettingsWriteFilterResult {
  const overriddenKeys: string[] = [];
  const unknownKeys: string[] = [];
  const activityKey = normalizeIndustryProfileKey(context.activityKey);

  for (const key of Object.keys(payload)) {
    const sent = context.sentKeys.has(key);

    // Tier A: computed / platform bookkeeping — silent strip.
    if (COMPUTED_OR_PLATFORM_KEYS.has(key)) {
      delete payload[key];
      continue;
    }

    // Tier A: activity identity — strip unless switch-eligible.
    if (ACTIVITY_IDENTITY_KEYS.has(key)) {
      if (!context.switchEligible) {
        delete payload[key];
        if (sent) overriddenKeys.push(key);
      }
      continue;
    }

    // Tier A: protected module keys — strip for non-platform actors
    // (weighted-barcode owner carve-out inside the helper).
    if (
      !context.isPlatformOperator &&
      (PROTECTED_MODULE_KEYS as readonly string[]).includes(key) &&
      !canTenantAdminSelfInstallModule(key, payload[key], { profile: context.profile })
    ) {
      delete payload[key];
      if (sent) overriddenKeys.push(key);
      continue;
    }

    // Tier B: activity-scoped keys.
    const owners = activityScopedOwners(key);
    if (owners && !owners.includes(activityKey) && !context.isPlatformOperator) {
      const unchanged = key in context.stored && looseEqual(payload[key], context.stored[key]);
      if (!unchanged) {
        delete payload[key];
        if (sent) overriddenKeys.push(key);
        continue;
      }
      // Unchanged round-trip: allowed, rewrites the same value.
      continue;
    }

    // Tier C: common allowlist; unknown keys strip + audit.
    if (!COMMON_WRITE_SETTING_KEYS.has(key)) {
      delete payload[key];
      if (sent) unknownKeys.push(key);
    }
  }

  return { overriddenKeys, unknownKeys };
}
