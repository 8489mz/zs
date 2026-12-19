/*
 * Core Pack 3 Axis 2: no raw `req.ip` as a rate-limit / audit IP in
 * public trial signup, frontend-error logs, sessions login/MFA,
 * saas-admin impersonation, or the maritime customer portal. Behind
 * nginx raw `req.ip` is the proxy for everyone (one shared bucket /
 * useless audit IP), and a raw X-Forwarded-For is forgeable.
 * resolveClientIp trusts X-Real-IP only from a proxy peer.
 * Behavioural cases drive the real controllers with stub services;
 * source assertions pin sessions/saas-admin (whose constructors need
 * the full DI graph) to the same resolver. Reverting any site to raw
 * req.ip / x-forwarded-for fails this spec.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PublicController } from '../../src/modules/public/public.controller';
import { LogsController } from '../../src/core/logging/logs.controller';
import { MaritimeCustomerPortalController } from '../../src/modules/maritime-freight/maritime-customer-portal.controller';

let checks = 0;
function ok(cond: unknown, msg: string): void {
  checks += 1;
  assert.ok(cond, msg);
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  checks += 1;
  assert.equal(actual, expected, msg);
}

const SRC = join(__dirname, '..', '..', 'src');
function source(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8');
}

function testSourcePins(): void {
  const files: Array<[string, string]> = [
    ['modules/public/public.controller.ts', 'trial signup'],
    ['core/logging/logs.controller.ts', 'frontend-error logs'],
    ['modules/sessions/sessions.controller.ts', 'sessions'],
    ['modules/saas-admin/saas-admin.controller.ts', 'saas-admin'],
    ['modules/maritime-freight/maritime-customer-portal.controller.ts', 'maritime portal'],
  ];
  for (const [rel, label] of files) {
    const text = source(rel);
    ok(text.includes('resolveClientIp'), `${label} resolves the client IP via resolveClientIp`);
    ok(!/ipAddress:\s*req\.ip\b/.test(text), `${label} never passes raw req.ip as ipAddress`);
    ok(!/ip:\s*req\.ip\b/.test(text), `${label} never passes raw req.ip as ip`);
    ok(!text.includes("headers?.['x-forwarded-for']"), `${label} never trusts raw x-forwarded-for`);
    ok(!text.includes("headers['x-forwarded-for']"), `${label} never trusts raw x-forwarded-for (bracket form)`);
  }
  const sessions = source('modules/sessions/sessions.controller.ts');
  ok(
    (sessions.match(/ipAddress:\s*this\.clientIp\(req\)/g) ?? []).length >= 2,
    'sessions login and MFA both record the resolved client IP',
  );
  const saas = source('modules/saas-admin/saas-admin.controller.ts');
  ok(
    (saas.match(/ipAddress:\s*resolveClientIp\(/g) ?? []).length >= 2,
    'saas-admin impersonate and exit both record the resolved client IP',
  );
}

async function testTrialSignupIp(): Promise<void> {
  const seen: string[] = [];
  const controller = new PublicController(
    {
      signup: async (_body: unknown, ip: string) => {
        seen.push(ip);
        return { ok: true };
      },
    } as never,
    {} as never,
  );
  const body = { ownerEmail: 'owner@example.com', ownerPhone: '01001234567' } as never;
  // Behind nginx: peer is the proxy, real client in X-Real-IP.
  await controller.signup(body, {
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-real-ip': '41.33.10.5' },
  } as never);
  eq(seen[0], '41.33.10.5', 'trial signup rate-limits on the real client IP, not the proxy');
  // Direct public peer cannot forge its bucket with the header.
  await controller.signup(body, {
    ip: '41.33.10.5',
    socket: { remoteAddress: '41.33.10.5' },
    headers: { 'x-real-ip': '1.2.3.4' },
  } as never);
  eq(seen[1], '41.33.10.5', 'direct peer cannot forge X-Real-IP');
}

async function testLogsIp(): Promise<void> {
  const keys: string[] = [];
  const controller = new LogsController(
    { error: () => undefined } as never,
    {
      hit: async (key: string) => {
        keys.push(key);
        return { allowed: true };
      },
    } as never,
  );
  await controller.logFrontendError(
    { message: 'boom' },
    {
      ip: '127.0.0.1',
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-real-ip': '41.33.10.7' },
    },
  );
  eq(keys[0], 'frontend-error:41.33.10.7', 'frontend-error bucket is per real client, not per proxy');
  await controller.logFrontendError(
    { message: 'boom' },
    {
      ip: '41.33.10.7',
      headers: { 'x-real-ip': '1.2.3.4' },
    },
  );
  eq(keys[1], 'frontend-error:41.33.10.7', 'direct peer cannot forge its frontend-error bucket');
}

async function testMaritimePortalIp(): Promise<void> {
  const seen: Array<Record<string, unknown>> = [];
  const controller = new MaritimeCustomerPortalController({
    verifyCustomerToken: async () => ({ customerId: 1 }),
    approveQuotation: async (_auth: unknown, _id: string, body: Record<string, unknown>) => {
      seen.push(body);
      return { ok: true };
    },
  } as never);
  await controller.approveQuotation('Bearer x', 'q1', {} as never, {
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-real-ip': '41.33.10.11', 'x-forwarded-for': '6.6.6.6' },
  });
  eq(seen[0]?.clientIp, '41.33.10.11', 'approval records the resolved IP, never raw x-forwarded-for');
  await controller.approveQuotation('Bearer x', 'q1', {} as never, {
    ip: '41.33.10.11',
    headers: { 'x-forwarded-for': '6.6.6.6' },
  });
  eq(seen[1]?.clientIp, '41.33.10.11', 'direct peer IP recorded, forged x-forwarded-for ignored');
}

async function main(): Promise<void> {
  testSourcePins();
  await testTrialSignupIp();
  await testLogsIp();
  await testMaritimePortalIp();
  console.log(`no-raw-req-ip.spec: ${checks} checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
