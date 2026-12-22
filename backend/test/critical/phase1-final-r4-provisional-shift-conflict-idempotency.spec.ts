import 'reflect-metadata';
import {
  GUARD_TAIL_INV,
  PINNED_BACKEND_TOTAL,
  PINNED_FRONTEND_BIDIRECTIONAL_PAIRS,
  PINNED_FRONTEND_TOTAL,
  PINNED_POSTING_EXTERNAL,
} from '../pins';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { from, lastValueFrom } from 'rxjs';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { IdempotencyInterceptor } from '../../src/core/idempotency/idempotency.interceptor';
import { AppError } from '../../src/common/errors/app-error';

/*
 * Phase 1 final R4 — provisional-shift conflict rule + idempotency
 * (INV-OFFLINE-PROVISIONAL-SHIFT-CONFLICT-IDEMPOTENCY).
 *
 * GROUNDING (independent offline-POS implementation review,
 * 2026-11-28 17:13 EET, §4.2 — new problem 2): the sync sends
 * x-idempotency-key: shift.id when it opens a provisional shift,
 * but the cash-drawer controller never used IdempotencyInterceptor
 * (only 7 controllers do), so the key was ignored server-side.
 * The only guard was the DB unique index, which returns
 * SHIFT_TERMINAL_OCCUPIED on a retry — and the sync treated
 * that as "reconciled" (SHIFT_ALREADY_OPEN / SHIFT_TERMINAL_OCCUPIED
 * -> synced), even when the occupying shift belonged to ANOTHER
 * cashier on the same terminal. That cashier's sales would then
 * be parked against the first cashier's shift window — the
 * conflict the first review warned about (one shift per
 * branch/cashier? source of the opening balance?), decided
 * implicitly in favour of "first opener wins" with no rule.
 *
 * DECIDED BEHAVIOUR (user, 2026-11-28 19:37 EET — apply all
 * recommended): (a) a retry of the SAME cashier's provisional
 * open is idempotent — the same shift is returned, no duplicate
 * is created; (b) a provisional open that hits an occupying shift
 * of ANOTHER cashier is REJECTED — never reconciled, never
 * attributed to the other cashier's shift. One shift per
 * branch/cashier.
 *
 * FIX (3 production files + the client sync path):
 * - cash-drawer.controller.ts: @UseInterceptors(IdempotencyInterceptor)
 *   on the open method (the established method-level pattern —
 *   sales, returns, purchases, inventory, import-sales,
 *   maritime-freight). A keyed retry replays the original open
 *   response; unkeyed opens (the online modal, the drawer
 *   mutations) send no key and pass through unchanged.
 * - cash-drawer-write.service.ts: the terminal pre-check reads
 *   the occupier (id, opened_by). An occupying shift of the
 *   REQUESTING cashier maps to SHIFT_ALREADY_OPEN (same code as
 *   the per-user check, so the sync may treat it as reconciled);
 *   an occupying shift of ANOTHER cashier throws
 *   SHIFT_TERMINAL_OCCUPIED with details { occupyingShiftId,
 *   occupyingUserId }, so the code now provably means "another
 *   cashier's shift". The 23505 race backstop resolves the
 *   occupier best-effort on a separate connection (the transaction
 *   is aborted) with a safe fallback to the old code.
 * - usePosOfflineSync.ts: the sync resolves the stale
 *   reservation for the shift key first (committed -> synced;
 *   confirmed-failed -> reset, audited and owned per R3, then
 *   retry — the same pattern as offline sales), so a retry
 *   re-executes against the terminal as it is now instead of
 *   replaying a stale failure forever. SHIFT_ALREADY_OPEN still
 *   reconciles (own shift only); SHIFT_TERMINAL_OCCUPIED now
 *   marks the provisional shift failed with the conflict visible
 *   and stops the sales replay this round ('conflict') — the
 *   sales stay queued and can never post into the other
 *   cashier's shift (the sale gate is per-user, R2).
 * - pos.api.ts: getShiftOperationStatus / resetFailedShiftOperation
 *   for operation type POST:/api/cashier-shifts/open.
 *
 * WHAT THIS PINS:
 * - §1: live behaviour — same-cashier same-key retry replays the
 *   same shift (one open row); same key with a different payload
 *   is refused; another cashier on the same terminal is refused
 *   with the occupier named; own re-open is SHIFT_ALREADY_OPEN;
 *   the failed-key reset loop re-executes (fresh error, not a
 *   stale replay) and succeeds once the terminal frees; an
 *   unkeyed open passes through unchanged.
 * - §2: the interceptor is on the open method; the write service
 *   distinguishes the occupier on both conflict paths; the sync
 *   hook resolves the stale key, reconciles only ALREADY_OPEN,
 *   and stops on a terminal conflict; the posApi shift wrappers
 *   use the shift operation type.
 * - §3: the INV entry exists exactly once in both places.
 * - §4: wiring the same specs in both lists, this spec last, and the
 *   earlier chain specs re-pinned.
 * - §5: the re-pin sweep is complete (no stale count,
 *   last-entry or guard id remains).
 * - §6: the guard re-pin list (every earlier spec's guard
 *   assertion points at the new INV).
 * - §7: the boundary / baseline / write pins do not move and
 *   the "highest migration" pins derive from disk (no migration in
 *   this package).
 *
 * RED-1: run this spec BEFORE the fix — §1.1 fails (the second
 * call throws SHIFT_ALREADY_OPEN instead of replaying the shift),
 * §1.3 fails (the error carries no occupier details), and §1.5
 * fails (no idempotency reservation row exists for the shift key).
 *
 * Wiring: both critical lists carry the same specs in identical
 * order, this spec last.
 */

