/*
 * Van Package 4 slice A: migration 0364 pre-sales lifecycle columns,
 * driving the REAL migration on PGlite.
 *
 * - up() adds load_requisition_id / assigned_rep_id / delivered_at /
 *   actual_payment_method to sales_orders, rejected_quantity to
 *   sales_order_items and branch_id to delivery_representatives,
 *   with ON DELETE SET NULL foreign keys, payment-method and
 *   non-negative checks, and the three indexes.
 * - Backfill is nulls-only and pre-sales-only: assigned rep from the
 *   booking rep, legacy converted orders take the tender from
 *   payment_terms and delivered_at from the linked sale; legacy
 *   'converted' / 'pending_supervisor' statuses are not rewritten.
 * - up() again is a no-op (idempotent, never overwrites).
 * - An orphan reference already sitting in a column fails loudly
 *   naming the row instead of a bare constraint error.
 * - down() drops only what 0364 added; up() after down() works.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { migration as migration0364 } from '../../src/database/migrations/2040000000364_van_pack4_presales_lifecycle';

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, is_active boolean DEFAULT true, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
    CREATE TABLE van_load_requisitions (id bigint PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, status text);
    CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, created_at timestamptz);
    CREATE TABLE sales_orders (
      id bigint PRIMARY KEY, tenant_id text, account_id text, order_number text,
      rep_id bigint, order_source text, payment_terms text, status text,
      sale_id bigint, total_amount numeric DEFAULT 0, load_requisition_id bigint, assigned_rep_id bigint, delivered_at timestamptz, actual_payment_method text, supervisor_approved_at timestamptz, supervisor_approved_by bigint, supervisor_rejection_reason text, delivery_date timestamptz, notes text, customer_phone text, customer_address text, discount_amount numeric DEFAULT 0, tax_amount numeric DEFAULT 0);
    CREATE TABLE sales_order_items (
      id bigint PRIMARY KEY, tenant_id text, account_id text, sales_order_id bigint,
      product_id bigint, quantity numeric DEFAULT 0, rejected_quantity numeric DEFAULT 0, delivered_quantity numeric, reserved_quantity numeric);
  `);
  return { pg, db };
}

async function columns(db: Kysely<Database>, table: string): Promise<string[]> {
  const found = await sql<{ column_name: string }>`
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = ${table}
  `.execute(db);
  return found.rows.map((r) => r.column_name);
}

async function constraints(db: Kysely<Database>, table: string): Promise<string[]> {
  const found = await sql<{ conname: string }>`
    SELECT conname FROM pg_constraint WHERE conrelid = to_regclass(${`public.${table}`})
  `.execute(db);
  return found.rows.map((r) => r.conname);
}

async function indexes(db: Kysely<Database>): Promise<string[]> {
  const found = await sql<{ indexname: string }>`
    SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
  `.execute(db);
  return found.rows.map((r) => r.indexname);
}

async function main(): Promise<void> {
  // Case 1: up, backfill, legacy statuses, idempotent re-up.
  {
    const { db } = await makeDb();
    try {
      const anyDb = db as any;
      await anyDb.insertInto('branches').values({ id: 1, tenant_id: 't1', name: 'Main' }).execute();
      await anyDb
        .insertInto('delivery_representatives')
        .values({ id: 7, tenant_id: 't1', account_id: 'a1', name: 'Rep Seven' })
        .execute();
      await anyDb
        .insertInto('sales')
        .values({ id: 900, tenant_id: 't1', created_at: '2026-12-01T10:00:00Z' })
        .execute();
      await anyDb
        .insertInto('sales_orders')
        .values([
          // Legacy converted pre-sales order: backfilled from sale + terms.
          {
            id: 1,
            tenant_id: 't1',
            account_id: 'a1',
            order_number: 'SO-1',
            rep_id: 7,
            order_source: 'pre_sales_rep',
            payment_terms: 'cash',
            status: 'converted',
            sale_id: 900,
            total_amount: 180,
          },
          // Legacy pending_supervisor: assigned rep backfilled, status kept.
          {
            id: 2,
            tenant_id: 't1',
            account_id: 'a1',
            order_number: 'SO-2',
            rep_id: 7,
            order_source: 'pre_sales_rep',
            payment_terms: 'credit',
            status: 'pending_supervisor',
            sale_id: null,
            total_amount: 90,
          },
          // Non-pre-sales order: untouched by the backfill.
          {
            id: 3,
            tenant_id: 't1',
            account_id: 'a1',
            order_number: 'SO-3',
            rep_id: 7,
            order_source: 'pos',
            payment_terms: 'cash',
            status: 'converted',
            sale_id: 900,
            total_amount: 50,
          },
          // Booking rep deleted long ago: assigned stays null, no FK crash.
          {
            id: 4,
            tenant_id: 't1',
            account_id: 'a1',
            order_number: 'SO-4',
            rep_id: 999,
            order_source: 'pre_sales_rep',
            payment_terms: 'cash',
            status: 'approved',
            sale_id: null,
            total_amount: 10,
          },
        ])
        .execute();
      await anyDb
        .insertInto('sales_order_items')
        .values({ id: 11, tenant_id: 't1', account_id: 'a1', sales_order_id: 1, product_id: 101, quantity: 2 })
        .execute();

      await migration0364.up(db as any);

      const orderCols = await columns(db, 'sales_orders');
      for (const col of ['load_requisition_id', 'assigned_rep_id', 'delivered_at', 'actual_payment_method']) {
        assert.ok(orderCols.includes(col), `sales_orders.${col} added`);
      }
      assert.ok((await columns(db, 'sales_order_items')).includes('rejected_quantity'), 'rejected_quantity added');
      assert.ok((await columns(db, 'delivery_representatives')).includes('branch_id'), 'rep branch_id added');
      const orderConstraints = await constraints(db, 'sales_orders');
      for (const name of [
        'fk_sales_orders_load_requisition',
        'fk_sales_orders_assigned_rep',
        'chk_sales_orders_actual_payment_method',
      ]) {
        assert.ok(orderConstraints.includes(name), `${name} present`);
      }
      assert.ok(
        (await constraints(db, 'sales_order_items')).includes('chk_sales_order_items_rejected_quantity_nonnegative'),
        'rejected quantity check present',
      );
      assert.ok(
        (await constraints(db, 'delivery_representatives')).includes('fk_delivery_representatives_branch'),
        'rep branch FK present',
      );
      const idx = await indexes(db);
      for (const name of [
        'idx_sales_orders_load_requisition',
        'idx_sales_orders_assigned_rep_status',
        'idx_delivery_representatives_branch',
      ]) {
        assert.ok(idx.includes(name), `${name} present`);
      }

      const rows = await anyDb.selectFrom('sales_orders').selectAll().orderBy('id').execute();
      assert.equal(Number(rows[0].assigned_rep_id), 7, 'converted order assigned from booking rep');
      assert.equal(rows[0].actual_payment_method, 'cash', 'converted tender from payment_terms');
      assert.ok(rows[0].delivered_at, 'converted delivered_at from linked sale');
      assert.equal(rows[0].status, 'converted', 'legacy converted status not rewritten');
      assert.equal(Number(rows[1].assigned_rep_id), 7, 'pending order assigned from booking rep');
      assert.equal(rows[1].status, 'pending_supervisor', 'legacy pending_supervisor status not rewritten');
      assert.equal(rows[1].actual_payment_method, null, 'unconverted order has no actual tender yet');
      assert.equal(rows[2].assigned_rep_id, null, 'non-pre-sales order untouched');
      assert.equal(rows[2].actual_payment_method, null, 'non-pre-sales tender untouched');
      assert.equal(rows[3].assigned_rep_id, null, 'deleted booking rep leaves assigned null');
      const item = await anyDb
        .selectFrom('sales_order_items')
        .selectAll()
        .where('id', '=', 11)
        .executeTakeFirstOrThrow();
      assert.equal(Number(item.rejected_quantity), 0, 'rejected quantity defaults to 0');

      // Checks bite.
      await assert.rejects(() =>
        anyDb.updateTable('sales_orders').set({ actual_payment_method: 'barter' }).where('id', '=', 2).execute(),
      );
      await assert.rejects(() =>
        anyDb.updateTable('sales_order_items').set({ rejected_quantity: -1 }).where('id', '=', 11).execute(),
      );
      // FK SET NULL: deleting the rep unlinks, never deletes history.
      await anyDb.deleteFrom('delivery_representatives').where('id', '=', 7).execute();
      const afterDelete = await anyDb
        .selectFrom('sales_orders')
        .selectAll()
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
      assert.equal(afterDelete.assigned_rep_id, null, 'rep deletion nulls assigned_rep_id');

      // Idempotent re-up: recorded values survive.
      await anyDb.updateTable('sales_orders').set({ actual_payment_method: 'instapay' }).where('id', '=', 1).execute();
      await migration0364.up(db as any);
      const afterReUp = await anyDb
        .selectFrom('sales_orders')
        .selectAll()
        .where('id', '=', 1)
        .executeTakeFirstOrThrow();
      assert.equal(afterReUp.actual_payment_method, 'instapay', 're-up never overwrites recorded tender');
      console.log('case 1 passed: 0364 up, backfill, checks, FK set-null, idempotent');
    } finally {
      await db.destroy();
    }
  }

  // Case 2: orphan reference already in the column fails loudly.
  {
    const { pg, db } = await makeDb();
    try {
      await pg.exec(`ALTER TABLE sales_orders ADD COLUMN load_requisition_id bigint;`);
      await (db as any)
        .insertInto('sales_orders')
        .values({
          id: 5,
          tenant_id: 't1',
          account_id: 'a1',
          order_number: 'SO-5',
          rep_id: null,
          order_source: 'pre_sales_rep',
          payment_terms: 'cash',
          status: 'allocated_for_load',
          sale_id: null,
          total_amount: 10,
          load_requisition_id: 424242,
        })
        .execute();
      await assert.rejects(
        () => migration0364.up(db as any),
        (err: any) => {
          assert.match(String(err?.message), /Migration 0364 pre-check failed/);
          assert.match(String(err?.message), /#5/);
          assert.match(String(err?.message), /load_requisition_id=424242/);
          return true;
        },
      );
      console.log('case 2 passed: orphan pre-check names the row');
    } finally {
      await db.destroy();
    }
  }

  // Case 3: down drops only 0364 objects; up after down works.
  {
    const { db } = await makeDb();
    try {
      await migration0364.up(db as any);
      await migration0364.down(db as any);
      const orderCols = await columns(db, 'sales_orders');
      for (const col of ['load_requisition_id', 'assigned_rep_id', 'delivered_at', 'actual_payment_method']) {
        assert.ok(!orderCols.includes(col), `sales_orders.${col} dropped by down`);
      }
      assert.ok(!(await columns(db, 'sales_order_items')).includes('rejected_quantity'), 'rejected_quantity dropped');
      assert.ok(!(await columns(db, 'delivery_representatives')).includes('branch_id'), 'branch_id dropped');
      assert.ok(orderCols.includes('rep_id'), 'pre-existing columns survive down');
      await migration0364.up(db as any);
      assert.ok((await columns(db, 'sales_orders')).includes('assigned_rep_id'), 'up after down re-adds columns');
      console.log('case 3 passed: down/up round trip');
    } finally {
      await db.destroy();
    }
  }

  console.log('van-pack4-presales-migration-0364 checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
