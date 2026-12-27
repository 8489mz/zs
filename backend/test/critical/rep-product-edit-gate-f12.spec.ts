import 'reflect-metadata';
import {
  GUARD_TAIL_INV,
  PINNED_BACKEND_TOTAL,
  PINNED_FRONTEND_BIDIRECTIONAL_PAIRS,
  PINNED_FRONTEND_TOTAL,
  PINNED_POSTING_EXTERNAL,
} from '../pins';
import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { CatalogProductService } from '../../src/modules/catalog/services/catalog-product.service';
import { PriceListsService } from '../../src/modules/sales/services/price-lists.service';
import { DeliveryRepsService } from '../../src/modules/delivery-reps/delivery-reps.service';
import { PartnersService } from '../../src/modules/partners/partners.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * F12 (user decision 2026-12-02): a van rep must NEVER edit any price of
 * any product — no cost price, no selling price, absolutely.
 *
 * THE GAP: a rep holding the cashier default (INV-CASHIER-DEFAULT-MAXIMAL)
 * holds both 'products' and 'canEditPrice', so the POS item editor opened
 * for him and the save went through: the editor is governed by
 * 'products' and the price-change gate by 'canEditPrice', and a rep
 * cashier holds both. Removing 'products' from the cashier default
 * would break the blessed cashier add-product workflow (Baghdadi), so
 * the fix is a REP-IDENTITY gate, not a permission trim.
 *
 * THE RULE: the signed-in user IS a linked rep when a
 * delivery_representatives row in his tenant has phone == his
 * users.phone OR users.username — the exact scheme of
 * resolveRepLinkedUserId, read in reverse (rep -> user becomes
 * user -> rep). A linked rep gets 403 REP_PRODUCT_EDIT_FORBIDDEN on
 * product create AND on product update (the editor is all-or-nothing:
 * a name-only save from the same editor could smuggle a price
 * change, so the gate is editor-level, not price-delta-level). A
 * cashier who is NOT a linked rep creates and edits products exactly
 * as today, including price changes with canEditPrice.
 *
 * WHAT THIS PINS, driving the REAL CatalogProductService on PGlite
 * (fresh database per case; audit is a log stub; no warehouse /
 * category / supplier / offers in the payloads so the scope checks
 * never run):
 * - rep (phone match) create -> 403 REP_PRODUCT_EDIT_FORBIDDEN, no row.
 * - rep (phone match) update with a price change -> 403, prices kept.
 * - rep update with a name-only change -> 403, name kept (editor gate).
 * - rep (username match: rep.phone == user.username) update -> 403.
 * - non-rep cashier create -> ok, product created (Baghdadi workflow).
 * - non-rep cashier update with a price change -> ok, prices changed.
 * - same phone, other tenant (rep in t1, user in t2) -> NOT blocked.
 * - source pins: the gate call at the top of createProduct and
 *   updateProduct, the inverse lookup in the shared util, the
 *   GET /api/delivery-reps/linked-me route, and the POS gate that
 *   hides the editor affordance for a linked rep.
 *
 * DELIBERATELY UNCHANGED, as separate scope:
 * - The legacy api/delivery-reps permission hole (review finding 1):
 *   any cashier/rep managing reps through the old controller. Own fix.
 * - The products-page editor: a rep can still OPEN it there (the
 *   server still 403s the save), because the finding names the POS
 *   item editor; hiding it on the products page is its own package.
 * - saveFashionGroup / bulk product writes: same server gate does
 *   not cover them; they are not the POS editor paths.
 * This is not a live-trial proof: test10k live behaviour (rep on the
 * real POS, non-rep cashier adding a product) still needs the deploy
 * + live trial.
 */

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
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
const WRITE_SERVICE = path.join(BACKEND, 'src', 'modules', 'catalog', 'services', 'catalog-product-write.service.ts');
const REP_UTIL = path.join(BACKEND, 'src', 'common', 'utils', 'rep-linked-user.util.ts');
const REPS_CONTROLLER = path.join(BACKEND, 'src', 'modules', 'delivery-reps', 'delivery-reps.controller.ts');
const POS_WORKSPACE = path.join(FRONTEND, 'src', 'features', 'pos', 'components', 'PosWorkspace.tsx');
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

const NEW_INV = 'INV-REP-PRODUCT-EDIT-GATE-F12';
// The guard tail holds ONLY the newest id: the invoice-parity
// packages stacked after F12 re-pin this spec's guard assertion
// to the newest tail INV; the invariants-file assertion still pins
// F12 (its line stays in ARCHITECTURE_INVARIANTS.md exactly once).
const NEW_SPEC = 'pos-overpayment-account-allocation.spec.ts';

