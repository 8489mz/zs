import { strict as assert } from 'node:assert';
import { ForbiddenException } from '@nestjs/common';
import { SuperAdminRoleGuard } from '../../src/core/auth/guards/super-admin-role.guard';

function createMockContext(authContext: Record<string, unknown> | null, route?: { method: string; url: string }) {
  const request = {
    authContext,
    method: route?.method,
    url: route?.url,
  };
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as any;
}

function expectThrows(fn: () => unknown, expectedMessageSubstring: string): void {
  let thrown: unknown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof ForbiddenException, `Expected ForbiddenException, got: ${thrown}`);
  assert.ok(
    String((thrown as Error).message).includes(expectedMessageSubstring),
    `Expected message to include "${expectedMessageSubstring}", got: ${(thrown as Error).message}`,
  );
}

function run(): void {
  const previousMode = process.env.APP_MODE;
  const previousPlatformTenant = process.env.PLATFORM_TENANT_ID;
  process.env.APP_MODE = 'CLOUD_SAAS';
  process.env.PLATFORM_TENANT_ID = 'zs';
  const guard = new SuperAdminRoleGuard();

  // Test 1: Throws if no authContext
  expectThrows(() => {
    guard.canActivate(createMockContext(null));
  }, 'Authentication required');

  // Test 2: Throws if role is admin even on platform tenant
  expectThrows(() => {
    guard.canActivate(
      createMockContext({
        userId: 1,
        role: 'admin',
        tenantId: 'default',
      }),
    );
  }, 'Only SaaS Platform Super Admin');

  // Test 3: Throws if role is cashier
  expectThrows(() => {
    guard.canActivate(
      createMockContext({
        userId: 2,
        role: 'cashier',
        tenantId: 'default',
      }),
    );
  }, 'Only SaaS Platform Super Admin');

  // Test 4: CRITICAL - Throws if role is super_admin but tenant is NOT platform tenant!
  expectThrows(() => {
    guard.canActivate(
      createMockContext({
        userId: 3,
        role: 'super_admin',
        tenantId: 'tenant-customer-store',
      }),
    );
  }, 'Only SaaS Platform Super Admin');

  // Test 5: CRITICAL - Throws if role is super_admin on any random tenant ID
  expectThrows(() => {
    guard.canActivate(
      createMockContext({
        userId: 4,
        role: 'super_admin',
        tenantId: 'random-tenant-1234',
      }),
    );
  }, 'Only SaaS Platform Super Admin');

  // Test 6: Allows super_admin on the configured cloud platform tenant
  const allowedDefault = guard.canActivate(
    createMockContext({
      userId: 5,
      role: 'super_admin',
      tenantId: 'zs',
    }),
  );
  assert.equal(allowedDefault, true, 'Should allow super_admin on the configured platform tenant');

  // Test 7: Legacy aliases remain valid only in a local/self-contained install.
  process.env.APP_MODE = 'SELF_CONTAINED';
  const allowedDev = guard.canActivate(
    createMockContext({
      userId: 6,
      role: 'super_admin',
      tenantId: 'dev-tenant',
    }),
  );
  assert.equal(allowedDev, true, 'Should allow super_admin on dev-tenant');

  // Test 8: an impersonation session (tenant owner auth + impersonatedBy
  // stamp) may reach ONLY the exit route — every other saas-admin route
  // stays platform-only, and a plain owner session cannot exit either.
  process.env.APP_MODE = 'CLOUD_SAAS';
  const impersonationAuth = {
    userId: 2,
    role: 'admin',
    tenantId: 'tenant-a',
    impersonatedBy: 1,
  };
  assert.equal(
    guard.canActivate(
      createMockContext(impersonationAuth, { method: 'POST', url: '/api/saas-admin/exit-impersonation' }),
    ),
    true,
    'impersonation session must reach exit-impersonation',
  );
  assert.equal(
    guard.canActivate(
      createMockContext(impersonationAuth, { method: 'POST', url: '/api/v1/saas-admin/exit-impersonation' }),
    ),
    true,
    'impersonation session must reach the v1 exit alias',
  );
  expectThrows(() => {
    guard.canActivate(createMockContext(impersonationAuth, { method: 'GET', url: '/api/saas-admin/tenants' }));
  }, 'Only SaaS Platform Super Admin');
  expectThrows(() => {
    guard.canActivate(
      createMockContext(
        { userId: 2, role: 'admin', tenantId: 'tenant-a' },
        { method: 'POST', url: '/api/saas-admin/exit-impersonation' },
      ),
    );
  }, 'Only SaaS Platform Super Admin');

  if (previousMode === undefined) delete process.env.APP_MODE;
  else process.env.APP_MODE = previousMode;
  if (previousPlatformTenant === undefined) delete process.env.PLATFORM_TENANT_ID;
  else process.env.PLATFORM_TENANT_ID = previousPlatformTenant;

  console.log('SuperAdminRoleGuard isolation tests passed: 8/8');
}

run();
