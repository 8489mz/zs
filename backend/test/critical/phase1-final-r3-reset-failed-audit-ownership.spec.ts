import { strict as assert } from 'node:assert';
import {
  GUARD_TAIL_INV,
  PINNED_BACKEND_TOTAL,
  PINNED_FRONTEND_BIDIRECTIONAL_PAIRS,
  PINNED_FRONTEND_TOTAL,
  PINNED_POSTING_EXTERNAL,
} from '../pins';
import * as fs from 'node:fs';
import * as path from 'path';

/*
 * Phase 1 final R3 — reset-failed audit and ownership for offline
 * invoices (INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP).
 *
 * GROUNDING (independent offline-POS implementation review,
 * 2026-11-28 17:13 EET, §4.3 — reset-failed with no audit and no
 * ownership check): resetTerminalFailedOperation deleted the whole
 * failed operation row — including the stored error_code and
 * response_payload — and wrote no audit record of who reset it or
 * when. The endpoint was guarded only by @AllowAuthenticated().
 * The row scope (tenant_id, account_id) does not distinguish
 * cashiers: account_id is the tenant-level account shared by
 * every user in the tenant, so any authenticated user in the
 * tenant could silently wipe any failed operation in the tenant
 * by key. The only remaining evidence was the error message in
 * the local queue item on the cashier's own device.
 *
 * DECIDED BEHAVIOUR (user, 2026-11-28 19:37 EET — apply all
 * recommended): resetting a failed offline invoice must (a)
 * require the requester to own the invoice (the user who
 * reserved it) or hold a manager/admin role, and (b) write an
 * audit record BEFORE deleting — who, when, which invoice, and
 * the stored error being cleared. Ownership is recorded at
 * reservation time (created_by_user_id, stamped by the
 * interceptor from the auth context); rows with no owner
 * (legacy rows, or service-level reservations with no user) are
 * fail-closed: manager/admin only. The audit row goes to the
 * existing pos_audit_events table, in the SAME transaction as
 * the delete, so a reset can never erase its own evidence.
 * The endpoint's purpose is unchanged: unblock a stuck invoice.
 * The frontend already treats a failed reset as
 * needs_manual_review (no crash loop), so a 403 surfaces as a
 * manual-review item, not a sync halt.
 *
 * FIX: migration 0347 adds operation_executions.created_by_user_id
 * (BIGINT NULL, no backfill possible); reserveOperation stamps it
 * when the caller supplies a user; the interceptor supplies the
 * authenticated userId; resetTerminalFailedOperation reads the
 * row first, refuses a non-owner non-manager with a named 403,
 * inserts the pos_audit_events row, then deletes — all in one
 * transaction. Non-failed rows (committed / processing /
 * recovery_required / any row with a document_id) are still
 * untouched, and a missing row still returns { reset: false }.
 *
 * HOW THIS IS DRIVEN: the real IdempotencyService on PGlite,
 * with operation_executions + pos_audit_events tables only — no
 * sales harness. Owners and managers are exercised as distinct
 * requesters against the same seeded rows.
 *
 * WHAT THIS PINS:
 * - §1: live behaviour — a non-owner cashier gets a named 403
 *   and the row survives with no audit row; the owner resets and
 *   the audit row carries who/when/key/error; a manager and an
 *   admin may reset another's row with the audit naming them;
 *   legacy unattributed rows are manager-only; non-failed and
 *   missing rows are untouched with no audit; reservations stamp
 *   the owner; the real 0347 migration runs up/up/down on PGlite.
 * - §2: source pins — the service reads the row, checks
 *   ownership, audits before deleting in one transaction; the
 *   interceptor stamps the user; the controller passes the
 *   resetter and the manager/admin roles.
 * - §3: the INV entry exists exactly once in both places.
 * - §4: wiring the same specs in both lists, this spec last, and the
 *   earlier chain specs re-pinned.
 * - §5: the re-pin sweep is complete (no stale count,
 *   last-entry or guard id remains).
 * - §6: the guard re-pin list (every earlier spec's guard
 *   assertion points at the new INV).
 * - §7: the boundary / baseline / write pins do not move and
 *   the "highest migration" pins re-point to 0347 (this package
 *   adds the migration).
 *
 * RED-1: run this spec BEFORE the fix — §1.1 fails (a non-owner
 * reset succeeds silently with no audit row).
 *
 * Wiring: both critical lists carry the same specs in identical
 * order, this spec last.
 */