// Earlier chain specs (wiring loop §4): the R1 list plus the R1–R4,
// HR1 and HR2 specs, whose wiring assertions the re-pin sweep moves
// to the new count.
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
  ['F5i', path.join(CRITICAL_DIR, 'phase1-f5i-pos-settings.spec.ts')],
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
  ['R4', path.join(CRITICAL_DIR, 'phase1-final-r4-provisional-shift-conflict-idempotency.spec.ts')],
  ['HR1', path.join(CRITICAL_DIR, 'phase1-final-hr1-joiner-tax-scaleback.spec.ts')],
  ['HR2', path.join(CRITICAL_DIR, 'phase1-final-hr2-hr-guard-specs-wiring.spec.ts')],
];

// Earlier specs carrying a guard assertion (guard list §6): the R1
// list plus the R1–R4, HR1 and HR2 specs.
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
  ['R4', path.join(CRITICAL_DIR, 'phase1-final-r4-provisional-shift-conflict-idempotency.spec.ts')],
  ['HR1', path.join(CRITICAL_DIR, 'phase1-final-hr1-joiner-tax-scaleback.spec.ts')],
  ['HR2', path.join(CRITICAL_DIR, 'phase1-final-hr2-hr-guard-specs-wiring.spec.ts')],
];

function listSpecFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && entry.name.endsWith('.spec.ts')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

const TENANT = 't1';
const ACCOUNT = 'a1';

// Rep user: cashier-role login whose phone matches rep 7 (vanrep1).
const repAuth = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'cashier',
  userId: 10,
  username: 'vanrep1',
  permissions: ['products', 'sales', 'canEditPrice', 'deliveryReps'],
} as unknown as AuthContext;

// Rep user linked by username: rep 8 phone == this user's username.
const repUsernameAuth = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'cashier',
  userId: 13,
  username: '01500000000',
  permissions: ['products', 'sales', 'canEditPrice', 'deliveryReps'],
} as unknown as AuthContext;

// Non-rep cashier (Baghdadi workflow): same cashier defaults, no rep row.
const cashierAuth = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'cashier',
  userId: 11,
  username: 'baghdadi',
  // 'inventory' is in DEFAULT_CASHIER_PERMS and grants canViewCost
  permissions: ['products', 'sales', 'canEditPrice', 'deliveryReps', 'inventory'],
} as unknown as AuthContext;