const REPO_ROOT = path.join(__dirname, '../../..');
const BACKEND = path.join(REPO_ROOT, 'backend');
const FRONTEND = path.join(REPO_ROOT, 'frontend');
const CRITICAL_DIR = path.join(BACKEND, 'test', 'critical');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');
const GUARD_SPEC = path.join(CRITICAL_DIR, 'architecture-guard.spec.ts');
const CRITICAL_JSON = path.join(BACKEND, 'scripts', 'critical-specs.json');
const PACKAGE_JSON = path.join(BACKEND, 'package.json');
const BOUNDARY_SPEC = path.join(CRITICAL_DIR, 'module-boundary.spec.ts');
const FEATURE_BOUNDARY_BASELINE = path.join(FRONTEND, 'scripts', 'baselines', 'feature-boundary.json');
const IMPORT_LAYER_BASELINE = path.join(FRONTEND, 'scripts', 'baselines', 'import-layer.json');
const WRITES_SPEC = path.join(CRITICAL_DIR, 'stock-movements-writes.spec.ts');
const WRITES_DOC = path.join(REPO_ROOT, 'docs', 'STOCK_MOVEMENTS_WRITES.md');
const MIGRATIONS_DIR = path.join(BACKEND, 'src', 'database', 'migrations');
const WRITE_SERVICE = path.join(BACKEND, 'src', 'modules', 'cash-drawer', 'cash-drawer-write.service.ts');
const CONTROLLER = path.join(BACKEND, 'src', 'modules', 'cash-drawer', 'cash-drawer.controller.ts');
const SYNC_HOOK = path.join(FRONTEND, 'src', 'features', 'pos', 'hooks', 'usePosOfflineSync.ts');
const POS_API = path.join(FRONTEND, 'src', 'features', 'pos', 'api', 'pos.api.ts');
const DEPOSIT_3DP_SPEC = path.join(CRITICAL_DIR, 'import-deposit-amount-3dp.spec.ts');
const VAN_TRANSFER_3DP_SPEC = path.join(CRITICAL_DIR, 'van-transfer-loaded-amount-3dp.spec.ts');
const S2_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s2-maritime-settlement-idempotency.spec.ts');
const S3_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s3-money-precision-hr-import.spec.ts');
const S4_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s4-legacy-doc-numbers.spec.ts');
const S5_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s5-business-date-r3.spec.ts');
const S6_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s6-import-fx-payout-idempotency.spec.ts');
const S7_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s7-marketplace-webhook-map-row.spec.ts');
const S8_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s8-settings-import-posting-port.spec.ts');
const S9_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s9-test-file-wiring.spec.ts');
const S10_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s10-module-documentation.spec.ts');
const S11_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s11-module-documentation.spec.ts');
const S12_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s12-module-documentation.spec.ts');
const S13_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s13-mfa-begin-setup.spec.ts');
const S14_SPEC = path.join(CRITICAL_DIR, 'phase1-final-s14-module-documentation.spec.ts');
const R1_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r1-offline-below-floor-gate.spec.ts');
const R2_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r2-offline-server-timestamp.spec.ts');
const R3_SPEC = path.join(CRITICAL_DIR, 'phase1-final-r3-reset-failed-audit-ownership.spec.ts');

const NEW_INV = 'INV-OFFLINE-PROVISIONAL-SHIFT-CONFLICT-IDEMPOTENCY';
const NEW_SPEC = 'phase1-final-r4-provisional-shift-conflict-idempotency.spec.ts';
const SHA = '2e207fb6b26384993cd0e1e15de6b865ef1890c5';
const VERIFIED_AT = '2026-11-28';
// The highest migration is derived from the migrations directory at
// check time - never pinned by hand (a pinned number goes stale on
// the next migration and fails the gate for no reason).
const HIGHEST_MIGRATION_FILES = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
  .sort();
const HIGHEST_MIGRATION_FILE = HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1];

// Earlier chain specs (wiring loop §4): the R3 list plus the R3
// spec itself, whose wiring assertions the re-pin sweep moves to
// the new count.
const EARLIER_WIRING: ReadonlyArray<readonly [string, string]> = [
  ['B1', path.join(CRITICAL_DIR, 'phase1-b1-reports-sales.spec.ts')],
  ['B2', path.join(CRITICAL_DIR, 'phase1-b2-sales-settings.spec.ts')],
  ['B3', path.join(CRITICAL_DIR, 'phase1-b3-sales-storefront.spec.ts')],
  ['B4', path.join(CRITICAL_DIR, 'phase1-b4-accounting-hr.spec.ts')],
  ['B5', path.join(CRITICAL_DIR, 'phase1-b5-accounting-manufacturing.spec.ts')],
  ['B6', path.join(CRITICAL_DIR, 'phase1-b6-accounting-purchases.spec.ts')],
  ['B7', path.join(CRITICAL_DIR, 'phase1-b7-returns-sales.spec.ts')],
  ['B8', path.join(CRITICAL_DIR, 'phase1-b8-delivery-reps-sales.spec.ts')],
  ['F2', path.join(CRITICAL_DIR, 'phase1-f2-feature-public-indices.spec.ts')],
  ['F3', path.join(CRITICAL_DIR, 'phase1-f3-feature-boundary-legs.spec.ts')],
  ['F4', path.join(CRITICAL_DIR, 'phase1-f4-settings-access-door.spec.ts')],
  ['F5a', path.join(CRITICAL_DIR, 'phase1-f5a-audit-settings.spec.ts')],
  ['F5b', path.join(CRITICAL_DIR, 'phase1-f5b-products-settings.spec.ts')],
  ['F5c', path.join(CRITICAL_DIR, 'phase1-f5c-accounts-purchases.spec.ts')],
  ['F5d', path.join(CRITICAL_DIR, 'phase1-f5d-maintenance-products.spec.ts')],
  ['F5e', path.join(CRITICAL_DIR, 'phase1-f5e-accounting-treasury.spec.ts')],
  ['F5f', path.join(CRITICAL_DIR, 'phase1-f5f-cash-drawer-pos.spec.ts')],
  ['F5g', path.join(CRITICAL_DIR, 'phase1-f5g-customers-sales.spec.ts')],
  ['F5h', path.join(CRITICAL_DIR, 'phase1-f5h-pos-sales.spec.ts')],
  ['F5h-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5h-repair-sales-envelope-check.spec.ts')],
  ['F5j', path.join(CRITICAL_DIR, 'phase1-f5j-inventory-products.spec.ts')],
  ['F5h-REPAIR-2', path.join(CRITICAL_DIR, 'phase1-f5h-repair-2-dialog-spec-mock.spec.ts')],
  ['F5k', path.join(CRITICAL_DIR, 'phase1-f5k-pos-products.spec.ts')],
  ['F5j-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5j-repair-expiry-spec-import.spec.ts')],
  ['F5l', path.join(CRITICAL_DIR, 'phase1-f5l-pos-storefront.spec.ts')],
  ['F5l-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5l-repair-bundle-budget.spec.ts')],
  ['D-M1', path.join(CRITICAL_DIR, 'phase1-d-m1-job-fields.spec.ts')],
  ['D-M3', path.join(CRITICAL_DIR, 'phase1-d-m3-mail-nested.spec.ts')],
  ['D-D10a', path.join(CRITICAL_DIR, 'phase1-d-d10a-serials-payload.spec.ts')],
  ['discount-fix', path.join(CRITICAL_DIR, 'phase1-discount-fix-line-amount.spec.ts')],
  ['cleanup', path.join(CRITICAL_DIR, 'phase1-cleanup-as-any-reduction.spec.ts')],
  ['P1', path.join(CRITICAL_DIR, 'phase1-eval-p1-frontend-lint.spec.ts')],
  ['P2', path.join(CRITICAL_DIR, 'phase1-eval-p2-dev-passcode.spec.ts')],
  ['P3', path.join(CRITICAL_DIR, 'phase1-eval-p3-van-writer.spec.ts')],
  ['repair', path.join(CRITICAL_DIR, 'phase1-eval-repair-type-imports.spec.ts')],
  ['S1', path.join(CRITICAL_DIR, 'phase1-final-s1-fx-maritime-close-asof.spec.ts')],
  ['S2', path.join(CRITICAL_DIR, 'phase1-final-s2-maritime-settlement-idempotency.spec.ts')],
  ['S3', path.join(CRITICAL_DIR, 'phase1-final-s3-money-precision-hr-import.spec.ts')],
  ['S4', path.join(CRITICAL_DIR, 'phase1-final-s4-legacy-doc-numbers.spec.ts')],
  ['S5', path.join(CRITICAL_DIR, 'phase1-final-s5-business-date-r3.spec.ts')],
  ['S6', path.join(CRITICAL_DIR, 'phase1-final-s6-import-fx-payout-idempotency.spec.ts')],
  ['S7', path.join(CRITICAL_DIR, 'phase1-final-s7-marketplace-webhook-map-row.spec.ts')],
  ['S8', path.join(CRITICAL_DIR, 'phase1-final-s8-settings-import-posting-port.spec.ts')],
  ['S9', path.join(CRITICAL_DIR, 'phase1-final-s9-test-file-wiring.spec.ts')],
  ['S10', path.join(CRITICAL_DIR, 'phase1-final-s10-module-documentation.spec.ts')],
  ['S11', path.join(CRITICAL_DIR, 'phase1-final-s11-module-documentation.spec.ts')],
  ['S12', path.join(CRITICAL_DIR, 'phase1-final-s12-module-documentation.spec.ts')],
  ['S13', path.join(CRITICAL_DIR, 'phase1-final-s13-mfa-begin-setup.spec.ts')],
  ['S14', path.join(CRITICAL_DIR, 'phase1-final-s14-module-documentation.spec.ts')],
  ['R1', path.join(CRITICAL_DIR, 'phase1-final-r1-offline-below-floor-gate.spec.ts')],
  ['R2', path.join(CRITICAL_DIR, 'phase1-final-r2-offline-server-timestamp.spec.ts')],
  ['R3', path.join(CRITICAL_DIR, 'phase1-final-r3-reset-failed-audit-ownership.spec.ts')],
];

