/*
 * INV-MODULE-BOUNDARY-BASELINE: module-boundary ratchet spec.
 *
 * This spec pins the cross-module / cross-feature coupling measured at
 * HEAD fc3334c46 (file #20 repair) and fails on any NEW coupling of the same
 * kind. It is a ratchet, not a zero-tolerance gate: existing edges may
 * shrink (a smaller count still passes), but no new edge may appear
 * and no existing edge may grow.
 *
 * Method (identical to the grounding scan that produced the pin):
 * every static import statement in a non-spec source file counts once
 * (`from '...'` including re-exports, side-effect `import '...'`,
 * and dynamic `import('...')`); comments are stripped first with a
 * string-aware state machine. Backend edges resolve relative imports
 * and the `src/modules/` alias to their owning module; frontend edges
 * resolve relative imports and the `@/features/` / `src/features/`
 * aliases to their owning feature. `src/common`, `src/shared` and
 * intra-module imports are not edges.
 *
 * Pinned baseline (fc3334c46): backend 71 edges / 652 statements
 * (re-pinned from 650 by the van-transfer-loaded-amount-3dp
 * package: two new delivery-reps->accounting statements — the
 * tenant base-currency lookup and the roundMoney import the
 * inter-van transfer accept path resolves on; the 650 pin itself
 * came from the residual-rounding-deposits package, one new
 * import-sales->accounting statement), frontend 57 edges / 135
 * statements, 7 backend + 12 frontend bidirectional pairs, 80
 * external imports into `accounting-posting.service` and 15 into
 * `accounting-tenant-foundation.service` (callers outside accounting).
 * Pos->storefront re-pin 10 -> 12 and posting external 79 -> 80:
 * the PosTablesGrid + PosFloorStatsBar slice splits each restate the
 * facade's `OnlineOrderRecord` type import from storefront (+2), and
 * file #32's S7 manager-comp slice restates the facade's
 * `AccountingPostingService` import for its ctor (+1). Pure-move
 * duplication, no new coupling: no new edge, no new pair, every
 * added statement is an import the pre-split facade already had.
 * File #32 (restaurant-advanced-fnb split) re-pins sales->accounting
 * 52 -> 58: the split moves the facade's accounting imports into the
 * slices that use them (tips-create 3, prep 1, stamps-costing 2,
 * manager-comp 2 engine statements + the AccountingPostingService
 * type for its ctor = 9 statements where the facade had 4 — 3 engine
 * imports + the posting-service import, which stays on the facade),
 * so the same imports are now stated once per slice instead of once
 * for the whole file. Pure-move consequence, no new coupling: every
 * added statement is an import the pre-split facade already had.
 * Backend total re-pinned 652 -> 658 in the same repair (the spec
 * reports exactly 658: pristine total was exactly 652, +6 = the
 * edge delta, no other growth).
 *
 * File #69 (rep-target.engine.ts split, 1,020L -> barrel 72L + 7 slices):
 * delivery-reps->accounting 101 -> 103: the engine's single money-engine
 * import is now stated once per money slice (S-target, S-commission,
 * S-balances) instead of once for the whole file. Backend total 732 -> 734
 * (= the edge delta, no other growth); posting 94 / foundation 18 unchanged.
 * Pure-move consequence, no new coupling: every added statement is an import
 * the pre-split engine already had.
 *
 * File #76 (van-routes.service.ts split, 1,293L -> facade 145L + 3 slices):
 * delivery-reps->accounting 103 -> 107: the facade's 2 accounting imports
 * (accounting-currency, money-minor-units.engine) are now stated once per
 * slice (visits, supervisor, optimize) instead of once for the whole file.
 * Backend total pin 743 -> 745 (actual 741 -> 745 = the edge delta, no other
 * growth); posting 97 / foundation 20 unchanged. Pure-move consequence, no
 * new coupling: every added statement is an import the pre-split facade
 * already had.
 *
 * File #79 (VanSalesAdminManagementPage.tsx split, 1,001L -> facade 292L + 5 slices):
 * delivery-reps->settings 1 -> 2: the facade's `settingsApi` import is now
 * stated once per file that uses it (facade + S4 settings dialog) instead of
 * once for the whole file. Frontend total pin 135 -> 136 (= the edge delta,
 * no other growth); posting 97 / foundation 20 unchanged. Pure-move
 * consequence, no new coupling: every added statement is an import the
 * pre-split facade already had.
 *
 * F1a (van-pos-discount-cap): sales->delivery-reps 5 -> 6: the POS
 * create-sale gate (compute-totals-and-gates.ts) now imports
 * getVanRepDiscountCapPercent from the rep-settings slice, reusing the
 * ONE tenant rep cap instead of re-reading the setting — the portal
 * path's getter, applied to POS for the first time. Backend total pin
 * 745 -> 746 (= the edge delta, no other growth); posting 97 /
 * foundation 20 unchanged. Deliberate new coupling, not a pure move:
 * the sales module now reads the delivery-reps cap, which is the
 * point of the package (one cap, two sale paths).
 *
 * F7 (pos-sale-trip-attribution): sales->delivery-reps 6 -> 7: the POS
 * create-sale attribution resolver (resolve-pos-trip-attribution.ts)
 * now reads the rep link + active trip from the delivery-reps tables,
 * reusing the ONE rep/trip resolution instead of re-deriving it —
 * the portal path's attribution, applied to POS for the first time.
 * Backend total pin 746 -> 747 (= the edge delta, no other growth);
 * posting 97 / foundation 20 unchanged. Deliberate new coupling, not
 * a pure move: the sales module now reads delivery-reps trip state,
 * which is the point of the package (one attribution, two sale paths).
 *
 * F7c (pos-collection-trip-attribution): purchases->sales 0 -> 1 (new
 * edge): the POS customer-payment writer
 * (purchases-write-customer-payments.service.ts) now imports the F7
 * attribution resolver (resolve-pos-trip-attribution.ts), reusing the
 * ONE rep/trip resolution instead of re-deriving it — the POS sale
 * path's attribution, applied to POS collections for the first time.
 * Backend total pin 747 -> 748 (= the edge delta, no other growth);
 * posting 97 / foundation 20 unchanged. Deliberate new coupling, not
 * a pure move: the purchases module now reads the sales attribution,
 * which is the point of the package (one attribution, two POS paths:
 * sales + collections). No new bidirectional pair (no sales->purchases
 * edge exists); the counter move itself is inline Kysely in the
 * purchases service, mirroring the field-collection slice, so it
 * adds no second statement to this edge.
 *
 * F3 (van-route-sale-gate): sales->delivery-reps 7 -> 8: the POS gate
 * helper (assert-pos-rep-route.ts) now imports assertRepRouteForSale
 * from the delivery-reps route gate (rep-route-gate.ts), reusing the
 * ONE rep-served-customer definition instead of re-deriving route
 * membership — the portal path's predicate, applied to POS for the
 * first time. Backend total pin 748 -> 749 (= the edge delta, no
 * other growth); posting 97 / foundation 20 unchanged. Deliberate new
 * coupling, not a pure move: the sales module now reads delivery-reps
 * route state, which is the point of the package (one route rule, two
 * sale paths). F8 adds no statement here: getCashDiscountPercent
 * joins F1a's existing import line in compute-totals-and-gates.ts.
 *
 * F13 (reports-discount-profit): reports->sales 0 -> 1 (new edge):
 * the reports query helper (reports-query.helper.ts) now imports the
 * ONE shared discounted-sale predicate (discountedSaleSql) from the
 * sales discount filter helper instead of duplicating it — the sales
 * module's predicate, applied to reports for the first time. Backend
 * total pin 749 -> 750 and backend edge pin 72 -> 73 (= the edge
 * delta, no other growth); posting 97 / foundation 20 unchanged. Deliberate new coupling, not a pure
 * move: the reports module now reads the sales discount predicate,
 * which is the point of the package (one predicate, two consumers:
 * sales + reports). New bidirectional pair reports|sales (sales->
 * reports: 1 already pinned).
 *
 * B1 (reports|sales decoupling): the F13 edge is reversed by moving
 * the predicate itself to shared — backend/src/common/utils/
 * sales-discount-filter.helper.ts, byte-identical SQL — so reports
 * no longer reads sales at all. reports->sales 1 -> 0 (edge gone),
 * delivery-reps->sales 11 -> 9 (its two discountedSaleSql imports
 * now point at shared, which the scanner does not count as an edge),
 * sales->reports stays 1 (one-way, not a cycle). STALE-PIN REPAIR
 * found by the live re-derivation: purchases->catalog was pinned 1
 * but is 0 live — the word catalog occurs nowhere in the purchases
 * module, and it was already 0 at A9 (d3ee3ee8d); the edge died in
 * an A-group writer migration that never re-pinned it. A dead edge
 * (0 statements) is removed from the table, unlike the live-but-
 * below-pin edges (contracting, import-sales), which stay pinned.
 * Backend total pin 764 -> 760 and backend edge pin 73 -> 71 (=
 * the B1 edge delta −1 plus the stale-pin removal −1, no other
 * growth); the reports|sales pair leaves the bidirectional list.
 * The F13 single-source property is preserved: the predicate is
 * moved, never duplicated. B8 re-derives its delivery-reps|sales
 * grounding numbers live (they shift by the same 2 statements).
 *
 * B2 (sales|settings decoupling): the settings-map cache store moves
 * to shared — backend/src/common/utils/tenant-settings-map-cache.ts
 * (the Map + the one invalidate function) — so settings no longer
 * imports SalesWriteService at all. settings->sales 1 -> 0 (edge
 * gone), sales->settings stays 4 (module DI + the 3 WhatsApp gateway
 * users, one-way, not a cycle). The sales static
 * `invalidateSettingsCache` stays as a one-line delegation to the
 * shared invalidator: 50 critical specs call it as their
 * test-isolation reset, so removing it would break 50 specs. Backend
 * total pin 760 -> 759 and backend edge pin 71 -> 70 (= the B2 edge
 * delta −1, no other growth); the sales|settings pair leaves the
 * bidirectional list. The single-store property is preserved: the
 * cache is moved, never duplicated.
 *
 * B3 (sales|storefront decoupling): the tenant slug lookup moves to
 * shared — backend/src/common/utils/storefront-slug-resolution.ts
 * (byte-identical move of the whole file) — so sales no longer imports
 * from the storefront module at all. sales->storefront 1 -> 0 (edge
 * gone), storefront->sales stays 7 (module DI + SalesService/KdsService
 * + restaurant-rule users, one-way, not a cycle). Backend total pin
 * 759 -> 758 and backend edge pin 70 -> 69 (= the B3 edge delta −1,
 * no other growth); the sales|storefront pair leaves the bidirectional
 * list. The storefront-slug-resolution door row is retired
 * (docs/MODULE_DOORS.md drops its line; storefront door table 4 -> 3
 * files); the doors spec needs no change. The single-source property
 * is preserved: the lookup is moved, never duplicated.
 *
 * B4 (accounting|hr decoupling): the two HR-domain pure engines move to
 * shared — backend/src/common/utils/payroll-accrual-allocation.engine.ts
 * and backend/src/common/utils/eos-calculation.engine.ts — so accounting
 * no longer imports from the hr module at all. accounting->hr 2 -> 0 (edge
 * gone), hr->accounting stays 29 (the load-bearing money spine: posting
 * service + the shared money engines used by every HR engine, one-way,
 * not a cycle). Backend total pin 758 -> 756 and backend edge pin
 * 69 -> 68 (= the B4 edge delta −1, no other growth); the accounting|hr
 * pair leaves the bidirectional list. Both engine door rows are retired
 * (docs/MODULE_DOORS.md drops their lines; hr door table 2 -> 0 files);
 * the doors spec needs no change. The single-source property is
 * preserved: the engines are moved, never duplicated. The caller
 * inversion was rejected: accounting-recovery replays both postings from
 * the accounting side and cannot import the hr engines without
 * re-creating the edge.
 *
 * B5 (accounting|manufacturing decoupling): the single scaled-BOM-overhead
 * engine moves to shared — backend/src/common/utils/manufacturing-overhead.engine.ts
 * — so accounting no longer imports from the manufacturing module at all.
 * accounting->manufacturing 2 -> 0 (edge gone: the accounting-posting
 * facade import was UNUSED and is removed outright; the poster slice
 * re-points at shared), manufacturing->accounting 6 -> 5 (the engine's
 * own money-engine import leaves the module with the file), and
 * sales->manufacturing 1 -> 0 (edge gone: the restaurant auto-produce
 * path re-points at shared). Backend total pin 756 -> 752 and backend
 * edge pin 68 -> 66 (= the B5 edge delta −4, no other growth); the
 * accounting|manufacturing pair leaves the bidirectional list. The
 * engine door row is retired (docs/MODULE_DOORS.md drops its line;
 * manufacturing door table 1 -> 0 files); the doors spec needs no change.
 * The single-source property is preserved: the engine is moved, never
 * B6 (accounting|purchases decoupling): the single pure function
 * partitionPurchaseLineTotals (+ its input type) moves to shared —
 * backend/src/common/utils/purchase-line-totals.helper.ts — so
 * accounting no longer imports from the purchases module at all.
 * accounting->purchases 2 -> 0 (edge gone: the accounting-posting
 * facade import was UNUSED and is removed outright; the
 * post-trade-in-purchase slice re-points at shared).
 * purchases->accounting stays 70 (the load-bearing money spine).
 * Backend total pin 752 -> 750 and backend edge pin 66 -> 65 (= the
 * B6 edge delta −2, no other growth); the accounting|purchases pair
 * leaves the bidirectional list. The purchases-write.helper door row
 * is retired (docs/MODULE_DOORS.md drops its §3 line and its §4 row;
 * purchases door table 4 -> 3 files; 7 -> 6 remaining doors), and
 * module-doors.spec.ts drops it from the resolved-doors list (the
 * B1 precedent). The single-source property is preserved: the
 * function is moved, never duplicated.
 *
 * B7 (returns|sales decoupling): the exchange-return execution moves
 * behind a shared port — the ExchangeReturnContext type + the
 * ExchangeReturnPort abstract class move to
 * backend/src/common/utils/exchange-return.port.ts — so sales no
 * longer imports from the returns module at all. sales->returns 4 ->
 * 0 (edge gone: the module-DI line drops from sales.module.ts, the
 * create-sale types + load-sale-context re-point at the shared port,
 * sales-write.service injects the port). ReturnsService extends the
 * port (its two methods already match the abstract signatures) and
 * ReturnsModule binds it ({ provide: ExchangeReturnPort, useExisting:
 * ReturnsService }) and becomes @Global() — the NestJS-native way to
 * make the binding resolvable from SalesModule without SalesModule
 * importing ReturnsModule; the only alternatives are a ModuleRef
 * lazy lookup (zero precedent) or keeping the module import (the
 * edge itself). returns->sales stays 5 (the pricing/exchange engines
 * + the authorization service, one-way, not a cycle). Backend total
 * pin 750 -> 746 and backend edge pin 65 -> 64 (= the B7 edge delta
 * −1, no other growth); the returns|sales pair leaves the
 * bidirectional list (only delivery-reps|sales remains — B8). Both
 * returns door rows retire (docs/MODULE_DOORS.md drops their lines;
 * returns door table 2 -> 0 files); the doors spec needs no change.
 * The port file's feature-module imports are type-only (erased at
 * runtime), and the single-source property is preserved: the type +
 * the port are moved, never duplicated.
 *
 * B8 (delivery-reps|sales decoupling, the LAST pair): the three
 * near-pure helper modules move whole to shared — van-trip-counters
 * .engine.ts (137 lines, zero imports), rep-settings.slice.ts (210
 * lines, zero imports), rep-route-gate.ts (145 lines, one import:
 * AppError from common) — so sales no longer imports from the
 * delivery-reps module at all. All 11 consumers re-point at the
 * shared home (8 sales files + rep-target.engine.ts +
 * rep-scoped-reads.slice.ts + execute-field-sale-internal.ts), plus
 * the two critical specs that import the helpers directly. The
 * single-source property is preserved: one cap (F1a), one route rule
 * (F3), one attribution (F7) — the helpers are moved, never
 * duplicated. delivery-reps->sales stays 9 (module DI + service
 * injection, one-way, not a cycle). Backend total pin 746 -> 738 and
 * backend edge pin 64 -> 63 (= the B8 edge delta −1, no other
 * growth); the delivery-reps|sales pair leaves the bidirectional
 * list — the backend list is EMPTY (no bidirectional pairs remain).
 * The van-trip-counters door row retires (docs/MODULE_DOORS.md
 * delivery-reps section drops the row; intended door "plus the 3
 * file(s) above" -> "plus the 2 file(s) above"); the doors spec
 * needs no change.
 *
 * Eval P3 (van-writer): delivery-reps->accounting 107 -> 109:
 * moveVanStock newly imports tenantBaseCurrency + currencyMoneyDigits
 * from accounting — the same two P2-pattern statements the van slices
 * already state for the same lookup (resolve the tenant base currency,
 * then book digits from it), applied to the last direct writer for the
 * first time. Backend total pin 738 -> 740 (= the edge delta, no other
 * growth); posting 97 / foundation 20 unchanged. Deliberate new
 * coupling, not a pure move: the van stock entry point now reads the
 * accounting currency helpers, which is the point of the package (one
 * book-digits rule, all writers). No new edge, no new pair.
 *
 * WC1 (damaged-swap supervisor approval): delivery-reps->accounting
 * 109 -> 111: the new approve slice states the same two accounting
 * imports the execute slice already states (tenantBaseCurrency +
 * currencyMoneyDigits, to resolve book digits under the trip lock
 * before posting the swap journal). Backend total pin 740 -> 742
 * (= the edge delta, no other growth). Pure-move duplication, no new
 * coupling: no new edge, no new pair.
 *
 * Van-sets (count-ceiling ae962c322 + P0 #14 returns 101a559b8):
 * delivery-reps->accounting 111 -> 112 and delivery-reps->sales
 * 9 -> 10: the count-ceiling slice states one more accounting import
 * (MoneyDigits, to type the ceiling amounts at book digits) and the
 * P0 #14 returns fix states one more sales import
 * (allocateVanSaleLinePricing, to price the second return line off
 * legacy pricing). Backend total pin 742 -> 743 (live total 741 ->
 * 743 = the two edge deltas; the pin had one headroom at WC1).
 * No new edge, no new pair.
 *
 * Round 10 A12 (POS out-of-stock smart shelf): new frontend edge
 * pos->inventory 1: PosProductsPanel lazy-imports the inventory
 * SmartReplenishmentModal so an out-of-stock POS search can open the
 * smart shelf without bundling it into the POS chunk. Frontend total
 * pin 105 -> 106 (= the new edge, no other growth). No new pair
 * (inventory does not import pos).
 *
 * Floors: the scan must still find >= 600 backend / >= 100 frontend
 * statements and >= 60 / >= 45 edges. A floor exists so a broken
 * scanner fails loudly instead of passing vacuously; a phase that
 * legitimately shrinks below a floor re-pins the table AND the floors
 * in that same package, deliberately.
 *
 * Fail-first: the matcher self-checks below were proven against a
 * synthetic violating sample (a sales file importing from inventory
 * resolves to an `inventory` edge) and clean samples. The ratchet
 * itself was proven by adding one temporary cross-module import
 * (a new `sales -> inventory` edge, which is 0 today) and watching
 * this spec fail, then removing it and watching it go green again.
 */

