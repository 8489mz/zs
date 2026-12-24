/*
 * Core Pack 1 / Axis 1 — GET /api/settings secret leak closed by an
 * explicit allowlist (settings-read-allowlist.ts).
 *
 * Bars, driving the real SettingsReads.getSettings over planted rows:
 *  - a low-privilege account (cashier, no settings permission) still
 *    receives every allowlisted operational key its screens read
 *    (currency, store identity, tax, POS/print, van cap, payment
 *    receiving address, PIN-gate flags);
 *  - no secret reaches the low account: gateway/WhatsApp/Telegram/
 *    SMTP/AI keys, the manager PIN hash, the maritime mail blob, and
 *    a NEWLY PLANTED secret key nobody listed anywhere
 *    (brand_new_gateway_secret_key) — the old 14-key denylist leaked
 *    exactly this case;
 *  - an unknown non-secret key is default-denied for the low account
 *    but still returned to a settings manager (no admin screen loses
 *    data), while secrets are withheld from the manager too — their
 *    dedicated endpoints return masked values, and omission means a
 *    round-tripped settings object can never overwrite a real secret
 *    with a mask;
 *  - hasManagerPin is the only PIN signal returned, true when a PIN
 *    row exists.
 *
 * Run: npx ts-node test/critical/settings-allowlist-secrets.spec.ts (from backend/).
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { SettingsReads } from '../../src/modules/settings/settings/settings-reads';
import {
  isSecretSettingKey,
  isSettingKeyReadable,
  PUBLIC_OPERATIONAL_SETTING_KEYS,
} from '../../src/modules/settings/settings/settings-read-allowlist';

const ROWS: Array<{ key: string; value: string }> = [
  // Operational keys non-admin screens read.
  { key: 'currency', value: '"EGP"' },
  { key: 'storeName', value: '"متجر الاختبار"' },
  { key: 'taxRate', value: '14' },
  { key: 'taxNumber', value: '"123-456-789"' },
  { key: 'receiptWidthMm', value: '80' },
  { key: 'posModuleEnabled', value: 'true' },
  { key: 'vanRepDiscountCapPercent', value: '5' },
  { key: 'instapayAddress', value: '"shop@instapay"' },
  { key: 'vanSettlementRequireSupervisorPin', value: 'true' },
  { key: 'requirePasswordOnShiftOpen', value: 'false' },
  { key: 'vanPrintShowWarehouse', value: '"false"' },
  { key: 'printShowLocation', value: '"false"' },
  // Live secrets sharing the same table.
  { key: 'managerPin', value: '"$2b$10$plantedhashvalueplantedhashvalueplantedha"' },
  { key: 'storefront_stripe_secret_key', value: '"sk_live_planted"' },
  { key: 'storefront_paymob_hmac_secret', value: '"hmac_planted"' },
  { key: 'whatsapp_gateway_token', value: '"wa_planted"' },
  { key: 'telegram_alerts_token', value: '"tg_planted"' },
  { key: 'smtp_password', value: '"smtp_planted"' },
  { key: 'ai_api_key', value: '"ai_planted"' },
  { key: 'bosta_api_key', value: '"bosta_planted"' },
  { key: 'developerMasterPasswordHash', value: '"$2b$10$devhashplanteddevhashplanteddevhashpl"' },
  { key: 'maritime_mail_config', value: '{"smtpPassword":"mail_planted","imapPassword":"imap_planted"}' },
  // The regression case: a secret planted tomorrow, listed nowhere.
  { key: 'brand_new_gateway_secret_key', value: '"future_secret_planted"' },
  { key: 'some_future_webhook_token', value: '"future_token_planted"' },
  // Unknown non-secret keys: default-deny for low roles only.
  { key: 'totally_new_operational_key', value: '"new_value"' },
  { key: 'payroll_policies', value: '{"directAdvanceCashCap":2000}' },
];

const SECRET_KEYS = [
  'managerPin',
  'storefront_stripe_secret_key',
  'storefront_paymob_hmac_secret',
  'whatsapp_gateway_token',
  'telegram_alerts_token',
  'smtp_password',
  'ai_api_key',
  'bosta_api_key',
  'developerMasterPasswordHash',
  'maritime_mail_config',
  'brand_new_gateway_secret_key',
  'some_future_webhook_token',
];

function makeReads(): SettingsReads {
  const db = {
    selectFrom: (table: string) => ({
      selectAll: () => ({
        where: () => ({
          execute: async () => (table === 'settings' ? ROWS : []),
          executeTakeFirst: async () =>
            table === 'tenants'
              ? {
                  id: 't1',
                  slug: 'test-shop',
                  business_name: 'متجر الاختبار',
                  activity_type: 'retail_general',
                  plan_id: null,
                  country_code: 'EG',
                  owner_phone: null,
                  owner_name: null,
                  owner_email: null,
                }
              : undefined,
        }),
      }),
    }),
  };
  return new SettingsReads(db as never, {
    getPlanFeatures: async () => [],
    loadFeatureOverride: async () => null,
    remember: (cache, key, data) => {
      cache.set(key, { data, expiresAt: Date.now() + 60_000 });
    },
    scope: () => ({ tenantId: 't1', accountId: 'a1' }) as never,
    tenantPredicate: () => ({}) as never,
    _settingsCache: new Map(),
  });
}

const CASHIER = {
  userId: 7,
  sessionId: 's1',
  username: 'cashier1',
  role: 'cashier',
  permissions: [],
  tenantId: 't1',
  accountId: 'a1',
} as never;

const SETTINGS_MANAGER = {
  userId: 2,
  sessionId: 's2',
  username: 'owner',
  role: 'admin',
  permissions: ['canManageSettings'],
  tenantId: 't1',
  accountId: 'a1',
} as never;

async function main(): Promise<void> {
  // Pure gate bars.
  assert.equal(isSecretSettingKey('brand_new_gateway_secret_key'), true, 'planted secret key is secret by pattern');
  assert.equal(isSecretSettingKey('vanSettlementRequireSupervisorPin'), false, 'PIN-gate flag is not a secret');
  assert.equal(isSecretSettingKey('requirePasswordOnShiftOpen'), false, 'password-gate flag is not a secret');
  assert.equal(isSettingKeyReadable('currency', false), true, 'currency readable by cashier');
  assert.equal(isSettingKeyReadable('totally_new_operational_key', false), false, 'unknown key default-denied');
  assert.equal(isSettingKeyReadable('totally_new_operational_key', true), true, 'unknown key kept for manager');
  assert.equal(isSettingKeyReadable('storefront_stripe_secret_key', true), false, 'secret withheld from manager too');
  assert.ok(PUBLIC_OPERATIONAL_SETTING_KEYS.size > 200, 'allowlist covers the operational surface');
  assert.equal(PUBLIC_OPERATIONAL_SETTING_KEYS.has('managerPin'), false, 'managerPin never allowlisted');

  // Low-privilege read through the real getSettings.
  const low = await makeReads().getSettings(CASHIER);
  assert.equal(low.currency, 'EGP', 'cashier keeps currency');
  assert.equal(low.storeName, 'متجر الاختبار', 'cashier keeps store identity');
  assert.equal(low.taxRate, 14, 'cashier keeps tax rate');
  assert.equal(low.receiptWidthMm, 80, 'cashier keeps print width');
  assert.equal(low.vanRepDiscountCapPercent, 5, 'cashier/rep keeps van discount cap');
  assert.equal(low.instapayAddress, 'shop@instapay', 'cashier keeps payment receiving address');
  assert.equal(low.vanSettlementRequireSupervisorPin, true, 'cashier keeps PIN-gate flag');
  assert.equal(low.vanPrintShowWarehouse, false, 'double-encoded "false" print toggle coerces to boolean false');
  assert.equal(low.printShowLocation, false, 'double-encoded "false" printShowLocation coerces to boolean false');
  assert.equal(low.hasManagerPin, true, 'hasManagerPin indicator present');
  for (const key of SECRET_KEYS) {
    assert.equal(key in low, false, `secret ${key} must not reach a cashier`);
  }
  assert.equal('totally_new_operational_key' in low, false, 'unknown key default-denied for cashier');
  assert.equal('payroll_policies' in low, false, 'admin blob default-denied for cashier');
  const lowJson = JSON.stringify(low);
  for (const planted of ['sk_live_planted', 'wa_planted', 'tg_planted', 'future_secret_planted', 'mail_planted']) {
    assert.equal(lowJson.includes(planted), false, `planted value ${planted} absent from cashier payload`);
  }

  // Settings-manager read: non-secret data intact, secrets still withheld.
  const manager = await makeReads().getSettings(SETTINGS_MANAGER);
  assert.equal(manager.currency, 'EGP', 'manager keeps currency');
  assert.equal(manager.totally_new_operational_key, 'new_value', 'manager keeps unknown non-secret key');
  assert.deepEqual(manager.payroll_policies, { directAdvanceCashCap: 2000 }, 'manager keeps admin blob');
  assert.equal(manager.hasManagerPin, true, 'manager sees hasManagerPin');
  for (const key of SECRET_KEYS) {
    assert.equal(key in manager, false, `secret ${key} withheld from settings manager`);
  }

  console.log('settings-allowlist-secrets.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
