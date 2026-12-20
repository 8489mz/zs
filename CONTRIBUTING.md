# Contributing / merge governance

## Change classes

- **Sensitive changes** — anything touching security/auth, the database
  schema or migrations, money, journals or balances — go through a pull
  request with a named reviewer and fully green CI (`ci-fast` +
  `ci-full` + Documentation integrity on the exact head SHA) before
  merging to `main`. Branch protection on `main` (required status
  checks, no force-push) is the recommended enforcement and should be
  enabled in the GitHub repository settings by the owner.
- **Owner direct-main path** — the owner may still land a batch directly
  on `main` under the standing full-autonomy order, provided the same
  gates hold: coupled pins/catalogs/maps updated in the same commit,
  fast gates plus affected specs green locally, the full matrix green
  on GitHub, and the deploy verified live. The decision and its reason
  are recorded in the commit and the architecture invariants.
- Either path: never disable or skip a test, delete an assertion, or
  weaken a guard to make CI green. A red gate is fixed at the root or
  the batch stops.

## Invariants

Every behaviour fix adds an `ARCHITECTURE_INVARIANTS.md` entry and a
spec that fails when the fix is removed. Fixes are prospective only:
posted journals and closed periods are never rewritten.