import { strict as assert } from 'node:assert';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BACKEND_MODULES = path.join(REPO_ROOT, 'backend', 'src', 'modules');
const FRONTEND_FEATURES = path.join(REPO_ROOT, 'frontend', 'src', 'features');

const PINNED_BACKEND_EDGES: Record<string, number> = {
  'ai-copilot->storefront': 1,
  'approvals->settings': 2,
  // P1 batch (2026-11-27): 12 -> 13 — the shift-close discount-summary
  // helper (cash-drawer) imports roundMoney from the accounting money
  // engine; deliberate re-pin, the ratchet still caps this edge at 13.
  'cash-drawer->accounting': 13,
  'cash-drawer->settings': 3,
  'catalog->accounting': 15,
  'catalog->inventory': 7,
  'catalog->storefront': 9,
  'contracting->accounting': 21,
  'delivery-reps->accounting': 112,
  'delivery-reps->cash-drawer': 6,
  'delivery-reps->reports': 1,
  'delivery-reps->sales': 10,
  'delivery-reps->settings': 2,
  'hr->accounting': 29,
  'hr->cash-drawer': 4,
  'import-sales->accounting': 58,
  'import-sales->delivery-reps': 1,
  'import-sales->purchases': 1,
  'inventory->accounting': 17,
  'inventory->import-sales': 3,
  'maintenance->accounting': 26,
  'manufacturing->accounting': 5,
  'manufacturing->inventory': 1,
  'maritime-freight->accounting': 52,
  'maritime-freight->sales': 3,
  'maritime-freight->settings': 5,
  'partners->accounting': 11,
  'partners->delivery-reps': 2,
  'pharmacy->accounting': 19,
  'pharmacy->purchases': 3,
  'public->saas-admin': 4,
  'public->tenant-subscription': 2,
  'purchases->accounting': 70,
  'purchases->approvals': 2,
  'purchases->delivery-reps': 1,
  'purchases->inventory': 1,
  'purchases->sales': 1,
  'purchases->settings': 2,
  'reports->accounting': 18,
  'returns->accounting': 26,
  'returns->import-sales': 1,
  'returns->sales': 5,
  'returns->settings': 3,
  'saas-admin->settings': 6,
  'saas-admin->storefront': 2,
  'sales->accounting': 67,
  'sales->cash-drawer': 5,
  'sales->import-sales': 4,
  'sales->reports': 1,
  'sales->settings': 4,
  'sales->tax-integration': 3,
  'services->accounting': 4,
  'sessions->activation': 2,
  'settings->accounting': 14,
  'settings->ai-copilot': 2,
  'settings->catalog': 3,
  'storefront->accounting': 25,
  'storefront->sales': 7,
  'storefront->settings': 8,
  'tax-integration->accounting': 5,
  'tenant-subscription->storefront': 2,
  'tradein->accounting': 5,
  'treasury->accounting': 5,
};

