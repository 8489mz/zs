# Shared Financial Tables — Read & Write Blast-Radius Map

> Generated deterministically by `node scripts/generate-db-table-impact.mjs --write` and verified by `backend/test/critical/financial-tables-writes.spec.ts`. Do not hand-edit.

Scope: all non-spec `.ts` files under `backend/src/` excluding `database/migrations/`, `database/legacy-migration/`, and `database.types.ts`. Demo/wipe/backup/transfer utilities are separated from live business paths.

## Summary Matrix

| Table | Business Writer Modules | Business Write Sites (Files) | Admin/Demo Write Sites | Business Reader Modules | Business Read Sites (Files) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `treasury_transactions` | 13 | 43 (27) | 3 | 10 | 31 (19) |
| `customer_ledger` | 8 | 15 (11) | 1 | 6 | 21 (18) |
| `supplier_ledger` | 6 | 6 (6) | 1 | 4 | 9 (5) |
| `sales` | 6 | 32 (20) | 6 | 19 | 184 (101) |
| `cashier_shifts` | 5 | 19 (9) | 4 | 12 | 54 (29) |
| `journal_entries` | 1 | 16 (6) | 3 | 15 | 189 (73) |
| `journal_entry_lines` | 1 | 5 (3) | 3 | 7 | 64 (34) |

## `treasury_transactions`

- **Business writer modules (13):** `modules/cash-drawer`, `modules/contracting`, `modules/delivery-reps`, `modules/hr`, `modules/import-sales`, `modules/maintenance`, `modules/pharmacy`, `modules/purchases`, `modules/returns`, `modules/sales`, `modules/services`, `modules/tradein`, `modules/treasury`
- **Business reader modules (10):** `modules/accounting`, `modules/ai-copilot`, `modules/cash-drawer`, `modules/delivery-reps`, `modules/import-sales`, `modules/maintenance`, `modules/pharmacy`, `modules/reports`, `modules/services`, `modules/tradein`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-write.service.ts` | 1 | insert |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts` | 1 | insert |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-transfer.helper.ts` | 2 | insert |
| `modules/contracting` | `backend/src/modules/contracting/services/contracting-posting.service.ts` | 1 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts` | 3 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-rep-financial-ledger/rep-shortage-custody.slice.ts` | 1 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-targets.service.ts` | 1 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service.ts` | 2 | insert |
| `modules/hr` | `backend/src/modules/hr/hr-treasury.adapter.ts` | 3 | insert |
| `modules/hr` | `backend/src/modules/hr/services/hr-advances.service.ts` | 1 | insert |
| `modules/hr` | `backend/src/modules/hr/services/hr-payroll-posting.service.ts` | 2 | insert |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-container-deposits.service.ts` | 2 | insert |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-container-preorders.service.ts` | 2 | insert |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-foreign-transfers.service.ts` | 1 | insert |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-projects-partners.service.ts` | 2 | insert |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-treasury.service.ts` | 2 | insert |
| `modules/maintenance` | `backend/src/modules/maintenance/maintenance/create-ticket.slice.ts` | 1 | insert |
| `modules/maintenance` | `backend/src/modules/maintenance/maintenance/update-ticket-status.slice.ts` | 2 | insert |
| `modules/pharmacy` | `backend/src/modules/pharmacy/pharmacy/clinical.slice.ts` | 1 | insert |
| `modules/pharmacy` | `backend/src/modules/pharmacy/pharmacy/prescriptions.slice.ts` | 1 | insert |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-finance.service.ts` | 1 | insert |
| `modules/returns` | `backend/src/modules/returns/returns-write-helpers.service.ts` | 1 | insert |
| `modules/sales` | `backend/src/modules/sales/services/create-sale/finalize-sale.ts` | 1 | insert |
| `modules/sales` | `backend/src/modules/sales/services/sales-finance.service.ts` | 2 | insert |
| `modules/services` | `backend/src/modules/services/services.service.ts` | 2 | insert |
| `modules/tradein` | `backend/src/modules/tradein/tradein.service.ts` | 1 | insert |
| `modules/treasury` | `backend/src/modules/treasury/treasury.service.ts` | 3 | insert |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts` | 2 | delete |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-trade-in-purchase.ts` | 1 | select |
| `modules/ai-copilot` | `backend/src/modules/ai-copilot/ai-copilot/ai-copilot-ask.ts` | 1 | raw-sql |
| `modules/ai-copilot` | `backend/src/modules/ai-copilot/services/ai-agent.service.ts` | 1 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-compute.service.ts` | 5 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-reads.service.ts` | 3 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-write.service.ts` | 1 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts` | 2 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-transfer.helper.ts` | 1 | raw-sql |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service.ts` | 1 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-profit-report.service.ts` | 1 | select |
| `modules/maintenance` | `backend/src/modules/maintenance/maintenance/delete-ticket.slice.ts` | 1 | select |
| `modules/maintenance` | `backend/src/modules/maintenance/maintenance/ticket-listing.slice.ts` | 1 | select |
| `modules/maintenance` | `backend/src/modules/maintenance/maintenance/update-ticket-status.slice.ts` | 3 | select |
| `modules/pharmacy` | `backend/src/modules/pharmacy/pharmacy/prescriptions.slice.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-summary.helper.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/reports.service.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/services/reports-admin.service.ts` | 3 | select |
| `modules/services` | `backend/src/modules/services/services.service.ts` | 2 | raw-sql |
| `modules/tradein` | `backend/src/modules/tradein/tradein.service.ts` | 1 | select |

