/*
 * Core Pack 1 — permanent route-permission census guard.
 *
 * WHY: maritime (96 routes) and contracting (148 routes) shipped with
 * class-level @AllowAuthenticated, so ANY authenticated employee of an
 * enabled tenant could post journals, pay subcontractors, release
 * retentions/guarantees and rotate a customer portal PIN. The class
 * marker made every future route in those controllers born open.
 *
 * WHAT THIS PINS (static census over every backend controller):
 * 1. Maritime + contracting: zero @AllowAuthenticated anywhere, and
 *    every one of the 244 handlers carries @RequirePermissions or
 *    @RequireAnyPermission. Financial spot-pins: invoice issue /
 *    expense / settle / agent settlement / IPC approve + journal post /
 *    subcontractor payment / retention release require 'accounting';
 *    portal-PIN rotation requires 'canManageSettings'; project delete
 *    requires 'canDelete'.
 * 2. No NEW class-level @AllowAuthenticated anywhere. The four
 *    pre-existing ones are allowlisted by exact class + route-count
 *    ceiling (shrink-only debt): adding a route under them, or a new
 *    class-level marker, fails here until it is replaced by precise
 *    per-route permissions or a documented exception is reviewed in.
 * 3. No controller class without a class-level @UseGuards unless it is
 *    an exact allowlisted public/token/webhook surface with a reason.
 *    A new controller born open fails here.
 * 4. Every handler under PermissionsGuard carries a permission marker
 *    (handler or class), mirroring the guard's fail-closed runtime
 *    throw — caught in CI instead of as a production 500.
 * 5. Allowlist entries must stay live: a stale exception (class gone
 *    or marker removed) fails so the list only shrinks.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

const SRC = path.resolve(__dirname, '../../src');

interface RouteInfo {
  handler: string;
  decorators: string;
}
interface ControllerInfo {
  className: string;
  file: string;
  decorators: string;
  routes: RouteInfo[];
}

const DEC = String.raw`@\w+\((?:[^()]|\([^()]*\))*\)`;
const CLASS_RE = new RegExp(String.raw`((?:${DEC}\s*(?://[^\n]*\n\s*)*)+)export class (\w+)`, 'g');
const ROUTE_RE = new RegExp(String.raw`((?:${DEC}\s*(?://[^\n]*\n\s*)*)+)\s*(?:async\s+)?(\w+)\s*\(`, 'g');

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...controllerFiles(full));
    else if (entry.name.endsWith('.controller.ts')) out.push(full);
  }
  return out.sort();
}

function census(): ControllerInfo[] {
  const controllers: ControllerInfo[] = [];
  for (const file of controllerFiles(SRC)) {
    const src = fs.readFileSync(file, 'utf8');
    const classes = [...src.matchAll(CLASS_RE)];
    classes.forEach((match, index) => {
      const segment = src.slice(
        (match.index ?? 0) + match[0].length,
        index + 1 < classes.length ? classes[index + 1].index : src.length,
      );
      const routes: RouteInfo[] = [];
      for (const route of segment.matchAll(ROUTE_RE)) {
        if (/@(Get|Post|Put|Patch|Delete)\(/.test(route[1])) {
          routes.push({ handler: route[2], decorators: route[1] });
        }
      }
      controllers.push({
        className: match[2],
        file: path.relative(SRC, file),
        decorators: match[1],
        routes,
      });
    });
  }
  return controllers;
}

/*
 * Pre-existing class-level @AllowAuthenticated debt OUTSIDE the
 * maritime/contracting scope of Core Pack 1. Exact class + route
 * ceiling: the count may only shrink. Each needs its own per-route
 * permission pass; until then no route may be added under the marker.
 */
const CLASS_ALLOW_AUTH_EXCEPTIONS: Record<string, { maxRoutes: number; reason: string }> = {
  DeliveryAggregatorsController: {
    maxRoutes: 6,
    reason:
      'pre-existing: aggregator API keys/commission readable by any authenticated user (audit P1); per-route pass owed',
  },
  PriceListsController: {
    maxRoutes: 6,
    reason: 'pre-existing: markup-cost price lists can reveal catalog cost (audit P1); per-route pass owed',
  },
  RestaurantAdvancedFnbController: {
    maxRoutes: 28,
    reason: 'pre-existing restaurant advanced surface; per-route pass owed, shrink-only until then',
  },
  TableReservationsController: {
    maxRoutes: 4,
    reason: 'pre-existing table reservations; per-route pass owed, shrink-only until then',
  },
};

