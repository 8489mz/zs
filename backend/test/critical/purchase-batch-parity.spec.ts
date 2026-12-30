import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { PurchasesWriteService } from '../../src/modules/purchases/services/purchases-write.service';
import { ReturnsService } from '../../src/modules/returns/returns.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

/*
 * Purchase batch parity (Axis C): a batch-numbered purchase receipt for
 * a non-drug product lands in inventory_batches, but purchase edit /
 * cancel / return only reconciled pharmacy_batches — edit silently
 * desynced (and dropped batch_number), cancel/return deducted pooled
 * stock while the generic batch kept its quantity.
 *
 * Driven through the REAL services on PGlite (harness: the
 * phase1-a10-purchases-writer DDL plus inventory_batches and the full
 * pharmacy_batches columns):
 * 1. Buy a generic batch, then edit: quantity change and batch-number
 *    change fail closed (PURCHASE_EDIT_BATCH_LINE_LOCKED, naming the
 *    batch) with stock/batch/total untouched; a price-only edit (the
 *    edit dialog sends no batchNumber/locationId) succeeds and
 *    preserves batch_number, location and batch quantity. Created
 *    purchases are 'posted' (edit already forbidden); the status flip
 *    to 'received' simulates the legacy editable shape the batch guard
 *    exists for.
 * 2. Cancel with the generic batch already consumed (pooled stock
 *    replenished, so only the batch guard can block) fails closed;
 *    cancel unconsumed reverses the generic batch to zero.
 * 3. Purchase return with the generic batch already consumed fails
 *    closed; an unconsumed partial return deducts the generic batch.
 * 4. A non-batch purchase edit is unchanged.
 */

