// Shared HTTP body-size limits for the Express bootstrap (backend/src/main.ts).
//
// The products import sends one JSON body per file: 10,000 normalized rows are
// ~4.5 MB, so the JSON limit must clear that with headroom. It is capped at 10mb
// to match nginx `client_max_body_size 10m` (deploy/nginx/*.conf) — a larger
// Express limit would only move the rejection to nginx with a raw 413.
// INV-IMPORT-PRODUCTS-BILINGUAL-NAMES-PAYLOAD (ARCHITECTURE_INVARIANTS.md).
export const JSON_BODY_LIMIT = '10mb' as const;

/** JSON_BODY_LIMIT in bytes: Express/body-parser parses '10mb' as 10 MiB. */
export const JSON_BODY_LIMIT_BYTES = 10 * 1024 * 1024;

/**
 * Public marketplace webhook payload cap (Core Pack 1, axis 5).
 * The receiver persists the full payload + raw body before any
 * signature verification, so the generic 10mb JSON limit let an
 * unauthenticated caller store 10 MB rows at will. Real marketplace
 * order notifications are kilobytes; 1 MiB is generous headroom.
 * Enforced by a route-scoped body parser in main.ts BEFORE the
 * global parser, and again in the receive service before insert.
 */
export const MARKETPLACE_WEBHOOK_BODY_LIMIT = '1mb' as const;
export const MARKETPLACE_WEBHOOK_BODY_LIMIT_BYTES = 1024 * 1024;

/** Marketplace webhook retention (terminal rows only; see engine). */
export const MARKETPLACE_WEBHOOK_RETENTION_DAYS = 90;
export const MARKETPLACE_WEBHOOK_PURGE_BATCH = 500;
