/*
 * INV-UNITS-QUARANTINE-RELEASE-PACK3
 * Van Package 3 slice E (P1-24 units, P1-25 quarantine, migration
 * 0363 guards), driving the REAL migration, QualityAssuranceService,
 * CreatePreSalesOrderSlice, VanRequisitionsService and catalog
 * normalizer on PGlite.
 *
 * P1-24: a client multiplier was trusted verbatim in pre-sales
 * (qty x claimed multiplier reserved stock), van-load cartons/pieces
 * and packingText were stored as sent, fractional pack multipliers
 * for discrete goods were accepted at product save, and base-qty
 * conversion silently rounded non-3dp results. Now product_units is
 * the authority, convertToBase is the one conversion (rejecting
 * non-3dp discrete results), cartons/pieces must reproduce qty, and
 * packingText is recomputed server-side.
 *
 * P1-25: quarantine release capped each inspection at accepted_qty
 * with no memory, so a second passed inspection released the same
 * quantity again. Migration 0363 adds quarantine_released_qty
 * (backfilled from passed/conditional inspection accepted sums,
 * capped per line — allocation across same-product lines is
 * reconstructed in line order, documented in the migration), batch
 * quantity >= 0 checks, bin allocation uniqueness + qty check, and
 * the van journal unique index extended to van_reload_transfer /
 * van_inter_van_transfer. The release locks GRN lines, requires a
 * posted GRN, a real quarantine source and an active sellable
 * target, moves batch quantity with the stock, increments
 * released_qty in-transaction, throws on an unresolved reference,
 * and returns releasedQty. No journal.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { migration as migration0363 } from '../../src/database/migrations/2040000000363_van_pack3_units_quarantine_guards';
import { QualityAssuranceService } from '../../src/modules/inventory/services/quality-assurance.service';
import { CreatePreSalesOrderSlice } from '../../src/modules/delivery-reps/services/van-pre-sales/create-pre-sales-order';
import { VanRequisitionsService } from '../../src/modules/delivery-reps/services/van-requisitions.service';
import { CatalogProductService } from '../../src/modules/catalog/services/catalog-product.service';
import { assertIntegerMultipliersForDiscrete, convertToBase } from '../../src/common/utils/packaging-units.util';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const ACCOUNT = 'a1';
const auth = {
  tenantId: TENANT,
  accountId: ACCOUNT,
  role: 'admin',
  userId: 1,
  username: 'tester',
  permissions: [],
} as unknown as AuthContext;

async function expectCode(fn: () => Promise<any>, code: string): Promise<any> {
  try {
    await fn();
  } catch (error: any) {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    return error;
  }
  assert.fail(`expected ${code} but the call succeeded`);
}

function expectThrowCode(fn: () => any, code: string): void {
  try {
    fn();
  } catch (error: any) {
    assert.equal(error?.code, code, `expected ${code}, got ${error?.code}: ${error?.message}`);
    return;
  }
  assert.fail(`expected ${code} but the call succeeded`);
}

/** Pre-0363 schema: every table the migration guards, no released column. */
async function makeMigrationDb(): Promise<{ pg: PGlite; db: Kysely<any> }> {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      product_id bigint, batch_number text, expiry_date text, quantity numeric(14,3) NOT NULL DEFAULT 0,
      unit_cost numeric DEFAULT 0, location_id bigint, supplier_name text, status text DEFAULT 'active',
      notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      product_id bigint, drug_id bigint, batch_number text, expiry_date text,
      quantity numeric(14,3) NOT NULL DEFAULT 0, unit_cost numeric DEFAULT 0, location_id bigint,
      supplier_name text, status text DEFAULT 'active', notes text,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE goods_receipt_notes (id bigint PRIMARY KEY, tenant_id text, account_id text,
      doc_no text, location_id bigint, status text DEFAULT 'draft');
    CREATE TABLE goods_receipt_lines (id bigint PRIMARY KEY, tenant_id text, grn_id bigint,
      product_id bigint, ordered_qty numeric, received_qty numeric, accepted_qty numeric,
      rejected_qty numeric, batch_number text, unit_cost numeric, quarantine_location_id bigint);
    CREATE TABLE quality_inspections (id text PRIMARY KEY, tenant_id text, point_id text,
      reference_doc_type text, reference_doc_id text, product_id bigint, inspected_qty numeric,
      accepted_qty numeric, rejected_qty numeric, status text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint);
    CREATE TABLE product_bin_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      bin_id bigint, product_id bigint, quantity numeric(14,3) NOT NULL DEFAULT 0,
      is_primary boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

/** Service schema: QA quarantine + pre-sales + requisitions in one fixture. */
async function makeServiceDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    INSERT INTO settings VALUES ('t1','currency','EGP'), ('t1','timezone','Africa/Cairo');
    INSERT INTO settings VALUES ('t1','vanPreSalesEnabled','true'),('t1','vanBogoEnabled','true'),('t1','vanAutoCommissionEnabled','true');
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
    CREATE TABLE tenants (id text PRIMARY KEY);
    INSERT INTO tenants VALUES ('t1');
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, default_stock_location_id bigint);
    INSERT INTO branches VALUES (5,'t1',1);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint,
      name text, code text, location_type text, is_active boolean DEFAULT true);
    INSERT INTO stock_locations (id,tenant_id,account_id,branch_id,name,location_type,is_active) VALUES
      (1,'t1','a1',5,'Main','branch_stock',true),
      (2,'t1','a1',5,'Quarantine','quarantine',true),
      (3,'t1','a1',5,'Damaged','damaged',true);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text);
    INSERT INTO users VALUES (1,'t1','tester');
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text,
      name text, vehicle_plate text, van_location_id bigint, is_active boolean DEFAULT true, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, rep_id bigint,
      source_warehouse_id bigint, status text);
    INSERT INTO delivery_representatives VALUES (7,'t1','a1','Rep',NULL,NULL,true),(8,'t1','a1','Rep2',NULL,NULL,true);
    CREATE TABLE fleet_vehicle_drivers (id bigserial PRIMARY KEY, rep_id bigint, vehicle_id bigint, tenant_id text, is_active boolean);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, plate_number text, assigned_rep_id bigint);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, barcode text,
      cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0,
      credit_price numeric, consumer_price numeric, stock_qty numeric DEFAULT 0,
      reserved_qty numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false,
      updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      name text, multiplier numeric, barcode text, is_base_unit boolean DEFAULT false,
      is_sale_unit_default boolean DEFAULT false, is_purchase_unit_default boolean DEFAULT false,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0,
      reserved_qty numeric DEFAULT 0, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric,
      total_cost numeric, reason text, note text, reference_type text, reference_id bigint,
      branch_id bigint, location_id bigint, created_by bigint, import_receipt_id bigint,
      created_at timestamptz DEFAULT NOW());
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint);
    CREATE TABLE goods_receipt_notes (id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      purchase_order_id bigint, supplier_id bigint, location_id bigint, status text DEFAULT 'draft',
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE goods_receipt_lines (id bigint PRIMARY KEY, tenant_id text, account_id text, grn_id bigint,
      purchase_order_item_id bigint, product_id bigint, ordered_qty numeric, received_qty numeric,
      accepted_qty numeric, rejected_qty numeric, batch_number text, expiry_date date,
      unit_cost numeric, landed_unit_cost numeric, quarantine_location_id bigint,
      quarantine_released_qty numeric NOT NULL DEFAULT 0, notes text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE quality_control_points (id text PRIMARY KEY, tenant_id text, name text, product_id bigint,
      trigger_stage text, test_type text, norm_measure_min numeric, norm_measure_max numeric,
      measure_unit text, instructions text, is_mandatory boolean DEFAULT true, created_at timestamptz);
    CREATE TABLE quality_inspections (id text PRIMARY KEY, tenant_id text, point_id text,
      reference_doc_type text, reference_doc_id text, product_id bigint, inspected_qty numeric,
      accepted_qty numeric, rejected_qty numeric, measured_value numeric, status text,
      inspector_id text, notes text, created_at timestamptz);
    CREATE TABLE quality_non_conformance_reports (id text PRIMARY KEY, tenant_id text, ncr_number text,
      inspection_id text, product_id bigint, defect_description text, severity text, root_cause text,
      disposition_action text, status text, resolution_notes text, assigned_to text,
      closed_at timestamptz, created_at timestamptz, updated_at timestamptz);
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, product_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      drug_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric,
      location_id bigint, supplier_name text, status text, notes text,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric,
      location_id bigint, supplier_name text, status text, notes text,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
    CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text,
      phone text, address text, is_active boolean DEFAULT true, balance numeric DEFAULT 0,
      updated_at timestamptz DEFAULT NOW(), metadata text, customer_type text, credit_limit numeric DEFAULT 0);
    CREATE TABLE product_offers (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, offer_type text,
      value numeric, min_qty numeric, start_date date, end_date date, bogo_buy_qty numeric,
      bogo_get_qty numeric, bogo_discount_percent numeric, is_active boolean);
    CREATE TABLE sales_orders (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, order_number text,
      customer_id bigint, customer_name text, customer_phone text, customer_address text, branch_id bigint,
      warehouse_location_id bigint, rep_id bigint, order_source text, payment_terms text,
      subtotal numeric DEFAULT 0, discount_amount numeric DEFAULT 0, tax_amount numeric DEFAULT 0,
      total_amount numeric DEFAULT 0, status text, notes text, delivery_date timestamptz,
      created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, sale_id bigint, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text);
    CREATE TABLE sales_order_items (id bigserial PRIMARY KEY, tenant_id text, account_id text,
      sales_order_id bigint, product_id bigint, product_name text, unit_name text, unit_multiplier numeric,
      quantity numeric, reserved_quantity numeric, delivered_quantity numeric, unit_price numeric,
      consumer_price numeric, pricing_tier_type text, unit_offer_savings numeric, discount numeric,
      total numeric, created_at timestamptz DEFAULT NOW(), rejected_quantity numeric DEFAULT 0);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text,
      notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz,
      client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { pg, db };
}

