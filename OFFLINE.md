# Offline truth (2026-12-20)

> **Owner decisions:** [docs/OWNER_DECISIONS.md](docs/OWNER_DECISIONS.md) (ADR-01–ADR-05, 20 December 2026) — ADR-01 records this offline scope.

This page describes what actually works offline today. It is not a roadmap
and it closes no module: every enabled module stays enabled.

## Desktop / local install (Electron, SELF_CONTAINED)

The desktop install runs the full backend against a local PostgreSQL
database on the same machine (or the shop LAN). Because the database is
local, **every enabled module works offline by construction** — POS,
inventory, maintenance, accounting, HR and the rest — with no browser
outbox involved. Internet is needed only for updates, cloud backup,
license activation/refresh and external integrations (ETA/ZATCA,
WhatsApp, AI providers).

## Cloud SaaS (CLOUD_SAAS / browser)

In the cloud deployment the browser offline outbox/sync is deliberately
scoped to the two surfaces that must survive a network drop mid-shift:

- **POS / cashier** — sales queue locally and sync when the connection
  returns.
- **Van rep street screen** — field sales and collections queue with a
  stable client transaction id and sync later; field returns and load
  requests are online-only in week 1 and say so explicitly instead of
  queueing.

Management and ERP modules in the cloud (contracting, maritime,
manufacturing, maintenance, inventory administration, accounting
reports) run online against the cloud server. That is the intended
cloud shape, not a missing feature: the same modules run fully offline
in the desktop install above.

## Rules that hold in both shapes

- Offline-queued money operations carry a stable idempotency key; a
  retry after a lost response never posts twice.
- A supervisor PIN is verified online only and is never stored on the
  device.
- The server clock stamps synced operations; device clocks are never
  trusted for posting dates.
