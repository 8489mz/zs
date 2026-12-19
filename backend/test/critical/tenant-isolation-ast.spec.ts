/*
 * Axis 5 — tenant isolation AST ratchet.
 *
 * Scans backend/src/core + backend/src/modules with the TypeScript
 * compiler API and bans three shapes that caused cross-tenant IDOR:
 *
 *  A) join3 — a 3-argument string join (innerJoin('customers as c',
 *     'c.id', '=', 's.customer_id')) onto a tenant-owned table. The
 *     string form cannot carry a tenant predicate; joins to tenant
 *     tables must use the callback form with
 *     .onRef('<alias>.tenant_id', '=', '<main>.tenant_id').
 *  B) unscoped — a selectFrom/updateTable/deleteFrom/insertInto chain
 *     rooted at a tenant-owned table whose whole chain never mentions
 *     tenant_id (string literal, property key, or raw SQL fragment).
 *     Helpers that hide the predicate (tenantPredicate(...)) count as
 *     violations here on purpose: they land in the baseline below and
 *     the ratchet only ever shrinks.
 *  C) controller — a @Controller class with no class-level
 *     SessionAuthGuard outside the documented allowlist. Allowlist
 *     entries are pinned by file + class + route signature and the
 *     list size is capped, so a new public controller cannot slip in
 *     silently; adding one is a deliberate, reviewed edit here.
 *
 * Tenant-owned tables are derived from database.types.ts at runtime
 * (every Database table whose interface declares tenant_id), so new
 * tenant tables are covered automatically.
 *
 * BASELINE is a shrink-only ratchet: exact violation counts per
 * file:rule. A count above baseline fails; a stale baseline entry
 * (count below, or file gone) also fails so the baseline is pruned
 * as fixes land and can never grow back.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const SRC_ROOT = path.join(BACKEND_ROOT, 'src');

function tenantTables(): Set<string> {
  const src = fs.readFileSync(path.join(SRC_ROOT, 'database/database.types.ts'), 'utf8');
  const tenantIfaces = new Set<string>();
  for (const m of src.matchAll(/export interface (\w+) \{([\s\S]*?)\n\}/g)) {
    if (/^\s+tenant_id:/m.test(m[2])) tenantIfaces.add(m[1]);
  }
  const tables = new Set<string>();
  for (const m of src.matchAll(/export interface Database \{([\s\S]*?)\n\}/g)) {
    for (const e of m[1].matchAll(/^\s+(\w+): (\w+);/gm)) {
      if (tenantIfaces.has(e[2])) tables.add(e[1]);
    }
  }
  assert.ok(tables.size > 200, `tenant table derivation looks broken: ${tables.size}`);
  return tables;
}

const JOIN_METHODS = new Set(['innerJoin', 'leftJoin', 'rightJoin', 'fullJoin', 'crossJoin']);
const ROOT_METHODS = new Set(['selectFrom', 'updateTable', 'deleteFrom', 'insertInto']);

function tableOf(literal: string): string {
  return literal.split(/\s+as\s+/i)[0].trim();
}

function methodName(call: ts.CallExpression): string | null {
  const expr = call.expression;
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : null;
}

/** Whole fluent chain containing `call`, as source text. */
function chainText(call: ts.CallExpression): string {
  let node: ts.Node = call;
  for (;;) {
    const parent = node.parent;
    if (parent && ts.isPropertyAccessExpression(parent) && parent.expression === node) {
      node = parent;
      continue;
    }
    if (parent && ts.isCallExpression(parent) && parent.expression === node) {
      node = parent;
      continue;
    }
    break;
  }
  return node.getText();
}

export interface ScanResult {
  join3: string[];
  unscoped: string[];
  controllers: Array<{ file: string; className: string; signature: string }>;
}

