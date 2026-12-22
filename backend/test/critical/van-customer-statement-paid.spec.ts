/* Money-2+3 (G1) — paid_amount = 0 on cash van sales.
 *
 * The van field-sale writer stores paid_amount = 0 on a cash sale:
 * the cash sits with the rep (rep custody) until trip settlement,
 * while card / InstaPay sales store paid_amount = total. The field
 * customer statement read the stored column verbatim, so a cash van
 * sale showed as fully unpaid (paidAmount 0, remaining = total) —
 * live emad: cash van invoices looked like customer debt although
 * the cash was already in the rep's hand.
 *
 * THE RULE (read-side only — the stored paid_amount is never
 * rewritten): in the field statement, a cash sale on a van trip
 * (payment_type 'cash' AND van_trip_id set) reads as paid
 * (paidAmount = total, remaining = 0), mirroring the driver sales
 * list, which already treats a cash sale with no stored payment as
 * paid in full. Everything else is unchanged: a credit van sale
 * still owes its total, a cash COD delivery with no trip still owes
 * its total (the cash is not yet collected), and a card / POS sale
 * keeps its stored paid amount. The stored customer balance is
 * untouched by this read.
 *
 * Base-red: at base the cash van sale reads paidAmount 0,
 * remaining 860, so the paid assertions fail.
 *
 * Run: npx ts-node test/critical/van-customer-statement-paid.spec.ts
 * (from backend/).
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  VanExpensesPackagingCustomersService,
  type VanExpensesPackagingCustomersDeps,
} from '../../src/modules/delivery-reps/services/van-expenses-packaging-customers.service';
import { SalesQueryService } from '../../src/modules/sales/services/sales-query.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const TENANT = 't1';
const CUSTOMER_ID = 7;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, is_credit_blocked boolean DEFAULT false, credit_block_reason text, customer_type text, price_list_id integer, location_url text, metadata text, store_credit_balance numeric DEFAULT 0, loyalty_points numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE van_trip_packaging_movements (client_tx_id text, id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, package_type text, delivered_qty numeric DEFAULT 0, returned_qty numeric DEFAULT 0);
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint, customer_name text, customer_phone text, customer_address text, payment_type text, payment_channel text, subtotal numeric DEFAULT 0, discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0, prices_include_tax boolean DEFAULT false, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0, tendered_amount numeric DEFAULT 0, change_amount numeric DEFAULT 0, store_credit_used numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, status text, note text, table_number text, order_type text, collection_status text, delivery_status text, delivery_fee_mode text, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW(), van_trip_id bigint, delivery_rep_id bigint);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, product_name_en text, qty numeric, unit_price numeric, line_total numeric, line_discount numeric, net_line_total numeric, allocated_tax numeric, unit_name text, unit_multiplier numeric, cost_price numeric, price_type text, modifiers text, serials text);
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, payment_channel text, amount numeric);
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, doc_no text, invoice_id bigint, total numeric, created_at timestamptz, settlement_mode text, refund_method text, return_type text);
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, customer_id bigint, amount numeric, note text, transfer_reference text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, created_at timestamptz DEFAULT NOW());
  `);
  await pg.query(`INSERT INTO settings (tenant_id, key, value) VALUES ($1, 'currency', '"EGP"')`, [TENANT]);
  await pg.query(
    `INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ($1, 'EGP', 1, true)`,
    [TENANT],
  );
  await pg.query(
    `INSERT INTO customers (id, tenant_id, account_id, name, phone, balance, credit_limit, customer_type, metadata, is_active)
     VALUES ($1, $2, 'a1', 'Customer Seven', '01000000007', 460, 0, 'credit', '{}', true)`,
    [CUSTOMER_ID, TENANT],
  );
  return { pg, db };
}

async function seedSale(
  pg: PGlite,
  id: number,
  docNo: string,
  paymentType: string,
  total: number,
  paidAmount: number,
  tripId: number | null,
  repId: number | null,
): Promise<void> {
  await pg.query(
    `INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, payment_type, payment_channel, total, paid_amount, status, collection_status, created_at, van_trip_id, delivery_rep_id)
     VALUES ($1, $2, 'a1', $3, $4, $5, $6, $7, $8, 'posted', $9, NOW(), $10, $11)`,
    [
      id,
      TENANT,
      docNo,
      CUSTOMER_ID,
      paymentType,
      paymentType,
      total,
      paidAmount,
      paymentType === 'cash' && tripId != null ? 'prepaid_by_rep' : null,
      tripId,
      repId,
    ],
  );
}

function buildService(db: Kysely<Database>): VanExpensesPackagingCustomersService {
  const noOp = async () => {};
  return new VanExpensesPackagingCustomersService({
    db,
    audit: {} as never,
    verifySupervisorPin: noOp as never,
    recordSuspicionEvent: noOp as never,
    assertTripOwnedByRep: noOp as never,
    assertRepServedCustomer: noOp as never,
    getOrCreateVanLocation: noOp as never,
    resolveRepLinkedUserId: noOp as never,
  } as unknown as VanExpensesPackagingCustomersDeps);
}

async function main(): Promise<void> {
  const failures: string[] = [];
  async function check(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      console.log(`  PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.log(`  FAIL ${name}: ${String((error as Error)?.message || error).split('\n')[0]}`);
    }
  }

  // 1. THE LIVE SHAPE: one customer with five posted sales — a cash
  // van sale (860, stored paid 0, trip 10), a credit van sale (860,
  // stored paid 0, trip 10), a cash COD delivery with no trip (500,
  // stored paid 0), a card van sale (300, stored paid 300) and a POS
  // cash sale (200, stored paid 200). Only the cash van sale changes
  // shape: paidAmount 860, remaining 0. The stored balance stays 460.
  await check('cash van sale reads as paid, everything else unchanged', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedSale(pg, 1, 'VAN-261203-0001', 'cash', 860, 0, 10, 1);
      await seedSale(pg, 2, 'VAN-261203-0002', 'credit', 860, 0, 10, 1);
      await seedSale(pg, 3, 'Z-261203-0001', 'cash', 500, 0, null, 1);
      await seedSale(pg, 4, 'VAN-261203-0003', 'card', 300, 300, 10, 1);
      await seedSale(pg, 5, 'Z-261203-0002', 'cash', 200, 200, null, null);
      const service = buildService(db);
      const stmt: any = await service.getCustomerFieldStatement(TENANT, CUSTOMER_ID);
      assert.equal(stmt.customer.balance, 460, 'the stored customer balance is untouched by the read');
      const byDoc = new Map<string, any>(stmt.recentSales.map((s: any) => [s.docNo, s]));
      assert.equal(stmt.recentSales.length, 5, 'all five posted sales are listed');
      assert.deepEqual(
        [byDoc.get('VAN-261203-0001').paidAmount, byDoc.get('VAN-261203-0001').remaining],
        [860, 0],
        'cash van sale: paid in full, nothing remaining',
      );
      assert.deepEqual(
        [byDoc.get('VAN-261203-0002').paidAmount, byDoc.get('VAN-261203-0002').remaining],
        [0, 860],
        'credit van sale still owes its total',
      );
      assert.deepEqual(
        [byDoc.get('Z-261203-0001').paidAmount, byDoc.get('Z-261203-0001').remaining],
        [0, 500],
        'cash COD delivery with no trip still owes its total',
      );
      assert.deepEqual(
        [byDoc.get('VAN-261203-0003').paidAmount, byDoc.get('VAN-261203-0003').remaining],
        [300, 0],
        'card van sale keeps its stored paid amount',
      );
      assert.deepEqual(
        [byDoc.get('Z-261203-0002').paidAmount, byDoc.get('Z-261203-0002').remaining],
        [200, 0],
        'POS cash sale keeps its stored paid amount',
      );
    } finally {
      await db.destroy();
    }
  });

  // 2. A split van sale (cash part collected, credit remainder open)
  // keeps its remainder: payment_type 'split' is not a cash sale, so
  // the stored paid amount stands and remaining is total − paid.
  await check('split van sale keeps its stored remainder', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedSale(pg, 1, 'VAN-261203-0010', 'split', 860, 400, 10, 1);
      const service = buildService(db);
      const stmt: any = await service.getCustomerFieldStatement(TENANT, CUSTOMER_ID);
      assert.equal(stmt.recentSales.length, 1);
      assert.deepEqual(
        [stmt.recentSales[0].paidAmount, stmt.recentSales[0].remaining],
        [400, 460],
        'split sale: stored paid 400, remaining 460',
      );
    } finally {
      await db.destroy();
    }
  });

  // 3. Overdue stays credit-only: the recent credit van sale is not
  // overdue, and a cash van sale never enters the overdue set even
  // though its stored paid_amount is 0.
  await check('overdue analysis stays credit-only', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedSale(pg, 1, 'VAN-261203-0001', 'cash', 860, 0, 10, 1);
      await seedSale(pg, 2, 'VAN-261203-0002', 'credit', 860, 0, 10, 1);
      const service = buildService(db);
      const stmt: any = await service.getCustomerFieldStatement(TENANT, CUSTOMER_ID);
      assert.equal(stmt.overdueAnalysis.hasOverdueInvoices, false);
      assert.equal(stmt.overdueAnalysis.totalOverdueAmount, 0);
    } finally {
      await db.destroy();
    }
  });

  // 4. INVOICE DETAILS + SALES LIST (the live gap): the same cash van
  // sale through getSaleById and listSales reads paid 860 /
  // remaining 0, while the stored paid_amount stays 0. Credit van
  // and no-trip COD keep owing their totals on both paths.
  await check('sale detail and list read a cash van sale as paid, stored amount untouched', async () => {
    const { pg, db } = await makeDb();
    try {
      await seedSale(pg, 1, 'VAN-261203-0001', 'cash', 860, 0, 10, 1);
      await seedSale(pg, 2, 'VAN-261203-0002', 'credit', 860, 0, 10, 1);
      await seedSale(pg, 3, 'Z-261203-0001', 'cash', 500, 0, null, 1);
      const query = new SalesQueryService(db, new SalesAuthorizationService(db));
      const auth = {
        tenantId: TENANT,
        accountId: 'a1',
        role: 'admin',
        userId: 1,
        permissions: ['sales'],
      } as unknown as AuthContext;
      const detail: any = await query.getSaleById(1, auth);
      assert.deepEqual(
        [detail.sale.paidAmount, detail.sale.remaining, Number(detail.sale.vanTripId)],
        [860, 0, 10],
        'cash van invoice details: paid in full, nothing remaining',
      );
      assert.equal(detail.sale.customerPreviousBalance, 460, 'previous balance is not reduced by a custody sale');
      const list: any = await query.listSales({}, auth);
      const byDoc = new Map<string, any>(list.sales.map((s: any) => [s.docNo, s]));
      assert.deepEqual([byDoc.get('VAN-261203-0001').paidAmount, byDoc.get('VAN-261203-0001').remaining], [860, 0]);
      assert.deepEqual([byDoc.get('VAN-261203-0002').paidAmount, byDoc.get('VAN-261203-0002').remaining], [0, 860]);
      assert.deepEqual([byDoc.get('Z-261203-0001').paidAmount, byDoc.get('Z-261203-0001').remaining], [0, 500]);
      const stored = await pg.query<{ paid_amount: string }>('SELECT paid_amount FROM sales WHERE id = 1');
      assert.equal(Number(stored.rows[0].paid_amount), 0, 'stored paid_amount is never rewritten');
    } finally {
      await db.destroy();
    }
  });

  if (failures.length)
    throw new Error(`${failures.length} van-customer-statement-paid case(s) failed: ${failures.join(', ')}`);
  console.log('van-customer-statement-paid tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
