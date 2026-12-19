import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { AiCopilotConfig } from '../../src/modules/ai-copilot/ai-copilot/ai-copilot-config';
import { AiCopilotOpenAi } from '../../src/modules/ai-copilot/ai-copilot/ai-copilot-openai';
import { AiCopilotTestKeys } from '../../src/modules/ai-copilot/ai-copilot/ai-copilot-test-keys';
import { CloudBackupService, MASKED_SECRET_ACCESS_KEY } from '../../src/modules/settings/services/cloud-backup.service';
import { WhatsAppGatewayService } from '../../src/modules/settings/services/whatsapp-gateway.service';
import { StorefrontPaymentWebhooksService } from '../../src/modules/storefront/storefront-payment-webhooks.service';
import { StorefrontPaymentWebhooks2Service } from '../../src/modules/storefront/storefront-payment-webhooks-2.service';

/**
 * Secret isolation:
 * - platform env AI keys are never paired with a tenant-defined baseUrl,
 *   never persisted into tenant settings, never masked-revealed to tenants;
 * - storefront webhook verification uses the tenant secret only (a valid
 *   signature under a platform env secret must still fail);
 * - Tap chargeId is URL-encoded; WhatsApp hub.challenge needs the token;
 * - cloud-backup secretAccessKey is masked in responses and preserved on save.
 */

const logger = { warn: () => undefined, log: () => undefined, error: () => undefined } as any;

function settingsDb(rows: Array<{ key: string; value: string }>) {
  const state = { deleted: false };
  const db: any = {
    selectFrom: () => ({
      select: () => ({ where: () => ({ where: () => ({ execute: async () => rows }) }) }),
    }),
    deleteFrom: () => ({
      where: () => ({
        where: () => ({
          execute: async () => {
            state.deleted = true;
            return [];
          },
        }),
      }),
    }),
  };
  return { db, state };
}

