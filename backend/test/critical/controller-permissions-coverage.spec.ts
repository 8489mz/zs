/* Controller permissions coverage (Core Pack 3, Axis 3).
 *
 * Every authenticated business controller must sit behind
 * PermissionsGuard with an explicit @RequirePermissions /
 * @RequireAnyPermission / @AllowAuthenticated marker per handler
 * (PermissionsGuard itself throws when a marker is missing).
 *
 * Part 1 drives the real controller classes and reads the real Nest
 * metadata the guard will read at runtime.
 * Part 2 scans every *.controller.ts: a file without PermissionsGuard
 * must be on the explicit allowlist below with its reason (public,
 * portal-token, platform super-admin, or internally guarded settings
 * surfaces owned by another axis). A new unguarded controller fails.
 */
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PermissionsGuard } from '../../src/core/auth/guards/permissions.guard';
import {
  REQUIRED_PERMISSIONS_KEY,
  REQUIRED_ANY_PERMISSIONS_KEY,
  ALLOW_AUTHENTICATED_KEY,
} from '../../src/core/auth/decorators/permissions.decorator';
import { AiCopilotController } from '../../src/modules/ai-copilot/ai-copilot.controller';
import { BostaController } from '../../src/modules/bosta/bosta.controller';
import { GccShippingController } from '../../src/modules/gcc-shipping/gcc-shipping.controller';
import { VatDeclarationController } from '../../src/modules/tax-integration/controllers/vat-declaration/vat-declaration.controller';
import { CashierFraudRadarController } from '../../src/modules/sales/controllers/cashier-fraud-radar.controller';
import { CommercialSubscriptionController } from '../../src/modules/sales/controllers/commercial-subscription.controller';
import { QuotationsController } from '../../src/modules/sales/controllers/quotations.controller';
import { QualityAssuranceController } from '../../src/modules/inventory/controllers/quality-assurance.controller';
import { WarehousePackagesController } from '../../src/modules/inventory/controllers/warehouse-packages.controller';
import { PurchaseRfqsController } from '../../src/modules/purchases/controllers/purchase-rfqs.controller';
import { ApprovalWorkflowController } from '../../src/modules/approvals/approval-workflow.controller';
import { SettingsImportController } from '../../src/modules/settings/controllers/settings-import.controller';

const GUARDS_METADATA = '__guards__';
const PATH_METADATA = 'path';

function handlerNames(cls: any): string[] {
  return Object.getOwnPropertyNames(cls.prototype).filter((name) => {
    if (name === 'constructor') return false;
    const fn = cls.prototype[name];
    return typeof fn === 'function' && Reflect.getMetadata(PATH_METADATA, fn) !== undefined;
  });
}

function marker(cls: any, handler: string): { required?: string[]; any?: string[]; allow?: boolean } {
  const fn = cls.prototype[handler];
  return {
    required: Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, fn) ?? Reflect.getMetadata(REQUIRED_PERMISSIONS_KEY, cls),
    any:
      Reflect.getMetadata(REQUIRED_ANY_PERMISSIONS_KEY, fn) ?? Reflect.getMetadata(REQUIRED_ANY_PERMISSIONS_KEY, cls),
    allow: Reflect.getMetadata(ALLOW_AUTHENTICATED_KEY, fn) ?? Reflect.getMetadata(ALLOW_AUTHENTICATED_KEY, cls),
  };
}

const CONTROLLERS: Array<[string, any]> = [
  ['AiCopilotController', AiCopilotController],
  ['BostaController', BostaController],
  ['GccShippingController', GccShippingController],
  ['VatDeclarationController', VatDeclarationController],
  ['CashierFraudRadarController', CashierFraudRadarController],
  ['CommercialSubscriptionController', CommercialSubscriptionController],
  ['QuotationsController', QuotationsController],
  ['QualityAssuranceController', QualityAssuranceController],
  ['WarehousePackagesController', WarehousePackagesController],
  ['PurchaseRfqsController', PurchaseRfqsController],
  ['ApprovalWorkflowController', ApprovalWorkflowController],
  ['SettingsImportController', SettingsImportController],
];

for (const [name, cls] of CONTROLLERS) {
  const guards = Reflect.getMetadata(GUARDS_METADATA, cls) || [];
  assert.ok(guards.includes(PermissionsGuard), `${name} must use PermissionsGuard`);
  const handlers = handlerNames(cls);
  assert.ok(handlers.length > 0, `${name} must expose handlers`);
  for (const handler of handlers) {
    const m = marker(cls, handler);
    assert.ok(
      (m.required && m.required.length > 0) || (m.any && m.any.length > 0) || m.allow,
      `${name}.${handler} lacks a permission marker`,
    );
  }
}