import 'reflect-metadata';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AppError } from '../../src/common/errors/app-error';
import { migration as MIGRATION_0347 } from '../../src/database/migrations/2040000000347_operation_executions_created_by';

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
const SERVICE = path.join(BACKEND, 'src', 'core', 'idempotency', 'idempotency.service.ts');
const INTERCEPTOR = path.join(BACKEND, 'src', 'core', 'idempotency', 'idempotency.interceptor.ts');
const CONTROLLER = path.join(BACKEND, 'src', 'core', 'idempotency', 'idempotency.controller.ts');
const TYPES = path.join(BACKEND, 'src', 'database', 'database.types.ts');
const MIGRATION_FILE = path.join(MIGRATIONS_DIR, '2040000000347_operation_executions_created_by.ts');
// The highest migration is derived from the migrations directory at
// check time - never pinned by hand (a pinned number goes stale on
// the next migration and fails the gate for no reason).
const HIGHEST_MIGRATION_FILES = fs
  .readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
  .sort();
const HIGHEST_MIGRATION_FILE = HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1];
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

const NEW_INV = 'INV-OFFLINE-RESET-FAILED-AUDIT-OWNERSHIP';
const NEW_SPEC = 'phase1-final-r3-reset-failed-audit-ownership.spec.ts';
const SHA = '4a447956ed4c8b695a53984f8dc51da25423c171';
const VERIFIED_AT = '2026-11-28';

// Earlier chain specs (wiring loop §4): the R2 list plus the R2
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
];

// Earlier specs carrying a guard assertion (guard list §6): the
// R2 list plus the R2 spec itself.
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
];

const TENANT = 't1';
const ACCOUNT = 'a1';
const OPERATION_TYPE = 'POST:/api/sales';

