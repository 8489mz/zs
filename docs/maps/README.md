# Z-Systems — Hierarchical Project Maps (Layer 0)

> Generated deterministically by `node scripts/generate-project-maps.mjs --write` and pinned by `backend/test/critical/project-maps.spec.ts`. Do not hand-edit.

**Token-Saving Navigation Protocol:** Start here (Layer 0) -> open ONLY the target module card(s) under `backend/` or `frontend/` (Layer 1) -> read the exact source files. Cross-check [ENGINE_MAP.md](../ENGINE_MAP.md) for canonical money engines and [DB_TABLE_IMPACT.md](../DB_TABLE_IMPACT.md) before editing any `[FIN]` table. Pack a task slice for another session via `node scripts/pack-context.mjs --be <mod> --fe <feat> --task "..."`.

## Backend Modules (37)

| Module | Tier | SCC | Files | Routes | Tables W/R | FE Counterparts |
| --- | --- | --- | ---: | ---: | --- | --- |
| [`accounting`](backend/accounting.md) | Core (Tier 1) | DAG | 132 | 95 | 31/81 | accounting |
| [`activation`](backend/activation.md) | Core (Tier 1) | DAG | 10 | 5 | 6/2 | activation |
| [`addons`](backend/addons.md) | Secondary | DAG | 5 | 10 | 4/5 | pos, products |
| [`ai-copilot`](backend/ai-copilot.md) | Secondary | DAG | 15 | 13 | 5/17 | ai-copilot |
| [`approvals`](backend/approvals.md) | Primary (Tier 1) | DAG | 4 | 9 | 4/4 | approvals |
| [`bosta`](backend/bosta.md) | Secondary | DAG | 5 | 6 | 2/2 | storefront |
| [`cash-drawer`](backend/cash-drawer.md) | Primary (Tier 1) | DAG | 23 | 8 | 0/22 | cash-drawer |
| [`catalog`](backend/catalog.md) | Core (Tier 1) | DAG | 25 | 21 | 7/24 | products |
| [`contracting`](backend/contracting.md) | Tier-2 Quarantine | DAG | 55 | 148 | 48/51 | contracting |
| [`crm`](backend/crm.md) | Secondary | DAG | 4 | 9 | 3/4 | crm |
| [`delivery-reps`](backend/delivery-reps.md) | Primary (Tier 1) | DAG | 177 | 149 | 39/65 | delivery-reps |
| [`gcc-shipping`](backend/gcc-shipping.md) | Secondary | DAG | 5 | 6 | 2/2 | storefront |
| [`hr`](backend/hr.md) | Tier-2 Quarantine | DAG | 51 | 136 | 28/35 | hr |
| [`import-sales`](backend/import-sales.md) | Primary (Tier 1) | DAG | 45 | 89 | 42/54 | import-sales |
| [`inventory`](backend/inventory.md) | Core (Tier 1) | DAG | 48 | 57 | 19/39 | inventory, products |
| [`maintenance`](backend/maintenance.md) | Primary (Tier 1) | DAG | 13 | 9 | 2/10 | maintenance |
| [`manager-actions`](backend/manager-actions.md) | Primary (Tier 1) | DAG | 5 | 2 | 0/16 | approvals |
| [`manufacturing`](backend/manufacturing.md) | Primary (Tier 1) | DAG | 7 | 16 | 8/15 | manufacturing |
| [`maritime-freight`](backend/maritime-freight.md) | Tier-2 Quarantine | DAG | 61 | 112 | 29/31 | maritime-freight |
| [`partners`](backend/partners.md) | Core (Tier 1) | DAG | 18 | 25 | 6/15 | accounts, customers, suppliers |
| [`pharmacy`](backend/pharmacy.md) | Primary (Tier 1) | DAG | 22 | 19 | 4/11 | pharmacy |
| [`pricing`](backend/pricing.md) | Primary (Tier 1) | DAG | 4 | 8 | 5/8 | pricing-center |
| [`public`](backend/public.md) | Secondary | DAG | 5 | 3 | 10/2 | public-trial |
| [`purchases`](backend/purchases.md) | Primary (Tier 1) | DAG | 62 | 47 | 26/46 | purchases |
| [`reports`](backend/reports.md) | Secondary | DAG | 26 | 26 | 2/34 | dashboard, reports |
| [`returns`](backend/returns.md) | Primary (Tier 1) | DAG | 21 | 6 | 7/27 | returns |
| [`saas-admin`](backend/saas-admin.md) | Core (Tier 1) | DAG | 25 | 39 | 16/15 | saas-admin |
| [`sales`](backend/sales.md) | Primary (Tier 1) | DAG | 120 | 113 | 48/76 | pos, sales |
| [`services`](backend/services.md) | Primary (Tier 1) | DAG | 4 | 4 | 1/6 | services |
| [`sessions`](backend/sessions.md) | Core (Tier 1) | DAG | 9 | 16 | 4/4 | auth |
| [`settings`](backend/settings.md) | Core (Tier 1) | DAG | 86 | 80 | 13/33 | apps-store, settings, updates |
| [`storefront`](backend/storefront.md) | Primary (Tier 1) | DAG | 64 | 88 | 14/29 | storefront |
| [`tax-integration`](backend/tax-integration.md) | Primary (Tier 1) | DAG | 20 | 22 | 4/13 | tax-integration |
| [`tenant-subscription`](backend/tenant-subscription.md) | Core (Tier 1) | DAG | 16 | 7 | 5/11 | saas-admin, settings |
| [`tradein`](backend/tradein.md) | Primary (Tier 1) | DAG | 4 | 4 | 4/8 | tradein |
| [`treasury`](backend/treasury.md) | Primary (Tier 1) | DAG | 6 | 4 | 2/11 | treasury |
| [`users`](backend/users.md) | Core (Tier 1) | DAG | 15 | 9 | 4/6 | auth |

