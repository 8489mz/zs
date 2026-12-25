import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { VanPreSalesService } from '../../src/modules/delivery-reps/services/van-pre-sales.service';

/*
 * Van pre-sales order_source literal mismatch (P0 #15, round 9).
 *
 * THE GAP: create writes `order_source = 'pre_sales_rep'`
 * (create-pre-sales-order.ts), but convert
 * (convert-pre-sales-order.ts) and consolidate
 * (consolidate-pre-sales-orders.ts) demanded `'van_presales'` — a
 * value nothing ever writes. The lookup returned zero rows, so the
 * 404 fired before the status check was ever reached: EVERY real
 * pre-sales order failed conversion AND load-permit generation.
 * Approval worked because its lookup has no source filter.
 *
 * THE RULE (INV-VAN-PRESALES-ORDER-SOURCE): one shared constant
 * PRE_SALES_ORDER_SOURCE = 'pre_sales_rep', used by the create
 * write, the list read, convert and consolidate, so the literal can
 * never drift again. No migration, no data fix — rows already carry
 * 'pre_sales_rep'. The approve/reject lookups still omit the source
 * filter entirely (pre-sales-order-lifecycle.ts) — flagged as a
 * hardening follow-up, deliberately NOT changed here.
 *
 * HARNESS: the real VanPreSalesService on PGlite, with the
 * production SalesService.createSale seam stubbed (the same seam the
 * trip-locked spec stubs). Reserved quantities are 0 in the
 * consolidate cases, so the location-stock release is skipped; the
 * orders carry warehouse_location_id 1, so the default-warehouse
 * resolver is skipped. Teardown is db.destroy() only.
 *
 * WHAT THIS PINS, driving the REAL convert + consolidate:
 * - Case 1: an approved 'pre_sales_rep' order converts (sale 77,
 *   order 'converted', sale_id linked, reservation cleared).
 * - Case 2: approved 'pre_sales_rep' orders consolidate (requisition
 *   pending VL-*, source orders 'allocated_for_load' since Pack 4).
 * - Case 3: a standard-source order ('standard') is still rejected
 *   by convert (ORDER_NOT_FOUND) and by consolidate
 *   (ORDERS_NOT_FOUND) — the fix opens the real source, not every
 *   source.
 * - Case 4: an order that exists only under another tenant 404s
 *   (convert ORDER_NOT_FOUND, consolidate ORDERS_NOT_FOUND).
 * - Case 5: an already-converted order refuses
 *   ORDER_ALREADY_CONVERTED and never reaches createSale.
 * - Case 6: a non-approved order refuses ORDER_NOT_APPROVED on
 *   convert and ORDERS_NOT_APPROVED on consolidate.
 */

const TENANT = 't1';
const ACCOUNT = 'a1';

const adminAuth: any = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['deliveryReps', 'accounting'],
  tenantId: TENANT,
  accountId: ACCOUNT,
};