## `customer_ledger`

- **Business writer modules (8):** `modules/accounting`, `modules/delivery-reps`, `modules/maritime-freight`, `modules/partners`, `modules/purchases`, `modules/returns`, `modules/sales`, `modules/settings`
- **Business reader modules (6):** `modules/accounting`, `modules/delivery-reps`, `modules/manager-actions`, `modules/partners`, `modules/reports`, `modules/sales`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/pdc-cheques/sync-sub-ledgers.slice.ts` | 1 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-collections-and-swaps/approve-damaged-swap.slice.ts` | 1 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-collections-and-swaps/record-field-collection.slice.ts` | 1 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts` | 2 | insert |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts` | 2 | insert |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-invoicing.service.ts` | 1 | insert |
| `modules/partners` | `backend/src/modules/partners/partners/customer-opening-balances.slice.ts` | 1 | insert |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-finance.service.ts` | 1 | insert |
| `modules/returns` | `backend/src/modules/returns/returns-write-helpers.service.ts` | 1 | insert |
| `modules/sales` | `backend/src/modules/sales/services/sales-finance.service.ts` | 3 | insert |
| `modules/settings` | `backend/src/modules/settings/services/settings-import/settings-import-opening-balances.ts` | 1 | insert |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/accounting-integrity.ts` | 1 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-reports.service.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/post-sale-edit.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/post-sale.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-reads.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-common.util.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-expenses-packaging-customers.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-returns/refund-legs-cluster.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/get-active-trip.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/trip-admin-reads.service.ts` | 1 | select |
| `modules/manager-actions` | `backend/src/modules/manager-actions/manager-actions.service.ts` | 1 | select |
| `modules/partners` | `backend/src/modules/partners/partners/customer-crud.slice.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/reports.service.ts` | 3 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-query.service.ts` | 1 | select |

## `supplier_ledger`