## Frontend Features (40)

| Feature | SCC | Files | Pages | APIs | Specs | BE Counterparts |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| [`accounting`](frontend/accounting.md) | DAG | 71 | 20 | 5 | 6 | accounting |
| [`accounts`](frontend/accounts.md) | DAG | 35 | 1 | 3 | 5 | partners |
| [`activation`](frontend/activation.md) | DAG | 22 | 4 | 1 | 3 | activation |
| [`ai-copilot`](frontend/ai-copilot.md) | DAG | 9 | 0 | 0 | 0 | ai-copilot |
| [`approvals`](frontend/approvals.md) | DAG | 8 | 1 | 1 | 1 | approvals, manager-actions |
| [`apps-store`](frontend/apps-store.md) | DAG | 9 | 1 | 0 | 5 | settings |
| [`audit`](frontend/audit.md) | DAG | 19 | 1 | 3 | 1 | — |
| [`auth`](frontend/auth.md) | DAG | 15 | 4 | 2 | 6 | sessions, users |
| [`cash-drawer`](frontend/cash-drawer.md) | DAG | 25 | 1 | 1 | 5 | cash-drawer |
| [`contracting`](frontend/contracting.md) | DAG | 148 | 35 | 1 | 2 | contracting |
| [`crm`](frontend/crm.md) | DAG | 10 | 1 | 1 | 1 | crm |
| [`customers`](frontend/customers.md) | DAG | 24 | 2 | 2 | 5 | partners |
| [`dashboard`](frontend/dashboard.md) | DAG | 28 | 4 | 3 | 5 | reports |
| [`delivery-reps`](frontend/delivery-reps.md) | DAG | 267 | 19 | 17 | 61 | delivery-reps |
| [`delivery-reps`](frontend/delivery-reps.md) | DAG | 266 | 19 | 17 | 60 | delivery-reps |
| [`delivery-reps`](frontend/delivery-reps.md) | DAG | 266 | 19 | 17 | 61 | delivery-reps |
| [`hr`](frontend/hr.md) | DAG | 148 | 52 | 7 | 8 | hr |
| [`import-sales`](frontend/import-sales.md) | DAG | 68 | 2 | 12 | 14 | import-sales |
| [`inventory`](frontend/inventory.md) | DAG | 98 | 12 | 7 | 14 | inventory |
| [`maintenance`](frontend/maintenance.md) | DAG | 17 | 1 | 1 | 6 | maintenance |
| [`manufacturing`](frontend/manufacturing.md) | DAG | 26 | 8 | 4 | 0 | manufacturing |
| [`maritime-freight`](frontend/maritime-freight.md) | DAG | 117 | 24 | 5 | 0 | maritime-freight |
| [`not-found`](frontend/not-found.md) | DAG | 2 | 1 | 0 | 0 | — |
| [`pharmacy`](frontend/pharmacy.md) | DAG | 28 | 6 | 1 | 0 | pharmacy |
| [`portals-hub`](frontend/portals-hub.md) | DAG | 6 | 1 | 0 | 1 | — |
| [`pos`](frontend/pos.md) | DAG | 259 | 8 | 8 | 88 | addons, sales |
| [`pricing-center`](frontend/pricing-center.md) | DAG | 15 | 1 | 1 | 0 | pricing |
| [`products`](frontend/products.md) | DAG | 97 | 6 | 4 | 15 | addons, catalog, inventory |
| [`public-trial`](frontend/public-trial.md) | DAG | 5 | 1 | 1 | 0 | public |
| [`purchases`](frontend/purchases.md) | DAG | 83 | 6 | 7 | 5 | purchases |
| [`reports`](frontend/reports.md) | DAG | 43 | 3 | 3 | 9 | reports |
| [`returns`](frontend/returns.md) | DAG | 19 | 1 | 1 | 10 | returns |
| [`saas-admin`](frontend/saas-admin.md) | DAG | 30 | 4 | 1 | 3 | saas-admin, tenant-subscription |
| [`sales`](frontend/sales.md) | DAG | 73 | 20 | 9 | 13 | sales |
| [`services`](frontend/services.md) | DAG | 12 | 1 | 1 | 0 | services |
| [`settings`](frontend/settings.md) | DAG | 192 | 7 | 6 | 25 | settings, tenant-subscription |
| [`storefront`](frontend/storefront.md) | DAG | 135 | 15 | 4 | 7 | bosta, gcc-shipping, storefront |
| [`suppliers`](frontend/suppliers.md) | DAG | 22 | 3 | 4 | 4 | partners |
| [`tax-integration`](frontend/tax-integration.md) | DAG | 3 | 0 | 0 | 0 | tax-integration |
| [`tradein`](frontend/tradein.md) | DAG | 10 | 1 | 1 | 0 | tradein |
| [`treasury`](frontend/treasury.md) | DAG | 19 | 2 | 1 | 2 | treasury |
| [`updates`](frontend/updates.md) | DAG | 6 | 1 | 0 | 2 | settings |