const PINNED_FRONTEND_EDGES: Record<string, number> = {
  'accounting->treasury': 2,
  'accounts->customers': 2,
  'accounts->maritime-freight': 1,
  'accounts->sales': 1,
  'activation->dashboard': 1,
  'activation->pos': 1,
  'activation->settings': 8,
  'apps-store->settings': 5,
  'audit->settings': 1,
  'cash-drawer->accounting': 1,
  'cash-drawer->pos': 2,
  'contracting->settings': 1,
  'customers->sales': 2,
  'delivery-reps->customers': 1,
  'delivery-reps->products': 1,
  'delivery-reps->sales': 2,
  'delivery-reps->settings': 2,
  'import-sales->accounting': 4,
  'inventory->pharmacy': 2,
  'maintenance->products': 1,
  'manufacturing->products': 2,
  'maritime-freight->customers': 1,
  'maritime-freight->settings': 1,
  'pos->inventory': 1,
  'pos->products': 5,
  'pos->storefront': 11,
  'products->inventory': 3,
  'products->settings': 1,
  'products->tradein': 1,
  'purchases->accounts': 1,
  'purchases->products': 3,
  'reports->purchases': 1,
  'reports->sales': 2,
  'saas-admin->settings': 1,
  'sales->manufacturing': 1,
  'sales->pos': 3,
  'sales->storefront': 1,
  'settings->hr': 1,
  'settings->maintenance': 2,
  'settings->pos': 3,
  'settings->storefront': 13,
  'suppliers->accounting': 2,
  'suppliers->accounts': 2,
  'tradein->maintenance': 2,
  'updates->settings': 1,
};