// Earlier specs carrying a guard assertion (guard list §6): the
// R3 list plus the R3 spec itself.
const EARLIER_GUARD: ReadonlyArray<readonly [string, string]> = [
  ['B3', path.join(CRITICAL_DIR, 'phase1-b3-sales-storefront.spec.ts')],
  ['B4', path.join(CRITICAL_DIR, 'phase1-b4-accounting-hr.spec.ts')],
  ['B5', path.join(CRITICAL_DIR, 'phase1-b5-accounting-manufacturing.spec.ts')],
  ['B6', path.join(CRITICAL_DIR, 'phase1-b6-accounting-purchases.spec.ts')],
  ['B7', path.join(CRITICAL_DIR, 'phase1-b7-returns-sales.spec.ts')],
  ['B8', path.join(CRITICAL_DIR, 'phase1-b8-delivery-reps-sales.spec.ts')],
  ['cleanup', path.join(CRITICAL_DIR, 'phase1-cleanup-as-any-reduction.spec.ts')],
  ['D-D10a', path.join(CRITICAL_DIR, 'phase1-d-d10a-serials-payload.spec.ts')],
  ['D-M1', path.join(CRITICAL_DIR, 'phase1-d-m1-job-fields.spec.ts')],
  ['D-M3', path.join(CRITICAL_DIR, 'phase1-d-m3-mail-nested.spec.ts')],
  ['discount-fix', path.join(CRITICAL_DIR, 'phase1-discount-fix-line-amount.spec.ts')],
  ['P1', path.join(CRITICAL_DIR, 'phase1-eval-p1-frontend-lint.spec.ts')],
  ['P2', path.join(CRITICAL_DIR, 'phase1-eval-p2-dev-passcode.spec.ts')],
  ['P3', path.join(CRITICAL_DIR, 'phase1-eval-p3-van-writer.spec.ts')],
  ['repair', path.join(CRITICAL_DIR, 'phase1-eval-repair-type-imports.spec.ts')],
  ['F2', path.join(CRITICAL_DIR, 'phase1-f2-feature-public-indices.spec.ts')],
  ['F3', path.join(CRITICAL_DIR, 'phase1-f3-feature-boundary-legs.spec.ts')],
  ['F4', path.join(CRITICAL_DIR, 'phase1-f4-settings-access-door.spec.ts')],
  ['F5a', path.join(CRITICAL_DIR, 'phase1-f5a-audit-settings.spec.ts')],
  ['F5b', path.join(CRITICAL_DIR, 'phase1-f5b-products-settings.spec.ts')],
  ['F5c', path.join(CRITICAL_DIR, 'phase1-f5c-accounts-purchases.spec.ts')],
  ['F5d', path.join(CRITICAL_DIR, 'phase1-f5d-maintenance-products.spec.ts')],
  ['F5e', path.join(CRITICAL_DIR, 'phase1-f5e-accounting-treasury.spec.ts')],
  ['F5f', path.join(CRITICAL_DIR, 'phase1-f5f-cash-drawer-pos.spec.ts')],
  ['F5g', path.join(CRITICAL_DIR, 'phase1-f5g-customers-sales.spec.ts')],
  ['F5h', path.join(CRITICAL_DIR, 'phase1-f5h-pos-sales.spec.ts')],
  ['F5h-REPAIR-2', path.join(CRITICAL_DIR, 'phase1-f5h-repair-2-dialog-spec-mock.spec.ts')],
  ['F5h-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5h-repair-sales-envelope-check.spec.ts')],
  ['F5i', path.join(CRITICAL_DIR, 'phase1-f5i-pos-settings.spec.ts')],
  ['F5j', path.join(CRITICAL_DIR, 'phase1-f5j-inventory-products.spec.ts')],
  ['F5j-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5j-repair-expiry-spec-import.spec.ts')],
  ['F5k', path.join(CRITICAL_DIR, 'phase1-f5k-pos-products.spec.ts')],
  ['F5l', path.join(CRITICAL_DIR, 'phase1-f5l-pos-storefront.spec.ts')],
  ['F5l-REPAIR', path.join(CRITICAL_DIR, 'phase1-f5l-repair-bundle-budget.spec.ts')],
  ['S1', path.join(CRITICAL_DIR, 'phase1-final-s1-fx-maritime-close-asof.spec.ts')],
  ['S2', path.join(CRITICAL_DIR, 'phase1-final-s2-maritime-settlement-idempotency.spec.ts')],
  ['S3', path.join(CRITICAL_DIR, 'phase1-final-s3-money-precision-hr-import.spec.ts')],
  ['S4', path.join(CRITICAL_DIR, 'phase1-final-s4-legacy-doc-numbers.spec.ts')],
  ['S5', path.join(CRITICAL_DIR, 'phase1-final-s5-business-date-r3.spec.ts')],
  ['S6', path.join(CRITICAL_DIR, 'phase1-final-s6-import-fx-payout-idempotency.spec.ts')],
  ['S7', path.join(CRITICAL_DIR, 'phase1-final-s7-marketplace-webhook-map-row.spec.ts')],
  ['S8', path.join(CRITICAL_DIR, 'phase1-final-s8-settings-import-posting-port.spec.ts')],
  ['S9', path.join(CRITICAL_DIR, 'phase1-final-s9-test-file-wiring.spec.ts')],
  ['S10', path.join(CRITICAL_DIR, 'phase1-final-s10-module-documentation.spec.ts')],
  ['S11', path.join(CRITICAL_DIR, 'phase1-final-s11-module-documentation.spec.ts')],
  ['S12', path.join(CRITICAL_DIR, 'phase1-final-s12-module-documentation.spec.ts')],
  ['S13', path.join(CRITICAL_DIR, 'phase1-final-s13-mfa-begin-setup.spec.ts')],
  ['S14', path.join(CRITICAL_DIR, 'phase1-final-s14-module-documentation.spec.ts')],
  ['R1', path.join(CRITICAL_DIR, 'phase1-final-r1-offline-below-floor-gate.spec.ts')],
  ['R2', path.join(CRITICAL_DIR, 'phase1-final-r2-offline-server-timestamp.spec.ts')],
  ['R3', path.join(CRITICAL_DIR, 'phase1-final-r3-reset-failed-audit-ownership.spec.ts')],
];

