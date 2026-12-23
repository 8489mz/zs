/*
 * Single source for the cross-spec pins (G1).
 *
 * These literals used to be copied into dozens of neighbour specs
 * (the guard-tail INV id and the module-boundary totals), so every
 * re-pin meant editing every copy and a missed copy turned an
 * unrelated spec red. Now the owning guards import the value from
 * here and compare computed reality against it:
 * - architecture-guard.spec.ts asserts the last INV- line of
 *   ARCHITECTURE_INVARIANTS.md equals GUARD_TAIL_INV;
 * - module-boundary.spec.ts asserts the measured coupling stays at
 *   or below the PINNED_* totals.
 * Neighbour specs import the same names and assert the owning spec
 * still takes the pin from here, instead of re-stating the literal.
 *
 * Re-pinning = edit the literal HERE only, in the same package that
 * moves the reality (new invariant entry / boundary change).
 */

export const GUARD_TAIL_INV = 'INV-VAN-SWAP-RETURNED-PIECES-AND-PACKAGING-TRIP';
export const GUARD_TAIL_INV = 'INV-VAN-REPORTS-SETTLE-REFRESH';
export const GUARD_TAIL_INV = 'INV-VAN-CUSTOMER-TOTAL-DEBT-VISIBLE';
export const GUARD_TAIL_INV = 'INV-PASSWORD-FIELDS-REAL-PASSWORD-INPUT';
export const GUARD_TAIL_INV = 'INV-VAN-ADMIN-SETTLE-OFFLINE-SYNC-CONFIRM';

export const PINNED_BACKEND_TOTAL = 700;
export const PINNED_FRONTEND_TOTAL = 101;
export const PINNED_POSTING_EXTERNAL = 86;
export const PINNED_FOUNDATION_EXTERNAL = 20;
export const PINNED_BACKEND_BIDIRECTIONAL_PAIRS: string[] = [];
export const PINNED_FRONTEND_BIDIRECTIONAL_PAIRS: string[] = [];

/*
 * Migration pins (G2): migrations-from-scratch.spec.ts applies every
 * migration on a fresh PGlite and asserts the applied count and the
 * tail (last) migration name equal these literals. Adding a migration
 * = bump both here in the same package.
 */
export const MIGRATION_COUNT = 480;
export const MIGRATION_TAIL = '2040000000381_closure_batch2_eta_claim_supplier_bill_normalized';