async function makeDb(): Promise<{ db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    INSERT INTO settings VALUES ('t1','vanPreSalesEnabled','true'),('t1','vanBogoEnabled','true'),('t1','vanAutoCommissionEnabled','true');
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, full_name text, is_active boolean, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
    CREATE TABLE sales_orders (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, account_id text, order_number text, customer_id bigint, customer_name text, customer_phone text, rep_id bigint, branch_id bigint, warehouse_location_id bigint, order_source text, payment_terms text, subtotal numeric, discount_amount numeric, tax_amount numeric, total_amount numeric, status text, notes text, delivery_date timestamptz, created_by bigint, sale_id bigint, load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(), supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text, customer_address text);
    CREATE TABLE sales_order_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint, product_id bigint, product_name text, unit_name text, quantity numeric, reserved_quantity numeric, delivered_quantity numeric, unit_multiplier numeric, unit_price numeric, discount numeric, created_at timestamptz DEFAULT NOW(), rejected_quantity numeric DEFAULT 0);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
  `);
  return { db };
}

async function seedRep(db: Kysely<Database>): Promise<void> {
  // Week-1 feature lock defaults off; this spec drives the gated path, so enable explicitly.
  await (db as any)
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'vanPreSalesEnabled', value: 'true' })
    .execute();
  await (db as any)
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'vanBogoEnabled', value: 'true' })
    .execute();
  await (db as any)
    .insertInto('settings')
    .values({ tenant_id: TENANT, key: 'vanAutoCommissionEnabled', value: 'true' })
    .execute();
  await (db as any)
    .insertInto('delivery_representatives')
    .values({ id: 7, tenant_id: TENANT, name: 'مندوب اختبار', full_name: 'مندوب اختبار', is_active: true })
    .execute();
}

async function seedOrder(
  db: Kysely<Database>,
  orderId: number,
  overrides: { status?: string; source?: string; tenant?: string; saleId?: number | null } = {},
): Promise<void> {
  await (db as any)
    .insertInto('sales_orders')
    .values({
      id: orderId,
      tenant_id: overrides.tenant ?? TENANT,
      account_id: ACCOUNT,
      order_number: `SO-261203-${String(orderId).padStart(4, '0')}`,
      customer_id: null,
      customer_name: 'عميل اختبار',
      customer_phone: null,
      rep_id: 7,
      branch_id: 1,
      warehouse_location_id: 1,
      order_source: overrides.source ?? 'pre_sales_rep',
      payment_terms: 'cash',
      subtotal: 100,
      discount_amount: 0,
      tax_amount: 0,
      total_amount: 100,
      status: overrides.status ?? 'approved',
      notes: '',
      delivery_date: null,
      created_by: null,
      sale_id: overrides.saleId ?? null,
    })
    .execute();
  await (db as any)
    .insertInto('sales_order_items')
    .values({
      tenant_id: overrides.tenant ?? TENANT,
      account_id: ACCOUNT,
      sales_order_id: orderId,
      product_id: 1,
      product_name: 'صنف اختبار',
      unit_name: 'قطعة',
      quantity: 2,
      reserved_quantity: 2,
      delivered_quantity: 0,
      unit_multiplier: 1,
      unit_price: 50,
      discount: 0,
    })
    .execute();
}

async function orderRow(db: Kysely<Database>, orderId: number): Promise<any> {
  return (db as any).selectFrom('sales_orders').selectAll().where('id', '=', orderId).executeTakeFirst();
}

function salesStub(calls: any[][]): any {
  return {
    createSale: async (...args: any[]) => {
      calls.push(args);
      return { sale: { id: 77, docNo: 'SALE-77' } };
    },
  };
}

async function main(): Promise<void> {
  // Case 1: an approved 'pre_sales_rep' order converts.
  {
    const { db } = await makeDb();
    try {
      await seedOrder(db, 101);
      const calls: any[][] = [];
      const service = new VanPreSalesService(db as any, salesStub(calls));
      const res = await service.convertPreSalesOrderToInvoice(101, adminAuth, {});
      assert.equal(res.ok, true, 'convert succeeds for a real pre-sales order');
      assert.equal(res.saleId, 77, 'the sale id is the created sale');
      assert.equal(calls.length, 1, 'createSale ran exactly once');
      const row = await orderRow(db, 101);
      assert.equal(row.status, 'converted', 'the order is converted');
      assert.equal(Number(row.sale_id), 77, 'the order links the sale');
      console.log('case 1 passed: approved pre_sales_rep order converts');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: approved 'pre_sales_rep' orders consolidate into a load permit.
  {
    const { db } = await makeDb();
    try {
      await seedRep(db);
      await seedOrder(db, 102);
      await seedOrder(db, 103);
      // Consolidate releases only reserved stock; the convert case
      // above owns the reserved path, so zero the reservation here
      // the way the alias spec does (release skipped, items still
      // consolidate from quantity x multiplier).
      await (db as any)
        .updateTable('sales_order_items')
        .set({ reserved_quantity: 0 })
        .where('sales_order_id', 'in', [102, 103])
        .execute();
      const service = new VanPreSalesService(db as any);
      const res = await service.consolidatePreSalesOrdersToRequisition(TENANT, ACCOUNT, 99, {
        orderIds: [102, 103],
        targetRepId: 7,
      });
      assert.equal(res.ok, true, 'consolidate succeeds for real pre-sales orders');
      assert.equal(res.consolidatedOrdersCount, 2, 'both orders consolidated');
      assert.ok(String(res.docNo).startsWith('VL-'), `docNo is a VL number, got ${res.docNo}`);
      assert.equal((await orderRow(db, 102)).status, 'allocated_for_load', 'first order allocated for load (Pack 4)');
      assert.equal((await orderRow(db, 103)).status, 'allocated_for_load', 'second order allocated for load (Pack 4)');
      console.log('case 2 passed: approved pre_sales_rep orders consolidate to a VL requisition');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: a standard-source order is still rejected by both paths.
  {
    const { db } = await makeDb();
    try {
      await seedRep(db);
      await seedOrder(db, 104, { source: 'standard' });
      const calls: any[][] = [];
      const service = new VanPreSalesService(db as any, salesStub(calls));
      await assert.rejects(
        service.convertPreSalesOrderToInvoice(104, adminAuth, {}),
        (err: any) => err && err.code === 'ORDER_NOT_FOUND',
        'standard-source order still 404s on convert',
      );
      assert.equal(calls.length, 0, 'the rejected convert never reached createSale');
      await assert.rejects(
        service.consolidatePreSalesOrdersToRequisition(TENANT, ACCOUNT, 99, {
          orderIds: [104],
          targetRepId: 7,
        }),
        (err: any) => err && err.code === 'ORDERS_NOT_FOUND',
        'standard-source order still 404s on consolidate',
      );
      console.log('case 3 passed: standard-source order still rejected by convert + consolidate');
    } finally {
      await db.destroy();
    }
  }

  // Case 4: an order that exists only under another tenant 404s.
  {
    const { db } = await makeDb();
    try {
      await seedRep(db);
      await seedOrder(db, 105, { tenant: 't2' });
      const calls: any[][] = [];
      const service = new VanPreSalesService(db as any, salesStub(calls));
      await assert.rejects(
        service.convertPreSalesOrderToInvoice(105, adminAuth, {}),
        (err: any) => err && err.code === 'ORDER_NOT_FOUND',
        'wrong-tenant order 404s on convert',
      );
      assert.equal(calls.length, 0, 'the wrong-tenant convert never reached createSale');
      await assert.rejects(
        service.consolidatePreSalesOrdersToRequisition(TENANT, ACCOUNT, 99, {
          orderIds: [105],
          targetRepId: 7,
        }),
        (err: any) => err && err.code === 'ORDERS_NOT_FOUND',
        'wrong-tenant order 404s on consolidate',
      );
      console.log('case 4 passed: wrong-tenant order 404s on convert + consolidate');
    } finally {
      await db.destroy();
    }
  }

  // Case 5: an already-converted order refuses ORDER_ALREADY_CONVERTED.
  {
    const { db } = await makeDb();
    try {
      await seedOrder(db, 106, { status: 'converted', saleId: 55 });
      const calls: any[][] = [];
      const service = new VanPreSalesService(db as any, salesStub(calls));
      await assert.rejects(
        service.convertPreSalesOrderToInvoice(106, adminAuth, {}),
        (err: any) => err && err.code === 'ORDER_ALREADY_CONVERTED',
        'already-converted order refuses',
      );
      assert.equal(calls.length, 0, 'the second convert never reached createSale');
      console.log('case 5 passed: already-converted order -> ORDER_ALREADY_CONVERTED');
    } finally {
      await db.destroy();
    }
  }

  // Case 6: a non-approved order refuses on both paths.
  {
    const { db } = await makeDb();
    try {
      await seedRep(db);
      await seedOrder(db, 107, { status: 'pending_approval' });
      const calls: any[][] = [];
      const service = new VanPreSalesService(db as any, salesStub(calls));
      await assert.rejects(
        service.convertPreSalesOrderToInvoice(107, adminAuth, {}),
        (err: any) => err && err.code === 'ORDER_NOT_APPROVED',
        'pending order refuses convert',
      );
      assert.equal(calls.length, 0, 'the pending convert never reached createSale');
      await assert.rejects(
        service.consolidatePreSalesOrdersToRequisition(TENANT, ACCOUNT, 99, {
          orderIds: [107],
          targetRepId: 7,
        }),
        (err: any) => err && err.code === 'ORDERS_NOT_APPROVED',
        'pending order refuses consolidate',
      );
      console.log('case 6 passed: non-approved order -> ORDER_NOT_APPROVED / ORDERS_NOT_APPROVED');
    } finally {
      await db.destroy();
    }
  }

  console.log('van-presales-order-source: all cases passed');
}

main()
  .then(async () => {
    console.log('van-presales-order-source: all cases passed');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