const TENANT = 't1';
const ACCOUNT = 'a1';
const OPERATION_TYPE = 'POST:/api/cashier-shifts/open';

const codeOf = (error: unknown): string => (error as { code?: string })?.code || '';
const detailsOf = (error: unknown): Record<string, unknown> =>
  (error as { details?: Record<string, unknown> })?.details || {};

function authFor(userId: number, role: string, username: string): AuthContext {
  return { tenantId: TENANT, accountId: ACCOUNT, role, userId, username, permissions: [] } as unknown as AuthContext;
}

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  // DDL: the I24 drawer harness verbatim (open + close + listing),
  // plus the operation_executions table (R3 shape, with the owner
  // column) and the partial unique index on (tenant, branch,
  // terminal) for open shifts (migration 0308) — the index is the
  // race backstop the service pre-check mirrors.
  await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY);
      INSERT INTO tenants VALUES ('t1');
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text DEFAULT '', default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text DEFAULT '', branch_id bigint);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text, is_active boolean DEFAULT true, password_hash text, password_salt text, default_branch_id bigint);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE cashier_shifts (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, tenant_id text, account_id text, doc_no text, branch_id bigint, location_id bigint,
        opened_by bigint, opening_cash numeric, opening_note text, status text,
        expected_cash numeric, counted_cash numeric, variance numeric,
        variance_resolution text, variance_journal_entry_id bigint, variance_charged_to_user_id bigint,
        variance_approved_by bigint, variance_approved_at timestamptz,
        close_note text, closed_by bigint, closed_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), terminal_code varchar(32));
      CREATE UNIQUE INDEX uq_cashier_shifts_open_terminal ON cashier_shifts (tenant_id, coalesce(branch_id, -1), terminal_code) WHERE status = 'open' AND terminal_code IS NOT NULL;
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, doc_no text,
        customer_id bigint, customer_name text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0,
        tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0,
        tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, status text, note text,
        branch_id bigint, location_id bigint, created_by bigint, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text,
        delivery_rep_id bigint, delivery_status text, collection_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
        pos_terminal_code varchar(32));
      CREATE TABLE sale_payments (id bigint PRIMARY KEY, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, tenant_id text, account_id text);
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, line_discount numeric DEFAULT 0);
      CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, amount numeric, payment_channel text, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint, note text);
      CREATE TABLE treasury_transactions (id bigint PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text, reference_type text, reference_id bigint, return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, payment_channel text, created_at timestamptz DEFAULT now(), request_key text);
      CREATE TABLE supplier_payments (id bigint PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, amount numeric, note text, payment_channel text, payment_date timestamptz, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, balance numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, title text, note text, expense_date timestamptz, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint, cancelled_at timestamptz, cancelled_by bigint, cancel_reason text);
      CREATE TABLE customer_payments (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, note text, payment_channel text, created_by bigint, created_at timestamptz DEFAULT now(), branch_id bigint, location_id bigint);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE held_sales (id bigint PRIMARY KEY, tenant_id text, account_id text, table_number text, order_type text, customer_id bigint, payment_type text, payment_channel text, paid_amount numeric DEFAULT 0, cash_amount numeric DEFAULT 0, card_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, note text, search text, price_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, collection_status text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE TABLE customers (id bigint, tenant_id text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
        name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset',
        account_group text DEFAULT '', is_active boolean DEFAULT true, is_tax boolean DEFAULT false);
      CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
        bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
        inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
        cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
        purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
        lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text,
        period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint,
        status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint,
        posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint,
        reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text,
        dedup_key text, cash_flow_category text);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint,
        tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
        partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
      CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
      CREATE TABLE operation_executions (
        id bigserial PRIMARY KEY,
        tenant_id text NOT NULL,
        account_id text NOT NULL,
        idempotency_key text NOT NULL,
        operation_type text NOT NULL,
        status text NOT NULL,
        request_hash text NOT NULL,
        document_id text,
        response_payload text,
        error_code text,
        created_by_user_id bigint,
        created_at timestamptz NOT NULL DEFAULT NOW(),
        updated_at timestamptz NOT NULL DEFAULT NOW(),
        completed_at timestamptz
      );
      CREATE TABLE pos_audit_events (
        id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        user_id BIGINT NULL,
        sale_id BIGINT NULL,
        product_id BIGINT NULL,
        amount NUMERIC(14,2) NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO branches VALUES (1, 't1', NULL);
      INSERT INTO settings VALUES ('t1','currency','KWD');
      INSERT INTO accounting_settings VALUES
        (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
    `);
  for (const [code, type] of [
    [1110, 'asset'],
    [7110, 'revenue'],
    [7210, 'expense'],
    [1135, 'asset'],
  ] as const) {
    await pg.query('INSERT INTO accounting_accounts(id,tenant_id,code,account_type) VALUES ($1,$2,$3,$4)', [
      code,
      't1',
      String(code),
      type,
    ]);
  }
  const passwords: Record<number, string> = { 1: 'pw-admin-1', 3: 'pw-cashier-3', 5: 'pw-cashier-5' };
  for (const [id, role, branch] of [
    [1, 'admin', null],
    [3, 'cashier', 1],
    [5, 'cashier', 1],
  ] as const) {
    const rec = await createPasswordRecord(passwords[id as number]);
    await pg.query(
      'INSERT INTO users(id,tenant_id,username,role,is_active,password_hash,password_salt,default_branch_id) VALUES ($1,$2,$3,$4,true,$5,$6,$7)',
      [id, 't1', `user${id}`, role, rec.hash, rec.salt, branch],
    );
  }
  await pg.query(`INSERT INTO user_branches VALUES ('t1',3,1),('t1',5,1)`);
  return { pg, db };
}

type OpenPayload = Parameters<CashDrawerService['openCashierShift']>[0] & { offlineOpenedAt?: string };

function openPayload(terminalCode: string, openingCash = 100): OpenPayload {
  return {
    openingCash,
    branchId: 1,
    note: '[وردية أوفلاين: SHIFT-260101-0001]',
    terminalCode,
    offlineOpenedAt: new Date(Date.now() - 60 * 1000).toISOString(),
  };
}

function makeDrawer(db: Kysely<Database>): CashDrawerService {
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  return new CashDrawerService(db, new TransactionHelper(), posting);
}

// Drives the REAL IdempotencyInterceptor with a fake execution
// context, exactly as Nest would invoke it for POST
// /api/cashier-shifts/open. The handler calls the real drawer
// open, so the replay, the hash guard and the failure recording
// are the production paths, not a re-implementation.
async function openViaInterceptor(
  interceptor: IdempotencyInterceptor,
  drawer: CashDrawerService,
  payload: OpenPayload,
  auth: AuthContext,
  key?: string,
): Promise<Record<string, unknown>> {
  const req = {
    headers: key ? { 'x-idempotency-key': key } : {},
    authContext: auth,
    method: 'POST',
    route: { path: '/api/cashier-shifts/open' },
    path: '/api/cashier-shifts/open',
    body: payload,
    params: {},
  };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  const handler = {
    handle: () => from(drawer.openCashierShift(payload, auth)),
  } as unknown as CallHandler;
  return lastValueFrom(interceptor.intercept(ctx, handler)) as Promise<Record<string, unknown>>;
}

async function countOpenShifts(db: Kysely<Database>, openedBy?: number): Promise<number> {
  let q = db.selectFrom('cashier_shifts').select('id').where('tenant_id', '=', TENANT).where('status', '=', 'open');
  if (openedBy !== undefined) q = q.where('opened_by', '=', openedBy);
  return (await q.execute()).length;
}

async function openShiftOnTerminal(
  db: Kysely<Database>,
  terminalCode: string,
): Promise<{ id: number; opened_by: number } | null> {
  const row = await db
    .selectFrom('cashier_shifts')
    .select(['id', 'opened_by'])
    .where('tenant_id', '=', TENANT)
    .where('status', '=', 'open')
    .where('terminal_code', '=', terminalCode)
    .executeTakeFirst();
  return row ? { id: Number(row.id), opened_by: Number(row.opened_by) } : null;
}

async function shiftStatus(db: Kysely<Database>, id: number): Promise<string> {
  const row = await db.selectFrom('cashier_shifts').select('status').where('id', '=', id).executeTakeFirst();
  return String(row?.status || '');
}

async function reservationRow(db: Kysely<Database>, key: string): Promise<Record<string, unknown> | null> {
  const row = await db
    .selectFrom('operation_executions')
    .selectAll()
    .where('tenant_id', '=', TENANT)
    .where('account_id', '=', ACCOUNT)
    .where('idempotency_key', '=', key)
    .where('operation_type', '=', OPERATION_TYPE)
    .executeTakeFirst();
  return (row as unknown as Record<string, unknown> | null) ?? null;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<unknown> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== null, `the call must throw ${code}`);
  assert.equal(codeOf(caught), code, `the error must carry ${code}`);
  return caught;
}

async function main(): Promise<void> {
  const admin1 = authFor(1, 'admin', 'admin1');
  const cashierA = authFor(3, 'cashier', 'cashier-a');
  const cashierB = authFor(5, 'cashier', 'cashier-b');

  // §1.1: The same cashier retrying the same provisional open with
  // the same key gets the same shift back — no duplicate row.
  {
    const { pg, db } = await makeDb();
    try {
      const drawer = makeDrawer(db);
      const interceptor = new IdempotencyInterceptor(new IdempotencyService(db));
      const payload = openPayload('T1');
      const first = await openViaInterceptor(interceptor, drawer, payload, cashierA, 'off-shift-a-1');
      const second = await openViaInterceptor(interceptor, drawer, payload, cashierA, 'off-shift-a-1');
      // The replay is the stored JSON payload: compare against the
      // JSON form of the first response (Date objects in the
      // listing serialise to strings on the store round-trip).
      assert.deepEqual(second, JSON.parse(JSON.stringify(first)), 'the retry must replay the original open response');
      const listed = (first.cashierShifts as Array<Record<string, unknown>>).find(
        (row) => String(row.openedById) === '3' && String(row.terminalCode) === 'T1',
      );
      assert.ok(listed?.id, 'the replayed response must carry the opened shift');
      assert.equal(await countOpenShifts(db), 1, 'exactly one open shift must exist after the retry');
      assert.equal(await countOpenShifts(db, 3), 1, 'the one open shift must belong to cashier A');
      const reservation = await reservationRow(db, 'off-shift-a-1');
      assert.ok(reservation, 'the open must reserve an idempotency row');
      assert.equal(reservation?.status, 'committed', 'the reservation must be committed after the open');
      assert.equal(reservation?.operation_type, OPERATION_TYPE, 'the reservation must name the shift-open operation');
      assert.equal(Number(reservation?.created_by_user_id), 3, 'the reservation must stamp the opening cashier');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.1 passed');

  // §1.2: The same key with a different payload is refused — a
  // key can never be replayed with a different opening cash.
  {
    const { pg, db } = await makeDb();
    try {
      const drawer = makeDrawer(db);
      const interceptor = new IdempotencyInterceptor(new IdempotencyService(db));
      await openViaInterceptor(interceptor, drawer, openPayload('T1', 100), cashierA, 'off-shift-a-2');
      await expectCode(
        openViaInterceptor(interceptor, drawer, openPayload('T1', 200), cashierA, 'off-shift-a-2'),
        'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD',
      );
      assert.equal(await countOpenShifts(db), 1, 'the refused replay must not open a second shift');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.2 passed');

  // §1.3: Another cashier opening on the same terminal is refused
  // with the occupier named — never reconciled, never attributed.
  {
    const { pg, db } = await makeDb();
    try {
      const drawer = makeDrawer(db);
      const interceptor = new IdempotencyInterceptor(new IdempotencyService(db));
      await openViaInterceptor(interceptor, drawer, openPayload('T1'), cashierA, 'off-shift-a-3');
      const shiftA = await openShiftOnTerminal(db, 'T1');
      assert.ok(shiftA, 'cashier A must hold the open shift on T1');
      const err = await expectCode(
        openViaInterceptor(interceptor, drawer, openPayload('T1'), cashierB, 'off-shift-b-3'),
        'SHIFT_TERMINAL_OCCUPIED',
      );
      const details = detailsOf(err);
      assert.equal(Number(details.occupyingUserId), 3, 'the error must name the occupying cashier');
      assert.equal(Number(details.occupyingShiftId), shiftA?.id, 'the error must name the occupying shift');
      assert.equal(await countOpenShifts(db, 5), 0, 'cashier B must hold no open shift');
      assert.equal(await countOpenShifts(db), 1, 'exactly one open shift must exist on the terminal');
      const stillA = await openShiftOnTerminal(db, 'T1');
      assert.equal(stillA?.opened_by, 3, 'the terminal must still belong to cashier A');
      assert.equal(stillA?.id, shiftA?.id, 'the occupying shift must be unchanged');
      const failed = await reservationRow(db, 'off-shift-b-3');
      assert.ok(failed, 'the refused open must reserve an idempotency row');
      assert.equal(failed?.status, 'failed', 'the refused open must record a failed reservation');
      assert.equal(Number(failed?.created_by_user_id), 5, 'the failed reservation must stamp the requesting cashier');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.3 passed');

  // §1.4: The same cashier re-opening on the same terminal (no
  // key, direct service call) is SHIFT_ALREADY_OPEN — the own
  // shift is the only case the sync may treat as reconciled.
  {
    const { pg, db } = await makeDb();
    try {
      const drawer = makeDrawer(db);
      await drawer.openCashierShift(openPayload('T1'), cashierA);
      await expectCode(drawer.openCashierShift(openPayload('T1'), cashierA), 'SHIFT_ALREADY_OPEN');
      assert.equal(await countOpenShifts(db), 1, 'the refused re-open must not create a second shift');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.4 passed');

  // §1.5: The failed-key reset loop — the client flow at the
  // service layer. B's failed open is reset by its owner, the
  // retry re-executes (a FRESH error with its code, not a stale
  // replay), and once A's shift closes the retry succeeds and B
  // holds the terminal alone.
  {
    const { pg, db } = await makeDb();
    try {
      const drawer = makeDrawer(db);
      const idempotency = new IdempotencyService(db);
      const interceptor = new IdempotencyInterceptor(idempotency);
      await openViaInterceptor(interceptor, drawer, openPayload('T1'), cashierA, 'off-shift-a-5');
      const shiftA = await openShiftOnTerminal(db, 'T1');
      assert.ok(shiftA, 'cashier A must hold the open shift on T1');
      await expectCode(
        openViaInterceptor(interceptor, drawer, openPayload('T1'), cashierB, 'off-shift-b-5'),
        'SHIFT_TERMINAL_OCCUPIED',
      );
      const reset1 = await idempotency.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'off-shift-b-5',
        resetByUserId: 5,
        resetByUsername: 'cashier-b',
        isManagerOrAdmin: false,
      });
      assert.deepEqual(reset1, { reset: true }, 'the owner reset must clear the failed reservation');
      assert.equal(await reservationRow(db, 'off-shift-b-5'), null, 'the failed row must be gone after the reset');
      const freshErr = await expectCode(
        openViaInterceptor(interceptor, drawer, openPayload('T1'), cashierB, 'off-shift-b-5'),
        'SHIFT_TERMINAL_OCCUPIED',
      );
      assert.equal(
        Number(detailsOf(freshErr).occupyingUserId),
        3,
        'the retried open must fail fresh with the occupier named, not replay a stored failure',
      );
      assert.equal(
        (await reservationRow(db, 'off-shift-b-5'))?.status,
        'failed',
        'the retried failure must record again',
      );
      await drawer.closeCashierShift(Number(shiftA?.id), { countedCash: 100, managerPin: 'pw-admin-1' }, admin1);
      assert.notEqual(await shiftStatus(db, Number(shiftA?.id)), 'open', "A's shift must no longer be open");
      const reset2 = await idempotency.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'off-shift-b-5',
        resetByUserId: 5,
        resetByUsername: 'cashier-b',
        isManagerOrAdmin: false,
      });
      assert.deepEqual(reset2, { reset: true }, 'the second owner reset must clear the failed reservation');
      await openViaInterceptor(interceptor, drawer, openPayload('T1'), cashierB, 'off-shift-b-5');
      const shiftB = await openShiftOnTerminal(db, 'T1');
      assert.ok(shiftB, 'cashier B must hold the open shift on T1 after the terminal frees');
      assert.equal(shiftB?.opened_by, 5, 'the terminal must now belong to cashier B');
      assert.equal(await countOpenShifts(db), 1, 'exactly one open shift must exist on the terminal');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.5 passed');

  // §1.6: An unkeyed open passes the interceptor through
  // unchanged — the online modal and the drawer mutations keep
  // their current behaviour.
  {
    const { pg, db } = await makeDb();
    try {
      const drawer = makeDrawer(db);
      const interceptor = new IdempotencyInterceptor(new IdempotencyService(db));
      const res = await openViaInterceptor(interceptor, drawer, openPayload('T2'), admin1);
      assert.equal((res as { ok?: boolean }).ok, true, 'an unkeyed open must succeed');
      assert.equal(await countOpenShifts(db, 1), 1, 'the unkeyed open must create the shift');
      assert.equal(await reservationRow(db, 'off-shift-none'), null, 'an unkeyed open must reserve nothing');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.6 passed');
  // §2: Source pin — the interceptor is on the open method, the
  // write service distinguishes the occupier on both conflict
  // paths, and the sync hook resolves the stale key, reconciles
  // only ALREADY_OPEN, and stops on a terminal conflict.
  {
    const controller = fs.readFileSync(CONTROLLER, 'utf8');
    assert.ok(
      controller.includes("import { IdempotencyInterceptor } from '../../core/idempotency/idempotency.interceptor';"),
      'the controller must import the idempotency interceptor',
    );
    const openBlock = controller.slice(
      controller.indexOf("@Post(['cashier-shifts/open'"),
      controller.indexOf("@Post(['cashier-shifts/:id/cash-movement'"),
    );
    assert.ok(
      openBlock.includes('@UseInterceptors(IdempotencyInterceptor)'),
      'the open method must use the interceptor',
    );
    assert.ok(
      openBlock.includes('open(@Body() payload: OpenCashierShiftDto'),
      'the pinned block must be the open method',
    );
    const write = fs.readFileSync(WRITE_SERVICE, 'utf8');
    assert.ok(
      write.includes('select id, opened_by from cashier_shifts'),
      'the terminal pre-check must read the occupier',
    );
    assert.ok(
      write.includes('Number(occupier.opened_by || 0) === Number(auth.userId || 0)'),
      'the pre-check must compare the occupier against the requester',
    );
    assert.ok(write.includes('occupyingShiftId'), 'the conflict error must carry the occupying shift id');
    assert.ok(write.includes('occupyingUserId'), 'the conflict error must carry the occupying user id');
    assert.ok(
      write.includes(".select(['id', 'opened_by'])"),
      'the 23505 race backstop must resolve the occupier best-effort',
    );
    const hook = fs.readFileSync(SYNC_HOOK, 'utf8');
    assert.ok(hook.includes('resolveStaleProvisionalShift'), 'the sync must resolve the stale shift reservation first');
    assert.ok(hook.includes('posApi.getShiftOperationStatus'), 'the stale check must read the shift operation status');
    assert.ok(
      hook.includes('posApi.resetFailedShiftOperation'),
      'the stale check must reset a confirmed-failed shift key',
    );
    assert.ok(
      !hook.includes("err?.code === 'SHIFT_ALREADY_OPEN' || err?.code === 'SHIFT_TERMINAL_OCCUPIED'"),
      'the old combined reconciled branch must be gone',
    );
    const alreadyOpenBlock = hook.slice(
      hook.indexOf("if (err?.code === 'SHIFT_ALREADY_OPEN')"),
      hook.indexOf("if (err?.code === 'SHIFT_TERMINAL_OCCUPIED')"),
    );
    assert.ok(alreadyOpenBlock.includes("'synced'"), 'an own open shift must still reconcile as synced');
    const occupiedBlock = hook.slice(
      hook.indexOf("if (err?.code === 'SHIFT_TERMINAL_OCCUPIED')"),
      hook.indexOf('if (err?.status === 0'),
    );
    assert.ok(
      occupiedBlock.includes("return 'conflict'"),
      'another cashier occupying the terminal must stop the round',
    );
    assert.ok(
      occupiedBlock.includes("updateOfflineProvisionalShiftStatus(shift.id, 'failed'"),
      'a terminal conflict must mark the provisional shift failed, never synced',
    );
    assert.ok(!occupiedBlock.includes("'synced'"), 'a terminal conflict must never mark the shift synced');
    assert.ok(
      hook.includes("shiftSyncOutcome === 'conflict'"),
      'the sales replay must stop when the shift sync reports a conflict',
    );
    const posApi = fs.readFileSync(POS_API, 'utf8');
    assert.ok(posApi.includes('getShiftOperationStatus'), 'posApi must expose the shift operation status');
    assert.ok(posApi.includes('resetFailedShiftOperation'), 'posApi must expose the shift failed reset');
    assert.ok(
      posApi.includes('POST:/api/cashier-shifts/open'),
      'the shift status/reset wrappers must use the shift operation type',
    );
  }
  console.log('  source pin passed');

  // §3: The INV entry exists exactly once in both places (never
  // quote another INV id literally).
  {
    const invariants = fs.readFileSync(INVARIANTS, 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the new INV exactly once');
    const guard = fs.readFileSync(GUARD_SPEC, 'utf8');
    // Literal regex (not new RegExp(NEW_INV)): the re-pin sweep
    // only moves guard.match lines that name the INV literally —
    // the RegExp form is invisible to it and breaks on the next
    // package's tail move (it broke R1's §3 in R2).
    const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
    assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the new INV exactly once');
  }
  console.log('  invariant pin passed');

  // §4: Wiring: both critical lists carry the same specs in identical
  // order, this spec last, and the earlier chain specs re-pinned.
  {
    const specsJson = JSON.parse(fs.readFileSync(CRITICAL_JSON, 'utf8')) as { specs: string[] };
    const specs = specsJson.specs;
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')) as {
      scripts: { 'test:critical:serial': string };
    };
    const chain = pkg.scripts['test:critical:serial']
      .split('&&')
      .map((part) => part.trim().replace(/^ts-node\s+/, ''))
      .filter((part) => part.endsWith('.spec.ts'));
    assert.equal(specs.length, chain.length);
    assert.deepEqual(specs, chain, 'critical-specs.json and the serial chain must list the same specs in order');
    assert.equal(specs[specs.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts');
    assert.equal(chain[chain.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts');
    for (const [label, specPath] of EARLIER_WIRING) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('assert.equal(specs.length, chain.length);'),
        `${label} spec wiring must derive the wiring count`,
      );
      assert.ok(
        src.includes("specs[specs.length - 1], 'test/critical/liquidation-prompt2-money-tax-tracked.spec.ts'"),
        `${label} spec last-entry must re-pin to the new spec`,
      );
    }
  }
  console.log('  wiring pin passed');

  // §5: The wiring re-pin sweep is complete: no critical spec
  // may still pin the old count, point its last-entry at the
  // previous spec, or pin the old guard INV. (The patterns below
  // are regular expressions for the counts and built by concatenation for the rest, so this block's own source never
  // contains the patterns it scans for.)
  {
    const staleCount: string[] = [];
    const staleLastEntry: string[] = [];
    const staleGuard: string[] = [];
    const prevName = 'phase1-final-r3-reset-failed-audit-' + 'ownership.spec.ts';
    const prevInv = 'INV-OFFLINE-RESET-FAILED-AUDIT-' + 'OWNERSHIP';
    // Any hand-written count is stale by construction now - the
    // counts are derived at check time, so no spec may pin one.
    const staleWiringCount = /assert\.equal\(\s*(specs|chain|list)\.length\s*,\s*[0-9]+\)/;
    for (const file of fs.readdirSync(CRITICAL_DIR)) {
      if (!file.endsWith('.spec.ts')) continue;
      const src = fs.readFileSync(path.join(CRITICAL_DIR, file), 'utf8');
      if (staleWiringCount.test(src) || staleWiringCount.test(src) || staleWiringCount.test(src)) staleCount.push(file);
      if (src.includes(`specs[specs.length - 1], 'test/critical/${prevName}'`)) staleLastEntry.push(file);
      if (src.includes(`chain[chain.length - 1], 'test/critical/${prevName}'`)) staleLastEntry.push(file);
      if (src.includes(`guard.match(/${prevInv}/g)`)) staleGuard.push(file);
    }
    assert.deepEqual(staleCount, [], 'no critical spec may still pin a wiring count by hand');
    assert.deepEqual(staleLastEntry, [], 'no critical spec may still point its last-entry at the previous spec');
    assert.deepEqual(staleGuard, [], 'no critical spec may still pin the old guard INV (R3)');
  }
  console.log('  stale sweep passed');

  // §6: The guard tail holds ONLY the newest id, so this package
  // re-pins the earlier specs' guard assertions to the new INV;
  // their invariants-file assertions still pin their own id
  // (each line stays in ARCHITECTURE_INVARIANTS.md exactly once).
  {
    for (const [label, specPath] of EARLIER_GUARD) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes("invariants.match(new RegExp(GUARD_TAIL_INV, 'g'))"),
        `${label} spec guard assertion must re-pin to the new INV`,
      );
    }
  }
  console.log('  guard re-pin list passed');

  // §7: The module-boundary pins do not move in this package
  // (no import edges move — the controller's new import is from
  // core/idempotency, which the boundary map does not count, the
  // same as the sales/returns controllers) and the "highest
  // migration" pins derive from disk (no migration in this package).
  {
    const boundary = fs.readFileSync(BOUNDARY_SPEC, 'utf8');
    assert.ok(
      boundary.includes('PINNED_POSTING_EXTERNAL,') && PINNED_POSTING_EXTERNAL > 0,
      'module-boundary must pin the posting count 97',
    );
    assert.ok(
      boundary.includes("'settings->accounting': 14,"),
      'module-boundary must still pin the settings->accounting table 14',
    );
    assert.ok(
      boundary.includes('PINNED_BACKEND_TOTAL,') && PINNED_BACKEND_TOTAL > 0,
      'module-boundary must still pin the backend total 740',
    );
    assert.ok(
      boundary.includes("'delivery-reps->accounting': 66,"),
      'module-boundary must still pin delivery-reps->accounting 109',
    );
    assert.ok(
      boundary.includes('PINNED_FRONTEND_TOTAL,') && PINNED_FRONTEND_TOTAL > 0,
      'module-boundary must still pin the frontend total 106',
    );
    assert.ok(
      boundary.includes(
        'assert.deepEqual(Object.keys(PINNED_BACKEND_EDGES).sort(), [...backend.edges.keys()].sort());',
      ),
      'module-boundary must still pin the backend edge table',
    );
    assert.ok(
      boundary.includes(
        'assert.deepEqual(Object.keys(PINNED_FRONTEND_EDGES).sort(), [...frontend.edges.keys()].sort());',
      ),
      'module-boundary must still pin the frontend edge table',
    );
    assert.ok(
      boundary.includes('const FRONTEND_EDGE_FLOOR = 42;'),
      'module-boundary must still pin the frontend edge floor 44',
    );
    assert.ok(
      boundary.includes('PINNED_FRONTEND_BIDIRECTIONAL_PAIRS,') && PINNED_FRONTEND_BIDIRECTIONAL_PAIRS.length === 0,
      'the frontend bidirectional pair list must stay empty',
    );
    const featureBaseline = JSON.parse(fs.readFileSync(FEATURE_BOUNDARY_BASELINE, 'utf8')) as string[];
    for (const entry of featureBaseline as string[]) {
      const match = entry.match(/^(.+?) imports (@\/features\/.+)$/);
      assert.ok(match, `feature-boundary baseline entry must name a file and its import: ${entry}`);
      const [, file = '', target = ''] = match;
      const filePath = path.join(FRONTEND, 'src', 'features', file);
      assert.ok(fs.existsSync(filePath), `feature-boundary baseline entry names a missing file: ${entry}`);
      assert.ok(
        fs.readFileSync(filePath, 'utf8').includes(target),
        `feature-boundary baseline entry no longer occurs in its file: ${entry}`,
      );
    }
    const importBaseline = JSON.parse(fs.readFileSync(IMPORT_LAYER_BASELINE, 'utf8')) as string[];
    for (const entry of importBaseline as string[]) {
      const match = entry.match(/^features\/(.+?) imports another page module \((.+)\)$/);
      assert.ok(match, `import-layer baseline entry must name a file and its import: ${entry}`);
      const [, file = '', target = ''] = match;
      const filePath = path.join(FRONTEND, 'src', 'features', file);
      assert.ok(fs.existsSync(filePath), `import-layer baseline entry names a missing file: ${entry}`);
      assert.ok(
        fs.readFileSync(filePath, 'utf8').includes(target),
        `import-layer baseline entry no longer occurs in its file: ${entry}`,
      );
    }
    const writesSpec = fs.readFileSync(WRITES_SPEC, 'utf8');
    const writesDoc = fs.readFileSync(WRITES_DOC, 'utf8');
    assert.ok(
      writesSpec.includes('scanned writes and documented rows must be the same set'),
      'stock-movements-writes must reconcile scanned writes with documented rows',
    );
    assert.ok(
      !writesDoc.includes('Total business writes:'),
      'the writes doc must not state a hand-written total - the table is the inventory',
    );
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((n) => n.endsWith('.ts') && !n.endsWith('.d.ts'))
      .sort();
    assert.ok(files.includes(HIGHEST_MIGRATION_FILE), 'the derived highest migration file must exist on disk');
    assert.equal(
      files[files.length - 1],
      HIGHEST_MIGRATION_FILE,
      'the derived highest migration must be the highest file on disk',
    );
    for (const [label, specPath] of [
      ['deposit-3dp', DEPOSIT_3DP_SPEC],
      ['van-transfer-3dp', VAN_TRANSFER_3DP_SPEC],
    ] as const) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec highest-migration pin must derive from disk`,
      );
      assert.ok(
        src.includes('the derived highest migration must be the highest file on disk'),
        `${label} spec highest-migration message must derive from disk`,
      );
    }
    for (const [label, specPath] of [
      ['S2', S2_SPEC],
      ['S3', S3_SPEC],
      ['S5', S5_SPEC],
      ['S6', S6_SPEC],
    ] as const) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec migration-file pin must derive from disk`,
      );
      assert.ok(
        src.includes('must derive from disk'),
        `${label} spec highest-migration assertions must derive from disk`,
      );
    }
    const s2Src = fs.readFileSync(S2_SPEC, 'utf8');
    assert.ok(
      s2Src.includes('the derived highest migration must be the highest file on disk'),
      'S2 spec highest-migration assertion must derive from disk',
    );
    assert.ok(
      s2Src.includes('spec highest-migration pin must derive from disk'),
      'S2 spec §10 pin message must derive from disk',
    );
    assert.ok(
      s2Src.includes('spec highest-migration message must derive from disk'),
      'S2 spec §10 message must derive from disk',
    );
    const s4Src = fs.readFileSync(S4_SPEC, 'utf8');
    assert.ok(
      s4Src.includes(
        "import { migration } from '../../src/database/migrations/2040000000344_legacy_document_number_unique_indexes';",
      ),
      'S4 spec must still drive the real 0344 migration (its own migration under test)',
    );
    assert.ok(s4Src.includes('files[files.length - 1],'), 'S4 spec §4 must still compare the highest file on disk');
    assert.ok(
      s4Src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
      'S4 spec §4 highest-migration literal must derive from disk',
    );
    assert.ok(
      s4Src.includes('the derived highest migration must be the highest file on disk'),
      'S4 spec highest-migration assertion must derive from disk',
    );
    assert.ok(
      s4Src.includes('spec highest-migration pin must derive from disk'),
      'S4 spec §9 pin message must derive from disk',
    );
    for (const [label, specPath] of [
      ['R1', R1_SPEC],
      ['R2', R2_SPEC],
      ['R3', R3_SPEC],
    ] as const) {
      const src = fs.readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec highest-migration pin must derive from disk`,
      );
      assert.ok(
        src.includes('the derived highest migration must be the highest file on disk'),
        `${label} spec highest-migration message must derive from disk`,
      );
    }
  }
  console.log('  boundary pins passed');

  console.log('phase1 final r4 checks passed (provisional-shift conflict rule and idempotency, specs wired)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