const PINNED_BACKEND_BIDIRECTIONAL_PAIRS: string[] = [];
const PINNED_FRONTEND_BIDIRECTIONAL_PAIRS: string[] = [];
const PINNED_POSTING_EXTERNAL = 97;
const PINNED_FOUNDATION_EXTERNAL = 20;
const PINNED_BACKEND_TOTAL = 743;
const PINNED_FRONTEND_TOTAL = 106;
const BACKEND_TOTAL_FLOOR = 600;
const FRONTEND_TOTAL_FLOOR = 100;
const BACKEND_EDGE_FLOOR = 60;
const FRONTEND_EDGE_FLOOR = 44;

// Phase 1 SCC & Tier-2 Quarantine ratchets (2026-12-09): shrinking-only caps
// on the 11-module BE SCC and 5-feature FE SCC; Tier-2 (hr/maritime-freight/
// contracting) quarantined to 0 inbound BE edges and 2 legacy FE statements.
const PINNED_BACKEND_SCC_MEMBERS = new Set(
  'ai-copilot approvals cash-drawer catalog delivery-reps import-sales inventory purchases sales settings storefront'.split(
    ' ',
  ),
);
const PINNED_BACKEND_SCC_MAX_COUNT = 1;
const PINNED_BACKEND_SCC_MAX_INTRA_EDGES = 23;
const PINNED_BACKEND_SCC_MAX_INTRA_STMTS = 83;
const PINNED_FRONTEND_SCC_MEMBERS = new Set(['maintenance', 'pos', 'products', 'settings', 'tradein']);
const PINNED_FRONTEND_SCC_MAX_COUNT = 1;
const PINNED_FRONTEND_SCC_MAX_INTRA_EDGES = 7;
const PINNED_FRONTEND_SCC_MAX_INTRA_STMTS = 15;
const QUARANTINED_TIER2_MODULES = new Set(['hr', 'maritime-freight', 'contracting']);
const PINNED_FRONTEND_TIER2_LEGACY_ALLOWLIST: Record<string, number> = {
  'accounts->maritime-freight': 1,
  'settings->hr': 1,
};