/*
 * Controller classes with no class-level @UseGuards. Each is a public,
 * token/PIN-portal, signed-webhook, auth-entry or handler-guarded
 * surface. A new controller must either declare class guards or be
 * added here with a reviewed reason — never born open silently.
 */
const NO_CLASS_GUARD_EXCEPTIONS: Record<string, string> = {
  HealthController: 'public liveness probes; sensitive routes handler-guarded',
  RuntimeHealthController: 'public runtime liveness probe',
  LogsController: 'client log ingestion endpoint',
  ActivationController: 'license activation entry, pre-auth by design',
  DriverPortalController: 'driver token portal, token checked in service',
  VanSalesController: 'rep token portal, token checked in service',
  BiometricAdmsWebhookController: 'biometric device push webhook',
  BiometricMultiBrandWebhookController: 'biometric device push webhook',
  EmployeePortalController: 'employee PIN portal',
  MobileAttendanceController: 'mobile attendance PIN entry',
  MaritimeCustomerPortalController: 'freight customer PIN portal',
  MaritimePublicTrackingController: 'public token tracking / RFQ bid link',
  PublicController: 'public storefront-adjacent reads',
  DeveloperController: 'handler-level SessionAuth + SuperAdmin guards',
  SaasDiagnosticsController: 'handler-level SessionAuth + SuperAdmin guards',
  PosTerminalController: 'handler-level SessionAuth + Permissions guards',
  TableServiceCallsController: 'guest table-call surface, rate-limit guarded',
  SessionsController: 'auth entry: login/logout/session bootstrap',
  OfflineUpdatesPublicController: 'public offline update manifest/download',
  WhatsAppPublicWebhookController: 'WhatsApp provider webhook',
  StorefrontPublicController: 'public storefront catalog/checkout',
  TenantSubscriptionController: 'handler-level SessionAuth guards',
};

const VERTICAL_FILES = [
  'modules/maritime-freight/maritime-freight.controller.ts',
  'modules/contracting/controllers/contracting-admin.controller.ts',
  'modules/contracting/controllers/contracting-assurance.controller.ts',
  'modules/contracting/controllers/contracting-core.controller.ts',
  'modules/contracting/controllers/contracting-execution.controller.ts',
  'modules/contracting/controllers/contracting-field.controller.ts',
  'modules/contracting/controllers/contracting-finance.controller.ts',
  'modules/contracting/controllers/contracting-planning.controller.ts',
];

/* handler -> permission key that MUST appear in its decorator. */
const FINANCIAL_SPOT_PINS: Record<string, string> = {
  setCustomerPortalPin: 'canManageSettings',
  issueJobSalesInvoice: 'accounting',
  recordJobExpenseVoucher: 'accounting',
  settleJobFromBalance: 'accounting',
  getJobFinancialLedger: 'accounting',
  createAgentSettlement: 'accounting',
  saveMailSettings: 'canManageSettings',
  approveInvoice: 'accounting',
  postInvoiceJournal: 'accounting',
  createSubcontractorPayment: 'accounting',
  releaseRetentionRecord: 'accounting',
  releaseGuarantee: 'accounting',
  invokeGuarantee: 'accounting',
  settlePettyCash: 'accounting',
  deleteProject: 'canDelete',
};