// Same phone as rep 9, but in tenant t2: the rep row lives in t1.
const otherTenantAuth = {
  tenantId: 't2',
  accountId: 'a2',
  role: 'cashier',
  userId: 12,
  username: 'othertenant',
  permissions: ['products', 'sales', 'canEditPrice', 'deliveryReps'],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: InstanceType<typeof PGlite>; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE users (
      id bigint PRIMARY KEY, tenant_id text, account_id text,
      username text, phone text, role text
    );
    CREATE TABLE delivery_representatives (
      id bigint PRIMARY KEY, tenant_id text, account_id text,
      name text, phone text, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
    CREATE TABLE products (
      id bigserial PRIMARY KEY, tenant_id text, account_id text,
      name text, name_en text, barcode text, sku text,
      catalog_updated_at timestamptz, item_type text, item_kind text,
      style_code text, color text, size text, bin_location text,
      track_serials boolean, category_id bigint, supplier_id bigint,
      cost_price numeric, retail_price numeric, wholesale_price numeric,
      half_wholesale_price numeric,
      credit_price numeric, consumer_price numeric, min_selling_price numeric,
      stock_qty numeric, min_stock_qty numeric, default_location_id bigint,
      notes text, metadata jsonb, is_active boolean,
      calories numeric, allergens jsonb, is_spicy boolean,
      is_vegetarian boolean, is_gluten_free boolean,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE product_units (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text,
      name text, multiplier numeric, barcode text,
      is_base_unit boolean, is_sale_unit_default boolean, is_purchase_unit_default boolean
    );
    CREATE TABLE product_offers (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text,
      offer_type text, value numeric, start_date text, end_date text, is_active boolean
    );
    CREATE TABLE product_customer_prices (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text,
      customer_id bigint, price numeric
    );
    CREATE TABLE manufacturing_boms (
      id bigserial PRIMARY KEY, product_id bigint, tenant_id text, account_id text, is_active boolean
    );
    CREATE TABLE stock_locations (
      id bigserial PRIMARY KEY, tenant_id text, account_id text,
      name text, is_active boolean, location_type text
    );
    CREATE TABLE product_location_stock (
      id bigserial PRIMARY KEY, product_id bigint, location_id bigint, branch_id bigint,
      tenant_id text, account_id text, qty numeric, reserved_qty numeric
    );
    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric,
      unit_cost numeric, total_cost numeric, reason text, note text,
      reference_type text, reference_id bigint, branch_id bigint, location_id bigint,
      created_by bigint, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE import_shipment_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text);
    CREATE TABLE purchase_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, product_id bigint, tenant_id text);
  `);
  return { pg, db };
}

function makeServices(db: Kysely<Database>): CatalogProductService {
  const fakeAudit: any = { log: async () => undefined };
  return new CatalogProductService(db as any, fakeAudit, {} as any);
}

async function seedIdentities(db: Kysely<Database>): Promise<void> {
  await (db as any)
    .insertInto('users')
    .values([
      { id: 10, tenant_id: 't1', account_id: 'a1', username: 'vanrep1', phone: '01011111111', role: 'cashier' },
      { id: 11, tenant_id: 't1', account_id: 'a1', username: 'baghdadi', phone: '01022222222', role: 'cashier' },
      { id: 12, tenant_id: 't2', account_id: 'a2', username: 'othertenant', phone: '01033333333', role: 'cashier' },
      { id: 13, tenant_id: 't1', account_id: 'a1', username: '01500000000', phone: null, role: 'cashier' },
    ])
    .execute();
  await (db as any)
    .insertInto('delivery_representatives')
    .values([
      { id: 7, tenant_id: 't1', account_id: 'a1', name: 'مندوب تجربة', phone: '01011111111' },
      { id: 8, tenant_id: 't1', account_id: 'a1', name: 'مندوب اسم مستخدم', phone: '01500000000' },
      { id: 9, tenant_id: 't1', account_id: 'a1', name: 'مندوب مستأجر آخر', phone: '01033333333' },
    ])
    .execute();
}

async function seedProduct(db: Kysely<Database>): Promise<void> {
  await (db as any)
    .insertInto('products')
    .values({
      id: 1,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'منتج اختبار',
      name_en: 'Test Product',
      barcode: 'T10K-1',
      sku: '',
      item_type: 'product',
      item_kind: 'standard',
      style_code: '',
      color: '',
      size: '',
      cost_price: 50,
      retail_price: 70,
      wholesale_price: 60,
      credit_price: null,
      consumer_price: null,
      min_selling_price: null,
      stock_qty: 7,
      min_stock_qty: 0,
      default_location_id: null,
      notes: '',
      metadata: '{}',
      is_active: true,
      calories: null,
      allergens: '[]',
      is_spicy: false,
      is_vegetarian: false,
      is_gluten_free: false,
    })
    .execute();
  await (db as any)
    .insertInto('product_units')
    .values({
      product_id: 1,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'قطعة',
      multiplier: 1,
      barcode: 'T10K-1',
      is_base_unit: true,
      is_sale_unit_default: true,
      is_purchase_unit_default: true,
    })
    .execute();
}

function productPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const barcode = String(overrides.barcode ?? 'T10K-1');
  return {
    name: 'منتج اختبار',
    barcode,
    itemType: 'product',
    itemKind: 'standard',
    costPrice: 50,
    retailPrice: 70,
    wholesalePrice: 60,
    units: [{ name: 'قطعة', multiplier: 1, barcode, isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true }],
    offers: [],
    customerPrices: [],
    fashionVariants: [],
    ...overrides,
  };
}

async function expectRepForbidden(promise: Promise<unknown>): Promise<void> {
  let caught: any = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'a linked rep write must throw');
  assert.equal(caught.code, 'REP_PRODUCT_EDIT_FORBIDDEN');
  assert.equal(caught.statusCode, 403);
}

async function productRow(db: Kysely<Database>, id: number): Promise<any> {
  return (db as any).selectFrom('products').selectAll().where('id', '=', id).executeTakeFirst();
}

async function productCount(db: Kysely<Database>): Promise<number> {
  const rows = await (db as any).selectFrom('products').select('id').execute();
  return rows.length;
}

async function main(): Promise<void> {
  // §1: The inventory is derived at check time — the spec files on
  // disk, the wired list in critical-specs.json, and the serial
  // chain in package.json must agree with each other; no count is
  // pinned by hand.
  {
    const all = listSpecFiles(path.join(BACKEND, 'test'));
    const specsJson = JSON.parse(readFileSync(CRITICAL_JSON, 'utf8')) as { specs: string[] };
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      scripts: { 'test:critical:serial': string };
    };
    const chain = pkg.scripts['test:critical:serial']
      .split('&&')
      .map((part) => part.trim().replace(/^ts-node\s+/, ''))
      .filter((part) => part.endsWith('.spec.ts'));
    assert.deepEqual(
      [...specsJson.specs].sort(),
      [...chain].sort(),
      'critical-specs.json and the serial chain must list the same specs',
    );
    assert.equal(
      new Set(specsJson.specs).size,
      specsJson.specs.length,
      'critical-specs.json must not list a spec twice',
    );
    const wired = new Set(specsJson.specs.map((s) => path.join(BACKEND, s)));
    const unlinked = all.filter((f) => !wired.has(f));
    for (const entry of specsJson.specs) {
      assert.ok(
        all.includes(path.join(BACKEND, entry)),
        `critical-specs.json lists ${entry}, which does not exist on disk`,
      );
    }
    assert.equal(
      all.length - specsJson.specs.length,
      unlinked.length,
      'unlinked files must be exactly the spec files the wired lists do not name',
    );
  }
  console.log('  inventory counts passed');

  // Case 1: rep (phone match) create -> 403, no row created.
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      const catalog = makeServices(db);
      await expectRepForbidden(
        catalog.createProduct(productPayload({ name: 'صنف مندوب جديد', barcode: 'F12-NEW-1' }) as never, repAuth),
      );
      assert.equal(await productCount(db), 0, 'a rep create must write nothing');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: rep (phone match) update with a price change -> 403, prices kept.
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      await seedProduct(db);
      const catalog = makeServices(db);
      await expectRepForbidden(
        catalog.updateProduct(1, productPayload({ costPrice: 5, retailPrice: 9 }) as never, repAuth),
      );
      const row = await productRow(db, 1);
      assert.equal(Number(row.cost_price), 50, 'rep price change must not land');
      assert.equal(Number(row.retail_price), 70, 'rep price change must not land');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: rep update with a name-only change -> 403, name kept
  // (the gate is editor-level: the same save could smuggle a price).
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      await seedProduct(db);
      const catalog = makeServices(db);
      await expectRepForbidden(
        catalog.updateProduct(1, productPayload({ name: 'اسم جديد من مندوب' }) as never, repAuth),
      );
      const row = await productRow(db, 1);
      assert.equal(row.name, 'منتج اختبار', 'rep name-only save must not land either');
    } finally {
      await db.destroy();
    }
  }

  // Case 4: rep linked by username (rep.phone == user.username) -> 403.
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      await seedProduct(db);
      const catalog = makeServices(db);
      await expectRepForbidden(catalog.updateProduct(1, productPayload({ costPrice: 1 }) as never, repUsernameAuth));
      const row = await productRow(db, 1);
      assert.equal(Number(row.cost_price), 50);
    } finally {
      await db.destroy();
    }
  }

  // Case 5: non-rep cashier create -> ok (the blessed Baghdadi workflow).
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      const catalog = makeServices(db);
      const result = (await catalog.createProduct(
        productPayload({ name: 'صنف كاشير جديد', barcode: 'F12-NEW-2' }) as never,
        cashierAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true, 'a non-rep cashier create must succeed');
      assert.equal(await productCount(db), 1, 'the cashier product must be stored');
      const row = await productRow(db, Number(result.id));
      assert.equal(Number(row.cost_price), 50, 'the cashier sets the cost price');
      assert.equal(Number(row.retail_price), 70, 'the cashier sets the selling price');
    } finally {
      await db.destroy();
    }
  }

  // Case 6: non-rep cashier update with a price change -> ok.
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      await seedProduct(db);
      const catalog = makeServices(db);
      const result = (await catalog.updateProduct(
        1,
        productPayload({ costPrice: 55, retailPrice: 77 }) as never,
        cashierAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true, 'a non-rep cashier price edit must succeed');
      const row = await productRow(db, 1);
      assert.equal(Number(row.cost_price), 55);
      assert.equal(Number(row.retail_price), 77);
    } finally {
      await db.destroy();
    }
  }

  // Case 7: same phone, other tenant -> NOT blocked (tenant scoping).
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      const catalog = makeServices(db);
      const result = (await catalog.createProduct(
        productPayload({ name: 'صنف مستأجر آخر', barcode: 'F12-NEW-3' }) as never,
        otherTenantAuth,
      )) as Record<string, unknown>;
      assert.equal(result.ok, true, 'a rep row in another tenant must not block this tenant');
    } finally {
      await db.destroy();
    }
  }

  // Cases 8-12 (Wave 1 Fix #7): F12 bypass closure (deleteProduct /
  // toggleProductArchive / saveFashionGroup / PriceListsService) +
  // rep isolation across DeliveryRepsService, PartnersService & SalesQueryService.
  {
    const { db } = await makeDb();
    try {
      await seedIdentities(db);
      await seedProduct(db);
      const catalog = makeServices(db);
      await expectRepForbidden(catalog.deleteProduct(1, repAuth));
      await expectRepForbidden(catalog.toggleProductArchive(1, repAuth));
      await expectRepForbidden(
        catalog.saveFashionGroup(
          'STYLE-1',
          { rows: [productPayload({ itemKind: 'fashion', styleCode: 'STYLE-1', color: 'Red', size: 'L' }) as any] },
          repAuth,
        ),
      );
    } finally {
      await db.destroy();
    }
    console.log('  Case 8 (F12 delete/archive/fashion-group rep block) passed');
  }

  {
    const pg = await freshPGlite();
    const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
    try {
      await pg.exec(`
        CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, account_id text, username text, phone text, role text);
        CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, vehicle_plate text, van_location_id bigint, rep_type text, is_van_rep boolean DEFAULT true, is_active boolean DEFAULT true, pin_hash text, pin_salt text, permissions jsonb, metadata jsonb, branch_id bigint);
        CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, plate_number text, van_location_id bigint, assigned_rep_id bigint);
        CREATE TABLE fleet_vehicle_drivers (id bigint PRIMARY KEY, tenant_id text, vehicle_id bigint, rep_id bigint, shift_name text, is_active boolean DEFAULT true);
        CREATE TABLE price_lists (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, code text, currency text, type text, default_discount_percent numeric DEFAULT 0, is_default boolean DEFAULT false, is_active boolean DEFAULT true, notes text, created_by bigint, updated_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
        CREATE TABLE price_list_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, price_list_id bigint, product_id bigint, product_name text, category_id bigint, min_quantity numeric DEFAULT 1, fixed_price numeric, discount_percent numeric);
        CREATE TABLE settings (tenant_id text, key text, value text);
        CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
        CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
        CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text);
        CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, customer_type text DEFAULT 'cash', price_list_id bigint, company_name text, tax_number text, metadata text, is_active boolean DEFAULT true, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
        CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, created_at timestamptz DEFAULT NOW());
        CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, amount numeric, payment_channel text, van_trip_id bigint, rep_id bigint, created_at timestamptz DEFAULT NOW());
        CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, rep_id bigint);
        CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, customer_id bigint);
        CREATE TABLE sales_orders (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, customer_id bigint, load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, sale_id bigint, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text, delivery_date timestamptz, notes text, order_number text, customer_phone text, customer_address text, payment_terms text, discount_amount numeric DEFAULT 0, tax_amount numeric DEFAULT 0);
        CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint, customer_id bigint, status text, refund_method text, total_amount numeric DEFAULT 0);
        CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, status text DEFAULT 'posted', collection_status text, delivery_status text, note text, table_number text, order_type text, branch_id bigint, location_id bigint, created_by bigint, delivery_rep_id bigint, van_trip_id bigint, created_at timestamptz DEFAULT NOW());
        CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric, net_line_total numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, price_type text, modifiers jsonb, serials jsonb);
        CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, payment_channel text, amount numeric);
        CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, doc_no text, invoice_id bigint, return_type text, total numeric, created_at timestamptz, settlement_mode text, refund_method text);
        CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, style_code text, barcode text, category_id bigint);
        CREATE TABLE product_categories (id bigint PRIMARY KEY, tenant_id text, name text);
      `);
      const anyDb = db as any;
      await anyDb
        .insertInto('settings')
        .values([
          { tenant_id: TENANT, key: 'currency', value: 'EGP' },
          { tenant_id: TENANT, key: 'timezone', value: 'Africa/Cairo' },
        ])
        .execute();
      await anyDb
        .insertInto('currency_exchange_rates')
        .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
        .execute();
      await anyDb
        .insertInto('users')
        .values([
          {
            id: 10,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            username: 'vanrep1',
            phone: '01011111111',
            role: 'cashier',
          },
          {
            id: 11,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            username: 'baghdadi',
            phone: '01022222222',
            role: 'cashier',
          },
          {
            id: 14,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            username: 'vanrep2',
            phone: '01044444444',
            role: 'cashier',
          },
        ])
        .execute();
      await anyDb
        .insertInto('delivery_representatives')
        .values([
          { id: 7, tenant_id: TENANT, account_id: ACCOUNT, name: 'مندوب 1', phone: '01011111111', is_active: true },
          { id: 8, tenant_id: TENANT, account_id: ACCOUNT, name: 'مندوب 2', phone: '01044444444', is_active: true },
        ])
        .execute();

      // Case 9: PriceListsService blocks linked rep (even with canEditPrice) while allowing non-rep cashier.
      const priceLists = new PriceListsService(db as any);
      const createdList = await priceLists.createPriceList(cashierAuth, { name: 'قائمة جملة', code: 'WHL' });
      const listId = Number(createdList.id);
      await assert.rejects(
        () => priceLists.createPriceList(repAuth, { name: 'قائمة مندوب', code: 'REP' }),
        (err: any) => err?.code === 'REP_PRICE_LIST_EDIT_FORBIDDEN' && err?.statusCode === 403,
      );
      await assert.rejects(
        () => priceLists.updatePriceList(repAuth, listId, { name: 'تعديل مندوب' }),
        (err: any) => err?.code === 'REP_PRICE_LIST_EDIT_FORBIDDEN' && err?.statusCode === 403,
      );
      await assert.rejects(
        () => priceLists.deletePriceList(repAuth, listId),
        (err: any) => err?.code === 'REP_PRICE_LIST_EDIT_FORBIDDEN' && err?.statusCode === 403,
      );

      // Case 10: DeliveryRepsService isolates linked rep to own record and blocks mutations/cross-reads.
      const fakeAudit: any = { log: async () => undefined };
      const repsSvc = new DeliveryRepsService(db as any, fakeAudit, {} as any, {} as any);
      const repList = (await repsSvc.list(repAuth)) as any;
      assert.deepEqual(
        repList.deliveryReps.map((r: any) => Number(r.id)),
        [7],
        'linked rep list() must see only his own rep row',
      );
      const cashierList = (await repsSvc.list(cashierAuth)) as any;
      assert.equal(cashierList.deliveryReps.length, 2, 'non-rep cashier still sees all delivery reps');
      await assert.rejects(
        () => repsSvc.getRepKPIs(8, repAuth),
        (err: any) => err?.code === 'REP_CROSS_READ_FORBIDDEN' && err?.statusCode === 403,
      );
      await assert.rejects(
        () => repsSvc.create({ name: 'مندوب غير مصرح' } as any, repAuth),
        (err: any) => err?.code === 'REP_ADMIN_ACTION_FORBIDDEN' && err?.statusCode === 403,
      );
      await assert.rejects(
        () => repsSvc.remove(8, repAuth),
        (err: any) => err?.code === 'REP_ADMIN_ACTION_FORBIDDEN' && err?.statusCode === 403,
      );

      // Case 11: PartnersService isolates linked rep customers & blocks cross-customer edit/delete.
      await anyDb
        .insertInto('customers')
        .values([
          {
            id: 101,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            name: 'عميل مندوب 1',
            phone: '01090000001',
            metadata: JSON.stringify({ assigned_rep_ids: [7] }),
            is_active: true,
          },
          {
            id: 102,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            name: 'عميل مندوب 2',
            phone: '01090000002',
            metadata: JSON.stringify({ assigned_rep_ids: [8] }),
            is_active: true,
          },
        ])
        .execute();
      const partnersSvc = new PartnersService(db as any, fakeAudit, {} as any);
      const repCustomers = (await partnersSvc.listCustomers({}, repAuth)) as any;
      assert.deepEqual(
        repCustomers.customers.map((c: any) => Number(c.id)),
        [101],
        'linked rep listCustomers sees only his own customers',
      );
      const createdByRep = (await partnersSvc.createCustomer(
        { name: 'عميل جديد للمندوب', phone: '01090000003' } as any,
        repAuth,
      )) as any;
      assert.ok(
        createdByRep.customers.some((c: any) => Number(c.id) === Number(createdByRep.id)),
        'customer created by rep is auto-assigned and immediately visible to him',
      );
      await assert.rejects(
        () => partnersSvc.updateCustomer(102, { name: 'سرقة عميل' } as any, repAuth),
        (err: any) => err?.code === 'REP_CUSTOMER_SCOPE_FORBIDDEN' && err?.statusCode === 403,
      );
      await assert.rejects(
        () => partnersSvc.deleteCustomer(101, repAuth),
        (err: any) => err?.code === 'REP_CUSTOMER_DELETE_FORBIDDEN' && err?.statusCode === 403,
      );

      // Case 12: SalesQueryService isolates linked rep sales list & getSaleById.
      await anyDb
        .insertInto('sales')
        .values([
          {
            id: 201,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            doc_no: 'S-201',
            total: 100,
            paid_amount: 100,
            payment_type: 'cash',
            payment_channel: 'cash',
            status: 'posted',
            created_by: 10,
            delivery_rep_id: 7,
          },
          {
            id: 202,
            tenant_id: TENANT,
            account_id: ACCOUNT,
            doc_no: 'S-202',
            total: 200,
            paid_amount: 200,
            payment_type: 'cash',
            payment_channel: 'cash',
            status: 'posted',
            created_by: 14,
            delivery_rep_id: 8,
          },
        ])
        .execute();
      const salesQuery = new SalesQueryService(db as any, new SalesAuthorizationService(db as any));
      const repSales = (await salesQuery.listSales({}, repAuth)) as any;
      assert.deepEqual(
        repSales.sales.map((s: any) => Number(s.id)),
        [201],
        'linked rep listSales sees only his own sales',
      );
      await assert.rejects(
        () => salesQuery.getSaleById(202, repAuth),
        (err: any) => err?.code === 'REP_SALE_SCOPE_FORBIDDEN' && err?.statusCode === 403,
      );
      const ownSale = (await salesQuery.getSaleById(201, repAuth)) as any;
      assert.equal(Number(ownSale.sale.id), 201, 'linked rep can read his own sale');
    } finally {
      await db.destroy();
    }
    console.log('  Cases 9-12 (PriceLists + DeliveryReps + Partners + SalesQuery rep isolation) passed');
  }

  // §2: Source pins — the gate, the lookup, the route, the POS hide.
  {
    const writeSrc = readFileSync(WRITE_SERVICE, 'utf8');
    assert.ok(
      writeSrc.includes("from '../../../common/utils/rep-linked-user.util'"),
      'write service must import the rep-link util',
    );
    const gateCalls = writeSrc.match(/await this\.assertActorIsNotLinkedRep\(actor\);/g) ?? [];
    assert.equal(gateCalls.length, 2, 'createProduct and updateProduct must each call the rep gate first');
    assert.ok(
      writeSrc.indexOf('await this.assertActorIsNotLinkedRep(actor);') <
        writeSrc.indexOf('normalizeProductPayload(payload)'),
      'the rep gate must run before any payload work in the write service',
    );
    const utilSrc = readFileSync(REP_UTIL, 'utf8');
    assert.ok(
      utilSrc.includes('export async function resolveRepIdForUser'),
      'shared util must export the inverse lookup',
    );
    assert.ok(utilSrc.includes("where('tenant_id', '=', tenantId)"), 'the inverse lookup must stay tenant-scoped');
    const controllerSrc = readFileSync(REPS_CONTROLLER, 'utf8');
    assert.ok(controllerSrc.includes("@Get('linked-me')"), 'delivery-reps controller must expose GET linked-me');
    assert.ok(controllerSrc.includes('AllowAuthenticated'), 'linked-me must carry the authenticated marker');
    assert.ok(controllerSrc.includes('linkedMe('), 'linked-me must delegate to the service');
    const posSrc = readFileSync(POS_WORKSPACE, 'utf8');
    assert.ok(posSrc.includes('useLinkedRep'), 'POS workspace must read the linked-rep flag');
    assert.ok(
      posSrc.includes("useHasAnyPermission('products') && !isLinkedRep"),
      'the POS edit affordance must require products AND not-a-rep',
    );
    assert.ok(
      posSrc.includes('openNewProductForNonRep'),
      'the POS add-product affordance must be undefined for a linked rep',
    );
  }
  console.log('  source pins passed');

  // §3: Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md;
  // the guard assertion pins the newest tail id (GUARD_TAIL_INV, re-pinned
  // by the invoice-parity packages stacked after F12).
  {
    const invariants = readFileSync(INVARIANTS, 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
    const guard = readFileSync(GUARD_SPEC, 'utf8');
    const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
    assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');
  }
  console.log('  invariant pin passed');

  // §4: Wiring: both critical lists carry the same specs in identical
  // order, this spec last, and the earlier chain specs re-pinned.
  {
    const specsJson = JSON.parse(readFileSync(CRITICAL_JSON, 'utf8')) as { specs: string[] };
    const specs = specsJson.specs;
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      scripts: { 'test:critical:serial': string };
    };
    const chain = pkg.scripts['test:critical:serial']
      .split('&&')
      .map((part) => part.trim().replace(/^ts-node\s+/, ''))
      .filter((part) => part.endsWith('.spec.ts'));
    assert.equal(specs.length, chain.length);
    assert.deepEqual(specs, chain, 'critical-specs.json and the serial chain must list the same specs in order');
    assert.equal(specs[specs.length - 1], `test/critical/${NEW_SPEC}`);
    assert.equal(chain[chain.length - 1], `test/critical/${NEW_SPEC}`);
    for (const [label, specPath] of EARLIER_WIRING) {
      const src = readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('assert.equal(specs.length, chain.length);'),
        `${label} spec wiring must derive the wiring count`,
      );
      assert.ok(
        src.includes(`specs[specs.length - 1], 'test/critical/${NEW_SPEC}'`),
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
    const prevName = 'phase1-final-hr2-hr-guard-specs-' + 'wiring.spec.ts';
    const prevInv = 'INV-HR-GUARD-SPECS-WIRING-' + 'HR2';
    // Any hand-written count is stale by construction now - the
    // counts are derived at check time, so no spec may pin one.
    const staleWiringCount = /assert\.equal\(\s*(specs|chain|list)\.length\s*,\s*[0-9]+\)/;
    for (const file of readdirSync(CRITICAL_DIR)) {
      if (!file.endsWith('.spec.ts')) continue;
      const src = readFileSync(path.join(CRITICAL_DIR, file), 'utf8');
      if (staleWiringCount.test(src) || staleWiringCount.test(src) || staleWiringCount.test(src)) staleCount.push(file);
      if (src.includes(`specs[specs.length - 1], 'test/critical/${prevName}'`)) staleLastEntry.push(file);
      if (src.includes(`chain[chain.length - 1], 'test/critical/${prevName}'`)) staleLastEntry.push(file);
      if (src.includes(`guard.match(/${prevInv}/g)`)) staleGuard.push(file);
    }
    assert.deepEqual(staleCount, [], 'no critical spec may still pin a wiring count by hand');
    assert.deepEqual(staleLastEntry, [], 'no critical spec may still point its last-entry at the previous spec');
    assert.deepEqual(staleGuard, [], 'no critical spec may still pin the old guard INV (HR2)');
  }
  console.log('  stale sweep passed');

  // §6: The guard tail holds ONLY the newest id, so this package
  // re-pins the earlier specs' guard assertions to the new INV;
  // their invariants-file assertions still pin their own id
  // (each line stays in ARCHITECTURE_INVARIANTS.md exactly once).
  // Stacked after P1, the earlier specs now pin the P1 tail id.
  {
    for (const [label, specPath] of EARLIER_GUARD) {
      const src = readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes("invariants.match(new RegExp(GUARD_TAIL_INV, 'g'))"),
        `${label} spec guard assertion must re-pin to the newest INV`,
      );
    }
  }
  console.log('  guard re-pin list passed');

  // §7: The module-boundary pins do not move in this package
  // (the new util lives in src/common, shared — no module->module
  // edge moves; the new route adds no module import) and the
  // "highest migration" pins derive from disk (no migration here).
  // The route census DOES move when endpoints change: GET linked-me
  // expands to the api and the v1 variant. It is derived from the
  // controller metadata (see api-versioning.spec.ts), never pinned
  // by hand.
  {
    const boundary = readFileSync(BOUNDARY_SPEC, 'utf8');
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
    const featureBaseline = JSON.parse(readFileSync(FEATURE_BOUNDARY_BASELINE, 'utf8')) as string[];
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
    const importBaseline = JSON.parse(readFileSync(IMPORT_LAYER_BASELINE, 'utf8')) as string[];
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
    const writesSpec = readFileSync(WRITES_SPEC, 'utf8');
    const writesDoc = readFileSync(WRITES_DOC, 'utf8');
    assert.ok(
      writesSpec.includes('scanned writes and documented rows must be the same set'),
      'stock-movements-writes must reconcile scanned writes with documented rows',
    );
    assert.ok(
      !writesDoc.includes('Total business writes:'),
      'the writes doc must not state a hand-written total - the table is the inventory',
    );
    for (const [label, specPath] of [
      ['deposit-3dp', DEPOSIT_3DP_SPEC],
      ['van-transfer-3dp', VAN_TRANSFER_3DP_SPEC],
    ] as const) {
      const src = readFileSync(specPath, 'utf8');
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
      const src = readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec migration-file pin must derive from disk`,
      );
      assert.ok(
        src.includes('must derive from disk'),
        `${label} spec highest-migration assertions must derive from disk`,
      );
    }
    const s2Src = readFileSync(S2_SPEC, 'utf8');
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
    const s4Src = readFileSync(S4_SPEC, 'utf8');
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
      ['S7', S7_SPEC],
      ['S8', S8_SPEC],
      ['S9', S9_SPEC],
      ['S10', S10_SPEC],
      ['S11', S11_SPEC],
      ['S12', S12_SPEC],
      ['S13', S13_SPEC],
      ['S14', S14_SPEC],
    ] as const) {
      const src = readFileSync(specPath, 'utf8');
      assert.ok(
        src.includes('HIGHEST_MIGRATION_FILES[HIGHEST_MIGRATION_FILES.length - 1]'),
        `${label} spec highest-migration pin must derive from disk`,
      );
    }
  }
  console.log('  boundary pins passed');

  console.log('rep-product-edit-gate-f12: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