- **Business writer modules (6):** `modules/accounting`, `modules/import-sales`, `modules/partners`, `modules/purchases`, `modules/returns`, `modules/settings`
- **Business reader modules (4):** `modules/accounting`, `modules/ai-copilot`, `modules/partners`, `modules/reports`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/pdc-cheques/sync-sub-ledgers.slice.ts` | 1 | insert |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-foreign-transfers.service.ts` | 1 | insert |
| `modules/partners` | `backend/src/modules/partners/partners/customer-opening-balances.slice.ts` | 1 | insert |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-finance.service.ts` | 1 | insert |
| `modules/returns` | `backend/src/modules/returns/returns-write-helpers.service.ts` | 1 | insert |
| `modules/settings` | `backend/src/modules/settings/services/settings-import/settings-import-opening-balances.ts` | 1 | insert |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/accounting-integrity.ts` | 1 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-reports.service.ts` | 2 | select |
| `modules/ai-copilot` | `backend/src/modules/ai-copilot/services/ai-agent.service.ts` | 2 | select |
| `modules/partners` | `backend/src/modules/partners/partners/supplier-crud.slice.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/reports.service.ts` | 3 | select |

## `sales`

- **Business writer modules (6):** `modules/accounting`, `modules/delivery-reps`, `modules/import-sales`, `modules/sales`, `modules/storefront`, `modules/tax-integration`
- **Business reader modules (19):** `common/utils`, `modules/accounting`, `modules/ai-copilot`, `modules/cash-drawer`, `modules/catalog`, `modules/delivery-reps`, `modules/import-sales`, `modules/inventory`, `modules/manager-actions`, `modules/partners`, `modules/purchases`, `modules/reports`, `modules/returns`, `modules/sales`, `modules/settings`, `modules/storefront`, `modules/tax-integration`, `modules/tenant-subscription`, `modules/tradein`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/payment-allocation.service.ts` | 1 | update |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-driver-orders.service.ts` | 3 | update |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts` | 3 | update |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts` | 2 | insert, update |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts` | 1 | update |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-container-preorders.service.ts` | 2 | insert, update |
| `modules/sales` | `backend/src/modules/sales/services/commercial-subscription.service.ts` | 1 | insert |
| `modules/sales` | `backend/src/modules/sales/services/create-sale/finalize-sale.ts` | 1 | delete |
| `modules/sales` | `backend/src/modules/sales/services/create-sale/insert-sale-and-stock.ts` | 2 | insert, update |
| `modules/sales` | `backend/src/modules/sales/services/kds.service.ts` | 1 | update |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts` | 1 | update |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts` | 1 | update |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts` | 2 | update |
| `modules/sales` | `backend/src/modules/sales/services/sales-pos-audit.helper.ts` | 1 | update |
| `modules/storefront` | `backend/src/modules/storefront/services/storefront-merchant-orders.service.ts` | 2 | update, delete |
| `modules/storefront` | `backend/src/modules/storefront/services/storefront-order-create.service.ts` | 1 | insert |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/eta-submission/eta-signature-bridge.service.ts` | 2 | update |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/eta-submission/eta-submission.service.ts` | 3 | update |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/zatca/zatca-phase2.service.ts` | 1 | update |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/zatca/zatca-submission.service.ts` | 1 | update |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-clear.ts` | 1 | delete |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-seed.ts` | 2 | insert |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts` | 2 | delete |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `common/utils` | `backend/src/common/utils/rep-linked-user.util.ts` | 1 | select |
| `common/utils` | `backend/src/common/utils/rep-route-gate.ts` | 1 | select |
| `common/utils` | `backend/src/common/utils/sales-discount-filter.helper.ts` | 1 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/accounting-integrity.ts` | 2 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/remediation/sale-edit-remediation-repair.engine.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/remediation/sale-edit-remediation.engine.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-read.service.ts` | 1 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/ar-collections.service.ts` | 2 | select, raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/journal-posting-core.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/payment-allocation.service.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/delivery-custody.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/post-sale-edit.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/post-sale.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/post-sales-return.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/reverse-sale-journal.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/sales-return-relief.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-delivery-rep-settlement.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-van-field-return.slice.ts` | 1 | select |
| `modules/ai-copilot` | `backend/src/modules/ai-copilot/ai-copilot/ai-copilot-ask.ts` | 4 | select, join |
| `modules/ai-copilot` | `backend/src/modules/ai-copilot/services/ai-agent.service.ts` | 4 | select, join, raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-compute.service.ts` | 6 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-reads.service.ts` | 1 | raw-sql |
| `modules/catalog` | `backend/src/modules/catalog/services/product-serials.service.ts` | 1 | join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-admin.service.ts` | 1 | raw-sql |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-driver-orders.service.ts` | 4 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-reads.service.ts` | 7 | select, join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts` | 3 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-collections-and-swaps/rep-scoped-reads.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-common.util.ts` | 1 | join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-expenses-packaging-customers.service.ts` | 4 | select, join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-execution/van-field-execution-breadcrumbs.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-execution/van-field-execution-history.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-execution/van-field-execution-surveys.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-execution/van-field-execution-visits.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-field-sales/list-driver-sales.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-returns/approve-field-return.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-returns/get-customer-eligible-sales.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-returns/list-field-returns.slice.ts` | 1 | join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-returns/submit-field-return.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-routes/van-routes-supervisor.slice.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-routes/van-routes-visits.slice.ts` | 5 | select, join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-targets.service.ts` | 2 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/get-active-trip.service.ts` | 2 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/submit-settlement.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/trip-admin-reads.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/van-sales/field-sale.ts` | 2 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-profit-report.service.ts` | 4 | select, join |
| `modules/inventory` | `backend/src/modules/inventory/services/inventory-replenishment.service.ts` | 1 | join |
| `modules/manager-actions` | `backend/src/modules/manager-actions/manager-actions.service.ts` | 3 | select, join |
| `modules/manager-actions` | `backend/src/modules/manager-actions/manager-dashboard.service.ts` | 3 | select, join, raw-sql |
| `modules/partners` | `backend/src/modules/partners/partners/customer-addresses-pos.slice.ts` | 2 | select, join |
| `modules/partners` | `backend/src/modules/partners/partners/customer-crud.slice.ts` | 1 | select |
| `modules/partners` | `backend/src/modules/partners/partners/customer-delivery-profile.slice.ts` | 3 | select |
| `modules/partners` | `backend/src/modules/partners/partners/customer-listing.slice.ts` | 1 | select |
| `modules/partners` | `backend/src/modules/partners/partners/partner-contacts-loyalty.slice.ts` | 1 | join |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-reorder.service.ts` | 1 | join |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-food-waste.helper.ts` | 1 | join |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-menu-engineering.helper.ts` | 1 | join |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-query.helper.ts` | 1 | raw-sql |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-series.helper.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-summary.helper.ts` | 3 | select, join |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-van-returns.helper.ts` | 1 | join |
| `modules/reports` | `backend/src/modules/reports/reports.service.ts` | 8 | select, join, raw-sql |
| `modules/reports` | `backend/src/modules/reports/services/daily-commercial-rollup.service.ts` | 3 | select, join |
| `modules/reports` | `backend/src/modules/reports/services/dynamic-pivot.service.ts` | 2 | select, join |
| `modules/reports` | `backend/src/modules/reports/services/reports-admin.service.ts` | 5 | raw-sql |
| `modules/reports` | `backend/src/modules/reports/services/reports-summary.service.ts` | 6 | select, join, raw-sql |
| `modules/returns` | `backend/src/modules/returns/returns-reads.service.ts` | 3 | select, join |
| `modules/returns` | `backend/src/modules/returns/returns-relief.service.ts` | 1 | select |
| `modules/returns` | `backend/src/modules/returns/returns-sale-return.service.ts` | 2 | select |
| `modules/sales` | `backend/src/modules/sales/services/cashier-fraud-radar.service.ts` | 4 | select, join |
| `modules/sales` | `backend/src/modules/sales/services/commercial-subscription.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/create-sale/allocate-tenders-and-delivery.ts` | 2 | select |
| `modules/sales` | `backend/src/modules/sales/services/create-sale/load-sale-context.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/customer-installments.service.ts` | 2 | join |
| `modules/sales` | `backend/src/modules/sales/services/kds.service.ts` | 3 | select |
| `modules/sales` | `backend/src/modules/sales/services/kitchen-printers.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/loss-prevention-command-center.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/restaurant-fnb/restaurant-fnb-manager-comp.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/restaurant-fnb/restaurant-fnb-tips-create.ts` | 1 | raw-sql |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-pos-audit.helper.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-query.service.ts` | 2 | select |
| `modules/settings` | `backend/src/modules/settings/services/daily-digest.service.ts` | 4 | select, join |
| `modules/settings` | `backend/src/modules/settings/services/whatsapp-gateway.service.ts` | 1 | select |
| `modules/storefront` | `backend/src/modules/storefront/services/storefront-customer-orders.service.ts` | 1 | join |
| `modules/storefront` | `backend/src/modules/storefront/services/storefront-merchant-orders.service.ts` | 2 | select |
| `modules/storefront` | `backend/src/modules/storefront/services/storefront-table-bill.service.ts` | 1 | select |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/eta-serializer/eta-serializer.service.ts` | 1 | select |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/eta-submission/eta-signature-bridge.service.ts` | 1 | select |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/eta-submission/eta-submission.service.ts` | 1 | select |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/vat-declaration/vat-declaration.service.ts` | 1 | select |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/zatca/zatca-phase2.service.ts` | 1 | select |
| `modules/tax-integration` | `backend/src/modules/tax-integration/services/zatca/zatca-submission.service.ts` | 2 | select |
| `modules/tenant-subscription` | `backend/src/modules/tenant-subscription/tenant-subscription.service.ts` | 1 | select |
| `modules/tradein` | `backend/src/modules/tradein/tradein.service.ts` | 1 | select |

### Admin / Demo-Wipe Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-status.ts` | 1 | select |

