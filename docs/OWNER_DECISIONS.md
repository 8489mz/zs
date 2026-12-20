# Owner decisions (ADR)

Decisions recorded by the owner. Each entry is dated **20 December 2026**
unless the entry itself names an earlier test or review date. An entry
stays in force until a later dated entry replaces it; do not silently
reinterpret one in code or documentation.

## ADR-01 — Offline scope differs by deployment shape (20 December 2026)

- **Cloud SaaS (`CLOUD_SAAS`, browser):** offline queueing/sync is scoped
  to the two surfaces that must survive a network drop mid-shift — the
  **POS / cashier** and the **van rep street screen**. Management and ERP
  modules in the cloud run online against the cloud server. That is the
  intended cloud shape, not a missing feature and not a reason to close
  any module.
- **Desktop / Electron (`SELF_CONTAINED`):** the full backend runs
  against a local PostgreSQL database, so **every enabled module works
  offline** — POS, inventory, accounting, HR and the rest. Internet is
  needed only for updates, cloud backup, licence activation/refresh and
  external integrations.
- Detail: [OFFLINE.md](../OFFLINE.md).

## ADR-02 — Van week-1 locks are temporary and reviewed by 31 March 2027 (20 December 2026)

- For a new van client, Pre-Sales, BOGO free-bonus and automatic
  commission payout default **off** (a missing setting reads as off;
  only an explicit admin opt-in enables one), and field returns / load
  requests are online-only and say so explicitly instead of queueing.
- These are week-1 go-live locks, not a permanent product cut. They are
  **reviewed by 31 March 2027** against real street use before any lock
  is lifted or kept.
- Pinned by `backend/test/critical/van-week1-feature-lock.spec.ts`.

## ADR-03 — Migrations are forward-only, expand/contract, backup-then-restore (20 December 2026)

- Production migrations move **forward only**. A published/applied
  migration is never edited or reverted in production; a correction is a
  new forward migration.
- Schema change follows **expand/contract**: first add the new shape
  compatibly (expand), move the code/data, and only in a later release
  remove the old shape (contract). No single deploy may require the old
  and new code to disagree about the schema.
- An encrypted **backup is taken before migrating** on deploy, and
  **restore from that backup is the rollback path** — not a down
  migration. See [DISASTER_RECOVERY.md](DISASTER_RECOVERY.md).

## ADR-04 — PM2 single fork, no Redis, PostgreSQL-backed rate limiter (20 December 2026)

- The cloud backend runs as **one PM2 process in fork mode**. It is not
  converted to PM2 cluster mode, and no second instance is added, until
  every piece of in-process state has a shared home.
- **No Redis** is introduced for this. The auth rate limiter is
  **PostgreSQL-backed** (`auth_rate_limits`), so limits survive a
  process restart without another service to operate.
- Revisit this entry before any scale-out: in-memory caches and queues
  are only correct under the single-process assumption above.

## ADR-05 — Solo-admin operation, no second-admin requirement (20 December 2026)

- A tenant is **not required to have a second admin**. Where a gate
  would otherwise demand a different approver, a tenant with a single
  active admin may complete the action alone; the override is stamped
  and audited, and any reason the gate requires stays mandatory.
- An inactive second admin does not count as a second approver. Once a
  second active admin exists, normal separation of duties applies
  again.
- This behaviour was **tested on 19 December 2026** (the solo-admin
  override specs under `backend/test/critical/solo-admin-*.spec.ts`).