function main(): void {
  const controllers = census();
  assert.ok(controllers.length >= 100, `census found only ${controllers.length} controllers — parser drift?`);

  // 1. Maritime + contracting: fully permission-gated, route by route.
  const vertical = controllers.filter((c) => VERTICAL_FILES.includes(c.file));
  assert.equal(vertical.length, VERTICAL_FILES.length, 'every maritime/contracting controller must be in the census');
  const verticalRoutes = vertical.reduce((n, c) => n + c.routes.length, 0);
  assert.equal(
    verticalRoutes,
    244,
    `maritime+contracting route count drifted: ${verticalRoutes} != 244 — ` +
      'update this pin only with the new route permission-reviewed',
  );
  for (const controller of vertical) {
    assert.ok(
      !controller.decorators.includes('@AllowAuthenticated'),
      `${controller.className} regained class-level @AllowAuthenticated`,
    );
    for (const route of controller.routes) {
      assert.ok(
        !route.decorators.includes('@AllowAuthenticated'),
        `${controller.className}.${route.handler} uses @AllowAuthenticated`,
      );
      assert.ok(
        /@Require(Permissions|AnyPermission)\(/.test(route.decorators),
        `${controller.className}.${route.handler} has no permission marker`,
      );
      const pin = FINANCIAL_SPOT_PINS[route.handler];
      if (pin) {
        assert.ok(
          route.decorators.includes(`'${pin}'`),
          `${controller.className}.${route.handler} must require '${pin}'`,
        );
      }
    }
  }
  for (const handler of Object.keys(FINANCIAL_SPOT_PINS)) {
    assert.ok(
      vertical.some((c) => c.routes.some((r) => r.handler === handler)),
      `financial spot-pin handler ${handler} vanished — re-pin deliberately`,
    );
  }

  // 2. Class-level @AllowAuthenticated: exact shrink-only allowlist.
  const classAllow = controllers.filter((c) => c.decorators.includes('@AllowAuthenticated'));
  for (const controller of classAllow) {
    const exception = CLASS_ALLOW_AUTH_EXCEPTIONS[controller.className];
    assert.ok(
      exception,
      `${controller.className} (${controller.file}) uses class-level ` +
        '@AllowAuthenticated without a documented exception — use precise ' +
        'per-route @RequirePermissions instead',
    );
    assert.ok(
      controller.routes.length <= exception.maxRoutes,
      `${controller.className} grew to ${controller.routes.length} routes ` +
        `under class-level @AllowAuthenticated (ceiling ${exception.maxRoutes}): ` +
        exception.reason,
    );
  }
  for (const className of Object.keys(CLASS_ALLOW_AUTH_EXCEPTIONS)) {
    assert.ok(
      classAllow.some((c) => c.className === className),
      `stale @AllowAuthenticated exception ${className} — remove it, the list only shrinks`,
    );
  }

  // 3. No controller class born without guards.
  const noGuard = controllers.filter((c) => !c.decorators.includes('@UseGuards'));
  for (const controller of noGuard) {
    assert.ok(
      NO_CLASS_GUARD_EXCEPTIONS[controller.className],
      `${controller.className} (${controller.file}) has no class-level ` +
        '@UseGuards and no documented public/token/webhook exception',
    );
  }
  for (const className of Object.keys(NO_CLASS_GUARD_EXCEPTIONS)) {
    assert.ok(
      noGuard.some((c) => c.className === className),
      `stale no-guard exception ${className} — remove it, the list only shrinks`,
    );
  }

  // 4. PermissionsGuard handlers always carry a marker (fail-closed).
  for (const controller of controllers) {
    if (!controller.decorators.includes('PermissionsGuard')) continue;
    const classMarked =
      /@Require(Permissions|AnyPermission)\(/.test(controller.decorators) ||
      controller.decorators.includes('@AllowAuthenticated');
    if (classMarked) continue;
    for (const route of controller.routes) {
      assert.ok(
        /@Require(Permissions|AnyPermission)\(/.test(route.decorators) ||
          route.decorators.includes('@AllowAuthenticated'),
        `${controller.className}.${route.handler} sits under PermissionsGuard ` +
          'with no permission marker — runtime would throw; mark it precisely',
      );
    }
  }

  console.log(
    `route-permission-guard: OK — ${controllers.length} controllers, ` +
      `${verticalRoutes} maritime/contracting routes permission-gated, ` +
      `${classAllow.length} shrink-only class-@AllowAuthenticated exceptions, ` +
      `${noGuard.length} documented no-class-guard surfaces`,
  );
}

main();