## `cashier_shifts`

- **Business writer modules (5):** `modules/accounting`, `modules/cash-drawer`, `modules/hr`, `modules/returns`, `modules/treasury`
- **Business reader modules (12):** `modules/accounting`, `modules/cash-drawer`, `modules/delivery-reps`, `modules/hr`, `modules/purchases`, `modules/reports`, `modules/returns`, `modules/sales`, `modules/services`, `modules/settings`, `modules/storefront`, `modules/treasury`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/cashier-shift-variance.slice.ts` | 3 | update |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-reads.service.ts` | 1 | update |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-write.service.ts` | 7 | insert, update |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts` | 1 | update |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-transfer.helper.ts` | 2 | update |
| `modules/hr` | `backend/src/modules/hr/services/hr-advances.service.ts` | 1 | update |
| `modules/hr` | `backend/src/modules/hr/services/hr-payroll-posting.service.ts` | 2 | update |
| `modules/returns` | `backend/src/modules/returns/returns-write-helpers.service.ts` | 1 | update |
| `modules/treasury` | `backend/src/modules/treasury/treasury.service.ts` | 1 | update |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-seed.ts` | 1 | insert |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts` | 2 | delete |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/cashier-shift-variance.slice.ts` | 3 | select |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-compute.service.ts` | 3 | raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-reads.service.ts` | 4 | select, raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/cash-drawer-write.service.ts` | 8 | select, raw-sql |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts` | 1 | select |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-transfer.helper.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/delivery-reps-settlements.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-rep-financial-ledger/rep-shortage-custody.slice.ts` | 2 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service.ts` | 2 | select |
| `modules/hr` | `backend/src/modules/hr/services/hr-advances.service.ts` | 1 | raw-sql |
| `modules/hr` | `backend/src/modules/hr/services/hr-payroll-posting.service.ts` | 4 | raw-sql |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-write-customer-payments.service.ts` | 2 | select |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-write-supplier-payments.service.ts` | 1 | select |
| `modules/purchases` | `backend/src/modules/purchases/services/supplier-payment-schedules.service.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/helpers/reports-dashboard.helper.ts` | 1 | select |
| `modules/reports` | `backend/src/modules/reports/services/reports-admin.service.ts` | 2 | raw-sql |
| `modules/returns` | `backend/src/modules/returns/returns-write-helpers.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/create-sale/finalize-sale.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/loss-prevention-command-center.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-authorization.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts` | 3 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/prepared-waste-and-shift-refresh.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-pos-audit.helper.ts` | 1 | select |
| `modules/services` | `backend/src/modules/services/services.service.ts` | 2 | raw-sql |
| `modules/settings` | `backend/src/modules/settings/services/whatsapp-gateway.service.ts` | 1 | select |
| `modules/storefront` | `backend/src/modules/storefront/services/storefront-order-create.service.ts` | 1 | select |
| `modules/treasury` | `backend/src/modules/treasury/treasury.service.ts` | 2 | select, raw-sql |

### Admin / Demo-Wipe Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-seed.ts` | 1 | select |