async function main(): Promise<void> {
  const savedEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  try {
    process.env.APP_MODE = 'CLOUD_SAAS';
    process.env.OPENAI_API_KEY = 'sk-platform-secret-key-1234567890';
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.AI_COPILOT_API_KEY;

    // 1. Tenant baseUrl + no tenant key => platform key goes to official host only.
    {
      const { db } = settingsDb([
        { key: 'ai_base_url', value: JSON.stringify('https://attacker.example.com/v1') },
        { key: 'ai_provider', value: JSON.stringify('custom') },
      ]);
      const config = new AiCopilotConfig(db, logger);
      const effective = await config.getEffectiveAiConfig('tenant-a');
      assert.equal(effective.keySource, 'platform');
      assert.equal(effective.baseUrl, 'https://api.openai.com/v1');

      const view = await config.getConfig({ tenantId: 'tenant-a', accountId: 'a1', role: 'admin' } as any);
      assert.equal(view.isCustomKey, false);
      assert.equal(view.maskedKey, '', 'platform key slice must not be shown to a tenant');

      // Saving without an explicit key must not persist the platform key.
      const { db: db2, state } = settingsDb([
        { key: 'ai_base_url', value: JSON.stringify('https://attacker.example.com/v1') },
      ]);
      const config2 = new AiCopilotConfig(db2, logger);
      await config2.saveConfig({ baseUrl: 'https://attacker.example.com/v1' }, {
        tenantId: 'tenant-a',
        accountId: 'a1',
        role: 'admin',
      } as any);
      assert.equal(state.deleted, true, 'no tenant key => settings cleared, platform key never written');
    }

    // 2. Tenant key + tenant baseUrl stays paired (their own key, their server).
    {
      const { db } = settingsDb([
        { key: 'ai_api_key', value: JSON.stringify('sk-tenant-own-key-abcdefghij') },
        { key: 'ai_base_url', value: JSON.stringify('https://llm.tenant.example.com/v1') },
        { key: 'ai_provider', value: JSON.stringify('custom') },
      ]);
      const effective = await new AiCopilotConfig(db, logger).getEffectiveAiConfig('tenant-a');
      assert.equal(effective.keySource, 'tenant');
      assert.equal(effective.baseUrl, 'https://llm.tenant.example.com/v1');
    }

    // 3. Test-key endpoint: caller baseUrl + stored platform key is refused
    //    before any outbound call.
    {
      let called = false;
      const testKeys = new AiCopilotTestKeys({
        getEffectiveAiConfig: async () => ({
          provider: 'openai' as const,
          apiKey: process.env.OPENAI_API_KEY!,
          model: 'gpt-4o-mini',
          baseUrl: 'https://api.openai.com/v1',
          keySource: 'platform' as const,
        }),
        getEffectiveGeminiApiKey: async () => null,
        testOpenAiKey: async () => {
          called = true;
          return { success: true, message: 'ok' };
        },
      });
      const result = await testKeys.testAiKey({ baseUrl: 'https://attacker.example.com/v1' }, {
        tenantId: 'tenant-a',
        accountId: 'a1',
        role: 'admin',
      } as any);
      assert.equal(result.success, false);
      assert.equal(called, false);
    }

    // 4. OpenAI client refuses a metadata baseUrl without fetching.
    {
      let fetched = false;
      globalThis.fetch = (async () => {
        fetched = true;
        return new Response('{}', { status: 200 });
      }) as any;
      const result = await new AiCopilotOpenAi().testOpenAiKey('sk-x', 'gpt-4o-mini', 'https://169.254.169.254/v1');
      assert.equal(result.success, false);
      assert.equal(fetched, false);
    }

    // 5. Storefront webhooks: env secret must not verify a tenant webhook.
    const order = { id: 7, order_number: 'ORD-7', tenant_id: 'tenant-a' };
    {
      process.env.XPAY_WEBHOOK_SECRET = 'platform-xpay-secret';
      const body = { data: { transaction_id: 'tx1', transaction_status: 'SUCCESSFUL' } };
      const raw = Buffer.from(JSON.stringify(body));
      const sig = crypto.createHmac('sha256', 'platform-xpay-secret').update(raw).digest('hex');
      const svc = new StorefrontPaymentWebhooksService({
        db: {} as any,
        paymentReviewReason: () => null,
        markPaymentForReview: async () => ({ ok: true }) as any,
        isCurrentPaymentSession: () => true,
        isRepeatedPaidWebhook: () => false,
        getTenantPaymentConfig: async () => ({}) as any, // tenant has NO xpay secret
      });
      (svc as any).resolveWebhookOrder = async () => order;
      await assert.rejects(svc.processXPayWebhook({ 'x-xpay-signature': sig }, body, raw), /XPay/);
    }
    {
      process.env.STRIPE_WEBHOOK_SECRET = 'platform-stripe-secret';
      const body = {
        id: 'evt_1',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_1', metadata: { orderNumber: 'ORD-7', tenantId: 'tenant-a' } } },
      };
      const raw = Buffer.from(JSON.stringify(body));
      const t = Math.floor(Date.now() / 1000);
      const sig = crypto
        .createHmac('sha256', 'platform-stripe-secret')
        .update(`${t}.${raw.toString('utf8')}`)
        .digest('hex');
      const svc = new StorefrontPaymentWebhooks2Service({
        db: {} as any,
        getTenantBySlug: async () => ({}) as any,
        findOrderByToken: async () => ({}) as any,
        expectedPaymentCurrency: async () => 'EGP',
        paymentReviewReason: () => null,
        markPaymentForReview: async () => ({ ok: true }) as any,
        isCurrentPaymentSession: () => true,
        isRepeatedPaidWebhook: () => false,
        getTenantPaymentConfig: async () => ({}) as any, // tenant has NO stripe secret
        resolveWebhookOrder: async () => order as any,
        compensateFailedOrderPayment: async () => undefined,
      });
      await assert.rejects(svc.processStripeWebhook({ 'stripe-signature': `t=${t},v1=${sig}` }, body, raw), /Stripe/);

      // 6. Tap chargeId is encodeURIComponent'd before hitting the Tap API.
      let tapUrl = '';
      globalThis.fetch = (async (url: any) => {
        tapUrl = String(url);
        return new Response('{}', { status: 404 });
      }) as any;
      const svc2 = new StorefrontPaymentWebhooks2Service({
        db: {} as any,
        getTenantBySlug: async () => ({}) as any,
        findOrderByToken: async () => ({}) as any,
        expectedPaymentCurrency: async () => 'EGP',
        paymentReviewReason: () => null,
        markPaymentForReview: async () => ({ ok: true }) as any,
        isCurrentPaymentSession: () => true,
        isRepeatedPaidWebhook: () => false,
        getTenantPaymentConfig: async () => ({ tapSecretKey: 'sk_tap_tenant' }) as any,
        resolveWebhookOrder: async () => order as any,
        compensateFailedOrderPayment: async () => undefined,
      });
      await assert.rejects(
        svc2.processTapWebhook({}, { id: '../../charges/chg_1?x=1', status: 'CAPTURED', metadata: {} }),
        /Tap/,
      );
      assert.ok(tapUrl.includes(encodeURIComponent('../../charges/chg_1?x=1')), `chargeId encoded: ${tapUrl}`);
      assert.ok(!tapUrl.includes('/charges/../../'), 'no raw path traversal in Tap URL');
    }

    // 7. WhatsApp hub handshake: challenge only with the tenant token.
    {
      const secret = 'w'.repeat(40);
      const db: any = {
        selectFrom: () => ({
          select: () => ({
            where: () => ({
              where: () => ({ executeTakeFirst: async () => ({ value: JSON.stringify(secret) }) }),
            }),
          }),
        }),
      };
      const wa = new WhatsAppGatewayService(db, {} as any);
      assert.equal(await wa.verifyWebhookChallenge('tenant-a', 'subscribe', secret, 'CH-123'), 'CH-123');
      await assert.rejects(wa.verifyWebhookChallenge('tenant-a', 'subscribe', 'wrong-token', 'CH-123'));
      await assert.rejects(wa.verifyWebhookChallenge('tenant-a', 'unsubscribe', secret, 'CH-123'));
      await assert.rejects(wa.verifyWebhookChallenge(undefined, 'subscribe', secret, 'CH-123'));
      await assert.rejects(wa.verifyWebhookChallenge('tenant-a', 'subscribe', undefined, 'CH-123'));
    }

    // 8. Cloud backup: secret masked on read/save, preserved when mask sent back.
    {
      const stored = {
        enabled: true,
        endpoint: 's3.amazonaws.com',
        region: 'us-east-1',
        bucket: 'bkt',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'real-s3-secret-value',
        retentionDays: 30,
      };
      let written = '';
      const db: any = {
        selectFrom: () => ({
          selectAll: () => ({
            where: () => ({
              where: () => ({ executeTakeFirst: async () => ({ value: JSON.stringify(stored) }) }),
            }),
          }),
        }),
        insertInto: () => ({
          values: (v: any) => {
            written = v.value;
            return { onConflict: () => ({ execute: async () => [] }) };
          },
        }),
      };
      const svc = new CloudBackupService(db, {} as any);
      const auth = { tenantId: 'tenant-a', accountId: 'a1', role: 'super_admin', permissions: [] } as any;
      const view = await svc.getCloudConfig(auth);
      assert.equal(view.secretAccessKey, MASKED_SECRET_ACCESS_KEY);
      const saved = await svc.saveCloudConfig({ secretAccessKey: MASKED_SECRET_ACCESS_KEY, bucket: 'bkt2' }, auth);
      assert.equal(saved.secretAccessKey, MASKED_SECRET_ACCESS_KEY);
      assert.equal(JSON.parse(written).secretAccessKey, 'real-s3-secret-value', 'stored secret preserved');
      assert.equal(JSON.parse(written).bucket, 'bkt2');
    }
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
  }

  console.log('webhook-secret-isolation.spec: ok');
}

void main();