const auth = {
  tenantId: 't1',
  accountId: 'a1',
  role: 'admin',
  userId: 1,
  username: 'tester',
  permissions: ['canEditPrice', 'canDiscount'],
} as unknown as AuthContext;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    CREATE TABLE tenants (id text PRIMARY KEY);
    INSERT INTO tenants VALUES ('t1');
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, is_active boolean DEFAULT true, location_type text, name text);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, default_branch_id bigint);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text,
      name_ar text DEFAULT '', name_en text DEFAULT '', is_active boolean DEFAULT true,
      allow_manual_entries boolean DEFAULT true, is_tax boolean DEFAULT false, account_group text DEFAULT '',
      is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false);
    CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint,
      bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint,
      inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint,
      cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
      purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint,
      lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
    CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text,
      period_number int, start_date date, end_date date);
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
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, sku text,
      stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0,
      track_serials boolean DEFAULT false, updated_at timestamptz, item_type text, item_kind text,
      style_code text, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0, default_location_id bigint,
      is_active boolean DEFAULT true);
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text,
      multiplier numeric, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE customers (id bigint, tenant_id text, balance numeric DEFAULT 0, store_credit_balance numeric DEFAULT 0, updated_at timestamptz, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint,
      entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE suppliers (id bigint, tenant_id text, name text, balance numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz);
    CREATE TABLE supplier_bills (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, doc_no text, supplier_invoice_no text, normalized_invoice_number text);
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, entry_type text,
      amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
      return_document_id bigint, branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE supplier_payment_schedules (id bigserial PRIMARY KEY, tenant_id text, purchase_id bigint,
      paid_amount numeric DEFAULT 0, status text DEFAULT 'active', updated_by bigint, updated_at timestamptz);
    CREATE TABLE purchases (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, supplier_id bigint,
      supplier_invoice_no text, payment_type text, subtotal numeric, discount numeric DEFAULT 0, tax_amount numeric, total numeric, paid_amount numeric DEFAULT 0,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-01',
      grn_id bigint, po_id bigint, lifecycle_status text, three_way_match_status text, status text DEFAULT 'posted',
      prices_include_tax boolean DEFAULT false, tax_rate numeric DEFAULT 0,
      landed_cost_total numeric DEFAULT 0, landed_cost_allocation_method text, landed_cost_notes text, landed_cost_applied_at timestamptz,
      note text, duplicate_override_reason text, duplicate_overridden_by bigint, cancel_reason text,
      required_date timestamptz, currency text, company_name text, contact_id bigint, shipping_address_id bigint,
      cost_center_id bigint, project_id bigint, import_project_id text, terms_template text, matched_status text,
      cancelled_by bigint, cancelled_at timestamptz, updated_at timestamptz);
    CREATE TABLE purchase_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, purchase_id bigint, product_id bigint,
      product_name text, qty numeric, unit_cost numeric, unit_multiplier numeric DEFAULT 1, line_total numeric,
      unit_name text, location_id bigint, category_id bigint, received_qty numeric, serials text, batch_number text,
      grn_line_id bigint, grni_amount numeric, allocated_landed_cost numeric, landed_unit_cost numeric, po_item_id bigint);
    CREATE TABLE purchase_orders (id bigint PRIMARY KEY, tenant_id text, account_id text, order_number text,
      supplier_id bigint, supplier_name text, supplier_phone text, warehouse_id bigint, warehouse_name text,
      subtotal numeric DEFAULT 0, tax_amount numeric DEFAULT 0, discount_amount numeric DEFAULT 0, total_amount numeric DEFAULT 0,
      status text DEFAULT 'draft', expected_delivery_date date, converted_purchase_id bigint, notes text,
      created_by bigint, created_at timestamptz DEFAULT '2026-10-01', updated_at timestamptz DEFAULT '2026-10-01');
    CREATE TABLE purchase_order_items (id bigint PRIMARY KEY, tenant_id text, account_id text, purchase_order_id bigint,
      product_id bigint, product_name text, unit_name text, quantity numeric, received_quantity numeric DEFAULT 0,
      unit_cost numeric DEFAULT 0, tax_rate numeric DEFAULT 0, discount numeric DEFAULT 0, total numeric DEFAULT 0,
      notes text, created_at timestamptz DEFAULT '2026-10-01');
    CREATE TABLE goods_receipt_notes (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      purchase_order_id bigint, supplier_id bigint, location_id bigint, received_at timestamptz,
      received_by bigint, supplier_delivery_note_ref text, status text DEFAULT 'draft', notes text,
      freight_amount numeric DEFAULT 0,
      grni_journal_entry_id bigint, pending_review boolean NOT NULL DEFAULT FALSE, pending_review_reason text,
      created_at timestamptz DEFAULT '2026-10-01', updated_at timestamptz DEFAULT '2026-10-01');
    CREATE TABLE goods_receipt_lines (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, tenant_id text, account_id text, grn_id bigint,
      purchase_order_item_id bigint, product_id bigint, ordered_qty numeric, received_qty numeric,
      accepted_qty numeric, rejected_qty numeric, rejection_reason text, batch_number text,
      expiry_date date, manufacturing_date date, unit_cost numeric, allocated_landed_cost numeric DEFAULT 0,
      landed_unit_cost numeric, quarantine_location_id bigint,
      coa_document_id bigint, over_received_qty numeric NOT NULL DEFAULT 0, notes text, created_at timestamptz DEFAULT '2026-10-01');
    CREATE TABLE purchase_landed_costs (id bigserial PRIMARY KEY, tenant_id text, purchase_id bigint, cost_type text,
      description text, amount numeric, vendor_id bigint, allocation_method text);
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, return_type text,
      invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, note text,
      branch_id bigint, location_id bigint, created_by bigint DEFAULT 1, created_at timestamptz DEFAULT '2026-10-02',
      tip_relief numeric, courier_relief numeric, forfeited_header_discount numeric, goodwill_amount numeric, goodwill_reason text, header_discount_mode text);
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, return_document_id bigint,
      product_id bigint, product_name text, qty numeric, unit_total numeric, line_total numeric,
      allocated_tax numeric, cost_price numeric, sale_item_id bigint, purchase_item_id bigint);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric, unit_cost numeric, total_cost numeric,
      reason text, note text, reference_type text, reference_id bigint, import_receipt_id bigint, branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, serial_number text,
      imei_2 text, status text, product_id bigint, purchase_id bigint, purchase_item_id bigint,
      location_id bigint, branch_id bigint, updated_at timestamptz);
    CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, product_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      drug_id bigint, location_id bigint, quantity numeric DEFAULT 0, batch_number text, expiry_date text,
      unit_cost numeric DEFAULT 0, supplier_name text, status text DEFAULT 'active', notes text, updated_at timestamptz);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
      location_id bigint, quantity numeric DEFAULT 0, batch_number text, expiry_date text,
      unit_cost numeric DEFAULT 0, supplier_name text, status text DEFAULT 'active', notes text, updated_at timestamptz);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text,
      amount numeric, note text, reference_type text, reference_id bigint, return_document_id bigint,
      branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE cashier_shifts (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
      opened_by bigint, status text, branch_id bigint, expected_cash numeric DEFAULT 0, updated_at timestamptz);
    INSERT INTO accounting_settings VALUES
      (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
    `);
  for (const code of [1110, 1120, 1130, 1140, 1150, 2110, 2120, 2125, 4100, 5100, 5190, 6950, 7290]) {
    await pg.query('INSERT INTO accounting_accounts(id,tenant_id,code,is_tax) VALUES ($1,$2,$3,$4)', [
      code,
      't1',
      String(code),
      code === 1150 || code === 2120,
    ]);
  }
  await pg.query(
    `INSERT INTO stock_locations(id,tenant_id,branch_id,is_active,location_type) VALUES (7,'t1',NULL,true,NULL)`,
  );
  await db
    .insertInto('settings' as never)
    .values({ tenant_id: 't1', key: 'currency', value: 'EGP' } as never)
    .execute();
  await db
    .insertInto('currency_exchange_rates' as never)
    .values({ tenant_id: 't1', currency_code: 'EGP', exchange_rate: 1, is_base: true } as never)
    .execute();
  await db
    .insertInto('suppliers' as never)
    .values({ id: 9, tenant_id: 't1', name: 'Supplier 9', balance: 0 } as never)
    .execute();
  await db
    .insertInto('products' as never)
    .values({
      id: 10,
      tenant_id: 't1',
      account_id: 'a1',
      name: 'Widget',
      stock_qty: 0,
      reserved_qty: 0,
      cost_price: 10,
      track_serials: false,
    } as never)
    .execute();
  return { pg, db };
}

function makePosting(): AccountingPostingService {
  const foundation = {
    ensureForAuth: async () => undefined,
    ensureForScope: async () => undefined,
  } as unknown as AccountingTenantFoundationService;
  return new AccountingPostingService(foundation);
}

function makeWriteService(db: Kysely<Database>): PurchasesWriteService {
  return new PurchasesWriteService(
    db as any,
    new TransactionHelper(),
    { log: async () => undefined, logWithExecutor: async () => undefined } as any,
    new PurchasesFinanceService(),
    {
      getPurchaseById: async () => ({ purchase: { id: 1, status: 'posted' } }),
      listPurchases: async () => ({ purchases: [] }),
    } as any,
    makePosting() as any,
    {} as any,
  );
}

function makeReturnsService(db: Kysely<Database>): ReturnsService {
  return new ReturnsService(
    db as any,
    new TransactionHelper(),
    { log: async () => undefined, logWithExecutor: async () => undefined } as any,
    makePosting() as any,
    { commitOperation: async () => undefined } as any,
  );
}

/** Real purchase receipt: 10 @ 11 at location 7, optionally batch GEN-1. */
async function buyBatch(db: Kysely<Database>, withBatch = true): Promise<number> {
  const svc = makeWriteService(db);
  const result = (await svc.createPurchase(
    {
      supplierId: 9,
      paymentType: 'credit',
      supplierInvoiceNo: 'BP-INV-1',
      discount: 0,
      taxRate: 0,
      pricesIncludeTax: false,
      locationId: 7,
      items: [
        {
          productId: 10,
          qty: 10,
          cost: 11,
          locationId: 7,
          ...(withBatch ? { batchNumber: 'GEN-1', expiryDate: '2030-01-01' } : {}),
        },
      ],
    } as never,
    auth,
  )) as unknown as { purchaseId: number };
  return Number(result.purchaseId);
}

async function readOne(db: Kysely<Database>, table: string, columns: string[]): Promise<Record<string, unknown>> {
  return (await (db as any).selectFrom(table).select(columns).executeTakeFirstOrThrow()) as Record<string, unknown>;
}

async function batchQty(db: Kysely<Database>): Promise<number> {
  return Number((await readOne(db, 'inventory_batches', ['quantity'])).quantity);
}

async function stockQty(db: Kysely<Database>): Promise<number> {
  return Number((await readOne(db, 'products', ['stock_qty'])).stock_qty);
}

function expectCode(code: string, messagePart?: string): (err: unknown) => boolean {
  return (err: unknown) => {
    const e = err as { code?: string; message?: string };
    assert.equal(e.code, code, `expected ${code}, got ${e.code}: ${e.message}`);
    if (messagePart) assert.ok(String(e.message).includes(messagePart), `message names ${messagePart}: ${e.message}`);
    return true;
  };
}

async function main(): Promise<void> {
  // 1. Buy generic batch -> edit quantity/batch blocked, price-only ok.
  {
    const { pg, db } = await makeDb();
    try {
      const purchaseId = await buyBatch(db);
      assert.equal(await batchQty(db), 10, 'generic batch holds the receipt');
      assert.equal(await stockQty(db), 10);
      const item = await readOne(db, 'purchase_items', ['batch_number', 'location_id']);
      assert.equal(item.batch_number, 'GEN-1');
      // Legacy editable shape (created purchases are posted/immutable).
      await (db as any)
        .updateTable('purchases')
        .set({ status: 'received', lifecycle_status: null })
        .where('id', '=', purchaseId)
        .execute();
      const svc = makeWriteService(db);
      const edit = (items: unknown[]) =>
        svc.updatePurchase(
          purchaseId,
          { editReason: 'fix', supplierId: 9, paymentType: 'credit', items } as never,
          auth,
        );
      await assert.rejects(
        edit([{ productId: 10, qty: 6, cost: 11 }]),
        expectCode('PURCHASE_EDIT_BATCH_LINE_LOCKED', 'GEN-1'),
        'quantity change on a batch line fails closed',
      );
      await assert.rejects(
        edit([{ productId: 10, qty: 10, cost: 11, batchNumber: 'GEN-2' }]),
        expectCode('PURCHASE_EDIT_BATCH_LINE_LOCKED', 'GEN-1'),
        'batch-number change fails closed',
      );
      await assert.rejects(
        edit([{ productId: 10, qty: 10, cost: 11, expiryDate: '2031-01-01' }]),
        expectCode('PURCHASE_EDIT_BATCH_LINE_LOCKED', 'GEN-1'),
        'expiry change fails closed',
      );
      assert.equal(await batchQty(db), 10, 'batch untouched by blocked edits');
      assert.equal(await stockQty(db), 10, 'stock untouched by blocked edits');
      assert.equal(Number((await readOne(db, 'purchases', ['total'])).total), 110, 'total untouched');

      await edit([{ productId: 10, qty: 10, cost: 12 }]);
      const after = await readOne(db, 'purchase_items', ['batch_number', 'location_id', 'qty', 'unit_cost']);
      assert.equal(after.batch_number, 'GEN-1', 'price-only edit preserves batch provenance');
      assert.equal(Number(after.location_id), 7, 'price-only edit keeps the batch location');
      assert.equal(Number(after.unit_cost), 12);
      assert.equal(await batchQty(db), 10, 'batch quantity unchanged by price-only edit');
      assert.equal(await stockQty(db), 10);
      assert.equal(Number((await readOne(db, 'purchases', ['total'])).total), 120);
    } finally {
      await pg.close();
    }
  }

  // 2a. Cancel with generic batch already consumed -> blocked.
  // Pooled stock stays 10 (replenished), so only the batch guard blocks.
  {
    const { pg, db } = await makeDb();
    try {
      const purchaseId = await buyBatch(db);
      await (db as any).updateTable('inventory_batches').set({ quantity: 4 }).execute();
      await assert.rejects(
        makeWriteService(db).cancelPurchase(purchaseId, 'wrong receipt', auth),
        expectCode('PURCHASE_CANCEL_BATCH_RECONCILIATION_REQUIRED', 'GEN-1'),
        'consumed generic batch blocks cancel',
      );
      assert.equal((await readOne(db, 'purchases', ['status'])).status, 'posted', 'purchase not cancelled');
      assert.equal(await batchQty(db), 4, 'batch untouched');
      assert.equal(await stockQty(db), 10, 'stock untouched');
    } finally {
      await pg.close();
    }
  }

  // 2b. Cancel unconsumed generic batch -> batch reversed to zero.
  {
    const { pg, db } = await makeDb();
    try {
      const purchaseId = await buyBatch(db);
      await makeWriteService(db).cancelPurchase(purchaseId, 'wrong receipt', auth);
      assert.equal(await batchQty(db), 0, 'generic batch reversed like a pharmacy lot');
      assert.equal(await stockQty(db), 0);
      assert.equal((await readOne(db, 'purchases', ['status'])).status, 'cancelled');
      assert.equal(Number((await readOne(db, 'suppliers', ['balance'])).balance), 0);
    } finally {
      await pg.close();
    }
  }

  // 3a. Purchase return with generic batch already consumed -> blocked.
  {
    const { pg, db } = await makeDb();
    try {
      const purchaseId = await buyBatch(db);
      await (db as any).updateTable('inventory_batches').set({ quantity: 3 }).execute();
      await assert.rejects(
        makeReturnsService(db).createReturn(
          {
            type: 'purchase',
            invoiceId: purchaseId,
            items: [{ productId: 10, productName: 'Widget', qty: 5 }],
          } as never,
          auth,
        ),
        expectCode('PURCHASE_RETURN_BATCH_RECONCILIATION_REQUIRED', 'GEN-1'),
        'consumed generic batch blocks purchase return',
      );
      assert.equal(await batchQty(db), 3, 'batch untouched');
      assert.equal(await stockQty(db), 10, 'stock untouched');
      const docs = await (db as any).selectFrom('return_documents').select('id').execute();
      assert.equal(docs.length, 0, 'no return document survives the rollback');
    } finally {
      await pg.close();
    }
  }

  // 3b. Unconsumed partial purchase return deducts the generic batch.
  {
    const { pg, db } = await makeDb();
    try {
      const purchaseId = await buyBatch(db);
      const result = (await makeReturnsService(db).createReturn(
        {
          type: 'purchase',
          invoiceId: purchaseId,
          items: [{ productId: 10, productName: 'Widget', qty: 4 }],
        } as never,
        auth,
      )) as unknown as { ok: boolean };
      assert.equal(result.ok, true);
      assert.equal(await batchQty(db), 6, 'generic batch deducted by the return');
      assert.equal(await stockQty(db), 6);
    } finally {
      await pg.close();
    }
  }

  // 4. Non-batch purchase edit is unchanged (quantity change allowed).
  {
    const { pg, db } = await makeDb();
    try {
      const purchaseId = await buyBatch(db, false);
      await (db as any)
        .updateTable('purchases')
        .set({ status: 'received', lifecycle_status: null })
        .where('id', '=', purchaseId)
        .execute();
      await makeWriteService(db).updatePurchase(
        purchaseId,
        {
          editReason: 'fix qty',
          supplierId: 9,
          paymentType: 'credit',
          items: [{ productId: 10, qty: 6, cost: 11, locationId: 7 }],
        } as never,
        auth,
      );
      assert.equal(await stockQty(db), 6, 'non-batch quantity edit still applies');
      assert.equal(Number((await readOne(db, 'purchases', ['total'])).total), 66);
    } finally {
      await pg.close();
    }
  }

  console.log('purchase batch parity checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