async function seedProductWithCarton(db: Kysely<Database>, productId: number, stock: number): Promise<void> {
  const anyDb = db as any;
  await anyDb
    .insertInto('products')
    .values({
      id: productId,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: `Widget ${productId}`,
      barcode: `62200000000${productId}`,
      cost_price: 10,
      retail_price: 20,
      credit_price: 22,
      stock_qty: stock,
      reserved_qty: 0,
      is_active: true,
    })
    .execute();
  await anyDb
    .insertInto('product_units')
    .values([
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: productId,
        name: 'قطعة',
        multiplier: 1,
        is_base_unit: true,
        is_sale_unit_default: true,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: productId,
        name: 'كرتونة',
        multiplier: 12,
        is_base_unit: false,
        is_sale_unit_default: false,
      },
    ])
    .execute();
  await anyDb
    .insertInto('product_location_stock')
    .values({
      tenant_id: TENANT,
      account_id: ACCOUNT,
      product_id: productId,
      branch_id: 5,
      location_id: 1,
      qty: stock,
      reserved_qty: 0,
    })
    .execute();
}

async function main(): Promise<void> {
  // ---- Cases 1-2: migration pre-checks, up / backfill / guards / idempotent / down / up
  {
    const { pg, db } = await makeMigrationDb();
    try {
      // Case 2 first, on this same database: pre-checks fail loudly
      // naming violators, nothing is silently fixed. Order matters
      // because a direct up() here is not wrapped in the runner
      // transaction, so sections before the failing one have already
      // applied (idempotently) when the pre-check throws.
      await sql`INSERT INTO inventory_batches (id,tenant_id,account_id,product_id,batch_number,quantity)
        VALUES (42,'t9','a9',77,'BNEG',-2)`.execute(db);
      await assert.rejects(
        () => migration0363.up(db),
        /id=42 tenant=t9 product=77 qty=-2/,
        'negative batch pre-check names the row',
      );
      await sql`DELETE FROM inventory_batches WHERE id=42`.execute(db);
      await sql`INSERT INTO journal_entries (tenant_id,source_type,source_id) VALUES
        ('t1','van_inter_van_transfer',5),('t1','van_inter_van_transfer',5)`.execute(db);
      await assert.rejects(
        () => migration0363.up(db),
        /van_inter_van_transfer#5 x2/,
        'duplicate journal pre-check names the group',
      );
      await sql`DELETE FROM journal_entries`.execute(db);
      await sql`INSERT INTO product_bin_allocations (tenant_id,account_id,bin_id,product_id,quantity) VALUES
        ('t1','a1',3,10,1),('t1','a1',3,10,2)`.execute(db);
      await assert.rejects(() => migration0363.up(db), /bin=3 product=10/, 'duplicate bin pre-check names the group');
      await sql`DELETE FROM product_bin_allocations`.execute(db);
      console.log('  case 2 passed: migration pre-checks name violators');

      await sql`INSERT INTO goods_receipt_notes VALUES (1,'t1','a1','GRN-1',1,'posted'),(2,'t1','a1','GRN-2',1,'posted')`.execute(
        db,
      );
      await sql`INSERT INTO goods_receipt_lines VALUES
        (11,'t1',1,10,10,10,10,0,'B1',100,2),
        (12,'t1',2,20,8,8,8,0,NULL,50,2)`.execute(db);
      // Line 11: passed 6 by doc_no + conditional 5 by line id ->
      // backfill caps at accepted 10. Line 12: failed 8 ignored,
      // passed 3 counted.
      await sql`INSERT INTO quality_inspections (id,tenant_id,reference_doc_type,reference_doc_id,product_id,inspected_qty,accepted_qty,rejected_qty,status) VALUES
        ('q1','t1','goods_receipt','GRN-1',10,6,6,0,'passed'),
        ('q2','t1','goods_receipt','11',10,5,5,0,'conditional'),
        ('q3','t1','goods_receipt','GRN-2',20,8,0,8,'failed'),
        ('q4','t1','goods_receipt','GRN-2',20,3,3,0,'passed')`.execute(db);
      await sql`INSERT INTO inventory_batches (tenant_id,account_id,product_id,batch_number,quantity,location_id)
        VALUES ('t1','a1',10,'B1',4,2)`.execute(db);
      await sql`INSERT INTO product_bin_allocations (tenant_id,account_id,bin_id,product_id,quantity)
        VALUES ('t1','a1',1,10,5)`.execute(db);
      await sql`INSERT INTO journal_entries (tenant_id,source_type,source_id)
        VALUES ('t1','van_reload_transfer',7)`.execute(db);

      await migration0363.up(db);
      await migration0363.up(db); // idempotent re-run

      const lines = await sql<{ id: string; released: string }>`
        SELECT id::text AS id, quarantine_released_qty::text AS released
        FROM goods_receipt_lines ORDER BY id`.execute(db);
      assert.equal(Number(lines.rows[0].released), 10, 'backfill capped at accepted_qty');
      assert.equal(Number(lines.rows[1].released), 3, 'failed inspection does not backfill');

      await assert.rejects(
        () =>
          sql`INSERT INTO inventory_batches (tenant_id,product_id,batch_number,quantity) VALUES ('t1',10,'BX',-1)`.execute(
            db,
          ),
        /chk_inventory_batches_quantity_nonnegative/,
        'negative inventory batch rejected by CHECK',
      );
      await assert.rejects(
        () =>
          sql`INSERT INTO pharmacy_batches (tenant_id,product_id,batch_number,quantity) VALUES ('t1',10,'BX',-1)`.execute(
            db,
          ),
        /chk_pharmacy_batches_quantity_nonnegative/,
        'negative pharmacy batch rejected by CHECK',
      );
      await assert.rejects(
        () => sql`UPDATE goods_receipt_lines SET quarantine_released_qty = 11 WHERE id = 11`.execute(db),
        /chk_grn_lines_quarantine_released_within_accepted/,
        'released above accepted rejected by CHECK',
      );
      await assert.rejects(
        () =>
          sql`INSERT INTO journal_entries (tenant_id,source_type,source_id) VALUES ('t1','van_reload_transfer',7)`.execute(
            db,
          ),
        /idx_journal_entries_van_sales_uniq/,
        'duplicate van_reload_transfer journal rejected',
      );
      await sql`INSERT INTO journal_entries (tenant_id,source_type,source_id) VALUES ('t1','van_inter_van_transfer',7)`.execute(
        db,
      );
      await assert.rejects(
        () =>
          sql`INSERT INTO journal_entries (tenant_id,source_type,source_id) VALUES ('t1','van_inter_van_transfer',7)`.execute(
            db,
          ),
        /idx_journal_entries_van_sales_uniq/,
        'duplicate van_inter_van_transfer journal rejected',
      );
      await assert.rejects(
        () =>
          sql`INSERT INTO product_bin_allocations (tenant_id,account_id,bin_id,product_id,quantity) VALUES ('t1','a1',1,10,1)`.execute(
            db,
          ),
        /uq_product_bin_allocations_tenant_bin_product/,
        'duplicate bin allocation rejected',
      );
      await assert.rejects(
        () =>
          sql`INSERT INTO product_bin_allocations (tenant_id,account_id,bin_id,product_id,quantity) VALUES ('t1','a1',2,10,-1)`.execute(
            db,
          ),
        /chk_product_bin_allocations_quantity_nonnegative/,
        'negative bin allocation rejected',
      );
      console.log('  case 1a passed: migration up, backfill, guards, idempotent');

      await migration0363.down(db);
      const col = await sql<{ n: string }>`
        SELECT COUNT(*)::text AS n FROM information_schema.columns
        WHERE table_name='goods_receipt_lines' AND column_name='quarantine_released_qty'`.execute(db);
      assert.equal(Number(col.rows[0].n), 0, 'down drops the released column');
      // Journal index restored to the 0315 list: the transfer source
      // is no longer unique, the old van sources still are.
      await sql`INSERT INTO journal_entries (tenant_id,source_type,source_id) VALUES ('t1','van_reload_transfer',7)`.execute(
        db,
      );
      await sql`DELETE FROM journal_entries WHERE source_type='van_reload_transfer' AND id = (SELECT MAX(id) FROM journal_entries)`.execute(
        db,
      );
      await migration0363.up(db);
      const rel = await sql<{ released: string }>`
        SELECT quarantine_released_qty::text AS released FROM goods_receipt_lines WHERE id=11`.execute(db);
      assert.equal(Number(rel.rows[0].released), 10, 'up after down backfills again');
      console.log('  case 1b passed: migration down restores, up re-applies');
    } finally {
      await db.destroy();
      await pg.close().catch(() => undefined);
    }
  }

  // ---- Case 3: quarantine release cap / steal prevention / batch move
  {
    const { pg, db } = await makeServiceDb();
    try {
      const anyDb = db as any;
      await seedProductWithCarton(db, 10, 10);
      // Move the seeded stock into quarantine: receipt posted 10 there.
      await anyDb.updateTable('product_location_stock').set({ location_id: 2 }).where('product_id', '=', 10).execute();
      await anyDb
        .insertInto('goods_receipt_notes')
        .values({
          id: 1,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'GRN-1',
          supplier_id: 9,
          location_id: 1,
          status: 'posted',
        })
        .execute();
      await anyDb
        .insertInto('goods_receipt_lines')
        .values({
          id: 11,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          grn_id: 1,
          product_id: 10,
          ordered_qty: 10,
          received_qty: 10,
          accepted_qty: 10,
          rejected_qty: 0,
          batch_number: 'B1',
          unit_cost: 100,
          landed_unit_cost: 100,
          quarantine_location_id: 2,
        })
        .execute();
      await anyDb
        .insertInto('inventory_batches')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: 10,
          batch_number: 'B1',
          expiry_date: '2027-01-01',
          quantity: 10,
          unit_cost: 100,
          location_id: 2,
          status: 'active',
        })
        .execute();

      const qa = new QualityAssuranceService(db as any);
      const locQty = async (locationId: number) => {
        const row = await anyDb
          .selectFrom('product_location_stock')
          .select('qty')
          .where('product_id', '=', 10)
          .where('location_id', '=', locationId)
          .executeTakeFirst();
        return Number(row?.qty || 0);
      };
      const batchQty = async (locationId: number) => {
        const rows = await anyDb
          .selectFrom('inventory_batches')
          .select('quantity')
          .where('product_id', '=', 10)
          .where('batch_number', '=', 'B1')
          .where('location_id', '=', locationId)
          .execute();
        return rows.reduce((sum: number, r: any) => sum + Number(r.quantity || 0), 0);
      };
      const releasedQty = async () => {
        const row = await anyDb
          .selectFrom('goods_receipt_lines')
          .select('quarantine_released_qty')
          .where('id', '=', 11)
          .executeTakeFirstOrThrow();
        return Number(row.quarantine_released_qty);
      };

      const first = await qa.recordInspection(auth, {
        referenceDocType: 'goods_receipt',
        referenceDocId: 'GRN-1',
        productId: 10,
        inspectedQty: 10,
        acceptedQty: 6,
        rejectedQty: 4,
        passed: false,
      } as any);
      assert.equal(first.releasedQty, 6, 'first release returns releasedQty');
      assert.equal(await locQty(2), 4, 'quarantine keeps the unreleased 4');
      assert.equal(await locQty(1), 6, 'target warehouse holds the released 6');
      assert.equal(await batchQty(2), 4, 'batch qty moves with the release (source)');
      assert.equal(await batchQty(1), 6, 'batch qty moves with the release (target)');
      assert.equal(await releasedQty(), 6, 'released_qty incremented in-transaction');
      const journals = await anyDb.selectFrom('journal_entries').select('id').execute();
      assert.equal(journals.length, 0, 'release posts no journal');

      // Repeat inspection trying to release 6 again: only 4 remain.
      await assert.rejects(
        () =>
          qa.recordInspection(auth, {
            referenceDocType: 'goods_receipt',
            referenceDocId: 'GRN-1',
            productId: 10,
            inspectedQty: 6,
            acceptedQty: 6,
            rejectedQty: 0,
            passed: true,
          } as any),
        /لا يمكن إفراج نفس الكمية مرتين/,
        'repeat release above the remaining cap is refused',
      );
      assert.equal(await locQty(1), 6, 'refused repeat moved nothing');
      assert.equal(await releasedQty(), 6, 'refused repeat incremented nothing');
      const inspectionsAfterRefusal = await anyDb.selectFrom('quality_inspections').select('id').execute();
      assert.equal(inspectionsAfterRefusal.length, 1, 'refused repeat recorded no inspection');

      const second = await qa.recordInspection(auth, {
        referenceDocType: 'goods_receipt',
        referenceDocId: '11',
        productId: 10,
        inspectedQty: 4,
        acceptedQty: 4,
        rejectedQty: 0,
        passed: true,
      } as any);
      assert.equal(second.releasedQty, 4, 'remaining 4 releases by line-id reference');
      assert.equal(await locQty(2), 0);
      assert.equal(await locQty(1), 10);
      assert.equal(await batchQty(1), 10, 'whole batch now at target');
      assert.equal(await releasedQty(), 10, 'released reaches accepted exactly');

      await assert.rejects(
        () =>
          qa.recordInspection(auth, {
            referenceDocType: 'goods_receipt',
            referenceDocId: 'GRN-1',
            productId: 10,
            inspectedQty: 1,
            acceptedQty: 1,
            rejectedQty: 0,
            passed: true,
          } as any),
        /تتجاوز المتبقي المحجوز/,
        'fully released line releases nothing more',
      );
      await assert.rejects(
        () =>
          qa.recordInspection(auth, {
            referenceDocType: 'goods_receipt',
            referenceDocId: 'GRN-404',
            productId: 10,
            inspectedQty: 1,
            acceptedQty: 1,
            rejectedQty: 0,
            passed: true,
          } as any),
        /غير موجود/,
        'unresolved GRN reference throws instead of no-op',
      );
      await assert.rejects(
        () =>
          qa.recordInspection(auth, {
            referenceDocType: 'goods_receipt',
            referenceDocId: 'GRN-1',
            productId: 10,
            inspectedQty: 2,
            acceptedQty: 3,
            rejectedQty: 0,
            passed: true,
          } as any),
        /لا يمكن قبول أو رفض أكثر مما تم فحصه/,
        'accepted above inspected is refused',
      );
      console.log('  case 3a passed: quarantine cap, steal prevention, batch move, releasedQty');

      // Draft GRN + short batch fail closed.
      await seedProductWithCarton(db, 20, 5);
      await anyDb.updateTable('product_location_stock').set({ location_id: 2 }).where('product_id', '=', 20).execute();
      await anyDb
        .insertInto('goods_receipt_notes')
        .values({
          id: 2,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'GRN-2',
          supplier_id: 9,
          location_id: 1,
          status: 'draft',
        })
        .execute();
      await anyDb
        .insertInto('goods_receipt_lines')
        .values({
          id: 21,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          grn_id: 2,
          product_id: 20,
          ordered_qty: 5,
          received_qty: 5,
          accepted_qty: 5,
          rejected_qty: 0,
          batch_number: 'B2',
          unit_cost: 50,
          quarantine_location_id: 2,
        })
        .execute();
      await assert.rejects(
        () =>
          qa.recordInspection(auth, {
            referenceDocType: 'goods_receipt',
            referenceDocId: 'GRN-2',
            productId: 20,
            inspectedQty: 5,
            acceptedQty: 5,
            rejectedQty: 0,
            passed: true,
          } as any),
        /غير مرحّل/,
        'draft GRN cannot release',
      );
      await anyDb.updateTable('goods_receipt_notes').set({ status: 'posted' }).where('id', '=', 2).execute();
      await anyDb
        .insertInto('inventory_batches')
        .values({
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: 20,
          batch_number: 'B2',
          quantity: 3,
          unit_cost: 50,
          location_id: 2,
          status: 'active',
        })
        .execute();
      await assert.rejects(
        () =>
          qa.recordInspection(auth, {
            referenceDocType: 'goods_receipt',
            referenceDocId: 'GRN-2',
            productId: 20,
            inspectedQty: 5,
            acceptedQty: 5,
            rejectedQty: 0,
            passed: true,
          } as any),
        /تشغيلة "B2"/,
        'short batch fails the release closed',
      );
      const line21 = await anyDb
        .selectFrom('goods_receipt_lines')
        .select('quarantine_released_qty')
        .where('id', '=', 21)
        .executeTakeFirstOrThrow();
      assert.equal(Number(line21.quarantine_released_qty), 0, 'short-batch release incremented nothing');
      console.log('  case 3b passed: draft GRN and short batch fail closed');
    } finally {
      await db.destroy();
      await pg.close().catch(() => undefined);
    }
  }

  // ---- Case 4: unit authority (pure conversion + catalog integer rule)
  {
    assert.equal(convertToBase(2, { name: 'كرتونة', multiplier: 12 }), 24);
    assert.equal(convertToBase(0.5, { name: 'كرتونة', multiplier: 12 }), 6);
    expectThrowCode(() => convertToBase(0.3333, { name: 'كرتونة', multiplier: 12 }), 'NON_3DP_BASE_QTY');
    const weightResult = convertToBase(1.2345, { name: 'كجم', multiplier: 1, isWeight: true });
    assert.equal(Number(weightResult.toFixed(3)), weightResult, 'weight result rounds to 3dp, never throws');
    expectThrowCode(
      () => assertIntegerMultipliersForDiscrete('قطعة', [{ name: 'كرتونة', multiplier: 12.5 }]),
      'INVALID_UNITS',
    );
    assertIntegerMultipliersForDiscrete('كجم', [{ name: 'شيكارة', multiplier: 2.5 }]);
    assertIntegerMultipliersForDiscrete('قطعة', [{ name: 'كرتونة', multiplier: 12 }]);

    const catalog = new CatalogProductService(
      {} as never,
      { log: async () => undefined } as never,
      { assertLocationScope: async () => undefined } as never,
    );
    const normalize = (catalog as any).normalizeProductPayload.bind(catalog);
    expectThrowCode(
      () =>
        normalize({
          name: 'Widget',
          units: [
            { name: 'قطعة', multiplier: 1, isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
            { name: 'كرتونة', multiplier: 12.5 },
          ],
        }),
      'INVALID_UNITS',
    );
    const weightProduct = normalize({
      name: 'Rice',
      units: [
        { name: 'كجم', multiplier: 1, isBaseUnit: true, isSaleUnit: true, isPurchaseUnit: true },
        { name: 'شيكارة', multiplier: 2.5 },
      ],
    });
    assert.equal(weightProduct.units[1].multiplier, 2.5, 'weight product keeps fractional pack multiplier');
    console.log('  case 4 passed: convertToBase 3dp rule + integer multiplier at unit save');
  }

  // ---- Case 5: pre-sales verified unit resolution (no client multiplier trust)
  {
    const { pg, db } = await makeServiceDb();
    try {
      const anyDb = db as any;
      await seedProductWithCarton(db, 10, 100);
      const slice = new CreatePreSalesOrderSlice(db, async () => 1);

      const created = await slice.createPreSalesOrder(7, TENANT, ACCOUNT, {
        clientTxId: 'p7-van-pack3-units-quaranti-1',
        customerName: 'عميل اختبار',
        paymentMethod: 'cash',
        warehouseLocationId: 1,
        items: [{ productId: 10, qty: 2, unitName: 'كرتونة', unitMultiplier: 999 }],
      } as any);
      const item = await anyDb
        .selectFrom('sales_order_items')
        .selectAll()
        .where('sales_order_id', '=', created.orderId)
        .executeTakeFirstOrThrow();
      assert.equal(Number(item.unit_multiplier), 12, 'stored multiplier is the verified row, not the claim 999');
      assert.equal(Number(item.reserved_quantity), 24, 'reserved base qty uses the verified multiplier');
      assert.equal(item.unit_name, 'كرتونة');

      await expectCode(
        () =>
          slice.createPreSalesOrder(7, TENANT, ACCOUNT, {
            clientTxId: 'p7-van-pack3-units-quaranti-2',
            customerName: 'عميل اختبار',
            paymentMethod: 'cash',
            warehouseLocationId: 1,
            items: [{ productId: 10, qty: 1, unitName: 'صندوق', unitMultiplier: 50 }],
          } as any),
        'UNKNOWN_SALE_UNIT',
      );
      await expectCode(
        () =>
          slice.createPreSalesOrder(7, TENANT, ACCOUNT, {
            clientTxId: 'p7-van-pack3-units-quaranti-3',
            customerName: 'عميل اختبار',
            paymentMethod: 'cash',
            warehouseLocationId: 1,
            items: [{ productId: 10, qty: 0.3333, unitName: 'كرتونة', unitMultiplier: 12 }],
          } as any),
        'NON_3DP_BASE_QTY',
      );
      const orders = await anyDb.selectFrom('sales_orders').select('id').execute();
      assert.equal(orders.length, 1, 'refused pre-sales orders wrote nothing');
      console.log('  case 5 passed: pre-sales multiplier is server-verified');
    } finally {
      await db.destroy();
      await pg.close().catch(() => undefined);
    }
  }

  // ---- Case 6: van load cartons/pieces validated, packingText recomputed
  {
    const { pg, db } = await makeServiceDb();
    try {
      const anyDb = db as any;
      await seedProductWithCarton(db, 10, 100);
      const requisitions = new VanRequisitionsService(db);

      const created = await requisitions.submitLoadRequisition(7, TENANT, ACCOUNT, {
        sourceWarehouseId: 1,
        items: [
          {
            productId: 10,
            qty: 25,
            cartons: 2,
            pieces: 1,
            cartonMultiplier: 12,
            packagingUnitName: 'كرتونة',
            unitName: 'قطعة',
            isWeight: false,
            packingText: 'نص مزيف من العميل',
            sourceWarehouseId: 1,
          },
        ],
      } as any);
      const row = await anyDb
        .selectFrom('van_load_requisitions')
        .select(['requested_items'])
        .where('id', '=', created.requisitionId)
        .executeTakeFirstOrThrow();
      const stored = JSON.parse(row.requested_items)[0];
      assert.equal(stored.qty, 25);
      assert.equal(stored.cartons, 2);
      assert.equal(stored.pieces, 1);
      assert.equal(stored.packingText, '2 كرتونة + 1 قطعة', 'packingText recomputed server-side');

      await expectCode(
        () =>
          requisitions.submitLoadRequisition(8, TENANT, ACCOUNT, {
            sourceWarehouseId: 1,
            items: [{ productId: 10, qty: 25, cartons: 1, pieces: 1, cartonMultiplier: 12, sourceWarehouseId: 1 }],
          } as any),
        'CARTON_BREAKDOWN_QTY_MISMATCH',
      );
      await expectCode(
        () =>
          requisitions.submitLoadRequisition(8, TENANT, ACCOUNT, {
            sourceWarehouseId: 1,
            items: [{ productId: 10, qty: 24, cartons: 2, pieces: 0, cartonMultiplier: 99, sourceWarehouseId: 1 }],
          } as any),
        'UNKNOWN_PACKAGING_UNIT',
      );

      // Qty derived from the breakdown when the client sends none.
      const derived = await requisitions.submitLoadRequisition(8, TENANT, ACCOUNT, {
        sourceWarehouseId: 1,
        items: [{ productId: 10, cartons: 2, pieces: 3, cartonMultiplier: 12, sourceWarehouseId: 1 }],
      } as any);
      const derivedRow = await anyDb
        .selectFrom('van_load_requisitions')
        .select(['requested_items'])
        .where('id', '=', derived.requisitionId)
        .executeTakeFirstOrThrow();
      assert.equal(JSON.parse(derivedRow.requested_items)[0].qty, 27, 'qty derived as cartons x multiplier + pieces');

      // Legacy/tampered stored text is recomputed on the review list.
      const tampered = [{ ...stored, cartons: 99, pieces: 99, packingText: '99 كرتونة مزيفة' }];
      await anyDb
        .updateTable('van_load_requisitions')
        .set({ requested_items: JSON.stringify(tampered), approved_items: JSON.stringify(tampered) })
        .where('id', '=', created.requisitionId)
        .execute();
      const listed = await requisitions.listLoadRequisitions(TENANT, { repId: 7 });
      const listedItem = listed[0].requestedItems[0];
      assert.equal(listedItem.cartons, 2, 'list recomputes cartons from qty');
      assert.equal(listedItem.pieces, 1, 'list recomputes pieces from qty');
      assert.equal(listedItem.packingText, '2 كرتونة + 1 قطعة', 'list recomputes packingText');
      console.log('  case 6 passed: van load breakdown validated + packingText server-side');
    } finally {
      await db.destroy();
      await pg.close().catch(() => undefined);
    }
  }

  console.log('van pack3 units/quarantine/migration checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
