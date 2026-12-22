/*
 * Prompt 3 [C17, C23, C24, C25, C26, SA10]: infra hardening —
 * bounded uploads, plan-before-defaults, safe outbound, portal
 * token kind/exp, proxy allowlist, diagnostics anti-impersonation.
 * Drives real code (local HTTP servers + PGlite where needed).
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { createHmac } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import {
  acquireUploadSlot,
  uploadSlotSnapshot,
  uploadTempDir,
  UPLOAD_MAX_CONCURRENT,
} from '../../src/core/uploads/bounded-upload';
import { PlanFeatureService } from '../../src/core/auth/services/plan-feature.service';
import { SafeOutboundNetworkService } from '../../src/core/network/safe-outbound-network.service';
import {
  PORTAL_TOKEN_KINDS,
  PORTAL_TOKEN_TTL_MS,
  signPortalToken,
  verifyPortalToken,
  type PortalTokenErrorSpec,
} from '../../src/core/auth/utils/portal-token';
import {
  isTrustedProxyAddress,
  resolveClientIp,
} from '../../src/common/middleware/storefront-public-rate-limit.middleware';
import { SaasDiagnosticsService } from '../../src/modules/saas-admin/saas-diagnostics.service';
import { DiagnosticsUploadRateLimitGuard } from '../../src/modules/saas-admin/diagnostics-upload-rate-limit.guard';

process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'prompt3-spec-session-secret-0123456789';
process.env.APP_MODE = 'CLOUD_SAAS';

function testBoundedUpload(): void {
  const dir = uploadTempDir();
  const stat = fs.lstatSync(dir);
  assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'temp dir is a real directory, not a symlink');
  assert.equal(stat.mode & 0o777, 0o700, 'temp dir mode 0700');
  assert.equal(uploadTempDir(), dir, 'temp dir stable per process');

  const releases: Array<() => void> = [];
  for (let i = 0; i < UPLOAD_MAX_CONCURRENT; i += 1) releases.push(acquireUploadSlot(1024, dir));
  assert.equal(uploadSlotSnapshot().active, UPLOAD_MAX_CONCURRENT);
  assert.throws(() => acquireUploadSlot(1024, dir), /عمليات الرفع/, 'concurrency cap enforced');
  releases[0]();
  releases[0](); // idempotent
  const again = acquireUploadSlot(1024, dir);
  again();
  for (const release of releases.slice(1)) release();
  assert.equal(uploadSlotSnapshot().active, 0, 'slots fully released');
  assert.throws(
    () => acquireUploadSlot(2 * 1024 * 1024 * 1024, dir),
    /ممتلئة|مساحة/,
    'total reserved-space cap enforced',
  );
}

async function testPlanFeature(): Promise<void> {
  let rows: Array<{ plan_id: string; feature_code: string }> = [];
  const fakeDb = {
    selectFrom: () => ({
      select: () => ({ execute: async () => rows }),
    }),
  };
  const service = new PlanFeatureService(fakeDb as never);
  await service.refreshCache();

  // Plan before profile defaults: basic retail does not get paid
  // modules (accounting/hr) from the profile; the cashier surface
  // and the retail deliveryReps self-install module stay open.
  assert.equal(service.hasFeature('plan_basic', [], 'accounting', 'commerce', 'retail_general'), false);
  assert.equal(service.hasFeature('plan_basic', [], 'hr', 'commerce', 'retail_general'), false);
  assert.equal(service.hasFeature('plan_basic', [], 'deliveryReps', 'commerce', 'retail_general'), true);
  assert.equal(service.hasFeature('plan_basic', [], 'pos', 'commerce', 'retail_general'), true);
  assert.equal(service.hasFeature('plan_basic', [], 'sales', 'commerce', 'retail_general'), true);
  // Omnichannel is a feature list, never all features.
  assert.equal(service.hasFeature('plan_omnichannel', [], 'storefront', 'commerce', 'retail_general'), true);
  assert.equal(service.hasFeature('plan_omnichannel', [], 'kds', 'commerce', 'retail_general'), false);
  assert.equal(service.hasFeature('plan_omnichannel', [], 'contracting', 'commerce', 'retail_general'), false);
  // Ultimate storefront hard rule + grandfather override wins.
  assert.equal(service.hasFeature('plan_ultimate', [], 'storefront', 'commerce', 'ecommerce'), false);
  assert.equal(
    service.hasFeature('plan_basic', [], 'accounting', 'commerce', 'retail_general', { accounting: true }),
    true,
    'grandfather override grants',
  );
  assert.equal(service.hasFeature(undefined, [], 'pos', 'commerce', 'retail_general'), false, 'no plan, no feature');

  // Cache invalidation on package change: fresh rows apply at once.
  rows = [{ plan_id: 'plan_basic', feature_code: 'accounting' }];
  await service.invalidatePlanCache();
  assert.equal(
    service.hasFeature('plan_basic', [], 'accounting', 'commerce', 'retail_general'),
    true,
    'invalidated cache reads fresh plan rows immediately',
  );
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

async function testSafeOutbound(): Promise<void> {
  const seen: Array<{ method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const target = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      seen.push({ method: req.method || '', headers: req.headers, body });
      res.end('target-ok');
    });
  });
  const targetPort = await listen(target);
  const redirector = http.createServer((req, res) => {
    if (req.url === '/big') {
      res.end(Buffer.alloc(64 * 1024, 65));
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => res.end('slow'), 2000).unref();
      return;
    }
    res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/landing` });
    res.end();
  });
  const redirectPort = await listen(redirector);
  try {
    const svc = new SafeOutboundNetworkService();
    const res = await svc.fetchSafeOutbound(
      `http://127.0.0.1:${redirectPort}/start`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer secret-token',
          cookie: 'session=secret-cookie',
          'x-api-key': 'secret-key',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ secret: 'payload-secret' }),
      },
      { allowLan: true },
    );
    assert.equal(await res.text(), 'target-ok');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET', 'redirect never resends the body (307 included)');
    assert.equal(seen[0].body, '', 'redirect body empty');
    assert.equal(seen[0].headers.authorization, undefined, 'authorization stripped cross-origin');
    assert.equal(seen[0].headers.cookie, undefined, 'cookie stripped cross-origin');
    assert.equal(seen[0].headers['x-api-key'], undefined, 'api key stripped cross-origin');

    await assert.rejects(
      () =>
        svc.fetchSafeOutbound(`http://127.0.0.1:${redirectPort}/big`, {}, { allowLan: true, maxResponseBytes: 1024 }),
      /exceeded/,
      'response size cap enforced',
    );
    await assert.rejects(
      () => svc.fetchSafeOutbound(`http://127.0.0.1:${redirectPort}/slow`, {}, { allowLan: true, timeoutMs: 150 }),
      /timed out/,
      'default-timeout mechanism enforced',
    );
  } finally {
    target.close();
    redirector.close();
  }
}

function testPortalTokenKindAndExp(): void {
  const errors: PortalTokenErrorSpec = {
    missing: { message: 'missing', code: 'MISSING' },
    invalid: { message: 'invalid', code: 'INVALID' },
    signature: { message: 'signature', code: 'BAD_SIGNATURE' },
    expired: { message: 'expired', code: 'EXPIRED' },
  };
  const employee = signPortalToken({ employeeId: 7, tenantId: 't1' }, PORTAL_TOKEN_TTL_MS, PORTAL_TOKEN_KINDS.employee);
  assert.equal(
    verifyPortalToken<any>(employee, errors, PORTAL_TOKEN_KINDS.employee).employeeId,
    7,
    'matching kind verifies',
  );
  assert.throws(
    () => verifyPortalToken(employee, errors, PORTAL_TOKEN_KINDS.mobileAttendance),
    (err: any) => err.code === 'INVALID',
    'employee token cannot enter mobile-attendance portal',
  );
  // Forged-but-correctly-signed token without exp/kind is rejected.
  const secret = process.env.SESSION_SECRET!;
  const encoded = Buffer.from(JSON.stringify({ employeeId: 7, tenantId: 't1' })).toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  assert.throws(
    () => verifyPortalToken(`${encoded}.${signature}`, errors, PORTAL_TOKEN_KINDS.employee),
    (err: any) => err.code === 'INVALID',
    'token without exp/kind rejected',
  );
}

function testProxyAllowlist(): void {
  assert.equal(resolveClientIp('127.0.0.1', '41.33.10.5'), '41.33.10.5', 'loopback proxy trusted by default');
  assert.equal(resolveClientIp('41.33.10.5', '1.2.3.4'), '41.33.10.5', 'public peer cannot forge X-Real-IP');
  const env = { ZS_TRUSTED_PROXY_IPS: '10.0.0.9,172.18.0.0/16' } as NodeJS.ProcessEnv;
  assert.equal(isTrustedProxyAddress('10.0.0.9', env), true);
  assert.equal(isTrustedProxyAddress('172.18.0.2', env), true, 'CIDR allowlist entry matches');
  assert.equal(isTrustedProxyAddress('127.0.0.1', env), false, 'explicit allowlist narrows trust');
  assert.equal(isTrustedProxyAddress('192.168.1.5', env), false, 'private peer outside allowlist untrusted');
}

async function testDiagnosticsAntiImpersonation(): Promise<void> {
  // Rate-limit guard refuses past the hourly cap.
  let hits = 0;
  const guard = new DiagnosticsUploadRateLimitGuard({
    hit: async () => ({ allowed: ++hits <= 1, retryAfterSeconds: 60 }),
  } as never);
  const ctx = {
    switchToHttp: () => ({
      getRequest: () => ({ ip: '41.33.10.5', headers: {} }),
      getResponse: () => ({ setHeader: () => undefined }),
    }),
  } as never;
  assert.equal(await guard.canActivate(ctx), true);
  await assert.rejects(() => guard.canActivate(ctx), /تجاوز/, 'diagnostics upload rate-limited');

  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  const identifier = `prompt3-victim-${Date.now()}`;
  try {
    await sql`
      CREATE TABLE saas_client_diagnostics (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        client_name TEXT, client_identifier TEXT, app_version TEXT, log_period TEXT,
        error_count_500 INT DEFAULT 0, error_summary TEXT, file_path TEXT,
        file_size_bytes BIGINT DEFAULT 0, uploaded_at TIMESTAMPTZ DEFAULT NOW()
      )`.execute(db);
    const service = new SaasDiagnosticsService(db as never);
    const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)]);
    const file = { buffer: zip, size: zip.length } as Express.Multer.File;
    // Victim uploads 3 bundles from source A.
    for (let i = 0; i < 3; i += 1) {
      await service.saveUploadedDiagnosticBundle(file, { clientIdentifier: identifier }, '41.33.10.5');
    }
    // Impersonator uploads 25 bundles claiming the same identifier
    // from source B: pruning must only touch source B's bundles.
    for (let i = 0; i < 25; i += 1) {
      await service.saveUploadedDiagnosticBundle(file, { clientIdentifier: identifier }, '203.0.113.9');
    }
    const rows = await sql<{ error_summary: string }>`
      SELECT error_summary FROM saas_client_diagnostics WHERE client_identifier = ${identifier}
    `.execute(db);
    const fingerprints = rows.rows.map((r) => JSON.parse(r.error_summary).sourceFingerprint as string);
    const counts = new Map<string, number>();
    for (const fp of fingerprints) counts.set(fp, (counts.get(fp) || 0) + 1);
    assert.deepEqual(
      [...counts.values()].sort((a, b) => a - b),
      [3, 20],
      'victim bundles survive impersonation; impersonator pruned to keep-cap',
    );
  } finally {
    await db.destroy();
    fs.rmSync(`storage/diagnostics/${identifier}`, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  testBoundedUpload();
  await testPlanFeature();
  await testSafeOutbound();
  testPortalTokenKindAndExp();
  testProxyAllowlist();
  await testDiagnosticsAntiImpersonation();
  console.log('prompt3-infra-hardening.spec: ok');
}

void main();
