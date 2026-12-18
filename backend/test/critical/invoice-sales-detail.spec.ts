/* Sales invoice detail (INV-SALES-INVOICE-DETAIL-PAYMENT): getSaleById
 * must expose the sale's payment channel (so the detail card can name
 * the channel instead of guessing from paymentType) and the returns
 * linked to the invoice (return_documents with return_type 'sale' and
 * invoice_id = the sale, tenant-scoped). A return of another tenant or
 * a purchase return on the same invoice id must never leak in. Drives
 * the REAL SalesQueryService.getSaleById on PGlite.
 *
 * INV-INVOICE-PARITY-A4-ITEM-CODE-1: the same detail read must also
 * carry each line's item code (the product's manually-entered
 * style_code, falling back to its barcode) and the product's category
 * name, for the A4 invoice's code/type columns. A dangling line (no
 * product row) and a line whose product belongs to another tenant
 * carry neither — the join is tenant-scoped and left, never inner.
 */
import assert from 'node:assert';
import { Kysely, sql } from 'kysely';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';

const TENANT = 't1';
const ACTOR: any = {
  userId: 1,
  sessionId: 's1',
  username: 'admin',
  role: 'super_admin',
  permissions: [],
  tenantId: TENANT,
  accountId: 'a1',
};

async function main() {
  const pg = await freshPGlite();
  const db = new Kysely<any>({ dialect: new PGliteDialect(pg) });
  try {
    await sql`CREATE TABLE sales (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, doc_no TEXT, customer_id INTEGER, customer_name TEXT, customer_phone TEXT, customer_address TEXT, payment_type TEXT, payment_channel TEXT, subtotal NUMERIC(14,2) NOT NULL DEFAULT 0, discount NUMERIC(14,2) NOT NULL DEFAULT 0, tax_rate NUMERIC(14,2) NOT NULL DEFAULT 0, tax_amount NUMERIC(14,2) NOT NULL DEFAULT 0, prices_include_tax BOOLEAN NOT NULL DEFAULT false, total NUMERIC(14,2) NOT NULL DEFAULT 0, paid_amount NUMERIC(14,2) NOT NULL DEFAULT 0, tendered_amount NUMERIC(14,2) NOT NULL DEFAULT 0, change_amount NUMERIC(14,2) NOT NULL DEFAULT 0, store_credit_used NUMERIC(14,2) NOT NULL DEFAULT 0, delivery_fee NUMERIC(14,2) NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'posted', note TEXT, table_number TEXT, order_type TEXT, branch_id INTEGER, location_id INTEGER, created_by INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), delivery_rep_id INTEGER, collection_status TEXT, delivery_status TEXT, delivery_fee_mode TEXT)`.execute(
      db,
    );
    await sql`CREATE TABLE customers (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT, phone TEXT, address TEXT, credit_limit numeric DEFAULT 0, metadata text, customer_type text)`.execute(
      db,
    );
    await sql`CREATE TABLE branches (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT)`.execute(db);
    await sql`CREATE TABLE stock_locations (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT)`.execute(db);
    await sql`CREATE TABLE users (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, username TEXT)`.execute(db);
    await sql`CREATE TABLE delivery_representatives (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text)`.execute(
      db,
    );
    await sql`CREATE TABLE sale_items (id SERIAL PRIMARY KEY, sale_id INTEGER NOT NULL, tenant_id TEXT NOT NULL, product_id INTEGER, product_name TEXT, product_name_en TEXT, qty NUMERIC(14,3) NOT NULL DEFAULT 0, unit_price NUMERIC(14,2) NOT NULL DEFAULT 0, line_total NUMERIC(14,2) NOT NULL DEFAULT 0, line_discount NUMERIC(14,2), net_line_total NUMERIC(14,2), allocated_tax NUMERIC(14,2), unit_name TEXT, unit_multiplier NUMERIC(14,3) NOT NULL DEFAULT 1, cost_price NUMERIC(14,2) NOT NULL DEFAULT 0, price_type TEXT, modifiers TEXT, serials TEXT)`.execute(
      db,
    );
    await sql`CREATE TABLE products (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, style_code TEXT, barcode TEXT, category_id INTEGER)`.execute(
      db,
    );
    await sql`CREATE TABLE product_categories (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT)`.execute(db);
    await sql`CREATE TABLE sale_payments (id SERIAL PRIMARY KEY, sale_id INTEGER NOT NULL, tenant_id TEXT NOT NULL, payment_channel TEXT, amount NUMERIC(14,2) NOT NULL DEFAULT 0)`.execute(
      db,
    );
    await sql`CREATE TABLE return_documents (id SERIAL PRIMARY KEY, tenant_id TEXT NOT NULL, doc_no TEXT, return_type TEXT, invoice_id INTEGER, settlement_mode TEXT, refund_method TEXT, total NUMERIC(14,2) NOT NULL DEFAULT 0, note TEXT, branch_id INTEGER, location_id INTEGER, created_by INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`.execute(
      db,
    );

    await sql`INSERT INTO users (id, tenant_id, username) VALUES (1, ${TENANT}, ${'cashier1'})`.execute(db);
    await sql`INSERT INTO sales (id, tenant_id, doc_no, payment_type, payment_channel, subtotal, total, paid_amount, tendered_amount, status, order_type, created_by) VALUES (1, ${TENANT}, ${'Z-261105-16304'}, ${'cash'}, ${'card'}, 100, 100, 100, 100, ${'posted'}, ${'takeaway'}, 1), (2, ${TENANT}, ${'Z-261105-16305'}, ${'cash'}, ${'cash'}, 50, 50, 50, 50, ${'posted'}, ${'takeaway'}, 1)`.execute(
      db,
    );
    await sql`INSERT INTO sale_items (sale_id, tenant_id, product_id, product_name, qty, unit_price, line_total) VALUES (1, ${TENANT}, 10, ${'صنف تجريبي'}, 1, 100, 100), (1, ${TENANT}, 11, ${'صنف بلا كود'}, 1, 50, 50), (1, ${TENANT}, 99, ${'صنف محذوف'}, 1, 10, 10), (2, ${TENANT}, 12, ${'صنف مستأجر آخر'}, 1, 25, 25)`.execute(
      db,
    );
    await sql`INSERT INTO product_categories (id, tenant_id, name) VALUES (1, ${TENANT}, ${'مواد غذائية'})`.execute(db);
    await sql`INSERT INTO products (id, tenant_id, style_code, barcode, category_id) VALUES (10, ${TENANT}, ${'1001'}, ${'6221001001'}, 1), (11, ${TENANT}, NULL, ${'6221001002'}, 1), (12, ${'t2'}, ${'9999'}, ${'6221001003'}, 1)`.execute(
      db,
    );
    await sql`INSERT INTO sale_payments (sale_id, tenant_id, payment_channel, amount) VALUES (1, ${TENANT}, ${'card'}, 100)`.execute(
      db,
    );
    await sql`INSERT INTO return_documents (id, tenant_id, doc_no, return_type, invoice_id, settlement_mode, refund_method, total) VALUES (1, ${TENANT}, ${'ZR-261106-0001'}, ${'sale'}, 1, ${'refund'}, ${'cash'}, 25.50), (2, ${TENANT}, ${'ZR-261106-0002'}, ${'sale'}, 2, ${'refund'}, ${'cash'}, 10.00), (3, ${'t2'}, ${'ZR-261106-0003'}, ${'sale'}, 1, ${'refund'}, ${'cash'}, 99.00), (4, ${TENANT}, ${'ZR-261106-0004'}, ${'purchase'}, 1, ${'refund'}, ${'cash'}, 77.00)`.execute(
      db,
    );

    const service = new SalesQueryService(db as never, new SalesAuthorizationService(db as never));

    const r1 = (await service.getSaleById(1, ACTOR)) as any;
    const s1 = r1.sale;
    assert.equal(s1.paymentType, 'cash', 'paymentType passes through');
    assert.equal(s1.paymentChannel, 'card', 'paymentChannel must be exposed so the card can name the channel');
    assert.ok(Array.isArray(s1.linkedReturns), 'getSaleById must expose linkedReturns');
    assert.equal(s1.linkedReturns.length, 1, 'exactly the one sale return of this tenant links to invoice 1');
    assert.equal(s1.linkedReturns[0].docNo, 'ZR-261106-0001', 'linked return carries its doc number');
    assert.equal(s1.linkedReturns[0].total, 25.5, 'linked return carries its total');

    // INV-INVOICE-PARITY-A4-ITEM-CODE-1: item code + category per line.
    assert.equal(s1.items.length, 3, 'invoice 1 carries its three lines');
    assert.equal(s1.items[0].productCode, '1001', 'line code is the product style_code');
    assert.equal(s1.items[0].product_code, '1001', 'line code snake alias matches');
    assert.equal(s1.items[0].categoryName, 'مواد غذائية', 'line type is the product category name');
    assert.equal(s1.items[0].category_name, 'مواد غذائية', 'line type snake alias matches');
    assert.equal(s1.items[1].productCode, '6221001002', 'a product with no style_code falls back to its barcode');
    assert.equal(s1.items[1].categoryName, 'مواد غذائية', 'barcode fallback still carries the category');
    assert.equal(s1.items[2].productCode, undefined, 'a dangling line (no product row) carries no code');
    assert.equal(s1.items[2].categoryName, undefined, 'a dangling line carries no type');

    const r2 = (await service.getSaleById(2, ACTOR)) as any;
    assert.equal(r2.sale.linkedReturns.length, 1, 'invoice 2 links its own return');
    assert.equal(r2.sale.linkedReturns[0].docNo, 'ZR-261106-0002', 'invoice 2 must not see invoice 1 returns');
    assert.equal(
      r2.sale.items[0].productCode,
      undefined,
      'a product of another tenant must never leak a code onto this sale',
    );
    assert.equal(
      r2.sale.items[0].categoryName,
      undefined,
      'a product of another tenant must never leak a type onto this sale',
    );

    console.log('invoice-sales-detail backend checks passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