function stripComments(source: string): string {
  let out = '';
  let i = 0;
  const n = source.length;
  let state: 'code' | 'line' | 'block' | "'" | '"' | '`' = 'code';
  while (i < n) {
    const c = source[i];
    const nxt = i + 1 < n ? source[i + 1] : '';
    if (state === 'code') {
      if (c === '/' && nxt === '/') {
        state = 'line';
        i += 2;
        continue;
      }
      if (c === '/' && nxt === '*') {
        state = 'block';
        i += 2;
        continue;
      }
      if (c === "'" || c === '"' || c === '`') {
        state = c;
        out += c;
        i += 1;
        continue;
      }
      out += c;
      i += 1;
    } else if (state === 'line') {
      if (c === '\n') {
        state = 'code';
        out += c;
      }
      i += 1;
    } else if (state === 'block') {
      if (c === '*' && nxt === '/') {
        state = 'code';
        i += 2;
        continue;
      }
      if (c === '\n') out += c;
      i += 1;
    } else {
      out += c;
      if (c === '\\') {
        if (i + 1 < n) {
          out += source[i + 1];
          i += 2;
          continue;
        }
      } else if (c === state) {
        state = 'code';
      }
      i += 1;
    }
  }
  return out;
}

function specifiers(source: string): string[] {
  const clean = stripComments(source);
  const found: string[] = [];
  const fromRe = /from\s+['"]([^'"]+)['"]/g;
  const sideRe = /^\s*import\s+['"]([^'"]+)['"]/gm;
  const dynRe = /import\(\s*['"]([^'"]+)['"]\)/g;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(clean)) !== null) found.push(m[1]);
  while ((m = sideRe.exec(clean)) !== null) found.push(m[1]);
  while ((m = dynRe.exec(clean)) !== null) found.push(m[1]);
  return found;
}

function walkFiles(dir: string, exts: string[], out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walkFiles(full, exts, out);
    } else if (
      entry.isFile() &&
      exts.some((ext) => entry.name.endsWith(ext)) &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.spec.tsx') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx')
    ) {
      out.push(full);
    }
  }
  return out;
}

