/*
Prompt 2 [SA1,SA2,SA11]: billingPeriodMonths catalog-only (DTO,
pricing, grant engine); Paymob persisted payment order with webhook
HMAC + exact amount/currency/order match, never trusting order.data;
developer update-plan session guard + secret >=16 + lockout.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as crypto from 'node:crypto';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { InitiateOnlinePaymentDto } from '../../src/modules/tenant-subscription/dto/tenant-subscription.dto';
import { PricingCatalogService } from '../../src/modules/tenant-subscription/pricing/pricing-catalog.service';
import { decideSubscriptionGrant } from '../../src/modules/tenant-subscription/gateways/subscription-grant.engine';
import { PaymobGatewayService } from '../../src/modules/tenant-subscription/gateways/paymob.gateway';
import { PaymentManagerService } from '../../src/modules/tenant-subscription/gateways/payment-manager.service';
import { DeveloperController } from '../../src/modules/saas-admin/developer.controller';
import { SessionAuthGuard } from '../../src/core/auth/guards/session-auth.guard';
import { SuperAdminRoleGuard } from '../../src/core/auth/guards/super-admin-role.guard';

function paymobBody(overrides: Record<string, unknown> = {}): any {
  return {
    obj: {
      amount_cents: 120000,
      created_at: '2026-12-22T00:00:00',
      currency: 'EGP',
      error_occured: false,
      has_parent_transaction: false,
      id: 555,
      integration_id: 1,
      is_3d_secure: false,
      is_auth: false,
      is_capture: false,
      is_refunded: false,
      is_standalone_payment: true,
      is_voided: false,
      order: {
        id: 777,
        merchant_order_id: 'PAYMOB-spec-1',
        // Attacker-planted: must be ignored entirely.
        data: { tenant_id: 'victim', plan_id: 99, duration_months: 120 },
      },
      owner: 1,
      pending: false,
      source_data: { pan: '1234', sub_type: 'MasterCard', type: 'card' },
      success: true,
      ...overrides,
    },
  };
}
function hmacFor(body: any, secret: string): string {
  const obj = body.obj;
  const concatenated = [
    obj.amount_cents,
    obj.created_at,
    obj.currency,
    obj.error_occured,
    obj.has_parent_transaction,
    obj.id,
    obj.integration_id,
    obj.is_3d_secure,
    obj.is_auth,
    obj.is_capture,
    obj.is_refunded,
    obj.is_standalone_payment,
    obj.is_voided,
    obj.order?.id,
    obj.owner,
    obj.pending,
    obj.source_data?.pan,
    obj.source_data?.sub_type,
    obj.source_data?.type,
    obj.success,
  ].join('');
  return crypto.createHmac('sha512', secret).update(concatenated).digest('hex');
}

async function main(): Promise<void> {
  // SA1 catalog-only durations.
  for (const months of [1, 12]) {
    const dto = plainToInstance(InitiateOnlinePaymentDto, { planId: 1, billingPeriodMonths: months });
    assert.equal(validateSync(dto).length, 0, `months=${months}`);
  }
  for (const months of [0, 2, 11, 13, 120]) {
    const dto = plainToInstance(InitiateOnlinePaymentDto, { planId: 1, billingPeriodMonths: months });
    assert.ok(validateSync(dto).length > 0, `months=${months} must refuse`);
  }
  const pricing = new PricingCatalogService();
  const monthly = pricing.priceForLevel({ levelId: 'L1', billingPeriodMonths: 1 });
  const annual = pricing.priceForLevel({ levelId: 'L1', billingPeriodMonths: 12 });
  assert.ok(monthly && annual && annual.amount > monthly.amount);
  for (const months of [11, 120, 0]) {
    assert.equal(pricing.priceForLevel({ levelId: 'L1', billingPeriodMonths: months }), null);
  }
  const grantBase = {
    transactionReference: 'ref-1',
    alreadyRecorded: false,
    currentPeriodEndsAt: null,
    currentPeriodIsLive: false,
    now: new Date('2026-12-22T00:00:00Z'),
  };
  assert.equal(decideSubscriptionGrant({ ...grantBase, durationMonths: 12 }).action, 'grant');
  for (const months of [0, 11, 120, Number.NaN]) {
    const decision = decideSubscriptionGrant({ ...grantBase, durationMonths: months });
    assert.deepEqual(decision, { action: 'refuse', reason: 'invalid_duration' });
  }

  // SA2 Paymob: HMAC valid, order.data ignored.
  process.env.PAYMOB_HMAC_SECRET = 'prompt2-spec-hmac-secret';
  const gateway = new PaymobGatewayService();
  const body = paymobBody();
  const parsed = await gateway.verifyAndParseWebhook({ hmac: hmacFor(body, process.env.PAYMOB_HMAC_SECRET) }, body);
  assert.equal(parsed.isValid, true);
  assert.equal(parsed.tenantId, undefined);
  assert.equal(parsed.planId, undefined);
  assert.equal(parsed.durationMonths, undefined);
  assert.equal(parsed.gatewayOrderId, '777');
  assert.equal(parsed.amountCents, 120000);

  // Manager: persisted order mismatch grants nothing; exact match grants
  // the saved tenant/plan/duration only.
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, slug text, status text, plan_id int, updated_at timestamptz);
      CREATE TABLE saas_plans (id int PRIMARY KEY, name text, price numeric, currency text, billing_period_months int, is_active boolean, feature_plan_id int);
      CREATE TABLE subscription_payment_orders (
        id serial PRIMARY KEY, tenant_id text, account_id int, gateway text,
        merchant_order_id text UNIQUE, gateway_order_id text, plan_id int,
        billing_period_months int, expected_amount numeric, currency text,
        status text DEFAULT 'pending', transaction_reference text,
        created_at timestamptz DEFAULT now(), paid_at timestamptz, updated_at timestamptz DEFAULT now());
      CREATE TABLE tenant_subscriptions (
        id serial PRIMARY KEY, tenant_id text, plan_id int, status text,
        starts_at timestamptz, ends_at timestamptz, grace_ends_at timestamptz,
        auto_renew boolean, created_at timestamptz, updated_at timestamptz);
      CREATE TABLE tenant_subscription_payments (
        id serial PRIMARY KEY, tenant_id text, subscription_id int, amount numeric,
        currency text, method text, reference text, paid_at timestamptz, created_at timestamptz);
      INSERT INTO tenants VALUES ('tenant-a', 'tenant-a', 'trial', NULL, now());
      INSERT INTO saas_plans VALUES (3, 'Pro', 1200, 'EGP', 12, true, NULL);
      INSERT INTO subscription_payment_orders
        (tenant_id, gateway, merchant_order_id, gateway_order_id, plan_id, billing_period_months, expected_amount, currency)
        VALUES ('tenant-a', 'paymob', 'PAYMOB-spec-1', '777', 3, 12, 1200, 'EGP');
    `);
    const manager = new PaymentManagerService(
      db as never,
      { log: async () => undefined } as never,
      { invalidateTenant: () => undefined } as never,
      {} as never,
      gateway,
      {} as never,
    );
    const wrongAmount = paymobBody({ amount_cents: 100 });
    const mismatch = await manager.processWebhook(
      'paymob',
      { hmac: hmacFor(wrongAmount, process.env.PAYMOB_HMAC_SECRET) },
      wrongAmount,
    );
    assert.equal(mismatch.ok, false);
    let subs = await db.selectFrom('tenant_subscriptions').selectAll().execute();
    assert.equal(subs.length, 0, 'mismatch must grant nothing');

    const ok = await manager.processWebhook('paymob', { hmac: hmacFor(body, process.env.PAYMOB_HMAC_SECRET) }, body);
    assert.equal(ok.ok, true);
    assert.equal(ok.renewed, true);
    subs = await db.selectFrom('tenant_subscriptions').selectAll().execute();
    assert.equal(subs.length, 1);
    assert.equal(subs[0].tenant_id, 'tenant-a');
    assert.equal(subs[0].plan_id, 3);
    const order = await db.selectFrom('subscription_payment_orders').selectAll().executeTakeFirstOrThrow();
    assert.equal(order.status, 'paid');
    const replay = await manager.processWebhook(
      'paymob',
      { hmac: hmacFor(body, process.env.PAYMOB_HMAC_SECRET) },
      body,
    );
    assert.equal(replay.duplicate, true);
    subs = await db.selectFrom('tenant_subscriptions').selectAll().execute();
    assert.equal(subs.length, 1, 'replay must not double-grant');
  } finally {
    await db.destroy();
  }

  // SA11 developer: guard metadata, short secret, lockout.
  const guards = Reflect.getMetadata(GUARDS_METADATA, DeveloperController.prototype.updatePlan) ?? [];
  assert.ok(guards.includes(SessionAuthGuard), 'update-plan requires a session');
  assert.ok(guards.includes(SuperAdminRoleGuard), 'update-plan requires platform super admin');
  const config = {
    get: (key: string) =>
      key === 'APP_MODE' ? 'LOCAL_PILOT' : key === 'DEVELOPER_MASTER_PASSWORD' ? 'short' : undefined,
  };
  const service = {
    getDeveloperMasterPasswordHash: async () => null,
    developerUpdateTenantPlan: async () => ({ ok: true }),
  };
  const controller = new DeveloperController(service as never, config as never);
  const req = { ip: '127.0.0.1', authContext: { username: 'root' } } as never;
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(() => controller.updatePlan({ masterPassword: 'short' } as never, req));
  }
  await assert.rejects(
    () => controller.updatePlan({ masterPassword: 'a-very-long-secret-123' } as never, req),
    /locked/i,
  );

  console.log('prompt2 subscriptions/paymob/developer checks passed');
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
