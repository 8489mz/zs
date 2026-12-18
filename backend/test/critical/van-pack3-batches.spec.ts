/*
 * INV-BATCH-LEDGER-UNIFIED-PACK3
 * Van Package 3 slice B: generic (inventory_batches) lots in stocktake
 * count + adjustment increase/decrease, one batch-ledger precedence
 * resolver, damaged write-off explicit expired allocation, and the
 * van-load batch-cover gate. Drives the REAL helpers and the REAL
 * InventoryAdjustmentService on PGlite.
 *
 * Pins:
 * (a) resolveBatchLedger precedence: pharmacy wins while it holds
 *     stock / drug-linked; drained pharmacy + generic rows engages
 *     the generic ledger; no rows = pooled (null).
 * (b) generic stocktake count reconciles lots to the counted qty,
 *     a new lot may have no expiry (NULL), a name row merges into a
 *     stored NULL-expiry lot (NULL == NULL), past expiry on a new lot
 *     is refused, and a batch sum != counted qty is refused.
 * (c) generic adjustment increase (new NULL-expiry lot + merge into a
 *     stored lot) and decrease (FEFO dispatch) reconcile; allocations
 *     not summing to the delta and decreases beyond batch cover are
 *     refused with nothing moved (no negative lots/stock).
 * (d) assertUntrackedStockMutation sees generic rows.
 * (e) damaged write-off: explicit expired allocation succeeds only
 *     with allowExpiredExplicit; without the flag it is refused and
 *     FEFO auto-allocation still skips expired lots.
 * (f) van load: batch cover below load qty is refused
 *     (VAN_LOAD_BATCH_SHORTFALL); the narrow pooled exception loads
 *     only with pooled receipts at the source covering the shortfall
 *     and physical pooled balance behind it, audit-logged.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AuditService } from '../../src/core/audit/audit.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { InventoryAdjustmentService } from '../../src/modules/inventory/services/inventory-adjustment.service';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import {
  resolveBatchLedger,
  assertUntrackedStockMutation,
} from '../../src/modules/inventory/helpers/inventory-tracked-stock.helper';
import { reconcileStockCountTrace } from '../../src/modules/inventory/helpers/stock-count-trace.helper';
import { dispatchTrackedStock } from '../../src/modules/inventory/helpers/stock-transfer-trace.helper';
import {
  moveVanInventoryBatches,
  assertVanLoadBatchCover,
} from '../../src/modules/delivery-reps/services/van-inventory-batches.helper';

const auth = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'admin',
  permissions: [],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    INSERT INTO tenants VALUES ('t1');
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text);
    INSERT INTO branches VALUES (1, 't1');
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    INSERT INTO settings VALUES ('t1','currency','EGP'), ('t1','timezone','Africa/Cairo');
    INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, name text, is_active boolean DEFAULT true, location_type text);
    INSERT INTO stock_locations VALUES (1,'t1',1,'Main',true,NULL), (2,'t1',1,'Transit',true,'in_transit');
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, sku text,
      stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0,
      track_serials boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, serial_number text,
      imei_2 text, status text, product_id bigint, purchase_id bigint, purchase_item_id bigint,
      location_id bigint, branch_id bigint, cost_price numeric, sale_id bigint, sale_item_id bigint,
      warranty_end_date date, notes text, updated_at timestamptz);
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, product_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint,
      batch_number text, expiry_date date, quantity numeric DEFAULT 0, unit_cost numeric, location_id bigint,
      supplier_name text, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset', account_group text DEFAULT '', is_active boolean DEFAULT true, is_tax boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, is_system boolean DEFAULT false, is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, normal_balance text DEFAULT '');
    INSERT INTO accounting_accounts (id, tenant_id, code, account_type) VALUES
      (1140,'t1','1140','asset'), (2125,'t1','2125','liability'), (4100,'t1','4100','revenue'),
      (5100,'t1','5100','expense'), (5190,'t1','5190','expense'), (5200,'t1','5200','expense'),
      (5300,'t1','5300','expense'), (7100,'t1','7100','revenue');
    CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
      bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
      inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
      cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
      purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
      lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    INSERT INTO accounting_settings VALUES (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
    CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text, period_number int, start_date date, end_date date);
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
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric,
      reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, import_receipt_id bigint);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, details text,
      event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number text, expiry_date varchar(30), quantity numeric DEFAULT 0, unit_cost numeric, location_id bigint,
      supplier_name text, status text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz, location_id bigint);
    CREATE TABLE purchase_items (id bigserial PRIMARY KEY, tenant_id text, purchase_id bigint, product_id bigint,
      qty numeric, unit_multiplier numeric DEFAULT 1, batch_number text, location_id bigint);
    CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, status text,
      remaining_quantity numeric DEFAULT 0, location_id bigint, receipt_date date, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
  `);
  return { pg, db };
}

function makeService(db: Kysely<Database>): InventoryAdjustmentService {
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  const posting = new AccountingPostingService(foundation);
  return new InventoryAdjustmentService(
    db as never,
    new TransactionHelper(),
    new AuditService(db as never),
    { listStockMovements: async () => ({ stockMovements: [] }) } as never,
    new InventoryScopeService(db as never),
    { check: async () => null, commitOperation: async () => undefined } as never,
    posting,
  );
}

async function seedProduct(db: Kysely<Database>, id: number, stock: number): Promise<void> {
  await sql`INSERT INTO products (id, tenant_id, account_id, name, stock_qty, reserved_qty, cost_price, is_active, track_serials) VALUES (${id}, 't1', 'a1', ${`Product ${id}`}, ${stock}, 0, 10, true, false)`.execute(
    db,
  );
  await sql`INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty, reserved_qty) VALUES ('t1', 'a1', ${id}, 1, 1, ${stock}, 0)`.execute(
    db,
  );
}

async function seedGenericLot(
  db: Kysely<Database>,
  productId: number,
  batchNumber: string,
  expiry: string | null,
  qty: number,
  locationId = 1,
  status = 'active',
): Promise<number> {
  const row = await sql<{
    id: number;
  }>`INSERT INTO inventory_batches (tenant_id, account_id, product_id, batch_number, expiry_date, quantity, unit_cost, location_id, status) VALUES ('t1', 'a1', ${productId}, ${batchNumber}, ${expiry}, ${qty}, 10, ${locationId}, ${status}) RETURNING id`.execute(
    db,
  );
  return Number(row.rows[0].id);
}

async function lotQty(db: Kysely<Database>, table: string, id: number): Promise<number> {
  const row = await sql<{ quantity: string }>`SELECT quantity FROM ${sql.table(table)} WHERE id = ${id}`.execute(db);
  return Number(row.rows[0].quantity);
}

async function readStock(db: Kysely<Database>, productId: number): Promise<number> {
  const row = await sql<{ stock_qty: string }>`SELECT stock_qty FROM products WHERE id = ${productId}`.execute(db);
  return Number(row.rows[0].stock_qty);
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected rejection with ${code}`);
  assert.equal((caught as { code?: string }).code, code);
}

const scope = { tenantId: 't1', accountId: 'a1' };

async function main(): Promise<void> {
  const { db } = await makeDb();
  try {
    // (a) precedence + (d) untracked guard sees generic rows.
    {
      {
        await seedProduct(db, 20, 10);
        assert.equal(await resolveBatchLedger(db as never, scope, 20), null);
        await assertUntrackedStockMutation(db as never, scope, 20);
        const genericId = await seedGenericLot(db, 20, 'G-1', '2030-01-01', 10);
        assert.equal(await resolveBatchLedger(db as never, scope, 20), 'inventory');
        await expectCode(
          assertUntrackedStockMutation(db as never, scope, 20),
          'BATCH_TRACKED_STOCK_REQUIRES_RECONCILIATION',
        );
        // Legacy pharmacy row holding stock wins over generic rows.
        await sql`INSERT INTO pharmacy_batches (tenant_id, account_id, product_id, drug_id, batch_number, expiry_date, quantity, unit_cost, location_id, status) VALUES ('t1', 'a1', 20, NULL, 'P-1', '2030-01-01', 4, 10, 1, 'active')`.execute(
          db,
        );
        assert.equal(await resolveBatchLedger(db as never, scope, 20), 'pharmacy');
        // Drained pharmacy rows let the generic ledger engage.
        await sql`UPDATE pharmacy_batches SET quantity = 0, status = 'depleted' WHERE product_id = 20`.execute(db);
        assert.equal(await resolveBatchLedger(db as never, scope, 20), 'inventory');
        assert.ok(genericId > 0);
      }
    }

    // (b) generic stocktake count reconciliation.
    {
      {
        await seedProduct(db, 21, 10);
        const a = await seedGenericLot(db, 21, 'A', '2030-01-01', 6);
        const b = await seedGenericLot(db, 21, 'B', null, 4);
        const count = (countedQty: number, batchCounts: unknown) =>
          db.transaction().execute((trx) =>
            reconcileStockCountTrace(trx as never, scope, {
              itemId: 1,
              sessionId: 1,
              productId: 21,
              locationId: 1,
              branchId: 1,
              expectedQty: 10,
              countedQty,
              unitCost: 10,
              countedSerials: [],
              batchCounts,
            }),
          );
        // Batch sum != counted qty refused, nothing changes.
        await expectCode(
          count(9, [
            { batchId: a, countedQty: 5 },
            { batchId: b, countedQty: 3 },
          ]),
          'COUNT_BATCH_COUNTS_REQUIRED',
        );
        // Negative counted lot refused.
        await expectCode(
          count(9, [
            { batchId: a, countedQty: 13 },
            { batchId: b, countedQty: -4 },
          ]),
          'COUNT_BATCH_COUNTS_REQUIRED',
        );
        assert.equal(await lotQty(db, 'inventory_batches', a), 6);
        // Count 9: A 6->5, B named by batch number with no expiry merges NULL==NULL (4->4).
        await count(9, [
          { batchId: a, countedQty: 5 },
          { batchNumber: 'B', countedQty: 4 },
        ]);
        assert.equal(await lotQty(db, 'inventory_batches', a), 5);
        assert.equal(await lotQty(db, 'inventory_batches', b), 4);
        // Simulate the caller stock write, then count up with a brand-new
        // no-expiry lot C (NULL expiry stored).
        await sql`UPDATE products SET stock_qty = 9 WHERE id = 21`.execute(db);
        await sql`UPDATE product_location_stock SET qty = 9 WHERE product_id = 21`.execute(db);
        await count(11, [
          { batchId: a, countedQty: 5 },
          { batchId: b, countedQty: 4 },
          { batchNumber: 'C', countedQty: 2 },
        ]);
        const lots = await sql<{
          batch_number: string;
          expiry_date: string | null;
          quantity: string;
        }>`SELECT batch_number, expiry_date, quantity FROM inventory_batches WHERE product_id = 21 ORDER BY batch_number`.execute(
          db,
        );
        assert.deepEqual(
          lots.rows.map((r) => [r.batch_number, r.expiry_date, Number(r.quantity)]),
          [
            ['A', '2030-01-01', 5],
            ['B', null, 4],
            ['C', null, 2],
          ],
        );
        // Past expiry on a new lot refused.
        await sql`UPDATE products SET stock_qty = 11 WHERE id = 21`.execute(db);
        await sql`UPDATE product_location_stock SET qty = 11 WHERE product_id = 21`.execute(db);
        await expectCode(
          count(12, [
            { batchId: a, countedQty: 5 },
            { batchId: b, countedQty: 4 },
            { batchNumber: 'C', countedQty: 2 },
            { batchNumber: 'D', expiryDate: '2020-01-01', countedQty: 1 },
          ]),
          'COUNT_BATCH_NEW_INVALID',
        );
      }
    }

    // (c) generic adjustment increase/decrease through the real service.
    {
      {
        await seedProduct(db, 22, 10);
        const a = await seedGenericLot(db, 22, 'A', '2030-01-01', 6);
        const b = await seedGenericLot(db, 22, 'B', null, 4);
        const service = makeService(db);
        const adjust = (payload: Record<string, unknown>) =>
          service.createInventoryAdjustment(
            { productId: 22, locationId: 1, branchId: 1, reason: 'pack3', ...payload } as never,
            auth,
          );
        // Allocations not summing to the delta refused, nothing moves.
        await expectCode(
          adjust({ actionType: 'add', qty: 3, batchAllocations: [{ batchId: a, qty: 2 }] }),
          'ADJUSTMENT_TRACKED_INCREASE_UNDOCUMENTED',
        );
        assert.equal(await readStock(db, 22), 10);
        // Increase: merge into stored NULL-expiry lot B by name (+1) and a
        // new no-expiry lot C (+2) = delta 3.
        await adjust({
          actionType: 'add',
          qty: 3,
          batchAllocations: [
            { batchNumber: 'B', qty: 1 },
            { batchNumber: 'C', qty: 2 },
          ],
        });
        assert.equal(await readStock(db, 22), 13);
        assert.equal(await lotQty(db, 'inventory_batches', b), 5);
        const c = await sql<{
          id: number;
          expiry_date: string | null;
        }>`SELECT id, expiry_date FROM inventory_batches WHERE batch_number = 'C'`.execute(db);
        assert.equal(c.rows[0].expiry_date, null);
        // Decrease beyond batch cover refused; stock and lots unchanged, never negative.
        await expectCode(adjust({ actionType: 'deduct', qty: 20 }), 'TRANSFER_BATCH_ALLOCATION_REQUIRED');
        assert.equal(await readStock(db, 22), 13);
        assert.equal(await lotQty(db, 'inventory_batches', a), 6);
        // FEFO decrease of 7: A (dated) drains first, then B/C (NULL last).
        await adjust({ actionType: 'deduct', qty: 7 });
        assert.equal(await readStock(db, 22), 6);
        assert.equal(await lotQty(db, 'inventory_batches', a), 0);
        const remaining = await sql<{
          total: string;
        }>`SELECT COALESCE(SUM(quantity),0) AS total FROM inventory_batches WHERE product_id = 22`.execute(db);
        assert.equal(Number(remaining.rows[0].total), 6);
      }
    }

    // (e) damaged write-off explicit expired allocation.
    {
      {
        await seedProduct(db, 23, 10);
        const fresh = await seedGenericLot(db, 23, 'FRESH', '2030-01-01', 6);
        const expired = await seedGenericLot(db, 23, 'OLD', '2020-01-01', 4, 1, 'expired');
        const dispatch = (input: Record<string, unknown>, options?: { allowExpiredExplicit?: boolean }) =>
          db
            .transaction()
            .execute((trx) =>
              dispatchTrackedStock(
                trx as never,
                scope,
                { productId: 23, qty: 4, ...input } as never,
                1,
                1,
                null,
                99,
                options,
              ),
            );
        // Explicit expired without the write-off flag: refused.
        await expectCode(
          dispatch({ batchAllocations: [{ batchId: expired, qty: 4 }] }),
          'TRANSFER_BATCH_NOT_AVAILABLE',
        );
        // FEFO auto with the flag still skips expired: 4 comes from FRESH
        // only when auto... use qty 8 to prove auto cannot reach expired.
        await expectCode(
          db.transaction().execute((trx) =>
            dispatchTrackedStock(trx as never, scope, { productId: 23, qty: 8 } as never, 1, 1, null, 99, {
              allowExpiredExplicit: true,
            }),
          ),
          'TRANSFER_BATCH_ALLOCATION_REQUIRED',
        );
        assert.equal(await lotQty(db, 'inventory_batches', fresh), 6);
        assert.equal(await lotQty(db, 'inventory_batches', expired), 4);
        // Explicit expired WITH the write-off flag: written off.
        const trace = await dispatch(
          { batchAllocations: [{ batchId: expired, qty: 4 }] },
          { allowExpiredExplicit: true },
        );
        assert.equal(trace.batchTracking.length, 1);
        assert.equal(await lotQty(db, 'inventory_batches', expired), 0);
        assert.equal(await lotQty(db, 'inventory_batches', fresh), 6);
      }
    }

    // (f) van-load batch-cover gate + pooled exception.
    {
      {
        await sql`INSERT INTO stock_locations (id, tenant_id, branch_id, name, is_active, location_type) VALUES (3, 't1', 1, 'Van', true, 'van')`.execute(
          db,
        );
        // Product 24: batch cover 3, physical stock 5, load 5, no pooled
        // receipts -> refused.
        await seedProduct(db, 24, 5);
        await seedGenericLot(db, 24, 'G-24', '2030-01-01', 3);
        const moved24 = await db.transaction().execute(async (trx) => {
          const moved = await moveVanInventoryBatches(trx as never, scope, 24, 5, 1, 3);
          await sql`UPDATE product_location_stock SET qty = 0 WHERE product_id = 24 AND location_id = 1`.execute(
            trx as never,
          );
          return moved;
        });
        assert.equal(moved24, 3);
        await expectCode(
          assertVanLoadBatchCover(db as never, scope, {
            productId: 24,
            qty: 5,
            movedQty: moved24,
            fromLocationId: 1,
            toLocationId: 3,
          }),
          'VAN_LOAD_BATCH_SHORTFALL',
        );
        // Product 25: same shape plus a pooled receipt of 2 at the source
        // -> exception loads and audit-logs.
        await seedProduct(db, 25, 5);
        await seedGenericLot(db, 25, 'G-25', '2030-01-01', 3);
        await sql`INSERT INTO purchases (id, tenant_id, status, cancelled_at, location_id) VALUES (1, 't1', 'completed', NULL, 1)`.execute(
          db,
        );
        await sql`INSERT INTO purchase_items (tenant_id, purchase_id, product_id, qty, unit_multiplier, batch_number, location_id) VALUES ('t1', 1, 25, 2, 1, NULL, 1)`.execute(
          db,
        );
        const moved25 = await db.transaction().execute(async (trx) => {
          const moved = await moveVanInventoryBatches(trx as never, scope, 25, 5, 1, 3);
          await sql`UPDATE product_location_stock SET qty = 0 WHERE product_id = 25 AND location_id = 1`.execute(
            trx as never,
          );
          return moved;
        });
        const verdict = await assertVanLoadBatchCover(db as never, scope, {
          productId: 25,
          qty: 5,
          movedQty: moved25,
          fromLocationId: 1,
          toLocationId: 3,
        });
        assert.deepEqual(verdict, { shortfall: 2, pooledException: true });
        const audits = await sql<{
          n: number;
        }>`SELECT COUNT(*)::int AS n FROM audit_logs WHERE event_code = 'VAN_LOAD_POOLED_BATCH_EXCEPTION'`.execute(db);
        assert.equal(Number(audits.rows[0].n), 1);
        // Pooled receipts without physical pooled balance do not load:
        // product 26 receipts cover, but source stock was only the batch 3
        // (load 5 already impossible physically; gate still refuses).
        await seedProduct(db, 26, 3);
        await seedGenericLot(db, 26, 'G-26', '2030-01-01', 3);
        await sql`INSERT INTO purchase_items (tenant_id, purchase_id, product_id, qty, unit_multiplier, batch_number, location_id) VALUES ('t1', 1, 26, 2, 1, '', 1)`.execute(
          db,
        );
        await sql`UPDATE product_location_stock SET qty = -2 WHERE product_id = 26 AND location_id = 1`.execute(db);
        await sql`UPDATE inventory_batches SET quantity = 0, status = 'depleted' WHERE product_id = 26`.execute(db);
        await expectCode(
          assertVanLoadBatchCover(db as never, scope, {
            productId: 26,
            qty: 5,
            movedQty: 3,
            fromLocationId: 1,
            toLocationId: 3,
          }),
          'VAN_LOAD_BATCH_SHORTFALL',
        );
        // Untracked product: shortfall is not a batch problem.
        await seedProduct(db, 27, 5);
        assert.deepEqual(
          await assertVanLoadBatchCover(db as never, scope, {
            productId: 27,
            qty: 5,
            movedQty: 0,
            fromLocationId: 1,
            toLocationId: 3,
          }),
          { shortfall: 0, pooledException: false },
        );
      }
    }

    console.log('van pack3 batches checks passed');
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