// Exact permission mapping (owner/admin/operator templates hold all of
// these keys; see user-management.shared.ts — no owner lockout).
assert.deepEqual(marker(VatDeclarationController, 'getDeclaration').any, ['accounting', 'reports']);
assert.deepEqual(marker(CashierFraudRadarController, 'getSummary').any, ['reports', 'audit']);
assert.deepEqual(marker(CommercialSubscriptionController, 'createSubscription').required, ['sales']);
assert.deepEqual(marker(QuotationsController, 'convertToSale').required, ['sales']);
assert.deepEqual(marker(QualityAssuranceController, 'createQCPoint').required, ['inventory']);
assert.deepEqual(marker(WarehousePackagesController, 'unpack').required, ['inventory']);
assert.deepEqual(marker(PurchaseRfqsController, 'selectWinner').required, ['purchases']);
assert.deepEqual(marker(BostaController, 'saveSettings').any, ['settings', 'canManageSettings']);
assert.deepEqual(marker(BostaController, 'shipOrder').any, ['sales', 'deliveryReps', 'canManageSettings']);
assert.deepEqual(marker(GccShippingController, 'saveSettings').any, ['settings', 'canManageSettings']);
assert.deepEqual(marker(GccShippingController, 'shipOrder').any, ['sales', 'deliveryReps', 'canManageSettings']);
assert.deepEqual(marker(AiCopilotController, 'addKnowledgeSource').required, ['canManageSettings']);
assert.deepEqual(marker(AiCopilotController, 'deleteKnowledgeSource').required, ['canManageSettings']);
assert.deepEqual(marker(AiCopilotController, 'autoIndexProducts').required, ['canManageSettings']);
assert.deepEqual(marker(AiCopilotController, 'saveConfig').any, ['settings', 'canManageSettings']);
assert.equal(marker(AiCopilotController, 'chatAgent').allow, true);
assert.equal(marker(AiCopilotController, 'ask').allow, true);
assert.deepEqual(marker(SettingsImportController, 'importProducts').any, ['settings', 'canManageSettings']);
assert.deepEqual(marker(SettingsImportController, 'importEmployees').any, ['hrEmployees', 'hr']);
assert.equal(marker(ApprovalWorkflowController, 'approveRequest').allow, true);

// Part 2: no other unguarded controller may appear silently.
const ALLOWLIST: Record<string, string> = {
  'core/health/health.controller.ts': 'public liveness; sensitive routes SuperAdminRoleGuard',
  'core/health/runtime-health.controller.ts': 'public liveness',
  'core/logging/logs.controller.ts': 'public frontend error sink',
  'core/owner-alerts/controllers/owner-alerts-webhook.controller.ts': 'telegram webhook secret',
  'core/owner-alerts/controllers/owner-alerts.controller.ts': 'OwnerAlertsAdminOnlyGuard',
  'modules/activation/activation.controller.ts': 'desktop activation flow',
  'modules/contracting/contracting.controller.ts': 'empty shell, no routes',
  'modules/delivery-reps/driver-portal.controller.ts': 'driver PIN portal auth',
  'modules/delivery-reps/van-sales.controller.ts': 'driver portal auth (rep-scoped)',
  'modules/hr/employee-portal.controller.ts': 'employee PIN portal auth',
  'modules/maritime-freight/maritime-customer-portal.controller.ts': 'customer portal token auth',
  'modules/maritime-freight/maritime-public-tracking.controller.ts': 'public tracking token',
  'modules/public/public.controller.ts': 'public signup/pricing',
  'modules/saas-admin/developer.controller.ts': 'platform developer surface',
  'modules/saas-admin/saas-admin.controller.ts': 'SuperAdminRoleGuard',
  'modules/saas-admin/saas-diagnostics.controller.ts': 'SuperAdminRoleGuard + upload rate limit',
  'modules/sessions/sessions.controller.ts': 'auth itself; self-service session routes',
  'modules/settings/branches.controller.ts': 'read-only branch list for any authenticated role',
  'modules/settings/controllers/settings-admin.controller.ts': 'AdminRoleGuard (settings axis)',
  'modules/settings/controllers/settings-backup.controller.ts': 'AdminRoleGuard (settings axis)',
  'modules/settings/controllers/settings-support.controller.ts': 'AdminRoleGuard (settings axis)',
  'modules/settings/controllers/tenant-transfer.controller.ts': 'AdminRoleGuard (settings axis)',
  'modules/settings/settings.controller.ts': 'internal assertSettingsPermission (settings axis)',
  'modules/storefront/storefront-public.controller.ts': 'public storefront',
  'modules/tenant-subscription/tenant-subscription.controller.ts': 'own-tenant subscription self-service',
};

const srcRoot = path.resolve(__dirname, '../../src');
function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.controller.ts') ? [full] : [];
  });
}

const unguarded: string[] = [];
for (const file of walk(srcRoot)) {
  const rel = path.relative(srcRoot, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes('PermissionsGuard') && !(rel in ALLOWLIST)) unguarded.push(rel);
}
assert.deepEqual(unguarded, [], `unguarded controllers not on allowlist: ${unguarded.join(', ')}`);

console.log('controller-permissions-coverage.spec: ok');
