# Z-Systems (ZS ERP) — Navigation & Engineering Reference

## 1. Fast Navigation (Token-Saving Order)
Start every task lean instead of scanning the full tree or bulk-reading large docs:
1. Open `docs/maps/README.md` (Layer 0), then open only the relevant module map(s) under `docs/maps/{backend,frontend}/<module>.md` (Layer 1).
2. For core domain truth, check these concise files first:
   - `docs/OWNER_DECISIONS.md` (ADR-01..ADR-05) and `OFFLINE.md` (offline scope).
   - `docs/ENGINE_MAP.md` (canonical engines and disallowed duplicates).
   - `docs/DB_TABLE_IMPACT.md` (before changing writes/columns/statuses on `sales`, `journal_entries`, `journal_entry_lines`, `treasury_transactions`, `customer_ledger`, `supplier_ledger`, `cashier_shifts`).
   - `docs/STOCK_MOVEMENTS_WRITES.md` (before touching stock movement writes).
3. Avoid full-file reads of large or historical docs — use targeted `rg`/`grep` for specific IDs or sections only:
   `ARCHITECTURE_INVARIANTS.md`, `*_CAPABILITIES.md`, `SYSTEM_BLUEPRINT.md`, `docs/CODEBASE_MAP.md`, `REVIEW_ROADMAP.md`, `GEMINI.md`, `AGENTS.md`, `CODEX.md`, `docs/archive/`, `docs/changelogs/`, `docs/reviews/`.

## 2. Domain References (Open Only When Touching That Area)
- SaaS vs Desktop isolation / Auth / Bootstrap: `SAAS_ELECTRON_ISOLATION_CONSTITUTION.md`.
- Financial / Stock / Deploy invariants (`§2`, `§3`, `DEPLOY-1..6`): grep specific IDs in `ARCHITECTURE_INVARIANTS.md`.
- Performance / Vite / POS & Storefront Catalog / DB Indexes: `PERFORMANCE_CONSTITUTION.md` (`performance-hot-paths.spec.ts`, `npm --prefix frontend run qa:perf`).
- Plans / Pricing / Apps Store / Presets: `PRICING_AND_PACKAGING.md` and `pricing/pricing-catalog.json` (never hardcode prices; keep 16 products -> 5 bands -> 3 levels; validate with `node pricing/validate-catalog.mjs`).
- Deep audit methodology (when an audit is requested): `docs/CLAUDE_BRAIN.md`.
- Server recovery & ops: `docs/DISASTER_RECOVERY.md` and `docs/FIRE_DRILL_PLAYBOOK.md`.

## 3. Core Engineering Invariants
- Multi-tenant isolation: scope every DB query by `tenant_id`; keep platform central tenant `zs` (Super Admin) intact.
- SaaS vs Electron boundary: keep `APP_MODE=CLOUD_SAAS` (Oracle VPS) strictly isolated from `APP_MODE=SELF_CONTAINED` / `IS_ELECTRON=true` (local port 5444); do not mix desktop/offline auth into cloud `session.service.ts`.
- Accounting & inventory: double-entry ledgers remain immutable and balanced; route mutations through canonical engines in `docs/ENGINE_MAP.md`; do not import Tier-2 verticals (`hr`, `maritime-freight`, `contracting`) into Tier-1 modules or expand SCCs (`module-boundary.spec.ts`).
- Security: bcrypt-hashed passwords only; enforce role/rank guards.
- Deployment safety (`DEPLOY-1..6`, `deploy-pipeline.spec.ts`): do not build on the production server, do not `rm -rf` a live `dist`, do not switch PM2 to cluster mode.
- Modularity: keep new or edited source files concise (~200–300 lines where practical).

## 4. Docs & Maps Sync
- After adding/removing files, routes, Kysely/SQL table queries, or cross-module imports, run `npm run maps:update` (`backend/test/critical/project-maps.spec.ts`).
- When capability behavior changes, update the owning `*_CAPABILITIES.md` file listed in `SYSTEM_CAPABILITIES.md` (keep the central file as an index).
- Update targeted sections of `ARCHITECTURE_INVARIANTS.md` only when invariants, forbidden patterns, or migrations change.

## 5. Build, Push & UI Conventions
- Do not run production builds (`npm run build`) or `git push` unless explicitly requested.
- UI defaults to Arabic (`dir="rtl"`), no emojis in UI (use `@/shared/components/icons/AppIcons`), unified dialogs (`DialogShell` / `StandardDialog`), `CustomSelect`, and `base.css` typography tokens.