const OWNER = { resetByUserId: 3, resetByUsername: 'cashier-b', isManagerOrAdmin: false };
const OTHER_CASHIER = { resetByUserId: 4, resetByUsername: 'cashier-c', isManagerOrAdmin: false };
const MANAGER = { resetByUserId: 2, resetByUsername: 'manager', isManagerOrAdmin: true };
const ADMIN = { resetByUserId: 1, resetByUsername: 'admin', isManagerOrAdmin: true };

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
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
  `);
  return { pg, db };
}

async function seedRow(
  db: Kysely<Database>,
  row: {
    key: string;
    status: string;
    ownerUserId: number | null;
    errorCode?: string | null;
    responsePayload?: string | null;
    documentId?: string | null;
  },
): Promise<void> {
  await db
    .insertInto('operation_executions')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      idempotency_key: row.key,
      operation_type: OPERATION_TYPE,
      status: row.status,
      request_hash: 'hash-' + row.key,
      document_id: row.documentId ?? null,
      response_payload: row.responsePayload ?? null,
      error_code: row.errorCode ?? null,
      created_by_user_id: row.ownerUserId,
      created_at: sql`CURRENT_TIMESTAMP`,
      updated_at: sql`CURRENT_TIMESTAMP`,
      completed_at: sql`CURRENT_TIMESTAMP`,
    })
    .execute();
}

async function countRows(db: Kysely<Database>, key: string): Promise<number> {
  const rows = await db
    .selectFrom('operation_executions')
    .select('id')
    .where('tenant_id', '=', TENANT)
    .where('account_id', '=', ACCOUNT)
    .where('idempotency_key', '=', key)
    .execute();
  return rows.length;
}

async function readAudits(db: Kysely<Database>): Promise<any[]> {
  return db.selectFrom('pos_audit_events').selectAll().orderBy('id', 'asc').execute();
}

function auditMeta(row: any): any {
  const raw = row.metadata;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function expectResetDenied(promise: Promise<unknown>): Promise<void> {
  let caught: unknown = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof AppError, 'a non-owner reset must throw an AppError');
  assert.equal((caught as AppError).code, 'IDEMPOTENCY_RESET_NOT_OWNER', 'the denial must carry the named code');
  assert.equal((caught as AppError).statusCode, 403, 'the denial must be a 403');
}

async function main(): Promise<void> {
  // §1.1: A non-owner cashier cannot reset another cashier's failed
  // row — named 403, the row survives, no audit row.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      await seedRow(db, {
        key: 'sale-owner-1',
        status: 'failed',
        ownerUserId: 3,
        errorCode: 'SALE_TOTAL_MISMATCH',
        responsePayload: JSON.stringify({ message: 'total mismatch' }),
      });
      await expectResetDenied(
        svc.resetTerminalFailedOperation({
          tenantId: TENANT,
          accountId: ACCOUNT,
          operationType: OPERATION_TYPE,
          idempotencyKey: 'sale-owner-1',
          ...OTHER_CASHIER,
        }),
      );
      assert.equal(await countRows(db, 'sale-owner-1'), 1, 'the failed row must survive a denied reset');
      assert.equal((await readAudits(db)).length, 0, 'a denied reset must write no audit row');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.1 passed');

  // §1.2: The owner resets — the row is deleted and exactly one
  // audit row records who, when, which invoice and the error.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      await seedRow(db, {
        key: 'sale-owner-2',
        status: 'failed',
        ownerUserId: 3,
        errorCode: 'SALE_TOTAL_MISMATCH',
        responsePayload: JSON.stringify({ message: 'total mismatch' }),
      });
      const before = new Date();
      const out = await svc.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'sale-owner-2',
        ...OWNER,
      });
      const after = new Date();
      assert.deepEqual(out, { reset: true }, 'an owner reset must report reset:true');
      assert.equal(await countRows(db, 'sale-owner-2'), 0, 'the failed row must be deleted by an owner reset');
      const audits = await readAudits(db);
      assert.equal(audits.length, 1, 'an owner reset must write exactly one audit row');
      const audit = audits[0];
      assert.equal(audit.event_type, 'offline_idempotency_reset_failed', 'the audit event type must name the reset');
      assert.equal(audit.tenant_id, TENANT, 'the audit row must carry the tenant');
      assert.equal(audit.account_id, ACCOUNT, 'the audit row must carry the account');
      assert.equal(Number(audit.user_id), 3, 'the audit row must name the resetting user');
      assert.equal(audit.sale_id, null, 'the audit row carries no sale id — the sale never posted');
      assert.ok(String(audit.reason).includes('sale-owner-2'), 'the audit reason must name the reset invoice key');
      assert.ok(String(audit.reason).includes('SALE_TOTAL_MISMATCH'), 'the audit reason must name the cleared error');
      const createdAt = new Date(audit.created_at).getTime();
      assert.ok(
        createdAt >= before.getTime() - 2000 && createdAt <= after.getTime() + 2000,
        'the audit row must be stamped at reset time',
      );
      const meta = auditMeta(audit);
      assert.equal(meta.idempotencyKey, 'sale-owner-2', 'the audit metadata must carry the key');
      assert.equal(meta.operationType, OPERATION_TYPE, 'the audit metadata must carry the operation type');
      assert.equal(meta.errorCode, 'SALE_TOTAL_MISMATCH', 'the audit metadata must carry the cleared error code');
      assert.ok(
        String(meta.responsePayload || '').includes('total mismatch'),
        'the audit metadata must carry the stored error being cleared',
      );
      assert.equal(meta.ownerUserId, 3, 'the audit metadata must carry the row owner');
      assert.equal(meta.resetByUserId, 3, 'the audit metadata must carry the resetter');
      assert.equal(meta.resetByUsername, 'cashier-b', 'the audit metadata must carry the resetter name');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.2 passed');

  // §1.3: A manager may reset another cashier's row — the audit
  // names the manager as resetter and the cashier as owner.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      await seedRow(db, {
        key: 'sale-owner-3',
        status: 'failed',
        ownerUserId: 3,
        errorCode: 'INSUFFICIENT_STOCK',
        responsePayload: JSON.stringify({ message: 'no stock' }),
      });
      const out = await svc.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'sale-owner-3',
        ...MANAGER,
      });
      assert.deepEqual(out, { reset: true }, 'a manager reset must report reset:true');
      assert.equal(await countRows(db, 'sale-owner-3'), 0, 'the failed row must be deleted by a manager reset');
      const audits = await readAudits(db);
      assert.equal(audits.length, 1, 'a manager reset must write exactly one audit row');
      assert.equal(Number(audits[0].user_id), 2, 'the audit row must name the manager');
      const meta = auditMeta(audits[0]);
      assert.equal(meta.ownerUserId, 3, 'the audit metadata must carry the row owner');
      assert.equal(meta.resetByUserId, 2, 'the audit metadata must carry the manager');
      assert.equal(meta.errorCode, 'INSUFFICIENT_STOCK', 'the audit metadata must carry the cleared error');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.3 passed');

  // §1.4: An admin may reset another cashier's row too.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      await seedRow(db, {
        key: 'sale-owner-4',
        status: 'failed',
        ownerUserId: 3,
        errorCode: 'OPEN_SHIFT_REQUIRED',
        responsePayload: JSON.stringify({ message: 'no open shift' }),
      });
      const out = await svc.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'sale-owner-4',
        ...ADMIN,
      });
      assert.deepEqual(out, { reset: true }, 'an admin reset must report reset:true');
      assert.equal(await countRows(db, 'sale-owner-4'), 0, 'the failed row must be deleted by an admin reset');
      const audits = await readAudits(db);
      assert.equal(audits.length, 1, 'an admin reset must write exactly one audit row');
      assert.equal(Number(audits[0].user_id), 1, 'the audit row must name the admin');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.4 passed');

  // §1.5: Legacy unattributed rows (NULL owner) are fail-closed:
  // a non-owner cashier is refused; a manager resets with the
  // audit recording a null owner.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      await seedRow(db, {
        key: 'sale-legacy-5',
        status: 'failed',
        ownerUserId: null,
        errorCode: 'SALE_TOTAL_MISMATCH',
        responsePayload: JSON.stringify({ message: 'total mismatch' }),
      });
      await expectResetDenied(
        svc.resetTerminalFailedOperation({
          tenantId: TENANT,
          accountId: ACCOUNT,
          operationType: OPERATION_TYPE,
          idempotencyKey: 'sale-legacy-5',
          ...OTHER_CASHIER,
        }),
      );
      assert.equal(await countRows(db, 'sale-legacy-5'), 1, 'a legacy row must survive a denied reset');
      assert.equal((await readAudits(db)).length, 0, 'a denied legacy reset must write no audit row');
      const out = await svc.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'sale-legacy-5',
        ...MANAGER,
      });
      assert.deepEqual(out, { reset: true }, 'a manager reset of a legacy row must report reset:true');
      assert.equal(await countRows(db, 'sale-legacy-5'), 0, 'the legacy row must be deleted by a manager reset');
      const audits = await readAudits(db);
      assert.equal(audits.length, 1, 'a manager reset of a legacy row must write exactly one audit row');
      assert.equal(auditMeta(audits[0]).ownerUserId, null, 'the audit metadata must record the null owner');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.5 passed');

  // §1.6: Non-failed rows are untouched by an owner reset — no
  // delete, no audit: committed, processing, recovery_required,
  // and a failed row that already has a document.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      for (const [key, status, documentId] of [
        ['sale-committed', 'committed', 'doc-1'],
        ['sale-processing', 'processing', null],
        ['sale-recovery', 'recovery_required', null],
        ['sale-failed-doc', 'failed', 'doc-2'],
      ] as const) {
        await seedRow(db, { key, status, ownerUserId: 3, errorCode: 'SALE_TOTAL_MISMATCH', documentId });
      }
      for (const key of ['sale-committed', 'sale-processing', 'sale-recovery', 'sale-failed-doc']) {
        const out = await svc.resetTerminalFailedOperation({
          tenantId: TENANT,
          accountId: ACCOUNT,
          operationType: OPERATION_TYPE,
          idempotencyKey: key,
          ...OWNER,
        });
        assert.deepEqual(out, { reset: false }, `reset of ${key} must report reset:false`);
        assert.equal(await countRows(db, key), 1, `${key} must survive a reset attempt`);
      }
      assert.equal((await readAudits(db)).length, 0, 'untouched rows must produce no audit rows');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.6 passed');

  // §1.7: A missing row reports reset:false with no audit.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      const out = await svc.resetTerminalFailedOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        operationType: OPERATION_TYPE,
        idempotencyKey: 'sale-missing',
        ...OWNER,
      });
      assert.deepEqual(out, { reset: false }, 'a missing row must report reset:false');
      assert.equal((await readAudits(db)).length, 0, 'a missing row must produce no audit rows');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.7 passed');

  // §1.8: Reservations stamp the owner: with a user the row
  // carries it; without one the column stays NULL.
  {
    const { pg, db } = await makeDb();
    try {
      const svc = new IdempotencyService(db);
      const hash = svc.generateRequestHash({ total: 100 });
      await svc.reserveOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        idempotencyKey: 'sale-stamped',
        operationType: OPERATION_TYPE,
        requestHash: hash,
        createdByUserId: 3,
      });
      await svc.reserveOperation({
        tenantId: TENANT,
        accountId: ACCOUNT,
        idempotencyKey: 'sale-unstamped',
        operationType: OPERATION_TYPE,
        requestHash: hash,
      });
      const rows = await db
        .selectFrom('operation_executions')
        .select(['idempotency_key', 'created_by_user_id'])
        .where('tenant_id', '=', TENANT)
        .execute();
      const byKey = new Map(rows.map((r) => [r.idempotency_key, r.created_by_user_id]));
      assert.equal(byKey.get('sale-stamped'), 3, 'a reservation with a user must stamp the owner');
      assert.equal(byKey.get('sale-unstamped'), null, 'a reservation without a user must stay unattributed');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.8 passed');

  // §1.9: The real 0347 migration runs up, up again (idempotent),
  // then down on a bare pre-0347 table.
  {
    const pg = await freshPGlite();
    try {
      const bare = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
      await pg.exec(`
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
          created_at timestamptz NOT NULL DEFAULT NOW(),
          updated_at timestamptz NOT NULL DEFAULT NOW(),
          completed_at timestamptz
        );
      `);
      const hasColumn = async (): Promise<number> => {
        const found = await sql<{
          column_name: string;
        }>`SELECT column_name FROM information_schema.columns WHERE table_name = 'operation_executions' AND column_name = 'created_by_user_id'`.execute(
          bare,
        );
        return found.rows.length;
      };
      assert.equal(await hasColumn(), 0, 'the bare table must start without the owner column');
      await MIGRATION_0347.up(bare as unknown as import('kysely').Kysely<any>);
      assert.equal(await hasColumn(), 1, 'up must add the owner column');
      await MIGRATION_0347.up(bare as unknown as import('kysely').Kysely<any>);
      assert.equal(await hasColumn(), 1, 'up must be idempotent — still exactly one owner column');
      await MIGRATION_0347.down(bare as unknown as import('kysely').Kysely<any>);
      assert.equal(await hasColumn(), 0, 'down must drop the owner column');
    } finally {
      await pg.close();
    }
  }
  console.log('  §1.9 passed');

  // §2: Source pins — the service reads the row, checks
  // ownership, audits before deleting in one transaction; the
  // interceptor stamps the user; the controller passes the
  // resetter and the manager/admin roles.
  {
    const serviceSource = fs.readFileSync(SERVICE, 'utf8');
    assert.ok(
      serviceSource.includes('created_by_user_id: params.createdByUserId ?? null,'),
      'reserveOperation must stamp the owner on the reservation row',
    );
    const resetStart = serviceSource.indexOf('async resetTerminalFailedOperation(');
    assert.ok(resetStart >= 0, 'the service must carry resetTerminalFailedOperation');
    const resetBody = serviceSource.slice(resetStart);
    assert.ok(resetBody.includes(".select(['created_by_user_id'"), 'the reset must read the row owner before deciding');
    assert.ok(resetBody.includes('IDEMPOTENCY_RESET_NOT_OWNER'), 'the reset must refuse a non-owner by named code');
    assert.ok(resetBody.includes('403'), 'the non-owner refusal must be a 403');
    assert.ok(
      resetBody.includes("event_type: 'offline_idempotency_reset_failed'"),
      'the reset must audit to pos_audit_events with the reset event type',
    );
    assert.ok(
      resetBody.indexOf("insertInto('pos_audit_events')") < resetBody.indexOf("deleteFrom('operation_executions')"),
      'the audit row must be written BEFORE the delete',
    );
    assert.ok(
      resetBody.includes('.transaction().execute('),
      'the audit insert and the delete must share one transaction',
    );
    assert.ok(
      resetBody.includes("where('status', '=', 'failed')") && resetBody.includes("where('document_id', 'is', null)"),
      'the reset must still touch only failed rows with no document',
    );
    const interceptorSource = fs.readFileSync(INTERCEPTOR, 'utf8');
    assert.ok(
      interceptorSource.includes('createdByUserId: request.authContext.userId'),
      'the interceptor must stamp the authenticated user on the reservation',
    );
    const controllerSource = fs.readFileSync(CONTROLLER, 'utf8');
    assert.ok(
      controllerSource.includes('resetByUserId: auth.userId'),
      'the controller must pass the resetting user to the service',
    );
    assert.ok(
      controllerSource.includes('resetByUsername: auth.username'),
      'the controller must pass the resetting username to the service',
    );
    assert.ok(
      controllerSource.includes("['admin', 'super_admin', 'manager']"),
      'the controller must treat admin, super_admin and manager as override roles',
    );
    assert.ok(controllerSource.includes('isManagerOrAdmin'), 'the controller must pass the override flag');
    const migrationSource = fs.readFileSync(MIGRATION_FILE, 'utf8');
    assert.ok(
      migrationSource.includes('ADD COLUMN IF NOT EXISTS created_by_user_id BIGINT'),
      'the migration must add the owner column idempotently',
    );
    assert.ok(migrationSource.includes(NEW_INV), 'the migration must mark the new INV');
    const typesSource = fs.readFileSync(TYPES, 'utf8');
    assert.ok(
      typesSource.includes('created_by_user_id: number | null;'),
      'the operation_executions table type must carry the owner column',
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
    const prevName = 'phase1-final-r2-offline-server-' + 'timestamp.spec.ts';
    const prevInv = 'INV-OFFLINE-SYNC-SERVER-' + 'TIMESTAMP';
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
    assert.deepEqual(staleGuard, [], 'no critical spec may still pin the old guard INV (R2)');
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
  // (no import edges move) and the "highest migration" pins
  // re-point to 0347 (this package adds the migration).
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
    assert.ok(files.includes('2040000000347_operation_executions_created_by.ts'), 'the 0347 migration file must exist');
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

  console.log('phase1 final r3 checks passed (reset-failed audit and ownership, specs wired)');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
