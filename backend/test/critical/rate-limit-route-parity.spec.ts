/*
 * Core Pack 3 Axis 2: every controller is mounted under both `api/...`
 * and `api/v1/...`, so a scoped rate limiter registered (or keyed) only
 * on the unversioned spelling is bypassed / double-budgeted via the v1
 * alias. Drives the real app.module.ts registration, the real
 * storefront classifier, the real AuthBurst middleware bucket, and the
 * real LoginAttemptLimiter memory bound. Removing any v1 registration,
 * the path normalization, or the limiter cap/sweep fails this spec.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  classifyStorefrontPublicRequest,
  normalizeApiVersionPath,
  StorefrontPublicRateLimitMiddleware,
} from '../../src/common/middleware/storefront-public-rate-limit.middleware';
import { AuthBurstRateLimitMiddleware } from '../../src/common/middleware/auth-burst-rate-limit.middleware';
import { InMemoryRateLimitService } from '../../src/common/security/in-memory-rate-limit.service';
import { LoginAttemptLimiter } from '../../src/common/utils/login-attempt-limiter';

let checks = 0;
function ok(cond: unknown, msg: string): void {
  checks += 1;
  assert.ok(cond, msg);
}
function eq(actual: unknown, expected: unknown, msg: string): void {
  checks += 1;
  assert.equal(actual, expected, msg);
}

function testNormalizeAndClassify(): void {
  eq(normalizeApiVersionPath('/api/v1/auth/login'), '/api/auth/login', 'v1 prefix stripped');
  eq(normalizeApiVersionPath('/api/auth/login'), '/api/auth/login', 'unversioned unchanged');
  eq(normalizeApiVersionPath('/api/v1/storefront/s/orders'), '/api/storefront/s/orders', 'storefront v1');
  eq(normalizeApiVersionPath('/freight-portal/auth/login'), '/freight-portal/auth/login', 'bare path unchanged');
  eq(normalizeApiVersionPath(''), '', 'empty unchanged');

  for (const [method, path] of [
    ['POST', '/api/storefront/shop/orders'],
    ['POST', '/api/storefront/shop/coupons/validate'],
    ['POST', '/api/storefront/shop/products/5/reviews'],
    ['POST', '/api/storefront/shop/abandoned-cart'],
    ['POST', '/api/storefront/shop/orders/lookup'],
    ['PUT', '/api/storefront/shop/orders/ON-1'],
  ] as const) {
    const plain = classifyStorefrontPublicRequest(method, path);
    const versioned = classifyStorefrontPublicRequest(method, path.replace('/api/', '/api/v1/'));
    ok(plain, `${path} is limited`);
    eq(versioned?.rule.bucket, plain?.rule.bucket, `${path} v1 alias gets the same bucket`);
    eq(versioned?.rule.limit, plain?.rule.limit, `${path} v1 alias gets the same limit`);
    eq(versioned?.slug, plain?.slug, `${path} v1 alias gets the same slug`);
  }
  // Exclusions stay excluded under both spellings.
  eq(classifyStorefrontPublicRequest('POST', '/api/v1/storefront/webhooks/paymob'), null, 'v1 webhook unlimited');
  eq(classifyStorefrontPublicRequest('POST', '/api/v1/storefront/admin/orders'), null, 'v1 admin unlimited');
  eq(classifyStorefrontPublicRequest('GET', '/api/v1/storefront/shop/catalog'), null, 'v1 read unlimited');
}

function testAppModuleRegistrationParity(): void {
  // Parse the real registration source (importing AppModule would pull
  // the whole backend graph into this spec; the middleware behaviour
  // below is driven live). Every scoped `api/...` route must have its
  // `api/v1/...` twin with the same method.
  const text = readFileSync(join(__dirname, '..', '..', 'src', 'app.module.ts'), 'utf8');
  const routes = [...text.matchAll(/\{ path: '([^']+)', method: RequestMethod\.(\w+) \}/g)].map((m) => ({
    path: m[1],
    method: m[2],
  }));
  ok(routes.length >= 30, `scoped limiter routes found in app.module.ts (${routes.length})`);
  const keys = new Set(routes.map((r) => `${r.method} ${r.path}`));
  for (const route of routes) {
    if (route.path.startsWith('api/') && !route.path.startsWith('api/v1/')) {
      const twin = `api/v1/${route.path.slice('api/'.length)}`;
      ok(keys.has(`${route.method} ${twin}`), `${route.path} must also register ${twin} (${route.method})`);
    }
  }
  const all = routes.map((r) => r.path);
  for (const required of [
    'api/v1/auth/login',
    'api/v1/auth/logout',
    'api/v1/storefront/*path',
    'api/v1/driver-portal/login',
    'api/v1/hr/portal/login',
    'api/v1/hr/mobile-punch/login',
    'api/v1/developer/*path',
    'api/v1/developer/feature-plans',
  ]) {
    ok(all.includes(required), `${required} is rate-limit registered`);
  }
  // The storefront limiter registration itself carries both spellings.
  ok(/StorefrontPublicRateLimitMiddleware[\s\S]*?api\/v1\/storefront/.test(text), 'storefront v1 registration present');
}

async function testSharedBuckets(): Promise<void> {
  // Auth burst: limit 2 — two unversioned hits, the v1 alias is the 3rd
  // hit on the SAME bucket and must be refused.
  const burst = new AuthBurstRateLimitMiddleware(
    { get: (key: string) => (key === 'AUTH_BURST_RATE_LIMIT_MAX' ? 2 : 60) } as never,
    new InMemoryRateLimitService(),
  );
  const res = { setHeader: () => undefined } as never;
  const reqFor = (path: string) => ({ path, originalUrl: path, ip: '41.33.10.5', headers: {}, socket: {} }) as never;
  let nextCalls = 0;
  const next = () => {
    nextCalls += 1;
  };
  await burst.use(reqFor('/api/driver-portal/login'), res, next);
  await burst.use(reqFor('/api/driver-portal/login'), res, next);
  eq(nextCalls, 2, 'first two burst hits pass');
  let refused = false;
  try {
    await burst.use(reqFor('/api/v1/driver-portal/login'), res, next);
  } catch (error) {
    refused = (error as { status?: number }).status === 429;
  }
  ok(refused, 'v1 alias shares the auth-burst bucket (3rd hit refused, not a fresh budget)');

  // Storefront: order-create limit is 30 — exhaust it unversioned, the
  // v1 spelling must be refused on the same bucket.
  const storefront = new StorefrontPublicRateLimitMiddleware(new InMemoryRateLimitService());
  const shopReq = (url: string) =>
    ({ method: 'POST', originalUrl: url, url, ip: '41.33.10.9', headers: {}, socket: {} }) as never;
  for (let i = 0; i < 30; i += 1) {
    await storefront.use(shopReq('/api/storefront/shop/orders'), res, next);
  }
  let shopRefused = false;
  try {
    await storefront.use(shopReq('/api/v1/storefront/shop/orders'), res, next);
  } catch (error) {
    shopRefused = (error as { status?: number }).status === 429;
  }
  ok(shopRefused, 'v1 storefront alias shares the order-create bucket');
}

function testLoginAttemptLimiterBound(): void {
  // Probing a fresh key must not allocate a record.
  const probe = new LoginAttemptLimiter(5, 60_000, 60_000, 3);
  probe.assertNotLocked('never-seen');
  eq(probe.size, 0, 'assertNotLocked does not insert');
  eq(probe.lockedRemainingMs('never-seen'), 0, 'unknown key is not locked');
  eq(probe.size, 0, 'lockedRemainingMs does not insert');

  // maxSize cap under a distinct-key flood.
  const capped = new LoginAttemptLimiter(5, 60_000, 60_000, 3);
  for (let i = 0; i < 25; i += 1) capped.recordFailure(`key-${i}`);
  ok(capped.size <= 3, `map stays within maxSize under flood (size=${capped.size})`);

  // A locked record survives a flood of unlocked keys.
  const guarded = new LoginAttemptLimiter(2, 60_000, 60_000, 3);
  guarded.recordFailure('victim');
  guarded.recordFailure('victim'); // locked now
  ok(guarded.lockedRemainingMs('victim') > 0, 'victim locked after maxAttempts');
  for (let i = 0; i < 25; i += 1) guarded.recordFailure(`flood-${i}`);
  ok(guarded.size <= 3, 'guarded map within cap');
  ok(guarded.lockedRemainingMs('victim') > 0, 'key flood cannot flush an active lockout');

  // Sweep drops expired records (window and lockout expiry alike).
  const sweeping = new LoginAttemptLimiter(5, 1_000, 1_000, 100);
  sweeping.recordFailure('old-a');
  sweeping.recordFailure('old-b');
  eq(sweeping.size, 2, 'two records tracked');
  const removed = sweeping.sweepExpired(Date.now() + 2_000);
  eq(removed, 2, 'sweep removes both expired records');
  eq(sweeping.size, 0, 'map empty after sweep');
  eq(sweeping.failureCount('old-a'), 0, 'expired failure count reads as zero');

  // recordFailure returns the in-window count; success clears it.
  const counting = new LoginAttemptLimiter(5, 60_000, 60_000, 100);
  eq(counting.recordFailure('k'), 1, 'first failure counts 1');
  eq(counting.recordFailure('k'), 2, 'second failure counts 2');
  counting.recordSuccess('k');
  eq(counting.failureCount('k'), 0, 'success clears the count');
}

async function main(): Promise<void> {
  testNormalizeAndClassify();
  testAppModuleRegistrationParity();
  await testSharedBuckets();
  testLoginAttemptLimiterBound();
  console.log(`rate-limit-route-parity.spec: ${checks} checks passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
