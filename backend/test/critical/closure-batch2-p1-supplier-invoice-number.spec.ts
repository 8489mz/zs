/*
Closure batch 2 [P1]: supplier invoice number is mandatory
(trim, DTO + service), normalized (trim/spaces/case), backed by
the DB unique constraint (tenant_id, supplier_id,
normalized_invoice_number), NULL forms distinct; duplicates are 409
regardless of idempotency key and a raw 23505 maps to the same
409. The migration backfills old data without deleting legacy
duplicates. (Supplier bills have no edit endpoint; create is the
only write path and is gated in DTO and service alike.)
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { SupplierBillsService } from '../../src/modules/purchases/services/supplier-bills.service';
import { up as migration0381 } from '../../src/database/migrations/2040000000381_closure_batch2_eta_claim_supplier_bill_normalized';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const ADMIN = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['purchases'],
  tenantId: 't1',
  accountId: 'a1',
} as unknown as AuthContext;
const LINES = [{ description: 'برنامج', accountId: 6700, amount: 100 }];

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      INSERT INTO settings VALUES ('t1','currency','"EGP"'), ('t1','timezone','Africa/Cairo');
      INSERT INTO currency_exchange_rates (tenant_id,currency_code,exchange_rate,is_base) VALUES ('t1','EGP',1,true);
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text);
      -- Cross-document uniqueness (van-critical P1 item 5) also reads
      -- stocked purchases; the fixture carries the columns it selects.
      CREATE TABLE purchases (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint,
        doc_no text, status text, supplier_invoice_no text);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, balance numeric DEFAULT 0, is_active boolean DEFAULT true);
      INSERT INTO suppliers VALUES (1,'t1','Supplier',0,true), (2,'t1','Other',0,true);
      CREATE TABLE supplier_bills (id bigserial PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint,
        doc_no text, bill_date date, total numeric, note text, status text, supplier_invoice_no text,
        created_by bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE supplier_bill_lines (id bigserial PRIMARY KEY, tenant_id text, account_id text, bill_id bigint,
        description text, chart_account_id bigint, amount numeric, sort_order int);
      CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text,
        supplier_id bigint, amount numeric, applied_amount numeric DEFAULT 0, is_advance boolean DEFAULT false,
        branch_id bigint, location_id bigint);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, account_type text,
        normal_balance text, is_active boolean, is_control_account boolean DEFAULT false);
      INSERT INTO accounting_accounts VALUES (6700,'t1','6700','expense','debit',true,false);
      CREATE TABLE operation_executions (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        idempotency_key text, operation_type text, status text, document_id text);
      -- Old data: legacy duplicates and messy forms predate the index.
      INSERT INTO supplier_bills (tenant_id,account_id,supplier_id,doc_no,bill_date,total,status,supplier_invoice_no) VALUES
        ('t1','a1',1,'SPB-OLD-1',CURRENT_DATE,50,'posted',' inv  100 '),
        ('t1','a1',1,'SPB-OLD-2',CURRENT_DATE,60,'posted','INV 100'),
        ('t1','a1',2,'SPB-OLD-3',CURRENT_DATE,70,'posted','INV 100'),
        ('t1','a1',1,'SPB-OLD-4',CURRENT_DATE,80,'posted',NULL);
    `);
    // Migration on old data: first duplicate keeps the normalized
    // form, later legacy duplicate keeps raw + NULL normalized,
    // other supplier unaffected, no row deleted.
    await migration0381(db as never);
    const oldRows = (
      await sql<{ doc_no: string; normalized_invoice_number: string | null }>`
        SELECT doc_no, normalized_invoice_number FROM supplier_bills ORDER BY id
      `.execute(db)
    ).rows;
    assert.deepEqual(
      oldRows.map((r) => [r.doc_no, r.normalized_invoice_number]),
      [
        ['SPB-OLD-1', 'INV 100'],
        ['SPB-OLD-2', null],
        ['SPB-OLD-3', 'INV 100'],
        ['SPB-OLD-4', null],
      ],
      'old-data backfill: first wins, legacy duplicates preserved',
    );
    // The unique constraint itself refuses a raw duplicate.
    await assert.rejects(
      sql`INSERT INTO supplier_bills (tenant_id,account_id,supplier_id,doc_no,total,status,normalized_invoice_number)
          VALUES ('t1','a1',1,'SPB-RAW',1,'posted','INV 100')`.execute(db),
      (e: any) => e.code === '23505',
      'unique constraint fires 23505',
    );

    const bills = new SupplierBillsService(
      db,
      new TransactionHelper(),
      { logWithExecutor: async () => undefined } as never,
      { addSupplierLedgerEntry: async () => undefined } as never,
      { postSupplierBill: async () => ({ journalEntryId: 1 }) } as never,
      {
        reserveOperation: async () => null,
        generateRequestHash: () => 'hash',
        commitOperation: async () => undefined,
        recordFailure: async () => undefined,
      } as never,
    );
    const create = (payload: Record<string, unknown>, key: string) =>
      bills.createSupplierBill(payload as never, ADMIN, key);

    // Mandatory: missing / blank / whitespace-only reject 400.
    for (const [i, bad] of [undefined, '', '   '].entries()) {
      await assert.rejects(
        create({ supplierId: 1, supplierInvoiceNo: bad, lines: LINES }, `p1-missing-${i}`),
        (e: any) => e.code === 'SUPPLIER_BILL_INVOICE_NO_REQUIRED' && e.statusCode === 400,
      );
    }
    // Duplicate of a legacy number (any case/spacing, fresh
    // idempotency key) rejects 409.
    await assert.rejects(
      create({ supplierId: 1, supplierInvoiceNo: '  inv   100 ', lines: LINES }, 'p1-dup-legacy'),
      (e: any) => e.code === 'SUPPLIER_BILL_DUPLICATE_INVOICE_NO' && e.statusCode === 409,
    );
    // Same number for a DIFFERENT supplier is fine; stored normalized.
    const okOther = await create({ supplierId: 2, supplierInvoiceNo: ' inv  200 ', lines: LINES }, 'p1-ok-other');
    assert.equal((okOther as any).bill.supplierInvoiceNo, 'INV 200');
    // Duplicate of the just-created bill with a fresh key: 409.
    await assert.rejects(
      create({ supplierId: 2, supplierInvoiceNo: 'INV 200', lines: LINES }, 'p1-dup-fresh-key'),
      (e: any) => e.code === 'SUPPLIER_BILL_DUPLICATE_INVOICE_NO' && e.statusCode === 409,
    );
    const stored = (
      await sql<{ normalized_invoice_number: string }>`
        SELECT normalized_invoice_number FROM supplier_bills WHERE doc_no LIKE 'SPB-%' AND normalized_invoice_number = 'INV 200'
      `.execute(db)
    ).rows;
    assert.equal(stored.length, 1, 'normalized form stored once');
    console.log('closure-batch2-p1-supplier-invoice-number.spec: ok');
  } finally {
    await db.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
