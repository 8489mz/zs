import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ArgumentsHost } from '@nestjs/common';
import { GlobalExceptionFilter } from '../../src/common/filters/global-exception.filter';
import type { LoggerService } from '../../src/core/logging/logger.service';
import type { TelegramAlertsService } from '../../src/core/alerts/telegram-alerts.service';

/*
 * Item 6 (closure 2026-12-20): the exception filter has two external
 * alert paths — Telegram and the critical-alert webhook. Both must
 * apply the same redaction; the webhook must never receive the raw
 * exception.message when it carries credentials.
 */

const SECRETS = [
  'hunter2-password-value',
  'bearer-token-value-123456',
  'db-pass-value',
  'api-key-value-789',
  '123456789:AAEtelegram-token-value-abcdefghij',
];

async function main(): Promise<void> {
  const silentLogger = {
    error: () => undefined,
    warn: () => undefined,
    log: () => undefined,
    debug: () => undefined,
  } as unknown as LoggerService;

  const telegramMessages: string[] = [];
  const telegramStub = {
    sendIncidentAlert: async (_title: string, message: string) => {
      telegramMessages.push(message);
    },
  } as unknown as TelegramAlertsService;

  const webhookBodies: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalWebhook = process.env.CRITICAL_ALERT_WEBHOOK_URL;
  const originalConsoleError = console.error;
  globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
    webhookBodies.push(String(init?.body ?? ''));
    return new Response('ok', { status: 200 });
  }) as typeof fetch;
  process.env.CRITICAL_ALERT_WEBHOOK_URL = 'https://alerts.example.com/hook';
  console.error = () => undefined;

  try {
    const filter = new GlobalExceptionFilter(silentLogger, telegramStub);
    let status = 0;
    const req = {
      method: 'POST',
      url: '/api/v1/sales?token=query-secret-value',
      headers: { 'x-request-id': 'req-redact-1' },
    };
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json() {
        return this;
      },
    };
    const host = {
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
    } as unknown as ArgumentsHost;

    const credentialMessage =
      `connect failed password=${SECRETS[0]} Authorization: Bearer ${SECRETS[1]} ` +
      `postgresql://zs:${SECRETS[2]}@db.example.com:5432/zs api_key=${SECRETS[3]} bot ${SECRETS[4]}`;
    filter.catch(new Error(credentialMessage), host);
    await new Promise((resolveImmediate) => setImmediate(resolveImmediate));

    assert.equal(status, 500, '500 response is still returned');
    assert.equal(webhookBodies.length, 1, 'webhook alert path fired once');
    assert.equal(telegramMessages.length, 1, 'telegram alert path fired once');

    for (const secret of [...SECRETS, 'query-secret-value']) {
      assert.ok(!webhookBodies[0].includes(secret), `webhook body must not carry raw secret: ${secret}`);
      assert.ok(!telegramMessages[0].includes(secret), `telegram body must not carry raw secret: ${secret}`);
    }
    assert.ok(webhookBodies[0].includes('[REDACTED]'), 'webhook body shows the redaction marker');
    assert.ok(!webhookBodies[0].includes(credentialMessage), 'webhook body is not the raw exception message');

    const parsed = JSON.parse(webhookBodies[0]) as { error?: string; content?: string };
    assert.ok(parsed.error && parsed.error.includes('[REDACTED]'), 'webhook error field is redacted');
    assert.ok(parsed.content && parsed.content.includes('[REDACTED]'), 'webhook content field is redacted');
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
    if (originalWebhook === undefined) delete process.env.CRITICAL_ALERT_WEBHOOK_URL;
    else process.env.CRITICAL_ALERT_WEBHOOK_URL = originalWebhook;
  }

  // CI wiring: this spec runs in the critical matrix.
  const specs = (
    JSON.parse(readFileSync(resolve(__dirname, '../../scripts/critical-specs.json'), 'utf8')) as { specs: string[] }
  ).specs;
  assert.ok(
    specs.includes('test/critical/global-exception-alert-redaction.spec.ts'),
    'this spec must be wired into critical-specs.json',
  );

  console.log('global-exception-alert-redaction.spec: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