export function scanSource(file: string, source: string, tables: Set<string>): ScanResult {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const result: ScanResult = { join3: [], unscoped: [], controllers: [] };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = methodName(node);
      const first = node.arguments[0];
      if (name && first && ts.isStringLiteral(first)) {
        const table = tableOf(first.text);
        if (JOIN_METHODS.has(name) && node.arguments.length >= 3 && tables.has(table)) {
          result.join3.push(table);
        }
        if (ROOT_METHODS.has(name) && tables.has(table)) {
          const chain = chainText(node);
          if (!chain.includes('tenant_id')) result.unscoped.push(table);
        }
      }
    }
    if (ts.isClassDeclaration(node) && node.name) {
      const decorators = ts.getDecorators(node) ?? [];
      const texts = decorators.map((d) => d.getText());
      const controller = texts.find((t) => t.startsWith('@Controller'));
      if (controller && !texts.some((t) => t.includes('SessionAuthGuard'))) {
        result.controllers.push({
          file,
          className: node.name.text,
          signature: createHash('sha256').update(controller).digest('hex').slice(0, 16),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return result;
}

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

/**
 * Public controllers, each with its reason. Size-capped: growing this
 * list requires a deliberate edit here (and the cap bump) in review.
 * Method-level SessionAuthGuard classes are listed because the class
 * itself is intentionally mixed public/authenticated.
 */
const CONTROLLER_ALLOWLIST: Array<{ file: string; className: string; signature: string; reason: string }> = [
  {
    file: 'src/core/health/health.controller.ts',
    className: 'HealthController',
    signature: '4a686173bb66ccd2',
    reason: 'liveness probe, no tenant data',
  },
  {
    file: 'src/core/health/runtime-health.controller.ts',
    className: 'RuntimeHealthController',
    signature: '246d0a306ae1889b',
    reason: 'runtime liveness probe, no tenant data',
  },
  {
    file: 'src/core/logging/logs.controller.ts',
    className: 'LogsController',
    signature: '22c7b1541f96b734',
    reason: 'client log ingestion endpoint',
  },
  {
    file: 'src/core/owner-alerts/controllers/owner-alerts-webhook.controller.ts',
    className: 'OwnerAlertsWebhookController',
    signature: '019ac665028ba834',
    reason: 'Telegram webhook, CloudSaasOnlyGuard + bot secret',
  },
  {
    file: 'src/modules/activation/activation.controller.ts',
    className: 'ActivationController',
    signature: 'b867777c316e636d',
    reason: 'desktop activation handshake before any session exists',
  },
  {
    file: 'src/modules/delivery-reps/driver-portal.controller.ts',
    className: 'DriverPortalController',
    signature: '80ce7ba2d9096b1c',
    reason: 'driver portal, rep token auth in service',
  },
  {
    file: 'src/modules/delivery-reps/van-sales.controller.ts',
    className: 'VanSalesController',
    signature: '2828a4f4dddfcace',
    reason: 'van rep portal, rep token auth in service',
  },
  {
    file: 'src/modules/hr/controllers/biometric-attendance.controller.ts',
    className: 'BiometricAdmsWebhookController',
    signature: '5356bd81197cdf3d',
    reason: 'ADMS device push: tenant-paired path + device_push_secret timingSafeEqual + 64KB cap (Axis 5)',
  },
  {
    file: 'src/modules/hr/controllers/biometric-attendance.controller.ts',
    className: 'BiometricMultiBrandWebhookController',
    signature: '1144b6934f5b4233',
    reason: 'multi-brand device push: tenant-paired path + device_push_secret timingSafeEqual + 64KB cap (Axis 5)',
  },
  {
    file: 'src/modules/hr/employee-portal.controller.ts',
    className: 'EmployeePortalController',
    signature: '283c583708ae7367',
    reason: 'employee portal, employee credential auth in service (not a system user)',
  },
  {
    file: 'src/modules/hr/mobile-attendance.controller.ts',
    className: 'MobileAttendanceController',
    signature: '46aa1ac26a381fe2',
    reason: 'mixed: method-level SessionAuthGuard on authenticated routes',
  },
  {
    file: 'src/modules/maritime-freight/maritime-customer-portal.controller.ts',
    className: 'MaritimeCustomerPortalController',
    signature: '8df350f625fd2e77',
    reason: 'customer portal, portal token auth in service',
  },
  {
    file: 'src/modules/maritime-freight/maritime-public-tracking.controller.ts',
    className: 'MaritimePublicTrackingController',
    signature: '15bfa63bb7bad0d6',
    reason: 'public shipment tracking by reference code',
  },
  {
    file: 'src/modules/public/public.controller.ts',
    className: 'PublicController',
    signature: '21810e6fe26fe925',
    reason: 'public marketing/landing data, no tenant rows',
  },
  {
    file: 'src/modules/saas-admin/developer.controller.ts',
    className: 'DeveloperController',
    signature: 'c461185d680b90e3',
    reason: 'mixed: method-level SessionAuthGuard + SuperAdminRoleGuard',
  },
  {
    file: 'src/modules/saas-admin/saas-diagnostics.controller.ts',
    className: 'SaasDiagnosticsController',
    signature: '9ace05d0ca097132',
    reason: 'mixed: method-level guards incl. SessionAuthGuard + SuperAdminRoleGuard',
  },
  {
    file: 'src/modules/sales/controllers/pos-terminal.controller.ts',
    className: 'PosTerminalController',
    signature: '94a085a631af34d0',
    reason: 'mixed: method-level SessionAuthGuard + PermissionsGuard',
  },
  {
    file: 'src/modules/sales/controllers/table-service-calls.controller.ts',
    className: 'TableServiceCallsController',
    signature: '3ed731cc1e304a71',
    reason: 'guest table-call creation rate-limited; staff routes method-guarded',
  },
  {
    file: 'src/modules/sessions/sessions.controller.ts',
    className: 'SessionsController',
    signature: 'e445a44e26ca19a4',
    reason: 'login/logout public by design; authenticated routes method-guarded',
  },
  {
    file: 'src/modules/settings/controllers/offline-releases.controller.ts',
    className: 'OfflineUpdatesPublicController',
    signature: '733034837a7bf93b',
    reason: 'desktop update manifest download; admin routes method-guarded',
  },
  {
    file: 'src/modules/settings/controllers/whatsapp-gateway.controller.ts',
    className: 'WhatsAppPublicWebhookController',
    signature: '32efb750f5d08750',
    reason: 'WhatsApp provider webhook, signature verified in service',
  },
  {
    file: 'src/modules/storefront/storefront-public.controller.ts',
    className: 'StorefrontPublicController',
    signature: '2ba7ea48b4bce239',
    reason: 'public storefront by slug; cloud slug isolation locked by storefront-cloud-slug-isolation.spec.ts',
  },
  {
    file: 'src/modules/tenant-subscription/tenant-subscription.controller.ts',
    className: 'TenantSubscriptionController',
    signature: 'b16659682cc83495',
    reason: 'mixed: method-level SessionAuthGuard',
  },
];
const CONTROLLER_ALLOWLIST_CAP = 23;

/** Shrink-only ratchet: exact counts per `file:rule`. */
const BASELINE: Record<string, number> = {
  'src/core/audit/audit.service.ts:unscoped': 1,
  'src/core/auth/services/bootstrap-admin.service.ts:unscoped': 4,
  'src/core/auth/services/session.service.ts:join3': 1,
  'src/core/auth/services/session.service.ts:unscoped': 2,
  'src/core/health/db-maintenance.service.ts:unscoped': 3,
  'src/core/owner-alerts/services/owner-alert-outbox-worker.service.ts:unscoped': 7,
  'src/core/owner-alerts/services/owner-alert-webhook.service.ts:unscoped': 2,
  'src/modules/accounting/services/accounting-accounts.service.ts:unscoped': 1,
  'src/modules/accounting/services/accounting-bank-statements.service.ts:unscoped': 10,
  'src/modules/accounting/services/accounting-journals-read.service.ts:unscoped': 2,
  'src/modules/accounting/services/accounting-journals-write.service.ts:unscoped': 2,
  'src/modules/accounting/services/accounting-reports.service.ts:unscoped': 8,
  'src/modules/accounting/services/ar-collections.service.ts:join3': 7,
  'src/modules/accounting/services/ar-collections.service.ts:unscoped': 1,
  'src/modules/accounting/services/balance-sheet.service.ts:join3': 2,
  'src/modules/accounting/services/cash-flow.service.ts:join3': 2,
  'src/modules/accounting/services/fiscal-year-close.service.ts:join3': 1,
  'src/modules/accounting/services/forex-revaluation.service.ts:unscoped': 1,
  'src/modules/accounting/services/inventory-manufacturing-cash-posting/post-manufacturing-work-order.slice.ts:join3': 2,
  'src/modules/accounting/services/journal-posting-core.service.ts:unscoped': 1,
  'src/modules/accounting/services/purchases-treasury-posting/post-customer-payment-expense.ts:join3': 1,
  'src/modules/accounting/services/purchases-treasury-posting/post-supplier-advance.ts:join3': 3,
  'src/modules/accounting/services/purchases-treasury-posting/post-supplier-payment-bill.ts:join3': 2,
  'src/modules/accounting/services/trial-balance.service.ts:join3': 2,
  'src/modules/activation/activation.service.ts:unscoped': 8,
  'src/modules/ai-copilot/ai-copilot/ai-copilot-ask.ts:join3': 2,
  'src/modules/ai-copilot/services/ai-agent.service.ts:join3': 2,
  'src/modules/ai-copilot/services/ai-knowledge.service.ts:join3': 2,
  'src/modules/catalog/services/catalog-category.service.ts:unscoped': 6,
  'src/modules/catalog/services/catalog-product-archive.service.ts:unscoped': 21,
  'src/modules/catalog/services/catalog-product-fashion.service.ts:unscoped': 17,
  'src/modules/catalog/services/catalog-product-list.service.ts:unscoped': 21,
  'src/modules/catalog/services/catalog-product-pos.service.ts:join3': 1,
  'src/modules/catalog/services/catalog-product-pos.service.ts:unscoped': 7,
  'src/modules/catalog/services/catalog-product-style-code.service.ts:unscoped': 4,
  'src/modules/catalog/services/catalog-product-write.service.ts:unscoped': 27,
  'src/modules/catalog/services/pos-barcode-lookup.helper.ts:join3': 3,
  'src/modules/catalog/services/pos-barcode-lookup.helper.ts:unscoped': 8,
  'src/modules/catalog/services/product-serials.service.ts:unscoped': 4,
  'src/modules/contracting/services/contracting-documents.service.ts:join3': 1,
  'src/modules/contracting/services/contracting-guarantees.service.ts:join3': 3,
  'src/modules/contracting/services/contracting-projects.service.ts:unscoped': 2,
  'src/modules/contracting/services/contracting-quality.service.ts:join3': 6,
  'src/modules/contracting/services/contracting-site-operations.service.ts:unscoped': 2,
  'src/modules/contracting/services/contracting-subcontractors.service.ts:unscoped': 2,
  'src/modules/delivery-reps/delivery-reps-admin.service.ts:unscoped': 5,
  'src/modules/delivery-reps/delivery-reps-driver-auth.service.ts:unscoped': 1,
  'src/modules/delivery-reps/delivery-reps-driver-orders.service.ts:unscoped': 7,
  'src/modules/delivery-reps/delivery-reps-reads.service.ts:unscoped': 2,
  'src/modules/delivery-reps/delivery-reps-settlements.service.ts:unscoped': 13,
  'src/modules/delivery-reps/delivery-reps-shared-helpers.service.ts:unscoped': 1,
  'src/modules/delivery-reps/services/van-collections-and-swaps.service.ts:join3': 4,
  'src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts:join3': 1,
  'src/modules/delivery-reps/services/van-collections-and-swaps/rep-scoped-reads.slice.ts:join3': 3,
  'src/modules/delivery-reps/services/van-driver-available-products.helper.ts:join3': 4,
  'src/modules/delivery-reps/services/van-expenses-packaging-customers.service.ts:join3': 3,
  'src/modules/delivery-reps/services/van-field-execution/van-field-execution-breadcrumbs.slice.ts:join3': 1,
  'src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts:join3': 1,
  'src/modules/delivery-reps/services/van-field-sales/list-driver-sales.ts:join3': 4,
  'src/modules/delivery-reps/services/van-fleet/van-fleet-drivers.slice.ts:join3': 2,
  'src/modules/delivery-reps/services/van-fleet/van-fleet-fuel.slice.ts:join3': 2,
  'src/modules/delivery-reps/services/van-fleet/van-fleet-maintenance.slice.ts:join3': 1,
  'src/modules/delivery-reps/services/van-fleet/van-fleet-oil.slice.ts:join3': 2,
  'src/modules/delivery-reps/services/van-fleet/van-fleet-vehicles.slice.ts:join3': 3,
  'src/modules/delivery-reps/services/van-load-availability.helper.ts:join3': 1,
  'src/modules/delivery-reps/services/van-packaging-reads.helper.ts:join3': 1,
  'src/modules/delivery-reps/services/van-pre-sales/pre-sales-order-reads.ts:join3': 4,
  'src/modules/delivery-reps/services/van-pre-sales/warehouse-catalog.ts:join3': 4,
  'src/modules/delivery-reps/services/van-rep-financial-ledger/get-rep-financial-ledger.slice.ts:join3': 4,
  'src/modules/delivery-reps/services/van-rep-financial-ledger/push-rep-shortages-to-payroll.slice.ts:join3': 2,
  'src/modules/delivery-reps/services/van-requisitions.service.ts:join3': 4,
  'src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts:join3': 1,
  'src/modules/delivery-reps/services/van-returns/get-customer-eligible-sales.slice.ts:join3': 1,
  'src/modules/delivery-reps/services/van-returns/list-field-returns.slice.ts:join3': 4,
  'src/modules/delivery-reps/services/van-routes/van-routes-supervisor.slice.ts:join3': 2,
  'src/modules/delivery-reps/services/van-routes/van-routes-visits.slice.ts:join3': 6,
  'src/modules/delivery-reps/services/van-transfers.service.ts:join3': 3,
  'src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts:join3': 2,
  'src/modules/delivery-reps/services/van-trip-lifecycle/trip-admin-reads.service.ts:join3': 9,
  'src/modules/delivery-reps/services/van-trip-lifecycle/trip-open-load.service.ts:join3': 1,
  'src/modules/hr/employee-portal.service.ts:join3': 2,
  'src/modules/hr/employee-portal.service.ts:unscoped': 1,
  'src/modules/hr/mobile-attendance.service.ts:unscoped': 1,
  'src/modules/hr/services/biometric-attendance.service.ts:unscoped': 1,
  'src/modules/hr/services/recruitment-ats.service.ts:join3': 1,
  'src/modules/import-sales/import-form4-gates/import-form4-gates.ts:join3': 1,
  'src/modules/import-sales/services/import-closure-audit.service.ts:join3': 5,
  'src/modules/import-sales/services/import-closure-audit.service.ts:unscoped': 1,
  'src/modules/import-sales/services/import-commercial.service.ts:join3': 5,
  'src/modules/import-sales/services/import-container-preorders.service.ts:join3': 2,
  'src/modules/import-sales/services/import-foreign-transfers.service.ts:join3': 1,
  'src/modules/import-sales/services/import-projects-partners.service.ts:join3': 2,
  'src/modules/import-sales/services/import-shipments.service.ts:join3': 1,
  'src/modules/inventory/services/inventory-count.service.ts:unscoped': 30,
  'src/modules/inventory/services/inventory-replenishment.service.ts:join3': 1,
  'src/modules/inventory/services/inventory-scope.service.ts:join3': 3,
  'src/modules/inventory/services/inventory-scope.service.ts:unscoped': 2,
  'src/modules/inventory/services/inventory-transfer.service.ts:unscoped': 23,
  'src/modules/inventory/services/warehouse-packages.service.ts:join3': 2,
  'src/modules/manager-actions/manager-actions.service.ts:join3': 4,
  'src/modules/manager-actions/manager-dashboard.service.ts:join3': 2,
  'src/modules/manager-actions/manager-dashboard.service.ts:unscoped': 9,
  'src/modules/manufacturing/services/manufacturing.service.ts:unscoped': 2,
  'src/modules/maritime-freight/maritime-automation-scheduler.service.ts:unscoped': 1,
  'src/modules/maritime-freight/maritime-customer-portal.service.ts:unscoped': 2,
  'src/modules/maritime-freight/maritime-freight-carrier-disputes.service.ts:join3': 5,
  'src/modules/maritime-freight/maritime-freight-jobs-containers.service.ts:join3': 1,
  'src/modules/maritime-freight/maritime-freight-public-portal.service.ts:unscoped': 3,
  'src/modules/maritime-freight/maritime-freight-rate-cards.service.ts:join3': 1,
  'src/modules/partners/partners/customer-addresses-pos.slice.ts:unscoped': 6,
  'src/modules/partners/partners/customer-crud.slice.ts:unscoped': 9,
  'src/modules/partners/partners/customer-delivery-profile.slice.ts:unscoped': 5,
  'src/modules/partners/partners/customer-listing.slice.ts:unscoped': 5,
  'src/modules/partners/partners/customer-opening-balances.slice.ts:unscoped': 4,
  'src/modules/partners/partners/partner-contacts-loyalty.slice.ts:unscoped': 8,
  'src/modules/partners/partners/supplier-crud.slice.ts:unscoped': 11,
  'src/modules/pricing/pricing.service.ts:join3': 4,
  'src/modules/pricing/pricing.service.ts:unscoped': 26,
  'src/modules/purchases/services/goods-receipt-create.service.ts:unscoped': 2,
  'src/modules/purchases/services/goods-receipt-post.service.ts:unscoped': 2,
  'src/modules/purchases/services/goods-receipt-three-way-match.service.ts:unscoped': 2,
  'src/modules/purchases/services/margin-protection.service.ts:join3': 2,
  'src/modules/purchases/services/purchase-landed-costs.service.ts:unscoped': 8,
  'src/modules/purchases/services/purchases-finance.service.ts:unscoped': 1,
  'src/modules/purchases/services/purchases-query.service.ts:join3': 3,
  'src/modules/purchases/services/purchases-query.service.ts:unscoped': 5,
  'src/modules/purchases/services/purchases-write-create.service.ts:unscoped': 1,
  'src/modules/purchases/services/purchases-write-receive-goods.service.ts:unscoped': 1,
  'src/modules/purchases/services/supplier-payment-schedules.service.ts:unscoped': 20,
  'src/modules/reports/helpers/reports-dashboard.helper.ts:unscoped': 1,
  'src/modules/reports/helpers/reports-food-waste.helper.ts:join3': 1,
  'src/modules/reports/helpers/reports-inventory-query.helper.ts:unscoped': 3,
  'src/modules/reports/helpers/reports-series.helper.ts:unscoped': 5,
  'src/modules/reports/helpers/reports-summary.helper.ts:unscoped': 8,
  'src/modules/reports/reports.service.ts:unscoped': 26,
  'src/modules/reports/services/daily-commercial-rollup.service.ts:join3': 1,
  'src/modules/reports/services/reports-admin.service.ts:join3': 13,
  'src/modules/reports/services/reports-admin.service.ts:unscoped': 7,
  'src/modules/reports/services/reports-summary.service.ts:join3': 5,
  'src/modules/reports/services/reports-summary.service.ts:unscoped': 4,
  'src/modules/returns/returns-purchase-return.service.ts:unscoped': 6,
  'src/modules/returns/returns-reads.service.ts:unscoped': 1,
  'src/modules/returns/returns-relief.service.ts:unscoped': 3,
  'src/modules/returns/returns-sale-return.service.ts:unscoped': 16,
  'src/modules/returns/returns-write-helpers.service.ts:unscoped': 8,
  'src/modules/saas-admin/saas-admin/saas-admin-lifecycle.ts:unscoped': 3,
  'src/modules/saas-admin/saas-admin/saas-admin-session.ts:unscoped': 1,
  'src/modules/saas-admin/saas-admin/saas-admin-subscriptions.ts:unscoped': 1,
  'src/modules/saas-admin/saas-admin/saas-admin-tenants.ts:join3': 3,
  'src/modules/saas-admin/saas-admin/saas-admin-tenants.ts:unscoped': 1,
  'src/modules/saas-admin/trial-tenant-provisioning.service.ts:unscoped': 2,
  'src/modules/sales/services/cashier-fraud-radar.service.ts:join3': 2,
  'src/modules/sales/services/create-sale/compute-totals-and-gates.ts:unscoped': 1,
  'src/modules/sales/services/create-sale/resolve-pos-trip-attribution.ts:unscoped': 1,
  'src/modules/sales/services/customer-installments.service.ts:unscoped': 14,
  'src/modules/sales/services/delivery-aggregators.service.ts:join3': 1,
  'src/modules/sales/services/kds.service.ts:join3': 1,
  'src/modules/sales/services/restaurant-food-waste.service.ts:join3': 2,
  'src/modules/sales/services/sales-finance.service.ts:unscoped': 1,
  'src/modules/sales/services/sales-orders/sales-orders-reads.ts:join3': 1,
  'src/modules/sales/services/sales-pos-audit.helper.ts:unscoped': 2,
  'src/modules/sales/services/sales-query.service.ts:unscoped': 7,
  'src/modules/settings/services/daily-digest.service.ts:join3': 5,
  'src/modules/settings/services/settings-import/settings-import-guards.ts:unscoped': 4,
  'src/modules/settings/services/settings-import/settings-import-products.ts:unscoped': 2,
  'src/modules/settings/services/settings-import/settings-import-suppliers-stock.ts:unscoped': 1,
  'src/modules/settings/settings/settings-branches-locations-write.ts:unscoped': 8,
  'src/modules/settings/settings/settings-lists.ts:unscoped': 1,
  'src/modules/settings/settings/settings-locations-admin.ts:unscoped': 14,
  'src/modules/settings/settings/settings-reads.ts:unscoped': 1,
  'src/modules/settings/settings/settings-save.ts:unscoped': 3,
  'src/modules/storefront/services/marketplace-sync-webhook-relay.service.ts:unscoped': 3,
  'src/modules/storefront/services/marketplace-sync-webhooks-receive.service.ts:unscoped': 1,
  'src/modules/storefront/storefront-media.service.ts:unscoped': 1,
  'src/modules/storefront/storefront-payment-webhooks.service.ts:unscoped': 1,
  'src/modules/tax-integration/services/vat-declaration/vat-declaration.service.ts:unscoped': 2,
  'src/modules/tenant-subscription/tenant-subscription.service.ts:join3': 1,
  'src/modules/users/users.service.ts:unscoped': 23,
};

function main(): void {
  const tables = tenantTables();

  // --- scanner self-tests: the shapes must be caught, clean code passes
  const dirty = scanSource(
    'sample.ts',
    `
      db.selectFrom('sales as s')
        .innerJoin('customers as c', 'c.id', '=', 's.customer_id')
        .where('s.tenant_id', '=', tenantId)
        .selectAll().execute();
      db.selectFrom('products').selectAll().where('id', '=', 1).execute();
      @Controller('api/x') export class XController {}
    `,
    tables,
  );
  assert.deepEqual(dirty.join3, ['customers'], 'self-test: 3-arg join to tenant table must be caught');
  assert.deepEqual(dirty.unscoped, ['products'], 'self-test: unscoped tenant query must be caught');
  assert.equal(dirty.controllers.length, 1, 'self-test: unguarded controller must be caught');

  const clean = scanSource(
    'sample.ts',
    `
      db.selectFrom('sales as s')
        .innerJoin('customers as c', (join) =>
          join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'))
        .where('s.tenant_id', '=', tenantId).selectAll().execute();
      db.insertInto('products').values({ tenant_id: tenantId, name: 'x' }).execute();
      @Controller('api/y') @UseGuards(SessionAuthGuard) export class YController {}
    `,
    tables,
  );
  assert.deepEqual(clean.join3, [], 'self-test: callback join with tenant onRef must pass');
  assert.deepEqual(clean.unscoped, [], 'self-test: tenant-scoped chains must pass');
  assert.equal(clean.controllers.length, 0, 'self-test: guarded controller must pass');
  console.log('  scanner self-tests: OK');

  // --- real tree
  const counts = new Map<string, number>();
  const controllers: ScanResult['controllers'] = [];
  for (const root of ['core', 'modules']) {
    for (const full of listSourceFiles(path.join(SRC_ROOT, root))) {
      const rel = path.relative(BACKEND_ROOT, full).split(path.sep).join('/');
      const res = scanSource(rel, fs.readFileSync(full, 'utf8'), tables);
      if (res.join3.length) counts.set(`${rel}:join3`, res.join3.length);
      if (res.unscoped.length) counts.set(`${rel}:unscoped`, res.unscoped.length);
      controllers.push(...res.controllers);
    }
  }

  if (process.env.PRINT_TENANT_BASELINE === '1') {
    console.log(JSON.stringify(Object.fromEntries([...counts.entries()].sort()), null, 2));
    console.log('CONTROLLERS', JSON.stringify(controllers, null, 2));
    return;
  }

  const problems: string[] = [];
  for (const [key, count] of counts) {
    const base = BASELINE[key] ?? 0;
    if (count > base) problems.push(`${key}: ${count} violations > baseline ${base} (new tenant-isolation debt)`);
  }
  for (const [key, base] of Object.entries(BASELINE)) {
    const count = counts.get(key) ?? 0;
    if (count < base)
      problems.push(`${key}: baseline ${base} is stale (now ${count}) — prune BASELINE, ratchet only shrinks`);
  }
  assert.deepEqual(problems, [], problems.join('\n'));

  assert.ok(
    CONTROLLER_ALLOWLIST.length <= CONTROLLER_ALLOWLIST_CAP,
    `controller allowlist ${CONTROLLER_ALLOWLIST.length} exceeds cap ${CONTROLLER_ALLOWLIST_CAP}`,
  );
  const allowed = new Map(CONTROLLER_ALLOWLIST.map((e) => [`${e.file}:${e.className}`, e]));
  const controllerProblems: string[] = [];
  for (const c of controllers) {
    const entry = allowed.get(`${c.file}:${c.className}`);
    if (!entry) {
      controllerProblems.push(`${c.file}:${c.className} has no class-level SessionAuthGuard and is not allowlisted`);
    } else if (entry.signature && entry.signature !== c.signature) {
      controllerProblems.push(
        `${c.file}:${c.className} route signature changed (${entry.signature} -> ${c.signature}); re-review the allowlist entry`,
      );
    }
  }
  for (const entry of CONTROLLER_ALLOWLIST) {
    if (!controllers.some((c) => c.file === entry.file && c.className === entry.className)) {
      controllerProblems.push(
        `allowlist entry ${entry.file}:${entry.className} is stale (controller guarded or gone) — remove it`,
      );
    }
    assert.ok(entry.reason.length > 10, `allowlist entry ${entry.className} needs a documented reason`);
  }
  assert.deepEqual(controllerProblems, [], controllerProblems.join('\n'));

  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  console.log(
    `tenant-isolation-ast: OK (${total} baselined violations across ${counts.size} file:rule keys, ` +
      `${controllers.length} allowlisted public controllers, ${tables.size} tenant tables)`,
  );
}

main();