## `journal_entries`

- **Business writer modules (1):** `modules/accounting`
- **Business reader modules (15):** `modules/accounting`, `modules/cash-drawer`, `modules/contracting`, `modules/delivery-reps`, `modules/hr`, `modules/import-sales`, `modules/inventory`, `modules/maintenance`, `modules/maritime-freight`, `modules/purchases`, `modules/returns`, `modules/sales`, `modules/settings`, `modules/storefront`, `modules/treasury`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-write.service.ts` | 5 | insert, update |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-close.service.ts` | 1 | update |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-periods.service.ts` | 3 | update |
| `modules/accounting` | `backend/src/modules/accounting/services/forex-revaluation.service.ts` | 2 | update |
| `modules/accounting` | `backend/src/modules/accounting/services/journal-posting-core.service.ts` | 3 | insert, update |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/reverse-sale-journal.ts` | 2 | update |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts` | 2 | delete |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/accounting-integrity.ts` | 18 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/engines/journal-number.engine.ts` | 2 | select, raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/partner-subledger.ts` | 1 | join |
| `modules/accounting` | `backend/src/modules/accounting/remediation/sale-edit-remediation-repair.engine.ts` | 8 | select |
| `modules/accounting` | `backend/src/modules/accounting/remediation/sale-edit-remediation.engine.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-accounts.service.ts` | 1 | join |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-bank-statements.service.ts` | 3 | select, join |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-fixed-assets.service.ts` | 1 | join |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-read.service.ts` | 3 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-write.service.ts` | 3 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-opening-balances.service.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-recovery.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-reports.service.ts` | 3 | join |
| `modules/accounting` | `backend/src/modules/accounting/services/balance-sheet.service.ts` | 2 | join |
| `modules/accounting` | `backend/src/modules/accounting/services/cash-flow.service.ts` | 3 | join, raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-close.service.ts` | 3 | select, join |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-period-close.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-periods.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-years.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/forex-revaluation.service.ts` | 1 | join |
| `modules/accounting` | `backend/src/modules/accounting/services/hr-payroll-posting.service.ts` | 12 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/cashier-shift-variance.slice.ts` | 3 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/damaged-stock-food-waste.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/post-cash-drawer-movement.slice.ts` | 3 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/post-inventory-adjustment.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/post-manufacturing-unbuild-order.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/post-manufacturing-work-order.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/post-stock-count.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/service-posting.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/journal-posting-core.service.ts` | 15 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/pdc-posting.service.ts` | 10 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-expense-reversal.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-opening-balances.ts` | 4 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-purchase-return.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-withholding-tax-remittance.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/delivery-custody.ts` | 4 | select, join |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/post-sale-edit.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/reverse-sale-journal.ts` | 6 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/sales-return-relief.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/trial-balance.service.ts` | 2 | join |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-delivery-rep-settlement.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-rep-shortage-cash-collection.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-rep-shortage-waiver.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-van-damaged-swap.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-van-field-collection.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-van-field-return.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-van-stock-transfer.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/van-and-delivery-posting/post-van-trip-settlement.slice.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/withholding-tax.service.ts` | 1 | select |
| `modules/cash-drawer` | `backend/src/modules/cash-drawer/helpers/cash-drawer-movement-reversal.helper.ts` | 1 | raw-sql |
| `modules/contracting` | `backend/src/modules/contracting/services/contracting-posting.service.ts` | 3 | select, join |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-rep-financial-ledger/rep-shortage-custody.slice.ts` | 2 | join |
| `modules/hr` | `backend/src/modules/hr/services/end-of-service.service.ts` | 2 | join |
| `modules/hr` | `backend/src/modules/hr/services/hr-payroll-runs.service.ts` | 1 | raw-sql |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-closure-audit.service.ts` | 1 | join |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-container-deposits.service.ts` | 1 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-profit-report.service.ts` | 2 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-projects-partners.service.ts` | 1 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-receipt-posting.service.ts` | 2 | select |
| `modules/inventory` | `backend/src/modules/inventory/services/inventory-transfer.service.ts` | 1 | select |
| `modules/maintenance` | `backend/src/modules/maintenance/maintenance/update-ticket-status.slice.ts` | 1 | select |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-customs.service.ts` | 1 | select |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-invoicing.service.ts` | 5 | select, join |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-job-close.service.ts` | 1 | select |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-jobs-core.service.ts` | 2 | select |
| `modules/purchases` | `backend/src/modules/purchases/services/purchases-query.service.ts` | 1 | select |
| `modules/returns` | `backend/src/modules/returns/returns-reads.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/restaurant-fnb/restaurant-fnb-manager-comp.ts` | 2 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts` | 1 | select |
| `modules/sales` | `backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts` | 1 | select |
| `modules/settings` | `backend/src/modules/settings/settings/settings-save.ts` | 1 | select |
| `modules/storefront` | `backend/src/modules/storefront/services/marketplace-sync-settlements.service.ts` | 1 | select |
| `modules/treasury` | `backend/src/modules/treasury/treasury.service.ts` | 2 | raw-sql |

## `journal_entry_lines`

- **Business writer modules (1):** `modules/accounting`
- **Business reader modules (7):** `modules/accounting`, `modules/contracting`, `modules/delivery-reps`, `modules/import-sales`, `modules/inventory`, `modules/maritime-freight`, `modules/treasury`

### Business Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-bank-statements.service.ts` | 2 | update |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-write.service.ts` | 2 | insert |
| `modules/accounting` | `backend/src/modules/accounting/services/journal-posting-core.service.ts` | 1 | insert |

### Admin / Demo-Wipe Writers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/settings` | `backend/src/modules/settings/services/demo-data/settings-demo-data-wipe.ts` | 2 | delete |
| `modules/settings` | `backend/src/modules/settings/services/settings-demo-data-wipe-tables.ts` | 1 | delete |

