/*
 * Prompt 3 [C12, C13, SA6, S8]: secret-leak closure. Drives the real
 * validation pipe, logger redaction, settings allowlist and
 * delivery-aggregators service (PGlite). Removing any fix turns
 * this spec red.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { IsString, MinLength } from 'class-validator';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { requestValidationPipe } from '../../src/common/pipes/request-validation.pipe';
import { deepRedactForLog, redactSecretsInString } from '../../src/core/logging/logger.service';
import { isSecretSettingKey, isSettingKeyReadable } from '../../src/modules/settings/settings/settings-read-allowlist';
import { DeliveryAggregatorsService } from '../../src/modules/sales/services/delivery-aggregators.service';

const ROOT = path.resolve(__dirname, '../../..');

class PasswordDto {
  @IsString()
  @MinLength(12)
  newPassword!: string;

  @IsString()
  managerPin!: string;
}

async function testValidationPipeLogsNoRawValues(): Promise<void> {
  const secret = 's3cr3t-x';
  const pin = 987654;
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(' '));
  try {
    await assert.rejects(
      () =>
        requestValidationPipe.transform(
          { newPassword: secret, managerPin: pin },
          { type: 'body', metatype: PasswordDto, data: '' },
        ),
      'invalid password payload is rejected',
    );
  } finally {
    console.error = original;
  }
  const all = logged.join('\n');
  assert.ok(!all.includes(secret), `raw password value must not reach logs: ${all}`);
  assert.ok(!all.includes(String(pin)), `raw PIN value must not reach logs: ${all}`);
  assert.ok(all.includes('newPassword'), 'field name is logged for diagnosis');
}

function testLoggerDeepRedaction(): void {
  const payload = {
    context: [
      {
        a: {
          b: {
            c: {
              oldPassword: 'old-secret-1',
              newPassword: 'new-secret-2',
              currentPassword: 'cur-secret-3',
              managerPin: 'pin-secret-4',
              pin: 'pin-secret-5',
              sessionId: 'sess-secret-6',
              apiKey: 'key-secret-7',
              secret: 'sec-secret-8',
              token: 'tok-secret-9',
              authorization: 'Bearer auth-secret-10',
              keep: 'visible-value',
            },
          },
        },
      },
    ],
  };
  const out = JSON.stringify(deepRedactForLog(payload));
  for (let i = 1; i <= 10; i += 1) {
    assert.ok(!out.includes(`secret-${i}`), `deep secret ${i} redacted: ${out}`);
  }
  assert.ok(out.includes('visible-value'), 'non-secret fields stay readable');
  assert.ok(out.includes('[REDACTED]'));

  const circular: Record<string, unknown> = { password: 'circ-secret' };
  circular.self = circular;
  assert.ok(!JSON.stringify(deepRedactForLog(circular)).includes('circ-secret'), 'circular payload safe');

  for (const [input, leaked] of [
    ['Authorization: Bearer abc.def.ghi', 'abc.def.ghi'],
    ['login failed password=hunter2secret user=admin', 'hunter2secret'],
    ['{"apiKey":"json-secret-value","ok":true}', 'json-secret-value'],
    ['postgres://user:dbpass-secret@host:5432/db', 'dbpass-secret'],
    ['managerPin: 135790', '135790'],
  ] as const) {
    assert.ok(!redactSecretsInString(input).includes(leaked), `string secret redacted: ${input}`);
  }
}

function testSettingsAllowlistSecrets(): void {
  for (const key of [
    'cloudBackupConfig',
    'marketplace_amazon_config',
    'marketplace_noon_config',
    'marketplace_jumia_config',
    'marketplace_trendyol_config',
    'marketplace_future_config',
  ]) {
    assert.equal(isSecretSettingKey(key), true, `${key} classified secret`);
    assert.equal(isSettingKeyReadable(key, true), false, `${key} never returned, even to settings managers`);
    assert.equal(isSettingKeyReadable(key, false), false, `${key} never returned to general permission`);
  }
  assert.equal(isSettingKeyReadable('storeName', false), true, 'operational keys still readable');
  assert.equal(isSettingKeyReadable('currency', true), true);
}

async function testAggregatorsHideSecrets(): Promise<void> {
  const controller = fs.readFileSync(
    path.join(ROOT, 'backend/src/modules/sales/controllers/delivery-aggregators.controller.ts'),
    'utf8',
  );
  assert.ok(!/@AllowAuthenticated\(\)/.test(controller), 'no AllowAuthenticated on aggregators');
  assert.ok(
    /@RequireAnyPermission\('settings', 'canManageSettings'\)/.test(controller),
    'channel management requires explicit settings permission',
  );

  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await sql`CREATE TABLE settings (tenant_id TEXT, key TEXT, value TEXT)`.execute(db);
    await sql`
      CREATE TABLE pos_delivery_aggregators (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        tenant_id TEXT, account_id TEXT, code TEXT, name TEXT, name_en TEXT,
        commission_rate NUMERIC, price_markup_percentage NUMERIC, price_markup_fixed NUMERIC,
        is_active BOOLEAN, auto_accept_orders BOOLEAN, api_key TEXT, webhook_secret TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW()
      )`.execute(db);
    await sql`
      INSERT INTO pos_delivery_aggregators
        (tenant_id, account_id, code, name, commission_rate, is_active, auto_accept_orders, api_key, webhook_secret)
      VALUES ('t1', 'a1', 'talabat', 'Talabat', 15, true, true, 'agg-api-key-secret', 'agg-webhook-secret')
    `.execute(db);
    const service = new DeliveryAggregatorsService(db as never);
    const rows = (await service.listAggregators({ tenantId: 't1', accountId: 'a1' } as never)) as Array<
      Record<string, unknown>
    >;
    const talabat = rows.find((r) => r.code === 'talabat');
    assert.ok(talabat, 'seeded channel listed');
    assert.ok(!('api_key' in talabat!), 'api_key hidden in list');
    assert.ok(!('webhook_secret' in talabat!), 'webhook_secret hidden in list');
    assert.equal(talabat!.has_api_key, true);
    assert.equal(talabat!.has_webhook_secret, true);
    assert.ok(!JSON.stringify(rows).includes('agg-api-key-secret'));
    assert.ok(!JSON.stringify(rows).includes('agg-webhook-secret'));
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await testValidationPipeLogsNoRawValues();
  testLoggerDeepRedaction();
  testSettingsAllowlistSecrets();
  await testAggregatorsHideSecrets();
  console.log('prompt3-secret-leak-closure.spec: ok');
}

void main();