function stripExt(p: string): string {
  return p.replace(/\.(ts|tsx|js|jsx)$/, '');
}

function resolveBackendModule(spec: string, srcRelPosix: string): string | null {
  let target: string | null = null;
  if (spec.startsWith('.')) {
    target = path.posix.normalize(path.posix.join(path.posix.dirname(srcRelPosix), spec));
  } else if (spec.startsWith('src/modules/')) {
    target = path.posix.normalize('backend/' + spec);
  }
  if (target === null) return null;
  const m = target.match(/^backend\/src\/modules\/([^/]+)(?:\/|$)/);
  return m ? m[1] : null;
}

function resolveBackendFile(spec: string, srcRelPosix: string): string | null {
  if (spec.startsWith('.')) {
    return stripExt(path.posix.normalize(path.posix.join(path.posix.dirname(srcRelPosix), spec)));
  }
  if (spec.startsWith('src/')) {
    return stripExt(path.posix.normalize('backend/' + spec));
  }
  return null;
}

function resolveFrontendFeature(spec: string, srcRelPosix: string): string | null {
  let target: string | null = null;
  if (spec.startsWith('.')) {
    target = path.posix.normalize(path.posix.join(path.posix.dirname(srcRelPosix), spec));
  } else if (spec.startsWith('@/features/')) {
    target = path.posix.normalize('frontend/src/' + spec.slice(2));
  } else if (spec.startsWith('src/features/')) {
    target = path.posix.normalize('frontend/' + spec);
  }
  if (target === null) return null;
  const m = target.match(/^frontend\/src\/features\/([^/]+)(?:\/|$)/);
  return m ? m[1] : null;
}

interface ScanResult {
  edges: Map<string, number>;
  total: number;
  postingExternal: number;
  foundationExternal: number;
}

function scanBackend(): ScanResult {
  const edges = new Map<string, number>();
  let total = 0;
  let postingExternal = 0;
  let foundationExternal = 0;
  for (const mod of fs.readdirSync(BACKEND_MODULES)) {
    const modDir = path.join(BACKEND_MODULES, mod);
    if (!fs.statSync(modDir).isDirectory()) continue;
    for (const file of walkFiles(modDir, ['.ts'])) {
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8');
      for (const spec of specifiers(src)) {
        const target = resolveBackendModule(spec, rel);
        if (target !== null && target !== mod) {
          const key = `${mod}->${target}`;
          edges.set(key, (edges.get(key) ?? 0) + 1);
          total += 1;
        }
        const targetFile = resolveBackendFile(spec, rel);
        if (mod !== 'accounting' && targetFile === 'backend/src/modules/accounting/accounting-posting.service') {
          postingExternal += 1;
        }
        if (
          mod !== 'accounting' &&
          targetFile === 'backend/src/modules/accounting/accounting-tenant-foundation.service'
        ) {
          foundationExternal += 1;
        }
      }
    }
  }
  return { edges, total, postingExternal, foundationExternal };
}

function scanFrontend(): ScanResult {
  const edges = new Map<string, number>();
  let total = 0;
  for (const feat of fs.readdirSync(FRONTEND_FEATURES)) {
    const featDir = path.join(FRONTEND_FEATURES, feat);
    if (!fs.statSync(featDir).isDirectory()) continue;
    for (const file of walkFiles(featDir, ['.ts', '.tsx'])) {
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8');
      for (const spec of specifiers(src)) {
        const target = resolveFrontendFeature(spec, rel);
        if (target !== null && target !== feat) {
          const key = `${feat}->${target}`;
          edges.set(key, (edges.get(key) ?? 0) + 1);
          total += 1;
        }
      }
    }
  }
  return { edges, total, postingExternal: 0, foundationExternal: 0 };
}

function bidirectionalPairs(edges: Map<string, number>): string[] {
  const pairs: string[] = [];
  for (const key of edges.keys()) {
    const [a, b] = key.split('->');
    if (a < b && edges.has(`${b}->${a}`)) pairs.push(`${a}|${b}`);
  }
  return pairs.sort();
}

function findStronglyConnectedComponents(edges: Map<string, number>): string[][] {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const key of edges.keys()) {
    const [from, to] = key.split('->');
    nodes.add(from);
    nodes.add(to);
    const list = adj.get(from);
    if (list) list.push(to);
    else adj.set(from, [to]);
  }
  for (const list of adj.values()) list.sort();

  let nextIndex = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = [];
      let w = '';
      do {
        w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length >= 2) sccs.push(comp.sort());
    }
  };

  for (const node of [...nodes].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return sccs.sort((a, b) => a[0].localeCompare(b[0]));
}

function measureIntraSccTraffic(
  edges: Map<string, number>,
  sccs: string[][],
): { intraEdges: number; intraStatements: number } {
  let intraEdges = 0;
  let intraStatements = 0;
  for (const comp of sccs) {
    const members = new Set(comp);
    for (const [key, count] of edges) {
      const [from, to] = key.split('->');
      if (members.has(from) && members.has(to)) {
        intraEdges += 1;
        intraStatements += count;
      }
    }
  }
  return { intraEdges, intraStatements };
}

function findTier2QuarantineViolations(edges: Map<string, number>, legacyAllowlist: Record<string, number>): string[] {
  const violations: string[] = [];
  for (const [key, count] of edges) {
    const [from, to] = key.split('->');
    if (QUARANTINED_TIER2_MODULES.has(to) && !QUARANTINED_TIER2_MODULES.has(from)) {
      const allowed = legacyAllowlist[key] ?? 0;
      if (count > allowed) {
        violations.push(`${key} (${count} statements; quarantined Tier-2 cap ${allowed})`);
      }
    }
  }
  return violations.sort();
}