### Business Readers

| Owner | File | Sites | Ops |
| --- | --- | ---: | --- |
| `modules/accounting` | `backend/src/modules/accounting/accounting-integrity.ts` | 7 | raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/partner-subledger.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/remediation/sale-edit-remediation.engine.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-accounts.service.ts` | 3 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-bank-statements.service.ts` | 4 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-cost-centers.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-read.service.ts` | 3 | select, raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-journals-write.service.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/accounting-reports.service.ts` | 3 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/balance-sheet.service.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/cash-flow.service.ts` | 3 | select, raw-sql |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-close.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/fiscal-year-periods.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/forex-revaluation.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/post-cash-drawer-movement.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/inventory-manufacturing-cash-posting/service-posting.slice.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/pdc-posting.service.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-expense-reversal.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/purchases-treasury-posting/post-purchase-return.ts` | 1 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/delivery-custody.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/reverse-sale-journal.ts` | 4 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/sales-returns-posting/sales-return-relief.ts` | 2 | select |
| `modules/accounting` | `backend/src/modules/accounting/services/trial-balance.service.ts` | 2 | select |
| `modules/contracting` | `backend/src/modules/contracting/services/contracting-posting.service.ts` | 1 | select |
| `modules/delivery-reps` | `backend/src/modules/delivery-reps/services/van-rep-financial-ledger/rep-shortage-custody.slice.ts` | 2 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-container-deposits.service.ts` | 1 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-profit-report.service.ts` | 1 | select |
| `modules/import-sales` | `backend/src/modules/import-sales/services/import-receipt-posting.service.ts` | 1 | select |
| `modules/inventory` | `backend/src/modules/inventory/services/inventory-transfer.service.ts` | 1 | select |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-carrier-disputes.service.ts` | 2 | select |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-invoicing.service.ts` | 3 | select, join |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-job-close.service.ts` | 1 | join |
| `modules/maritime-freight` | `backend/src/modules/maritime-freight/maritime-freight-jobs-core.service.ts` | 2 | join |
| `modules/treasury` | `backend/src/modules/treasury/treasury.service.ts` | 1 | raw-sql |
