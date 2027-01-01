/*
 * INV-STOCKTAKE-SIGNED-CATEGORY-BINS-PACK3
New file: backend/test/critical/van-pack3-stocktake-category-bins.spec.ts
Van Package 3 slice D -- P1-19 stocktake, P1-22 category bulk
transfer, P1-23 warehouse bins. Driving the REAL services on PGlite.

P1-19 THE GAP: stocktake expected froze the CLAMPED preview
(max(0, location qty) capped at the global counter), so a -5
location balance froze as expected 0. Counted 0 then read as zero
variance: no manager approval, no movement, no journal, and the
negative balance survived the count meant to correct it. THE RULE:
expected is the SIGNED location balance, variance is signed
counted-expected, and the write/approval gates run on
counted - currentSignedQty inside the posting transaction, so a
legacy clamped draft is corrected too: -5 / counted 0 posts a +5
movement and a Dr 1140 / Cr 7100 journal under an identified
approver. Tracked stock over a negative balance refuses by name
(COUNT_SERIAL_LEDGER_MISMATCH): the non-negative serial register can
never equal a negative ledger quantity.

P1-22 THE GAP: the two category bulk routes were drifted copies --
one read `notes` while the DTO sends `note` (note silently dropped),
both moved stale pre-lock quantities including reservations, wrote
both legs at unit cost 0, dipped the global counter between legs,
and never checked location types, so a bulk move could empty or
fill van/damaged/quarantine stock outside its custody workflow.
THE RULE: one helper, generic location types only at both ends,
lock-then-read FOR UPDATE, sellable qty-reserved moves with a
skipped-reserved report, same frozen cost on both legs,
skipGlobalUpdate, FEFO-dispatchable batches only (named refusal),
DTO note/notes normalized with positive-integer id validation.

P1-23 THE GAP: createBin never validated its location (any tenant
location id, van/damaged/quarantine, inactive, another branch),
capacity accepted negatives, a bin audit (real stock + journal)
needed only the plain 'inventory' permission, inactive
bin/location/product were writable, setting a new primary bin left
the old allocation primary too, and the audit note was dropped.
THE RULE: location tenant/branch-scope/generic-type/active
validation, capacity >= 0, canAdjustInventory on audit, inactive
checks, single-primary cleanup, audit note persisted on the
movement row (including a zero-variance note-only audit).
*/

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { validate } from 'class-validator';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { InventoryCountService } from '../../src/modules/inventory/services/inventory-count.service';
import { InventoryTransferService } from '../../src/modules/inventory/services/inventory-transfer.service';
import { WarehouseBinsService } from '../../src/modules/inventory/services/warehouse-bins.service';
import { CreateCategoryTransferDto } from '../../src/modules/inventory/dto/create-category-transfer.dto';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

const AUTH = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: ['inventory', 'canAdjustInventory'],
} as unknown as AuthContext;
const APPROVER_PASSWORD = 'approver-pass-123';