async function main(): Promise<void> {
  // 0. Matcher self-checks (fail-first: the parser must resolve the
  //    forms the repo actually uses, and must not count commented-out
  //    imports).
  const commented = stripComments(
    "import { a } from './real';\n// import { b } from '../inventory/x';\n/* import { c } from '../sales/y'; */\n",
  );
  assert.deepEqual(specifiers(commented), ['./real'], 'commented-out imports must not count');
  assert.equal(
    resolveBackendModule('../inventory/inventory.service', 'backend/src/modules/sales/foo.service.ts'),
    'inventory',
    'a sales file importing ../inventory must resolve to the inventory edge',
  );
  assert.equal(
    resolveBackendModule('../sales/bar', 'backend/src/modules/sales/foo.service.ts'),
    'sales',
    'same-module relative imports are not edges',
  );
  assert.equal(
    resolveBackendModule('src/modules/accounting/accounting-currency', 'backend/src/modules/sales/foo.service.ts'),
    'accounting',
    'the src/modules/ alias must resolve',
  );
  assert.equal(
    resolveFrontendFeature('@/features/pos/x', 'frontend/src/features/sales/foo.ts'),
    'pos',
    'the @/features/ alias must resolve',
  );
  assert.equal(
    resolveBackendFile('../accounting/accounting-posting.service', 'backend/src/modules/sales/foo.service.ts'),
    'backend/src/modules/accounting/accounting-posting.service',
    'deep posting-service imports must resolve to the exact file',
  );
  // Fail-first self-checks for Tarjan SCC and Tier-2 quarantine:
  const cycleEdges = new Map<string, number>([
    ['a->b', 1],
    ['b->c', 2],
    ['c->a', 1],
    ['c->d', 1],
  ]);
  assert.deepEqual(
    findStronglyConnectedComponents(cycleEdges),
    [['a', 'b', 'c']],
    'Tarjan SCC must detect 3-node directed cycles',
  );
  assert.deepEqual(
    measureIntraSccTraffic(cycleEdges, [['a', 'b', 'c']]),
    { intraEdges: 3, intraStatements: 4 },
    'intra-SCC counter must count only edges inside the SCC',
  );
  const dagEdges = new Map<string, number>([
    ['a->b', 1],
    ['b->c', 1],
    ['a->c', 1],
  ]);
  assert.deepEqual(findStronglyConnectedComponents(dagEdges), [], 'Tarjan SCC must return empty on a pure DAG');
  assert.deepEqual(
    findTier2QuarantineViolations(
      new Map<string, number>([
        ['sales->hr', 1],
        ['inventory->contracting', 2],
        ['purchases->maritime-freight', 1],
        ['hr->accounting', 5],
      ]),
      {},
    ),
    [
      'inventory->contracting (2 statements; quarantined Tier-2 cap 0)',
      'purchases->maritime-freight (1 statements; quarantined Tier-2 cap 0)',
      'sales->hr (1 statements; quarantined Tier-2 cap 0)',
    ],
    'Tier-2 quarantine must reject non-Tier-2 imports into hr/maritime-freight/contracting',
  );

  // 1. Backend ratchet: no new edge, no edge may grow, totals pinned.
  const backend = scanBackend();
  assert.deepEqual(Object.keys(PINNED_BACKEND_EDGES).sort(), [...backend.edges.keys()].sort());
  assert.ok(
    backend.total >= BACKEND_TOTAL_FLOOR,
    `backend scan found only ${backend.total} statements (floor ${BACKEND_TOTAL_FLOOR}): the scanner is broken or the baseline needs re-pinning`,
  );
  assert.ok(
    backend.edges.size >= BACKEND_EDGE_FLOOR,
    `backend scan found only ${backend.edges.size} edges (floor ${BACKEND_EDGE_FLOOR})`,
  );
  for (const [key, count] of backend.edges) {
    assert.ok(
      key in PINNED_BACKEND_EDGES,
      `new backend edge ${key} (${count} statements): add it to the pinned table deliberately or route it through a public door`,
    );
    assert.ok(
      count <= PINNED_BACKEND_EDGES[key],
      `backend edge ${key} grew to ${count} statements (pinned ${PINNED_BACKEND_EDGES[key]})`,
    );
  }
  assert.ok(
    backend.total <= PINNED_BACKEND_TOTAL,
    `backend cross-module statements grew to ${backend.total} (pinned ${PINNED_BACKEND_TOTAL}): shrink the coupling or re-pin deliberately`,
  );

  // 2. Frontend ratchet: same rules.
  const frontend = scanFrontend();
  assert.deepEqual(Object.keys(PINNED_FRONTEND_EDGES).sort(), [...frontend.edges.keys()].sort());
  assert.ok(
    frontend.total >= FRONTEND_TOTAL_FLOOR,
    `frontend scan found only ${frontend.total} statements (floor ${FRONTEND_TOTAL_FLOOR})`,
  );
  assert.ok(
    frontend.edges.size >= FRONTEND_EDGE_FLOOR,
    `frontend scan found only ${frontend.edges.size} edges (floor ${FRONTEND_EDGE_FLOOR})`,
  );
  for (const [key, count] of frontend.edges) {
    assert.ok(
      key in PINNED_FRONTEND_EDGES,
      `new frontend edge ${key} (${count} statements): add it to the pinned table deliberately or route it through the feature index.ts`,
    );
    assert.ok(
      count <= PINNED_FRONTEND_EDGES[key],
      `frontend edge ${key} grew to ${count} statements (pinned ${PINNED_FRONTEND_EDGES[key]})`,
    );
  }
  assert.ok(
    frontend.total <= PINNED_FRONTEND_TOTAL,
    `frontend cross-feature statements grew to ${frontend.total} (pinned ${PINNED_FRONTEND_TOTAL})`,
  );

  // 3. Deep-import caps on the two accounting facade files.
  assert.ok(
    backend.postingExternal <= PINNED_POSTING_EXTERNAL,
    `external imports into accounting-posting.service grew to ${backend.postingExternal} (pinned ${PINNED_POSTING_EXTERNAL})`,
  );
  assert.ok(
    backend.foundationExternal <= PINNED_FOUNDATION_EXTERNAL,
    `external imports into accounting-tenant-foundation.service grew to ${backend.foundationExternal} (pinned ${PINNED_FOUNDATION_EXTERNAL})`,
  );

  // 4. No new bidirectional pairs (a pair means two modules depend on
  //    each other, so a change in either can break the other).
  assert.deepEqual(
    bidirectionalPairs(backend.edges),
    [...PINNED_BACKEND_BIDIRECTIONAL_PAIRS].sort(),
    'backend bidirectional pairs changed: a new pair appeared or a pinned pair vanished',
  );
  assert.deepEqual(
    bidirectionalPairs(frontend.edges),
    [...PINNED_FRONTEND_BIDIRECTIONAL_PAIRS].sort(),
    'frontend bidirectional pairs changed: a new pair appeared or a pinned pair vanished',
  );

  // 5. Tarjan SCC ratchet (3+ node directed cycles): existing SCCs may shrink,
  //    but no new SCC may appear, no new module/feature may enter an SCC, and
  //    intra-SCC edges/statements may never grow past the pinned baseline.
  const backendSccs = findStronglyConnectedComponents(backend.edges);
  assert.ok(
    backendSccs.length <= PINNED_BACKEND_SCC_MAX_COUNT,
    `backend SCC count grew to ${backendSccs.length} (cap ${PINNED_BACKEND_SCC_MAX_COUNT}): ${JSON.stringify(backendSccs)}`,
  );
  for (const comp of backendSccs) {
    for (const member of comp) {
      assert.ok(
        PINNED_BACKEND_SCC_MEMBERS.has(member),
        `backend module "${member}" newly entered a dependency cycle SCC: ${JSON.stringify(comp)}`,
      );
    }
  }
  const backendSccTraffic = measureIntraSccTraffic(backend.edges, backendSccs);
  assert.ok(
    backendSccTraffic.intraEdges <= PINNED_BACKEND_SCC_MAX_INTRA_EDGES,
    `backend intra-SCC edges grew to ${backendSccTraffic.intraEdges} (cap ${PINNED_BACKEND_SCC_MAX_INTRA_EDGES})`,
  );
  assert.ok(
    backendSccTraffic.intraStatements <= PINNED_BACKEND_SCC_MAX_INTRA_STMTS,
    `backend intra-SCC statements grew to ${backendSccTraffic.intraStatements} (cap ${PINNED_BACKEND_SCC_MAX_INTRA_STMTS})`,
  );

  const frontendSccs = findStronglyConnectedComponents(frontend.edges);
  assert.ok(
    frontendSccs.length <= PINNED_FRONTEND_SCC_MAX_COUNT,
    `frontend SCC count grew to ${frontendSccs.length} (cap ${PINNED_FRONTEND_SCC_MAX_COUNT}): ${JSON.stringify(frontendSccs)}`,
  );
  for (const comp of frontendSccs) {
    for (const member of comp) {
      assert.ok(
        PINNED_FRONTEND_SCC_MEMBERS.has(member),
        `frontend feature "${member}" newly entered a dependency cycle SCC: ${JSON.stringify(comp)}`,
      );
    }
  }
  const frontendSccTraffic = measureIntraSccTraffic(frontend.edges, frontendSccs);
  assert.ok(
    frontendSccTraffic.intraEdges <= PINNED_FRONTEND_SCC_MAX_INTRA_EDGES,
    `frontend intra-SCC edges grew to ${frontendSccTraffic.intraEdges} (cap ${PINNED_FRONTEND_SCC_MAX_INTRA_EDGES})`,
  );
  assert.ok(
    frontendSccTraffic.intraStatements <= PINNED_FRONTEND_SCC_MAX_INTRA_STMTS,
    `frontend intra-SCC statements grew to ${frontendSccTraffic.intraStatements} (cap ${PINNED_FRONTEND_SCC_MAX_INTRA_STMTS})`,
  );

  // 6. Tier-2 quarantine: dormant verticals (hr, maritime-freight, contracting)
  //    must never be imported by Tier-1/Core modules (0 allowed on backend;
  //    2 shrinking-only legacy statements pinned on frontend).
  const backendTier2Violations = findTier2QuarantineViolations(backend.edges, {});
  assert.deepEqual(
    backendTier2Violations,
    [],
    `Tier-2 quarantine violated on backend: ${backendTier2Violations.join('; ')}`,
  );
  const frontendTier2Violations = findTier2QuarantineViolations(frontend.edges, PINNED_FRONTEND_TIER2_LEGACY_ALLOWLIST);
  assert.deepEqual(
    frontendTier2Violations,
    [],
    `Tier-2 quarantine violated on frontend: ${frontendTier2Violations.join('; ')}`,
  );

  console.log(
    `module boundary checks passed (backend ${backend.edges.size} edges / ${backend.total} statements, ` +
      `frontend ${frontend.edges.size} edges / ${frontend.total} statements, ` +
      `posting ${backend.postingExternal} / foundation ${backend.foundationExternal} external imports, ` +
      `SCCs BE=${backendSccs.length} [${backendSccTraffic.intraEdges}e/${backendSccTraffic.intraStatements}s] ` +
      `FE=${frontendSccs.length} [${frontendSccTraffic.intraEdges}e/${frontendSccTraffic.intraStatements}s], ` +
      `Tier-2 quarantine OK)`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
