/*
 * New file: backend/test/critical/api-versioning.spec.ts
 *
 * WHAT THIS PINS (INV-API-VERSIONING-DUAL-SERVE-V1, D11): every API route is
 * served under BOTH its legacy path and the api/v1/... form. Single-path
 * controllers carry @Controller(['api/<rest>', 'api/v1/<rest>']), dual-path
 * controllers gain the api/v1/... element for each api/... element, and the
 * 15 @Controller('api') controllers carry a 'v1/<method-path>' alias on every
 * route decorator. No route is removed and no legacy URL changes — the
 * frontend keeps calling /api/... untouched (0 frontend files in D11).
 *
 * WHAT IS DRIVEN (the real Nest route registration, no mocks, no booted
 * production app):
 * (a) the route inventory, read from the SAME decorator metadata Nest's
 *     router consumes (PATH_METADATA / METHOD_METADATA on every controller
 *     class): the legacy set is pinned by SHA-256 (it must be byte-identical
 *     to the pre-D11 census), the /api/v1/... set must be exactly the image
 *     of the /api/... set under api/ -> api/v1/, and the diagnostics /v1
 *     routes must still resolve.
 * (b) a live HTTP probe through the REAL Nest router (@nestjs/testing,
 *     ephemeral port): GET /api/saas-admin/diagnostics/upload and
 *     GET /api/v1/saas-admin/diagnostics/upload both return 200 with the
 *     identical body (the live /v1 contract + controller-array aliasing);
 *     GET /api/customers and /api/v1/customers both 200 identical
 *     (method-level aliasing); GET /api/customers/1/contacts and
 *     /api/v1/customers/1/contacts both 200 identical, and the same for
 *     /api/partners/customers/1/contacts (method-ARRAY aliasing). The
 *     unversioned call still works in every pair. Controller services are
 *     stubbed (the probe drives route REGISTRATION, not business logic);
 *     guards are overridden to allow (the probe drives routing, not auth).
 *
 * COUNTS DERIVED HERE (no hand-written census): the controller list is
 * checked against every `export class XController` in backend/src, the
 * route instances against the unique routes plus their duplicates, and
 * the legacy set is pinned by SHA-256 (byte-identical to the recorded
 * census — re-pinned deliberately when a package adds a route; no route
 * may be removed or renamed). A barrel re-export and files defining
 * several classes are why a file count is not a class count; the 5
 * pre-existing /api/v1 routes are the diagnostics twins, which already
 * existed before D11.
 *
 * RE-PIN (gate self-count work): the hash moved from the D11 value after
 * verifying the diff since D11 is additions only — no route removed or
 * renamed, no @Controller changed. Added since D11: linked-me (F12),
 * damaged-swaps list/approve/reject (WC1), reprint-audit,
 * reconcile-legacy, bulk-generate-barcodes, bulk-assign, bulk-archive,
 * hot-skus + toggle, shrinkage-report, in-transit-custody, sold-items,
 * command-center, cash-movements reverse. Unique routes 3130 -> 3162,
 * all dual-served.
 *
 * RE-PIN (Priority 4B-1): added GET /api/accounting/integrity-check (and
 * its automatic dual-served twin GET /api/v1/accounting/integrity-check);
 * additions only, no route removed or renamed.
 *
 * RE-PIN (Bidirectional Tenant Transfer v2, 2026-12-11): added 7 dual-served
 * routes — POST /api/tenant-transfer/export, POST /api/tenant-transfer/preview,
 * POST /api/saas-admin/tenants/preview-package,
 * POST /api/saas-admin/tenants/import-package,
 * POST /api/saas-admin/tenants/:id/import-package,
 * POST /api/activation/preview-package, POST /api/activation/import-package
 * (plus their automatic /api/v1/... twins); additions only, no route removed or renamed.
 *
 * RE-PIN (Owner Digest & Anti-Fraud Telegram Alerts, 2026-12-11): added 9 dual-served
 * routes across OwnerAlertsController & OwnerAlertsWebhookController —
 * GET /api/owner-alerts/overview, PUT /api/owner-alerts/settings,
 * POST /api/owner-alerts/link-token, DELETE /api/owner-alerts/recipients/:id,
 * POST /api/owner-alerts/test, GET /api/owner-alerts/silent-preset/preview,
 * POST /api/owner-alerts/silent-preset/apply, POST /api/owner-alerts/silent-preset/revert,
 * POST /api/telegram/owner-alerts/webhook (plus their automatic /api/v1/... twins);
 * additions only, no route removed or renamed.
 *
 * RE-PIN (Owner Radar Phase 2, 2026-12-12): added 1 dual-served route —
 * PUT /api/owner-alerts/recipients/:id/prefs (plus its automatic
 * PUT /api/v1/owner-alerts/recipients/:id/prefs twin); additions only, no route removed or renamed.
 *
 * RE-PIN (Owner Radar Smart Stock & Multi-Role RBAC, 2026-12-13): added 1 dual-served route —
 * PUT /api/owner-alerts/recipients/:id/role (plus its automatic
 * PUT /api/v1/owner-alerts/recipients/:id/role twin); additions only, no route removed or renamed.
 *
 * RE-PIN (Van pack 4 pre-sales lifecycle, 2026-12-18): added 1 dual-served
 * route — POST /api/driver-portal/van-sales/pre-sales/orders/:id/deliver
 * (plus its automatic /api/v1/... twin from the controller array);
 * verified against the previous pin's commit: the only route-decorator
 * change since is this addition, no route removed or renamed, no
 * @Controller path changed.
 *
 * RE-PIN (Van GPS customer-location learning, 2026-12-23): added 2
 * dual-served routes — GET /api/van-sales/admin/customers/:id/location,
 * POST /api/van-sales/admin/customers/:id/location/reset (plus their
 * automatic /api/v1/... twins); additions only, no route removed or
 * renamed, no @Controller path changed.
 *
 * RE-PIN (Van transfer under accountant review, 2026-12-24): added 2
 * dual-served routes — GET /api/van-sales/admin/transfer-reviews,
 * POST /api/van-sales/admin/transfer-reviews/:kind/:id/confirm (plus
 * their automatic /api/v1/... twins); additions only, no route
 * removed or renamed, no @Controller path changed.
 *
 * PRE-EXISTING DUPLICATE ROUTES (recorded, NOT fixed in D11 — first-wins
 * Express semantics, preserved exactly, their v1 twins equally duplicated):
 * GET /api/branches (branches.controller.ts + settings.controller.ts).
 * (An earlier census draft also listed GET /api/maintenance/tickets/:id —
 * that was a @Get(':id') named in a // comment, not a route.)
 *
 * REJECTED ALTERNATIVES, pinned by the source checks below: NestJS URI
 * versioning (produces v1/api/..., wrong shape vs the live api/v1/... client)
 * and header versioning (invisible, no client uses it); setGlobalPrefix('api')
 * would double-prefix the api/... controllers. No /v1/... route (without the
 * api/ prefix) may exist.
 *
 * NOT DRIVEN: a live HTTP request through the full production app (needs a
 * booted AppModule + database); the services behind the probed routes (their
 * own specs own them); the frontend (untouched).
 *
 * Fail-first: on the unpatched tree the /api/v1/... set has only the 5
 * diagnostics routes, so the v1-bijection assertion exits 1 (see the log).
 * GREEN means every legacy route still resolves and every one of them has
 * an identical /api/v1/... twin that serves through the real router.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SaasDiagnosticsService } from '../../src/modules/saas-admin/saas-diagnostics.service';
import { PartnersService } from '../../src/modules/partners/partners.service';
import { SessionAuthGuard } from '../../src/core/auth/guards/session-auth.guard';
import { PermissionsGuard } from '../../src/core/auth/guards/permissions.guard';
import { DiagnosticsUploadRateLimitGuard } from '../../src/modules/saas-admin/diagnostics-upload-rate-limit.guard';
import { TamperAuditController } from '../../src/core/audit/tamper-audit.controller';
import { HealthController } from '../../src/core/health/health.controller';
import { RuntimeHealthController } from '../../src/core/health/runtime-health.controller';
import { IdempotencyController } from '../../src/core/idempotency/idempotency.controller';
import { LogsController } from '../../src/core/logging/logs.controller';
import { OwnerAlertsController } from '../../src/core/owner-alerts/controllers/owner-alerts.controller';
import { OwnerAlertsWebhookController } from '../../src/core/owner-alerts/controllers/owner-alerts-webhook.controller';
import { AccountingController } from '../../src/modules/accounting/accounting.controller';
import { ArCollectionsController } from '../../src/modules/accounting/ar-collections.controller';
import { ActivationController } from '../../src/modules/activation/activation.controller';
import { AddonsController } from '../../src/modules/addons/addons.controller';
import { AiCopilotController } from '../../src/modules/ai-copilot/ai-copilot.controller';
import { ApprovalWorkflowController } from '../../src/modules/approvals/approval-workflow.controller';
import { BostaController } from '../../src/modules/bosta/bosta.controller';
import { CashDrawerController } from '../../src/modules/cash-drawer/cash-drawer.controller';
import { CatalogController } from '../../src/modules/catalog/catalog.controller';
import { ContractingAdminController } from '../../src/modules/contracting/controllers/contracting-admin.controller';
import { ContractingAssuranceController } from '../../src/modules/contracting/controllers/contracting-assurance.controller';
import { ContractingCoreController } from '../../src/modules/contracting/controllers/contracting-core.controller';
import { ContractingExecutionController } from '../../src/modules/contracting/controllers/contracting-execution.controller';
import { ContractingFieldController } from '../../src/modules/contracting/controllers/contracting-field.controller';
import { ContractingFinanceController } from '../../src/modules/contracting/controllers/contracting-finance.controller';
import { ContractingPlanningController } from '../../src/modules/contracting/controllers/contracting-planning.controller';
import { CrmController } from '../../src/modules/crm/crm.controller';
import { DeliveryRepsController } from '../../src/modules/delivery-reps/delivery-reps.controller';
import { DriverPortalController } from '../../src/modules/delivery-reps/driver-portal.controller';
import { VanReportsController } from '../../src/modules/delivery-reps/van-reports/van-reports.controller';
import { VanSalesAdminController } from '../../src/modules/delivery-reps/van-sales-admin.controller';
import { VanDiscountOtpController } from '../../src/modules/delivery-reps/controllers/van-discount-otp.controller';
import { VanSalesController } from '../../src/modules/delivery-reps/van-sales.controller';
import { GccShippingController } from '../../src/modules/gcc-shipping/gcc-shipping.controller';
import {
  BiometricAttendanceController,
  BiometricAdmsWebhookController,
  BiometricMultiBrandWebhookController,
} from '../../src/modules/hr/controllers/biometric-attendance.controller';
import { EndOfServiceController } from '../../src/modules/hr/controllers/end-of-service.controller';
import { RecruitmentAtsController } from '../../src/modules/hr/controllers/recruitment-ats.controller';
import { EmployeePortalController } from '../../src/modules/hr/employee-portal.controller';
import { HrController } from '../../src/modules/hr/hr.controller';
import { MobileAttendanceController } from '../../src/modules/hr/mobile-attendance.controller';
import { ImportSalesController } from '../../src/modules/import-sales/import-sales.controller';
import { QualityAssuranceController } from '../../src/modules/inventory/controllers/quality-assurance.controller';
import { ReorderingRulesController } from '../../src/modules/inventory/controllers/reordering-rules.controller';
import { WarehouseBinsController } from '../../src/modules/inventory/controllers/warehouse-bins.controller';
import { WarehousePackagesController } from '../../src/modules/inventory/controllers/warehouse-packages.controller';
import { InventoryController } from '../../src/modules/inventory/inventory.controller';
import { MaintenanceController } from '../../src/modules/maintenance/maintenance.controller';
import { ManagerActionsController } from '../../src/modules/manager-actions/manager-actions.controller';
import { ManufacturingController } from '../../src/modules/manufacturing/controllers/manufacturing.controller';
import { MaritimeCustomerPortalController } from '../../src/modules/maritime-freight/maritime-customer-portal.controller';
import { MaritimeFreightController } from '../../src/modules/maritime-freight/maritime-freight.controller';
import { MaritimePublicTrackingController } from '../../src/modules/maritime-freight/maritime-public-tracking.controller';
import { PartnersController } from '../../src/modules/partners/partners.controller';
import { PharmacyController } from '../../src/modules/pharmacy/pharmacy.controller';
import { PricingController } from '../../src/modules/pricing/pricing.controller';
import { PublicController } from '../../src/modules/public/public.controller';
import { GoodsReceiptController } from '../../src/modules/purchases/controllers/goods-receipt.controller';
import { PurchaseOrdersController } from '../../src/modules/purchases/controllers/purchase-orders.controller';
import { PurchaseRfqsController } from '../../src/modules/purchases/controllers/purchase-rfqs.controller';
import { PurchasesController } from '../../src/modules/purchases/purchases.controller';
import { ReportsController } from '../../src/modules/reports/reports.controller';
import { ReturnsController } from '../../src/modules/returns/returns.controller';
import { DeveloperController } from '../../src/modules/saas-admin/developer.controller';
import { SaasAdminController } from '../../src/modules/saas-admin/saas-admin.controller';
import { SaasDiagnosticsController } from '../../src/modules/saas-admin/saas-diagnostics.controller';
import { CashierFraudRadarController } from '../../src/modules/sales/controllers/cashier-fraud-radar.controller';
import { CommercialSubscriptionController } from '../../src/modules/sales/controllers/commercial-subscription.controller';
import { CustomerInstallmentsController } from '../../src/modules/sales/controllers/customer-installments.controller';
import { DeliveryAggregatorsController } from '../../src/modules/sales/controllers/delivery-aggregators.controller';
import { KdsController } from '../../src/modules/sales/controllers/kds.controller';
import { KitchenPrintersController } from '../../src/modules/sales/controllers/kitchen-printers.controller';
import { PosTerminalController } from '../../src/modules/sales/controllers/pos-terminal.controller';
import { PriceListsController } from '../../src/modules/sales/controllers/price-lists.controller';
import { QuotationsController } from '../../src/modules/sales/controllers/quotations.controller';
import { RestaurantAdvancedFnbController } from '../../src/modules/sales/controllers/restaurant-advanced-fnb.controller';
import { RestaurantFoodWasteController } from '../../src/modules/sales/controllers/restaurant-food-waste.controller';
import { SalesOrdersController } from '../../src/modules/sales/controllers/sales-orders.controller';
import { TableReservationsController } from '../../src/modules/sales/controllers/table-reservations.controller';
import { TableServiceCallsController } from '../../src/modules/sales/controllers/table-service-calls.controller';
import { SalesController } from '../../src/modules/sales/sales.controller';
import { ServicesController } from '../../src/modules/services/services.controller';
import { SessionsController } from '../../src/modules/sessions/sessions.controller';
import { BranchesController } from '../../src/modules/settings/branches.controller';
import { DailyDigestController } from '../../src/modules/settings/controllers/daily-digest.controller';
import {
  OfflineUpdatesPublicController,
  OfflineUpdatesProtectedController,
  OfflineReleasesAdminController,
} from '../../src/modules/settings/controllers/offline-releases.controller';
import { SettingsAdminController } from '../../src/modules/settings/controllers/settings-admin.controller';
import { SettingsBackupController } from '../../src/modules/settings/controllers/settings-backup.controller';
import { SettingsImportController } from '../../src/modules/settings/controllers/settings-import.controller';
import { SettingsSupportController } from '../../src/modules/settings/controllers/settings-support.controller';
import { TenantTransferController } from '../../src/modules/settings/controllers/tenant-transfer.controller';
import {
  WhatsAppGatewayController,
  WhatsAppPublicWebhookController,
} from '../../src/modules/settings/controllers/whatsapp-gateway.controller';
import { SettingsController } from '../../src/modules/settings/settings.controller';
import { MarketplaceSyncController } from '../../src/modules/storefront/controllers/marketplace-sync.controller';
import { StorefrontMerchantController } from '../../src/modules/storefront/storefront-merchant.controller';
import { StorefrontPublicController } from '../../src/modules/storefront/storefront-public.controller';
import { EtaInvoicesController } from '../../src/modules/tax-integration/controllers/eta-invoices/eta-invoices.controller';
import { TaxSettingsController } from '../../src/modules/tax-integration/controllers/tax-settings/tax-settings.controller';
import { VatDeclarationController } from '../../src/modules/tax-integration/controllers/vat-declaration/vat-declaration.controller';
import { ZatcaController } from '../../src/modules/tax-integration/controllers/zatca/zatca.controller';
import { TenantSubscriptionController } from '../../src/modules/tenant-subscription/tenant-subscription.controller';
import { TradeInController } from '../../src/modules/tradein/tradein.controller';
import { TreasuryController } from '../../src/modules/treasury/treasury.controller';
import { UsersController } from '../../src/modules/users/users.controller';

const CONTROLLERS = [
  TamperAuditController,
  HealthController,
  RuntimeHealthController,
  IdempotencyController,
  LogsController,
  OwnerAlertsController,
  OwnerAlertsWebhookController,
  AccountingController,
  ArCollectionsController,
  ActivationController,
  AddonsController,
  AiCopilotController,
  ApprovalWorkflowController,
  BostaController,
  CashDrawerController,
  CatalogController,
  ContractingAdminController,
  ContractingAssuranceController,
  ContractingCoreController,
  ContractingExecutionController,
  ContractingFieldController,
  ContractingFinanceController,
  ContractingPlanningController,
  CrmController,
  DeliveryRepsController,
  DriverPortalController,
  VanReportsController,
  VanSalesAdminController,
  VanDiscountOtpController,
  VanSalesController,
  GccShippingController,
  BiometricAttendanceController,
  BiometricAdmsWebhookController,
  BiometricMultiBrandWebhookController,
  EndOfServiceController,
  RecruitmentAtsController,
  EmployeePortalController,
  HrController,
  MobileAttendanceController,
  ImportSalesController,
  QualityAssuranceController,
  ReorderingRulesController,
  WarehouseBinsController,
  WarehousePackagesController,
  InventoryController,
  MaintenanceController,
  ManagerActionsController,
  ManufacturingController,
  MaritimeCustomerPortalController,
  MaritimeFreightController,
  MaritimePublicTrackingController,
  PartnersController,
  PharmacyController,
  PricingController,
  PublicController,
  GoodsReceiptController,
  PurchaseOrdersController,
  PurchaseRfqsController,
  PurchasesController,
  ReportsController,
  ReturnsController,
  DeveloperController,
  SaasAdminController,
  SaasDiagnosticsController,
  CashierFraudRadarController,
  CommercialSubscriptionController,
  CustomerInstallmentsController,
  DeliveryAggregatorsController,
  KdsController,
  KitchenPrintersController,
  PosTerminalController,
  PriceListsController,
  QuotationsController,
  RestaurantAdvancedFnbController,
  RestaurantFoodWasteController,
  SalesOrdersController,
  TableReservationsController,
  TableServiceCallsController,
  SalesController,
  ServicesController,
  SessionsController,
  BranchesController,
  DailyDigestController,
  OfflineUpdatesPublicController,
  OfflineUpdatesProtectedController,
  OfflineReleasesAdminController,
  SettingsAdminController,
  SettingsBackupController,
  SettingsImportController,
  SettingsSupportController,
  TenantTransferController,
  WhatsAppGatewayController,
  WhatsAppPublicWebhookController,
  SettingsController,
  MarketplaceSyncController,
  StorefrontMerchantController,
  StorefrontPublicController,
  EtaInvoicesController,
  TaxSettingsController,
  VatDeclarationController,
  ZatcaController,
  TenantSubscriptionController,
  TradeInController,
  TreasuryController,
  UsersController,
];

// Repinned 2026-12-21 tenant action safety: POST tenants/:id/archive and
// GET tenants/:id/export-package added — deliberate route-set change,
// 1759 legacy routes.
// Repinned 2026-12-21 van reports V1: VanReportsController GET routes
// under api/van-sales/reports added — deliberate route-set change,
// 1763 legacy routes.
// Repinned 2026-12-22 prompt1: POST sessions/dismiss-password-change
// removed deliberately (must_change_password cannot be dismissed
// without a real change) — 1762 legacy routes.
// Repinned 2026-12-22 prompt9 SA13: GET storefront/:slug/tables-qr
// moved deliberately to the staff-only GET storefront/admin/tables-qr
// (the QR list carries signed bill tokens) — still 1762 legacy routes.
// Repinned 2026-12-22 seasonal-themes: added 3 dual-served routes —
// GET /api/public/seasonal-theme, GET /api/saas-admin/seasonal-theme,
// PUT /api/saas-admin/seasonal-theme (+ automatic /api/v1/... twins);
// additions only, zero routes removed/renamed — 1765 legacy routes.
// Repinned 2026-12-23 closure batch 1: added 2 dual-served routes —
// POST /api/sales/offline-device/register,
// POST /api/sales/offline-device/revoke (+ automatic /api/v1/... twins);
// additions only, zero routes removed/renamed — 1767 legacy routes.
// Repinned 2026-12-23 closure batch 2: added 1 dual-served route —
// POST /api/tax-integration/eta/invoices/:id/release-manual-review
// (+ automatic /api/v1/... twin); additions only, zero routes
// removed/renamed — 1768 legacy routes.
// Repinned 2026-12-23 van GPS location learning: added 2 dual-served
// routes — GET /api/van-sales/admin/customers/:id/location,
// POST /api/van-sales/admin/customers/:id/location/reset
// (+ automatic /api/v1/... twins); additions only, zero routes
// removed/renamed — 1770 legacy routes.
// Repinned 2026-12-24 van transfer under accountant review: added 2
// dual-served routes — GET /api/van-sales/admin/transfer-reviews,
// POST /api/van-sales/admin/transfer-reviews/:kind/:id/confirm
// (+ automatic /api/v1/... twins); additions only, zero routes
// removed/renamed — 1772 legacy routes.
// RE-PIN (INV-VAN-RECEIPT-CLARITY-AND-HANDHELD-MODALS, 2026-12-24):
// added 1 dual-served route — GET /api/driver-portal/van-sales/receipt-settings
// (+ automatic /api/v1/... twin); additions only, zero routes removed/renamed
// — 1773 legacy routes.
// RE-PIN (storefront closed-store/studio preview, 2026-12-25): added 1
// dual-served route — GET /api/storefront/admin/catalog (+ automatic
// /api/v1/... twin); additions only, zero routes removed/renamed
// — 1774 legacy routes.
// RE-PIN (archived tenant permanent delete, 2026-12-25): added 1
// dual-served route — POST /api/saas-admin/tenants/:id/purge
// (+ automatic /api/v1/... twin); additions only, zero routes
// removed/renamed — 1775 legacy routes.
// RE-PIN (password change skip, 2026-12-26): added 1 dual-served route
// — POST /api/auth/skip-password-change (+ automatic /api/v1/... twin);
// additions only, zero routes removed/renamed — 1776 legacy routes.
// RE-PIN (dispatched permit item return, 2026-12-26): added 1
// dual-served route — POST /api/van-sales/admin/requisitions/:id/return-item
// (+ automatic /api/v1/... twin); additions only, zero routes
// removed/renamed — 1777 legacy routes.
// RE-PIN (payment reversal + reversals page, 2026-12-26): added 2
// dual-served routes — GET /api/van-sales/admin/reversals and
// POST /api/van-sales/admin/collections/:id/reverse (+ automatic
// /api/v1/... twins); additions only, zero routes removed/renamed
// — 1779 legacy routes.
// RE-PIN (statement customer-payment details, 2026-12-26): added 1
// dual-served route — GET /api/customer-payments/:id (+ automatic
// /api/v1/... twin); additions only, zero routes removed/renamed
// — 1781 legacy routes.
// RE-PIN (van late discount adjustment, 2026-12-26): added 1
// dual-served route — POST /api/van-sales/admin/invoices/:id/late-discount
// (+ automatic /api/v1/... twin); additions only, zero routes
// removed/renamed — 1782 legacy routes (comment previously miscounted).
// RE-PIN (supervisor vehicle stock, 2026-12-27): added 3 dual-served
// routes — GET /api/van-sales/admin/vehicle-stock,
// POST /api/van-sales/admin/vehicle-stock/:repId/count,
// POST /api/van-sales/admin/vehicle-stock/:repId/return
// (+ automatic /api/v1/... twins); additions only, zero routes
// removed/renamed — 1785 legacy routes.
// RE-PIN (deferred count optional, 2026-12-27): added 1 dual-served
// route — POST /api/van-sales/admin/reps/:repId/deferred-stock-count
// (supervisor counts the pending cumulative vehicle count anytime);
// additions only, zero routes removed/renamed — 1786 legacy routes.
// RE-PIN (silent system error telemetry, 2026-12-29): added 2 dual-served
// routes on LogsController — POST /api/logs/desktop-errors and
// POST /api/logs/desktop-lan-relay (+ automatic /api/v1/... twins);
// additions only, zero routes removed/renamed — 1787 legacy routes.
// RE-PIN (Account Ledger & Van Shortage Traceability, 2026-12-29): added 5
// dual-served routes — GET /api/accounting/accounts/:id/ledger,
// GET /api/van-sales/admin/financial-ledger/waivers-audit,
// GET /api/van-sales/admin/financial-ledger/:id/case,
// POST /api/van-sales/admin/financial-ledger/:id/correct-as-transfer,
// POST /api/van-sales/admin/financial-ledger/:id/mark-under-review
// (+ automatic /api/v1/... twins); additions only, zero routes removed/renamed — 1792 legacy routes.
// RE-PIN (purchase cancel & amend, 2026-12-29): added 2 dual-served
// routes — POST /api/purchases/:id/amend and
// GET /api/purchases/:id/amend-eligibility (+ automatic /api/v1/...
// twins); additions only, zero routes removed/renamed — 1794 legacy routes.
// RE-PIN (quarantined duplicate resolution, 2026-12-30): added 3 dual-served
// routes — POST /api/driver-portal/van-sales/collections/resolve-quarantined-duplicate,
// GET /api/van-sales/admin/quarantine-resolutions,
// POST /api/van-sales/admin/quarantine-resolutions/:id/decide
// (+ automatic /api/v1/... twins); additions only, zero routes removed/renamed — 1797 legacy routes.
// RE-PIN (van discount approval OTP, 2026-12-30): added 3 dual-served
// routes on VanDiscountOtpController — GET /api/van-sales/admin/discount-otps,
// POST /api/van-sales/admin/discount-otps,
// POST /api/van-sales/admin/discount-otps/:id/revoke
// (+ automatic /api/v1/... twins); additions only, zero routes removed/renamed — 1800 legacy routes.
// RE-PIN (treasury owner drawings, vault reconciliation & van collection channel reclassify, 2026-12-31):
// added 5 dual-served routes — GET/POST /api/treasury/owner-drawings,
// GET/POST /api/treasury/reconciliation,
// POST /api/van-sales/admin/collections/:id/reclassify-channel
// (+ automatic /api/v1/... twins); additions only, zero routes removed/renamed — 1805 legacy routes.
// RE-PIN (van field sale channel reclassification, 2026-12-31):
// added 1 dual-served route — POST /api/van-sales/admin/invoices/:id/reclassify-channel
// (+ automatic /api/v1/... twin); addition only, zero routes removed/renamed — 1806 legacy routes.
const LEGACY_SHA256 = 'a6188b23f486edc479363ae8c2862d8b8312a37008a316e73aaeda2e79ecb6f8';
// The 5 /api/v1/... routes that already existed before D11 (the diagnostics
// controller's dual array) — they belong to the legacy set AND to the v1 set.
const PRE_EXISTING_V1 = [
  'GET /api/v1/saas-admin/diagnostics/upload',
  'POST /api/v1/saas-admin/diagnostics/upload',
  'GET /api/v1/saas-admin/diagnostics',
  'DELETE /api/v1/saas-admin/diagnostics/:id',
  'GET /api/v1/saas-admin/diagnostics/:id/download',
];
const METHOD_NAMES = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];

function norm(...parts: (string | undefined)[]): string {
  const segs: string[] = [];
  for (const p of parts) {
    if (!p) continue;
    for (const s of p.split('/')) {
      if (s) segs.push(s);
    }
  }
  return '/' + segs.join('/');
}

function collectRoutes(): { instances: number; routes: Map<string, number> } {
  const counts = new Map<string, number>();
  let instances = 0;
  for (const Ctrl of CONTROLLERS as any[]) {
    const cpaths: string | string[] = Reflect.getMetadata(PATH_METADATA, Ctrl);
    assert.ok(cpaths !== undefined, `${Ctrl.name}: missing @Controller path metadata`);
    const cList = Array.isArray(cpaths) ? cpaths : [cpaths];
    const proto = Ctrl.prototype;
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      const m = Reflect.getMetadata(METHOD_METADATA, proto[name]);
      if (m === undefined) continue;
      const mp: string | string[] | undefined = Reflect.getMetadata(PATH_METADATA, proto[name]);
      const mList = mp === undefined ? [undefined] : Array.isArray(mp) ? mp : [mp];
      for (const cp of cList) {
        for (const p of mList) {
          const route = `${METHOD_NAMES[m] ?? m} ${norm(cp, p)}`;
          counts.set(route, (counts.get(route) ?? 0) + 1);
          instances++;
        }
      }
    }
  }
  return { instances, routes: counts };
}

function sha256(lines: string[]): string {
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function readSrc(rel: string): string {
  return readFileSync(resolve(__dirname, '../../src', rel), 'utf8');
}

// Every controller class declared in backend/src, derived at check
// time — the CONTROLLERS list below must name exactly these, so a
// new controller (or a removed one) fails here instead of silently
// dropping out of the route inventory.
function collectControllerNames(): Set<string> {
  const names = new Set<string>();
  const root = resolve(__dirname, '../../src');
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && !entry.name.endsWith('.test.ts')) {
        const src = readFileSync(full, 'utf8');
        const re = /export\s+class\s+(\w+Controller)\b/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(src)) !== null) names.add(m[1]);
      }
    }
  };
  walk(root);
  return names;
}

async function main(): Promise<void> {
  // 1. Inventory — the full route table from Nest's own metadata.
  // No count is pinned by hand: the controller list is checked
  // against the classes declared in src, and the instance count
  // against the unique routes plus their duplicates.
  const { instances, routes } = collectRoutes();
  assert.deepEqual(
    CONTROLLERS.map((c) => c.name).sort(),
    [...collectControllerNames()].sort(),
    'the CONTROLLERS list must name every controller class in src, no more and no less',
  );
  const unique = [...routes.keys()].sort();
  const duplicated = [...routes.entries()]
    .filter(([, n]) => n > 1)
    .map(([r]) => r)
    .sort();
  const extra = [...routes.values()].reduce((sum, n) => sum + (n - 1), 0);
  assert.equal(instances, unique.length + extra, 'route instances must equal unique routes plus their duplicates');

  const nonV1 = unique.filter((r) => !r.split(' ')[1].startsWith('/api/v1/'));
  const v1 = unique.filter((r) => r.split(' ')[1].startsWith('/api/v1/'));
  const api = unique.filter((r) => r.split(' ')[1].startsWith('/api/') && !r.split(' ')[1].startsWith('/api/v1/'));
  const bare = unique.filter((r) => !r.split(' ')[1].startsWith('/api/'));
  // The legacy set is the non-v1 routes PLUS the 5 v1 routes that already
  // existed before D11 (the diagnostics twins) — it must be byte-identical
  // to the pre-D11 census.
  const legacy = [...new Set([...nonV1, ...PRE_EXISTING_V1])].sort();
  assert.equal(
    sha256(legacy),
    LEGACY_SHA256,
    `legacy route set must be byte-identical to the pinned census (got ${sha256(legacy)}, ${legacy.length} legacy routes)`,
  );

  // The v1 set must be exactly the image of the api set under api/ -> api/v1/.
  const expectedV1 = new Set(
    api.map((r) => {
      const [method, path] = r.split(' ');
      return `${method} ${path.replace('/api/', '/api/v1/')}`;
    }),
  );
  assert.deepEqual(new Set(v1), expectedV1, 'v1 set must be the exact image of the api set');
  // No v1/... route without the api/ prefix (the rejected URI-versioning shape).
  assert.ok(
    unique.every((r) => !r.split(' ')[1].startsWith('/v1/')),
    'no /v1/... route without the api/ prefix may exist',
  );

  // The only duplicated routes are the known pre-existing pair (legacy + v1 twin).
  assert.deepEqual(
    duplicated,
    ['GET /api/branches', 'GET /api/v1/branches'],
    'only the known pre-existing GET /api/branches overlap may duplicate',
  );

  // The diagnostics /v1 contract resolves (all 5 routes, both forms).
  for (const r of PRE_EXISTING_V1) {
    assert.ok(routes.has(r), `${r} must resolve`);
  }
  console.log('  route inventory passed (controllers and routes derived from metadata, legacy hash pinned)');

  // 2. Source pins — the rejected alternatives stay rejected.
  const mainSrc = readSrc('main.ts');
  assert.ok(!mainSrc.includes('enableVersioning'), 'main.ts must not enable NestJS versioning');
  assert.ok(!mainSrc.includes('setGlobalPrefix'), 'main.ts must not set a global prefix');
  assert.ok(!mainSrc.includes('@Version('), 'no @Version( anywhere in main.ts');
  const diagSrc = readSrc('modules/saas-admin/saas-diagnostics.controller.ts');
  assert.ok(
    diagSrc.includes("'api/saas-admin/diagnostics', 'api/v1/saas-admin/diagnostics'"),
    'the diagnostics controller must keep its dual array (live /v1 contract)',
  );
  console.log('  source pins passed');

  // 3. Live probe — both forms serve identically through the real Nest router.
  @Module({
    controllers: [SaasDiagnosticsController, PartnersController],
    providers: [
      { provide: SaasDiagnosticsService, useValue: {} },
      {
        provide: PartnersService,
        useValue: {
          listCustomers: async () => ({ customers: [], total: 0 }),
          listContacts: async () => ({ contacts: [] }),
        },
      },
    ],
  })
  class VersioningProbeModule {}

  const moduleRef = await Test.createTestingModule({ imports: [VersioningProbeModule] })
    .overrideGuard(SessionAuthGuard)
    .useValue({ canActivate: () => true })
    .overrideGuard(PermissionsGuard)
    .useValue({ canActivate: () => true })
    .overrideGuard(DiagnosticsUploadRateLimitGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = moduleRef.createNestApplication();
  await app.init();
  await app.listen(0, '127.0.0.1');
  try {
    const port = (app.getHttpServer().address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    async function getBoth(legacyPath: string, v1Path: string, label: string): Promise<void> {
      const a = await fetch(`${base}${legacyPath}`);
      const b = await fetch(`${base}${v1Path}`);
      assert.equal(a.status, 200, `${label}: legacy ${legacyPath} must serve 200`);
      assert.equal(b.status, 200, `${label}: v1 ${v1Path} must serve 200`);
      const bodyA = (await a.json()) as unknown;
      const bodyB = (await b.json()) as unknown;
      assert.deepEqual(bodyB, bodyA, `${label}: v1 body must equal the legacy body`);
    }

    // The live /v1 contract (controller-array aliasing) + unversioned still works.
    await getBoth(
      '/api/saas-admin/diagnostics/upload',
      '/api/v1/saas-admin/diagnostics/upload',
      'diagnostics upload info',
    );
    const diag = await (await fetch(`${base}/api/saas-admin/diagnostics/upload`)).json();
    assert.equal((diag as { status?: string }).status, 'active', 'diagnostics upload info must report active');
    // Method-level aliasing (@Controller('api') + 'v1/<method-path>').
    await getBoth('/api/customers', '/api/v1/customers', 'partners customers');
    // Method-ARRAY aliasing (both elements of the array path gain a v1 twin).
    await getBoth('/api/customers/1/contacts', '/api/v1/customers/1/contacts', 'partners contacts (bare element)');
    await getBoth(
      '/api/partners/customers/1/contacts',
      '/api/v1/partners/customers/1/contacts',
      'partners contacts (partners element)',
    );
    console.log('  live probe passed (both forms serve identically through the real router)');
  } finally {
    await app.close();
  }

  // 4. Wiring: this spec is in both critical lists, in identical order
  // (the purchases-writer spec is the last entry).
  {
    const specs = JSON.parse(readFileSync(resolve(__dirname, '../../scripts/critical-specs.json'), 'utf8'))
      .specs as string[];
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const serial = String(pkg.scripts['test:critical:serial']);
    const chain = serial.split(' ').filter((t: string) => t.endsWith('.spec.ts'));
    assert.equal(specs.length, chain.length);
    assert.deepEqual(chain, specs);
    assert.ok(specs.includes('test/critical/api-versioning.spec.ts'));
    assert.equal(specs[specs.length - 1], 'test/critical/purchase-cancel-amend.spec.ts');
    console.log('  evidence spec wired into both critical lists (identical order), passed');
  }

  console.log('API versioning tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