function authFor(userId: number, role: string, permissions: string[]): AuthContext {
  return {
    tenantId: 't1',
    accountId: 'a1',
    role,
    userId,
    username: `user${userId}`,
    permissions,
  } as unknown as AuthContext;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<any> {
  try {
    await promise;
  } catch (error: any) {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    return error;
  }
  assert.fail(`expected rejection with code ${code}`);
}

async function expectHttp(promise: Promise<unknown>, status: number): Promise<any> {
  try {
    await promise;
  } catch (error: any) {
    assert.equal(error?.status ?? error?.statusCode, status, `expected HTTP ${status}, got ${error?.message}`);
    return error;
  }
  assert.fail(`expected rejection with HTTP ${status}`);
}

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  const scopeService = new InventoryScopeService(db as never);
  const idempotency = { check: async () => null, commitOperation: async () => {} } as unknown as IdempotencyService;
  const countService = new InventoryCountService(
    db as never,
    new TransactionHelper(),
    new AuditService(db as never),
    scopeService,
    idempotency,
    posting,
  );
  const transferService = new InventoryTransferService(
    db as never,
    new TransactionHelper(),
    new AuditService(db as never),
    scopeService,
    idempotency,
    posting,
  );
  const binsService = new WarehouseBinsService(db as never, new TransactionHelper(), posting, scopeService);

  const locQty = async (productId: number, locationId: number): Promise<number> => {
    const row = await sql<{ qty: string }>`
      SELECT qty FROM product_location_stock WHERE product_id = ${productId} AND location_id = ${locationId}`.execute(
      db,
    );
    return row.rows.length ? Number(row.rows[0].qty) : 0;
  };
  const globalQty = async (productId: number): Promise<number> => {
    const row = await sql<{ stock_qty: string }>`SELECT stock_qty FROM products WHERE id = ${productId}`.execute(db);
    return Number(row.rows[0].stock_qty);
  };
  const journalLinesForItem = async (itemId: number) => {
    const rows = await sql<{ code: string; debit: string; credit: string }>`
      SELECT a.code, l.debit, l.credit FROM journal_entry_lines l
      JOIN journal_entries e ON e.id = l.journal_entry_id
      JOIN accounting_accounts a ON a.id = l.account_id
      WHERE e.source_type = 'stock_count_chunk' AND e.source_id = ${itemId} AND e.tenant_id = 't1'
      ORDER BY a.code`.execute(db);
    return rows.rows.map((r) => ({ code: r.code, debit: Number(r.debit), credit: Number(r.credit) }));
  };
  const seedProduct = async (
    id: number,
    global: number,
    cost: number,
    opts: { categoryId?: number | null; trackSerials?: boolean; isActive?: boolean } = {},
  ) => {
    await sql`INSERT INTO products (id, tenant_id, account_id, name, stock_qty, reserved_qty, cost_price, is_active, track_serials, category_id)
      VALUES (${id}, 't1', 'a1', ${`Product ${id}`}, ${global}, 0, ${cost}, ${opts.isActive ?? true}, ${opts.trackSerials ?? false}, ${opts.categoryId ?? null})`.execute(
      db,
    );
  };
  const seedStock = async (
    productId: number,
    locationId: number,
    branchId: number | null,
    qty: number,
    reserved = 0,
  ) => {
    await sql`INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty)
      VALUES ('t1', 'a1', ${productId}, ${branchId}, ${locationId}, ${qty}, ${reserved})`.execute(db);
  };
  const seedCountSession = async (sessionId: number, productId: number, expected: number, counted: number) => {
    await sql`INSERT INTO stock_count_sessions (id, tenant_id, account_id, doc_no, branch_id, location_id, status, note, counted_by, created_at, updated_at)
      VALUES (${sessionId}, 't1', 'a1', ${`ZSC-${sessionId}`}, 1, 1, 'draft', '', 1, NOW(), NOW())`.execute(db);
    const item = await sql<{ id: number }>`
      INSERT INTO stock_count_items (tenant_id, account_id, session_id, product_id, product_name, expected_qty, counted_qty, variance_qty, reason, note, counted_serials, batch_counts)
      VALUES ('t1', 'a1', ${sessionId}, ${productId}, ${`Product ${productId}`}, ${expected}, ${counted}, ${Number((counted - expected).toFixed(3))}, 'count', '', null, null)
      RETURNING id`.execute(db);
    return Number(item.rows[0].id);
  };

  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY);
      INSERT INTO tenants VALUES ('t1');
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      INSERT INTO settings VALUES ('t1','currency','EGP');
      INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset', account_group text DEFAULT '', is_active boolean DEFAULT true, is_tax boolean DEFAULT false);
      INSERT INTO accounting_accounts (id, tenant_id, code, account_type) VALUES (1140,'t1','1140','asset'), (5200,'t1','5200','expense'), (5300,'t1','5300','expense'), (7100,'t1','7100','revenue');
      CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      INSERT INTO accounting_settings VALUES (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
      CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text UNIQUE, entry_date timestamptz, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, updated_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, dedup_key text, cash_flow_category text);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint, tenant_id text, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
      CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, default_stock_location_id bigint);
      INSERT INTO branches VALUES (1, 't1', 'Main', 1), (2, 't1', 'Second', 8);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      INSERT INTO stock_locations VALUES
        (1,'t1','a1',1,'Main Store','MAIN',true,'branch_stock'),
        (2,'t1','a1',1,'Warehouse','WH',true,'internal_warehouse'),
        (3,'t1','a1',1,'Van','VAN',true,'van_stock'),
        (4,'t1','a1',1,'Damaged','DMG',true,'damaged'),
        (5,'t1','a1',1,'Quarantine','Q',true,'quarantine'),
        (6,'t1','a1',null,'In Transit','IT',true,'in_transit'),
        (7,'t1','a1',1,'Closed Warehouse','OLD',false,'internal_warehouse'),
        (8,'t1','a1',2,'Second Warehouse','WH2',true,'internal_warehouse');
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      INSERT INTO users VALUES (1, 't1', 'admin', 1, 'admin', '', '', true);
      INSERT INTO users VALUES (3, 't1', 'keeper', 1, 'storekeeper', '', '', true);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      INSERT INTO users VALUES (4, 't1', 'inventory-only', 1, 'storekeeper', '', '', true);
      INSERT INTO users VALUES (5, 't1', 'adjuster', 1, 'storekeeper', '', '', true);
      INSERT INTO user_branches VALUES ('t1', 3, 1), ('t1', 4, 1), ('t1', 5, 1);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, category_id bigint, primary_bin_id bigint, bin_location text, default_location_id bigint, updated_at timestamptz);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_count_sessions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, branch_id bigint, location_id bigint, status text, note text, counted_by bigint, approved_by bigint, is_blind boolean, count_scope text, posted_at timestamptz, created_at timestamptz, updated_at timestamptz);
      CREATE TABLE stock_count_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, session_id bigint, product_id bigint, product_name text, expected_qty numeric, counted_qty numeric, variance_qty numeric, reason text, note text, counted_serials text, batch_counts text, posted_at timestamptz);
      CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, from_location_id bigint, to_location_id bigint, from_branch_id bigint, to_branch_id bigint, status text, note text, recipient_name text, carrier_employee_id bigint, carrier_name text, in_transit_alerted_at timestamptz, created_by bigint, received_by bigint, received_at timestamptz, cancelled_by bigint, cancelled_at timestamptz, has_transit_variance boolean, transit_variance_journal_entry_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE stock_transfer_items (id bigserial PRIMARY KEY, transfer_id bigint, tenant_id text, account_id text, product_id bigint, product_name text, qty numeric, dispatched_qty numeric, received_qty numeric, variance_qty numeric, variance_reason text, serial_tracking text, batch_tracking text);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, import_receipt_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, imei_2 text, status text, branch_id bigint, location_id bigint, cost_price numeric, purchase_id bigint, purchase_item_id bigint, sale_id bigint, sale_item_id bigint, warranty_end_date date, notes text, updated_at timestamptz);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text, updated_at timestamptz);
      CREATE TABLE pharmacy_drugs (id bigserial PRIMARY KEY, tenant_id text, product_id bigint);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, supplier_name text, status text, notes text, updated_at timestamptz);
      CREATE TABLE damaged_stock_records (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric, reason text, note text, created_by bigint, unit_cost numeric, total_cost numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, status text, remaining_quantity numeric, location_id bigint, receipt_date date, created_at timestamptz DEFAULT NOW());
      CREATE TABLE warehouse_bins (id bigserial PRIMARY KEY, tenant_id text, account_id text, location_id bigint, code text, barcode text, aisle text, rack text, shelf text, bin text, capacity numeric, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE product_bin_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, bin_id bigint, product_id bigint, quantity numeric DEFAULT 0, is_primary boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    `);
    const approverRecord = await createPasswordRecord(APPROVER_PASSWORD);
    await sql`INSERT INTO users VALUES (2, 't1', 'approver', 1, 'admin', ${approverRecord.hash}, ${approverRecord.salt}, true)`.execute(
      db,
    );

    // ---- P1-19 A: new session over a -5 balance freezes signed ----
    await seedProduct(1, -5, 10);
    await seedStock(1, 1, 1, -5);
    const created = (await countService.createStockCountSession(
      { locationId: 1, branchId: 1, items: [{ productId: 1, countedQty: 0 }] } as never,
      AUTH,
    )) as Record<string, unknown>;
    const sessionA = Number(created.sessionId);
    const itemA = await sql<{ id: number; expected_qty: string; variance_qty: string }>`
      SELECT id, expected_qty, variance_qty FROM stock_count_items WHERE session_id = ${sessionA}`.execute(db);
    assert.equal(Number(itemA.rows[0].expected_qty), -5);
    assert.equal(Number(itemA.rows[0].variance_qty), 5);
    const nonAdminAuth = { ...AUTH, role: 'cashier' } as never;
    await expectCode(countService.postStockCountSession(sessionA, nonAdminAuth), 'ADMIN_PASSWORD_REQUIRED');
    assert.equal(await locQty(1, 1), -5);
    await countService.postStockCountSession(sessionA, AUTH, APPROVER_PASSWORD);
    assert.equal(await locQty(1, 1), 0);
    assert.equal(await globalQty(1), 0);
    const movA = await sql<{ qty: string; before_qty: string; after_qty: string; movement_type: string }>`
      SELECT qty, before_qty, after_qty, movement_type FROM stock_movements WHERE reference_id = ${sessionA}`.execute(
      db,
    );
    assert.deepEqual(
      movA.rows.map((r) => [Number(r.qty), Number(r.before_qty), Number(r.after_qty), r.movement_type]),
      [[5, -5, 0, 'stock_count_gain']],
    );
    assert.deepEqual(await journalLinesForItem(Number(itemA.rows[0].id)), [
      { code: '1140', debit: 50, credit: 0 },
      { code: '7100', debit: 0, credit: 50 },
    ]);
    const sessA = await sql<{ status: string; approved_by: number }>`
      SELECT status, approved_by FROM stock_count_sessions WHERE id = ${sessionA}`.execute(db);
    assert.equal(sessA.rows[0].status, 'posted');
    assert.equal(Number(sessA.rows[0].approved_by), 2);

    // ---- P1-19 B: legacy clamped draft corrected at posting ----
    await seedProduct(2, -5, 10);
    await seedStock(2, 1, 1, -5);
    const itemB = await seedCountSession(102, 2, 0, 0);
    await expectCode(countService.postStockCountSession(102, nonAdminAuth), 'ADMIN_PASSWORD_REQUIRED');
    assert.equal(await locQty(2, 1), -5);
    await countService.postStockCountSession(102, AUTH, APPROVER_PASSWORD);
    assert.equal(await locQty(2, 1), 0);
    const rowB = await sql<{ expected_qty: string; variance_qty: string }>`
      SELECT expected_qty, variance_qty FROM stock_count_items WHERE id = ${itemB}`.execute(db);
    assert.equal(Number(rowB.rows[0].expected_qty), -5);
    assert.equal(Number(rowB.rows[0].variance_qty), 5);
    assert.deepEqual(await journalLinesForItem(itemB), [
      { code: '1140', debit: 50, credit: 0 },
      { code: '7100', debit: 0, credit: 50 },
    ]);

    // ---- P1-19 C: tracked-negative refuses by name ----
    await seedProduct(3, -2, 10, { trackSerials: true });
    await seedStock(3, 1, 1, -2);
    await seedCountSession(103, 3, 0, 0);
    await expectCode(countService.postStockCountSession(103, AUTH, APPROVER_PASSWORD), 'COUNT_SERIAL_LEDGER_MISMATCH');
    assert.equal(await locQty(3, 1), -2);

    // ---- P1-19 D: recount re-freezes signed ----
    await seedProduct(4, -3, 10);
    await seedStock(4, 1, 1, -3);
    const itemD = await seedCountSession(104, 4, 0, 0);
    const recount = (await countService.recountPendingStockCountItem(
      104,
      itemD,
      { reason: 'recounted shelf', countedQty: 1 } as never,
      AUTH,
    )) as Record<string, unknown>;
    assert.equal(recount.expectedQty, -3);
    assert.equal(recount.varianceQty, 4);

    // ---- P1-22 E: sellable moves, reserved reported, frozen cost ----
    await seedProduct(10, 20, 7, { categoryId: 77 });
    await seedStock(10, 1, 1, 20, 5);
    await seedProduct(11, 10, 3, { categoryId: 77 });
    await seedStock(11, 1, 1, 10, 10);
    const bulk = (await transferService.transferCategory(
      { categoryId: 77, fromLocationId: 1, toLocationId: 2, note: 'bulk note' },
      AUTH,
    )) as Record<string, any>;
    assert.equal(bulk.ok, true);
    assert.deepEqual(bulk.movedItems, [{ productId: 10, productName: 'Product 10', qty: 15, unitCost: 7 }]);
    assert.equal(bulk.skippedReservedQty, 15);
    assert.deepEqual(
      bulk.skippedReservedItems.map((i: any) => [i.productId, i.skippedQty, i.movedQty]),
      [
        [10, 5, 15],
        [11, 10, 0],
      ],
    );
    assert.equal(await locQty(10, 1), 5);
    assert.equal(await locQty(10, 2), 15);
    assert.equal(await locQty(11, 1), 10);
    assert.equal(await globalQty(10), 20);
    const bulkMovements = await sql<{ movement_type: string; qty: string; unit_cost: string; total_cost: string }>`
      SELECT movement_type, qty, unit_cost, total_cost FROM stock_movements
      WHERE reference_type = 'transfer' AND reference_id = ${Number(bulk.transferId)} ORDER BY id`.execute(db);
    assert.deepEqual(
      bulkMovements.rows.map((r) => [r.movement_type, Number(r.qty), Number(r.unit_cost), Number(r.total_cost)]),
      [
        ['transfer_send', -15, 7, 105],
        ['transfer_receive', 15, 7, 105],
      ],
    );
    const bulkHeader = await sql<{ note: string }>`
      SELECT note FROM stock_transfers WHERE id = ${Number(bulk.transferId)}`.execute(db);
    assert.equal(bulkHeader.rows[0].note, 'bulk note');

    // notes alias on the internal route
    await seedProduct(12, 9, 2, { categoryId: 78 });
    await seedStock(12, 1, 1, 9);
    const internal = (await transferService.internalTransferCategory(
      { categoryId: 78, fromLocationId: 1, toLocationId: 2, notes: 'legacy notes' },
      AUTH,
    )) as Record<string, any>;
    const internalHeader = await sql<{ note: string }>`
      SELECT note FROM stock_transfers WHERE id = ${Number(internal.transferId)}`.execute(db);
    assert.equal(internalHeader.rows[0].note, 'legacy notes');
    assert.equal(await locQty(12, 2), 9);

    // ---- P1-22 F: location-type refusals at both ends, both routes ----
    // van_stock is refused by name in assertLocationScope itself;
    // damaged/quarantine by the bulk allowlist below.
    await expectCode(
      transferService.transferCategory({ categoryId: 77, fromLocationId: 3, toLocationId: 2 }, AUTH),
      'VAN_STOCK_LOCATION_RESTRICTED',
    );
    await expectCode(
      transferService.internalTransferCategory({ categoryId: 77, fromLocationId: 1, toLocationId: 4 }, AUTH),
      'CATEGORY_TRANSFER_LOCATION_TYPE_NOT_ALLOWED',
    );
    await expectCode(
      transferService.transferCategory({ categoryId: 77, fromLocationId: 1, toLocationId: 5 }, AUTH),
      'CATEGORY_TRANSFER_LOCATION_TYPE_NOT_ALLOWED',
    );
    await expectCode(
      transferService.transferCategory({ categoryId: 77, fromLocationId: 1, toLocationId: 6 }, AUTH),
      'IN_TRANSIT_LOCATION_RESTRICTED',
    );

    // ---- P1-22 G: all reserved refuses with the report ----
    await seedProduct(13, 5, 2, { categoryId: 79 });
    await seedStock(13, 1, 1, 5, 5);
    const allReserved = await expectCode(
      transferService.transferCategory({ categoryId: 79, fromLocationId: 1, toLocationId: 2 }, AUTH),
      'CATEGORY_TRANSFER_ALL_RESERVED',
    );
    assert.equal(allReserved.details.skippedReservedQty, 5);
    assert.equal(await locQty(13, 1), 5);

    // ---- P1-22 H: expired batch refuses by name ----
    await seedProduct(14, 6, 2, { categoryId: 80 });
    await seedStock(14, 1, 1, 6);
    await sql`INSERT INTO inventory_batches (tenant_id, account_id, product_id, batch_number, expiry_date, quantity, unit_cost, location_id, status)
      VALUES ('t1', 'a1', 14, 'OLD-LOT', '2020-01-01', 6, 2, 1, 'active')`.execute(db);
    await expectCode(
      transferService.internalTransferCategory({ categoryId: 80, fromLocationId: 1, toLocationId: 2 }, AUTH),
      'CATEGORY_TRANSFER_BATCH_NOT_DISPATCHABLE',
    );
    assert.equal(await locQty(14, 1), 6);
    assert.equal(await locQty(14, 2), 0);

    // ---- P1-22 I: DTO validation ----
    const badDto = Object.assign(new CreateCategoryTransferDto(), {
      categoryId: 0,
      fromLocationId: 1.5,
      toLocationId: 2,
      note: 'x',
      notes: 'y',
    });
    const badErrors = await validate(badDto);
    assert.deepEqual(badErrors.map((e) => e.property).sort(), ['categoryId', 'fromLocationId']);
    const goodDto = Object.assign(new CreateCategoryTransferDto(), {
      categoryId: 77,
      fromLocationId: 1,
      toLocationId: 2,
      notes: 'legacy',
    });
    assert.deepEqual(await validate(goodDto), []);

    // ---- P1-23 J: createBin location + capacity validation ----
    await expectCode(
      binsService.createBin({ locationId: 3, code: 'V1' } as never, AUTH),
      'BIN_LOCATION_TYPE_NOT_ALLOWED',
    );
    await expectCode(
      binsService.createBin({ locationId: 4, code: 'D1' } as never, AUTH),
      'BIN_LOCATION_TYPE_NOT_ALLOWED',
    );
    await expectCode(
      binsService.createBin({ locationId: 5, code: 'Q1' } as never, AUTH),
      'BIN_LOCATION_TYPE_NOT_ALLOWED',
    );
    await expectCode(binsService.createBin({ locationId: 7, code: 'OLD1' } as never, AUTH), 'BIN_LOCATION_INACTIVE');
    await expectHttp(binsService.createBin({ locationId: 999, code: 'X1' } as never, AUTH), 404);
    await expectHttp(binsService.createBin({ locationId: 2, code: 'NEG', capacity: -1 } as never, AUTH), 400);
    const capZero = await binsService.createBin({ locationId: 2, code: 'CAP0', capacity: 0 } as never, AUTH);
    const capRow = await sql<{
      capacity: string;
    }>`SELECT capacity FROM warehouse_bins WHERE id = ${Number(capZero.id)}`.execute(db);
    assert.equal(Number(capRow.rows[0].capacity), 0);

    // ---- P1-23 K: branch scope ----
    const keeper = authFor(3, 'storekeeper', ['inventory']);
    await expectHttp(binsService.createBin({ locationId: 8, code: 'B2' } as never, keeper), 403);
    await binsService.createBin({ locationId: 2, code: 'KEEPER1' } as never, keeper);

    // ---- P1-23 L: audit permission + note persisted ----
    await seedProduct(20, 50, 4);
    await seedStock(20, 1, 1, 50);
    await sql`INSERT INTO warehouse_bins (id, tenant_id, account_id, location_id, code, barcode, is_active)
      VALUES (20, 't1', 'a1', 1, 'A1', 'BIN-A1', true)`.execute(db);
    await sql`INSERT INTO product_bin_allocations (tenant_id, account_id, bin_id, product_id, quantity, is_primary)
      VALUES ('t1', 'a1', 20, 20, 30, false)`.execute(db);
    const inventoryOnly = authFor(4, 'storekeeper', ['inventory']);
    await expectHttp(
      binsService.quickAuditUpdate({ binId: 20, productId: 20, countedQty: 28 } as never, inventoryOnly),
      403,
    );
    assert.equal(await locQty(20, 1), 50);
    const adjuster = authFor(5, 'storekeeper', ['canAdjustInventory']);
    const audit = await binsService.quickAuditUpdate(
      { binId: 20, productId: 20, countedQty: 28, notes: 'shelf recount' } as never,
      adjuster,
    );
    assert.equal(audit.variance, -2);
    assert.equal(await locQty(20, 1), 48);
    const auditMovement = await sql<{ qty: string; note: string }>`
      SELECT qty, note FROM stock_movements WHERE id = ${Number(audit.movementId)}`.execute(db);
    assert.equal(Number(auditMovement.rows[0].qty), -2);
    assert.equal(auditMovement.rows[0].note, 'shelf recount');
    const journalsBefore = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM journal_entries`.execute(db);
    const zeroAudit = await binsService.quickAuditUpdate(
      { binId: 20, productId: 20, countedQty: 28, notes: 'verified' } as never,
      adjuster,
    );
    const zeroMovement = await sql<{ qty: string; note: string }>`
      SELECT qty, note FROM stock_movements WHERE id = ${Number(zeroAudit.movementId)}`.execute(db);
    assert.equal(Number(zeroMovement.rows[0].qty), 0);
    assert.equal(zeroMovement.rows[0].note, 'verified');
    const journalsAfter = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM journal_entries`.execute(db);
    assert.equal(Number(journalsAfter.rows[0].n), Number(journalsBefore.rows[0].n));

    // ---- P1-23 M: inactive bin / location / product ----
    await sql`INSERT INTO warehouse_bins (id, tenant_id, account_id, location_id, code, barcode, is_active)
      VALUES (21, 't1', 'a1', 1, 'OFF', 'BIN-OFF', false), (22, 't1', 'a1', 1, 'A2', 'BIN-A2', true), (23, 't1', 'a1', 7, 'OLD', 'BIN-OLD', true)`.execute(
      db,
    );
    await expectCode(
      binsService.quickAuditUpdate({ binId: 21, productId: 20, countedQty: 28 } as never, AUTH),
      'BIN_INACTIVE',
    );
    await seedProduct(21, 10, 1, { isActive: false });
    await seedStock(21, 1, 1, 10);
    await expectCode(
      binsService.quickReassignProduct({ binId: 22, productId: 21, quantity: 5 } as never, AUTH),
      'BIN_PRODUCT_INACTIVE',
    );
    await expectCode(
      binsService.quickReassignProduct({ binId: 23, productId: 20, quantity: 5 } as never, AUTH),
      'BIN_LOCATION_INACTIVE',
    );

    // ---- P1-23 N: single primary cleanup ----
    await seedProduct(22, 40, 1);
    await seedStock(22, 1, 1, 40);
    await sql`INSERT INTO warehouse_bins (id, tenant_id, account_id, location_id, code, barcode, is_active)
      VALUES (24, 't1', 'a1', 1, 'P1', 'BIN-P1', true), (25, 't1', 'a1', 1, 'P2', 'BIN-P2', true)`.execute(db);
    await sql`INSERT INTO product_bin_allocations (tenant_id, account_id, bin_id, product_id, quantity, is_primary)
      VALUES ('t1', 'a1', 24, 22, 10, true), ('t1', 'a1', 25, 22, 10, false)`.execute(db);
    await sql`UPDATE products SET primary_bin_id = 24, bin_location = 'P1' WHERE id = 22`.execute(db);
    await binsService.quickReassignProduct({ binId: 25, productId: 22, quantity: 12, isPrimary: true } as never, AUTH);
    const primaries = await sql<{ bin_id: number; is_primary: boolean }>`
      SELECT bin_id, is_primary FROM product_bin_allocations WHERE product_id = 22 ORDER BY bin_id`.execute(db);
    assert.deepEqual(
      primaries.rows.map((r) => [Number(r.bin_id), Boolean(r.is_primary)]),
      [
        [24, false],
        [25, true],
      ],
    );
    const primaryPointer = await sql<{
      primary_bin_id: number;
    }>`SELECT primary_bin_id FROM products WHERE id = 22`.execute(db);
    assert.equal(Number(primaryPointer.rows[0].primary_bin_id), 25);
    await binsService.quickReassignProduct({ binId: 25, productId: 22, quantity: 0 } as never, AUTH);
    const cleared = await sql<{
      primary_bin_id: number | null;
    }>`SELECT primary_bin_id FROM products WHERE id = 22`.execute(db);
    assert.equal(cleared.rows[0].primary_bin_id, null);
    const primariesAfter = await sql<{ n: string }>`
      SELECT COUNT(*) AS n FROM product_bin_allocations WHERE product_id = 22 AND is_primary = true`.execute(db);
    assert.equal(Number(primariesAfter.rows[0].n), 0);

    // ---- P1-23 O: updateBin capacity validation ----
    await expectHttp(binsService.updateBin(20, { capacity: -5 } as never, AUTH), 400);
    await binsService.updateBin(20, { capacity: 12 } as never, AUTH);
    const updatedCap = await sql<{ capacity: string }>`SELECT capacity FROM warehouse_bins WHERE id = 20`.execute(db);
    assert.equal(Number(updatedCap.rows[0].capacity), 12);

    console.log('van pack3 stocktake/category/bins checks passed');
  } finally {
    await db.destroy();
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
