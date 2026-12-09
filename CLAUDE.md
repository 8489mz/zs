# Project Instructions for Claude (Z-Systems)

## Capability documentation ownership

Read [SYSTEM_BLUEPRINT.md](SYSTEM_BLUEPRINT.md) for dependencies, then [SYSTEM_CAPABILITIES.md](SYSTEM_CAPABILITIES.md) to find the owning domain file. Follow [the documentation protocol](docs/capabilities/README.md).

Document every changed/new capability in its owning domain file, including implementation references, limitations, and actual test evidence/date/commit. The central file is an index only: do not append feature histories there. Update the blueprint for dependency changes and the registry/index for new domains. Cross-domain changes use one owner and links, not copied descriptions. Historical “100%” labels are not current verification. This routing rule supersedes older instructions to append details to SYSTEM_CAPABILITIES.md.

> 🔴 **CRITICAL SYSTEM NOTICE FOR CLAUDE:**
> Before modifying or writing ANY code in this repository, you MUST read and strictly adhere to:
> 1. `SAAS_ELECTRON_ISOLATION_CONSTITUTION.md` (Architectural Safety Constitution)
> 2. `GEMINI.md` (Project Guidelines & Arabic UI Constitution)
> 3. `SYSTEM_CAPABILITIES.md` (Feature Inventory & Capabilities Registry)
> 4. `ARCHITECTURE_INVARIANTS.md` (**Architecture Invariants & Audit Ledger** — forbidden patterns,
>    single-source-of-truth engines, enforced invariants, migration ledger, audit phase status).
>    **Read §2 and §3 of that file before writing any financial, stock, or accounting code.**
> 5. `REVIEW_ROADMAP.md` (**Review Roadmap** — what has been reviewed line-by-line and is trusted,
>    what is only test-covered, and the prioritized queue of what to review next).
>    **If asked to do a review/audit session, read this file FIRST** — it tells you what to skip,
>    what to delta-review, and where to start.
> 6. `PERFORMANCE_CONSTITUTION.md` (**Performance Constitution** — invariants PERF-1..PERF-12 and
>    forbidden performance patterns P1..P10). **Read it before touching `vite.config.ts`, `main.ts`,
>    the app shell's imports, the POS/product catalog, the public storefront catalog, or any index
>    migration.** Guarded by `performance-hot-paths.spec.ts` and `npm --prefix frontend run qa:perf`
>    (both inside `npm run guards`). A failing perf guard is almost always right — fix the code, not the guard.
> 7. `PRICING_AND_PACKAGING.md` + `pricing/pricing-catalog.json` (**Pricing & Packaging Constitution** —
>    the single source of truth for products, bands, levels and prices. **Read it before touching
>    `plans` / `plan_features` / `saas_plans`, `modular-presets.ts`, `INDUSTRY_PRESETS`, the apps store,
>    or anything that displays a price.** Invariants PRICE-1..PRICE-4 and forbidden pattern F40 in
>    `ARCHITECTURE_INVARIANTS.md`. **Never write a price number into any code file** — the catalog is
>    the source, and `node pricing/validate-catalog.mjs` guards it. **Never redesign the packages**
>    (16 products -> 5 bands -> 3 levels is fixed); edit numbers in the catalog only.

8. **Production deploy & backup** are guarded by DEPLOY-1..6 (`ARCHITECTURE_INVARIANTS.md` §2.7,
   guard `deploy-pipeline.spec.ts`). Never move the build back onto the server, never `rm -rf` a live
   `dist`, never switch PM2 to cluster mode.
9. **Token-Saving Navigation Protocol (`docs/maps/README.md`) & Financial Table Blast-Radius (`docs/DB_TABLE_IMPACT.md`):**
   - Every new Claude session MUST start at `docs/maps/README.md` (Layer 0, ~92 lines) and open ONLY
     the target card(s) in `docs/maps/{backend,frontend}/<name>.md` (Layer 1) instead of reading the
     full `docs/CODEBASE_MAP.md` or scanning the whole 4,700-file tree.
   - Whenever you add/remove files, API routes, Kysely/SQL table queries, or cross-module imports,
     run `npm run maps:update` (enforced strictly in CI by `backend/test/critical/project-maps.spec.ts`).
   - Before editing any column, status semantics, or write path on `sales`, `journal_entries`,
     `journal_entry_lines`, `treasury_transactions`, `customer_ledger`, `supplier_ledger`, or
     `cashier_shifts`, inspect `docs/DB_TABLE_IMPACT.md` (`financial-tables-writes.spec.ts`). Never
     import Tier-2 verticals (`hr`, `maritime-freight`, `contracting`) into Tier-1 modules or expand
     existing SCCs (`module-boundary.spec.ts`).

---

## 0. Documentation Duty (إلزامي بعد كل إصلاح)
After completing ANY phase of the audit, or any structural fix, you MUST — before reporting done:
1. Update `ARCHITECTURE_INVARIANTS.md`: new invariants, newly forbidden patterns, migration ledger,
   phase status table, and the open-items list.
2. Update the owning domain file linked from `SYSTEM_CAPABILITIES.md` for any capability whose behaviour or status changed; keep the central file an index.
3. Update `REVIEW_ROADMAP.md`: move the completed item from the priority queue to the "reviewed and
   trusted" table, and note the commit/date it was reviewed as of (for future delta reviews).
This is what lets the next session (Claude, another AI, or a human) resume without re-deriving context.

## 0-b. Delta-Review Rule (مراجعة الدلتا لموديول سبق إغلاقه)
When new code lands inside a module already marked reviewed in `REVIEW_ROADMAP.md`, do NOT
re-read the whole module, and do NOT review only the changed lines in isolation. Instead:
`git diff <last-reviewed-ref>..HEAD -- <path>`, then read the FULL BODY of every function the diff
touches (a two-line change inside an old function can only be judged correct in the context of that
function's whole transaction/lock/invariant), and verify the new code still routes through the
established single-source-of-truth engines (§2 of `ARCHITECTURE_INVARIANTS.md`) rather than
bypassing them. See `REVIEW_ROADMAP.md` §0 for the full walkthrough and a live example.

---

## 1. Architectural Boundary & Core Safety (SaaS vs Desktop)
- **Cloud SaaS Mode (`APP_MODE=CLOUD_SAAS` on Oracle Cloud VPS):**
  - Multi-tenant architecture isolated strictly by `tenant_id`.
  - **NEVER** write code that ignores, excludes, or hardcodes away the platform central tenant `zs` (Super Admin).
  - **NEVER** mix desktop/offline logic into cloud authentication (`session.service.ts`) or production routes.
- **Desktop/Electron Mode (`APP_MODE=SELF_CONTAINED` / `IS_ELECTRON=true`):**
  - Operates locally on port 5444 / SQLite / Local Postgres. Must stay isolated in its own desktop boundary.
- **Core Invariants:**
  - Double-entry accounting ledgers are immutable.
  - Zero plaintext passwords (always bcrypt with salt).
  - Multi-tenant isolation (`tenant_id`) must be strictly maintained in all database queries.

## 2. Strict Build & Push Policy
- **NEVER** run `npm run build` or any production bundle build command automatically.
- **NEVER** run `git push` automatically.
- Only run them when the user explicitly commands it (e.g. "اعمل بيلد وبوش", "run build").

## 3. Arabic & RTL UI Constitution
- Arabic interface by default (`dir="rtl"`).
- All chat responses MUST be wrapped in `<div dir="rtl">...</div>`.
- Strict No-Emoji policy across all UI elements (use `@/shared/components/icons/AppIcons`).
- Use standard unified dialogs (`DialogShell` / `StandardDialog`) and comboboxes (`CustomSelect`).
- Strict typography hierarchy (`base.css` variables).
