/*
 * Prompt 8 [I23-I27] pharmacy: unit_cost cost-permission strip,
 * positive batch expired/depleted settlement block, batch-create
 * tenant/product/location validation, master-registry seed transaction
 * without price/control overwrite, dispensed empty-items cash block.
 * Drives the real slices on PGlite.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { BatchesSlice } from '../../src/modules/pharmacy/pharmacy/batches.slice';
import { MasterRegistrySlice } from '../../src/modules/pharmacy/pharmacy/master-registry.slice';
import { PrescriptionsSlice } from '../../src/modules/pharmacy/pharmacy/prescriptions.slice';
import { EGYPTIAN_MASTER_DRUGS } from '../../src/modules/pharmacy/data/egyptian-master-drugs.data';

const auth = (permissions: string[], role = 'cashier') =>
  ({ tenantId: 't1', accountId: 'a1', role, userId: 1, username: 'u', permissions }) as unknown as AuthContext;

async function main(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, account_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, is_active boolean DEFAULT true);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, barcode text, is_active boolean DEFAULT true);
      CREATE TABLE pharmacy_drugs (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, trade_name text, trade_name_ar text, active_ingredient text, active_ingredient_ar text, dosage_form text, strength text, manufacturer text, drug_class text, prescription_required boolean, controlled_level text, units_per_box numeric, unit_name text, box_price numeric, strip_price numeric, barcode text, indications text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, unit_cost numeric DEFAULT 0, location_id bigint, supplier_name text, status text DEFAULT 'active', notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      INSERT INTO branches VALUES (1,'t1','Main');
      INSERT INTO stock_locations (id,tenant_id,account_id,branch_id,name) VALUES (1,'t1','a1',1,'WH'),(2,'t2','a2',1,'Foreign');
      INSERT INTO products (id,tenant_id,account_id,name,barcode) VALUES (10,'t1','a1','Drug product','111'),(11,'t2','a2','Foreign','222');
      INSERT INTO pharmacy_drugs (id,tenant_id,account_id,product_id,trade_name,barcode) VALUES (20,'t1','a1',10,'Drug','111'),(21,'t1','a1',99,'Other','333');
      INSERT INTO pharmacy_batches (tenant_id,account_id,product_id,drug_id,batch_number,expiry_date,quantity,unit_cost,location_id,status)
        VALUES ('t1','a1',10,20,'B1','2999-01-01',7,42,1,'active');
      SELECT setval(pg_get_serial_sequence('pharmacy_drugs', 'id'), (SELECT MAX(id) FROM pharmacy_drugs));
    `);
    const batches = new BatchesSlice(db);

    // I23: sales-only holder gets no unit_cost; cost holder and admin do.
    const stripped = await batches.listBatches(auth(['sales']));
    assert.equal(stripped.batches.length, 1);
    assert.ok(!('unit_cost' in stripped.batches[0]), 'unit_cost stripped for non-cost holder');
    const visible = await batches.listBatches(auth(['canViewCost']));
    assert.equal(Number((visible.batches[0] as { unit_cost?: unknown }).unit_cost), 42);
    const adminVisible = await batches.listBatches(auth([], 'admin'));
    assert.ok('unit_cost' in adminVisible.batches[0]);

    // I24: positive batch cannot flip expired/depleted by metadata edit.
    const batchId = Number(stripped.batches[0].id);
    await assert.rejects(
      batches.upsertBatch(auth(['pharmacy']), {
        id: batchId,
        batchNumber: 'B1',
        expiryDate: '2999-01-01',
        status: 'expired',
      } as never),
      /PHARMACY_BATCH_QUANTITY_SETTLEMENT_REQUIRED/,
    );
    await assert.rejects(
      batches.upsertBatch(auth(['pharmacy']), {
        id: batchId,
        batchNumber: 'B1',
        expiryDate: '2999-01-01',
        status: 'depleted',
      } as never),
      /PHARMACY_BATCH_QUANTITY_SETTLEMENT_REQUIRED/,
    );
    const still = await sql<{ status: string; quantity: string }>`
      SELECT status, quantity::text AS quantity FROM pharmacy_batches WHERE id = ${batchId}`.execute(db);
    assert.deepEqual([still.rows[0].status, Number(still.rows[0].quantity)], ['active', 7]);

    // I25: create validation for product/drug/location tenant + binding.
    await assert.rejects(
      batches.upsertBatch(auth(['pharmacy']), { batchNumber: 'X1', expiryDate: '2999-01-01', productId: 11 } as never),
      /PHARMACY_BATCH_PRODUCT_NOT_FOUND/,
    );
    await assert.rejects(
      batches.upsertBatch(auth(['pharmacy']), {
        batchNumber: 'X2',
        expiryDate: '2999-01-01',
        productId: 10,
        drugId: 21,
      } as never),
      /PHARMACY_BATCH_DRUG_PRODUCT_MISMATCH/,
    );
    await assert.rejects(
      batches.upsertBatch(auth(['pharmacy']), {
        batchNumber: 'X3',
        expiryDate: '2999-01-01',
        productId: 10,
        drugId: 20,
        locationId: 2,
      } as never),
      /PHARMACY_BATCH_LOCATION_NOT_FOUND/,
    );
    const created = (await batches.upsertBatch(auth(['pharmacy']), {
      batchNumber: 'OK1',
      expiryDate: '2999-01-01',
      productId: 10,
      drugId: 20,
      locationId: 1,
    } as never)) as { batch_number: string };
    assert.equal(created.batch_number, 'OK1');

    // I26: seed is transactional and preserves tenant prices/controls.
    const first = EGYPTIAN_MASTER_DRUGS[0];
    await sql`
      INSERT INTO pharmacy_drugs (tenant_id, account_id, trade_name, barcode, box_price, strip_price, prescription_required, controlled_level)
      VALUES ('t1','a1',${first.trade_name},${first.barcode},999,888,true,'table_1')`.execute(db);
    const master = new MasterRegistrySlice(db);
    const seeded = await master.seedAllMasterDrugs(auth(['pharmacy'], 'admin'));
    assert.equal(seeded.success, true);
    assert.equal(seeded.insertedCount + seeded.updatedCount, EGYPTIAN_MASTER_DRUGS.length);
    const kept = await sql<{
      box_price: string;
      strip_price: string;
      prescription_required: boolean;
      controlled_level: string;
    }>`
      SELECT box_price::text AS box_price, strip_price::text AS strip_price, prescription_required, controlled_level
      FROM pharmacy_drugs WHERE tenant_id = 't1' AND trade_name = ${first.trade_name}`.execute(db);
    assert.deepEqual(
      [
        Number(kept.rows[0].box_price),
        Number(kept.rows[0].strip_price),
        kept.rows[0].prescription_required,
        kept.rows[0].controlled_level,
      ],
      [999, 888, true, 'table_1'],
      'reseed must not overwrite tenant prices/controls',
    );

    // I27: dispensed with a charge and empty items posts no cash.
    const rx = new PrescriptionsSlice(db, {} as never, {} as never);
    await assert.rejects(
      rx.upsertPrescription(auth(['pharmacy'], 'admin'), {
        customerName: 'Patient',
        totalAmount: 100,
        patientAmount: 100,
        status: 'dispensed',
        items: [],
      } as never),
      /PHARMACY_PRESCRIPTION_SALE_REQUIRED/,
    );
    console.log('prompt8-pharmacy-batches-seed-rx.spec: ok');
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
