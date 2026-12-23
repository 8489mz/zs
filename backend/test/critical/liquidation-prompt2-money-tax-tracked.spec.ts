/*
Liquidation prompt 2 (2026-12-22): every fix driven against the
real code on PGlite hand-DDL, so removing a fix turns this red.

P3a cash purchases are never supplier-allocation candidates, open
    bills or manual-allocation targets (settled at receipt).
P3b payInstallment moves purchases.paid_amount in the same
    transaction; readers stop subtracting schedule sums; migration
    0378 folds schedule history into paid_amount capped at total.
I1  quick-audit approval fires on zero unit cost and on cumulative
    unapproved variance (all locations, no window) reaching the
    threshold since the last manager-approved movement.
A1  recovery cancellation resolves returns / payroll / cheques.
X7  maritime settle capacity = unpaid-job remainder sum - balance.
X6  maritime invoice rechecks cancelled + ceiling under the lock.
I11 serials at a location may not exceed that location's stock;
    inferred branch is stored; intake is transactional.
I18 first production with explicit batch opens the inventory
    ledger; pharmacy batches never silently merge into the oldest.
A2  ETA atomic claim: dedup/sort, submitting claim, stale reclaim,
    CAS restore on serialize/network/HTTP failure and unmentioned.
A4  ZATCA atomic claim after build, before network; network
    failure restores the saved prior status, never clears.
*/
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { freshPGlite } from '../helpers/pglite-clone';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { allocateSupplierPaymentToInvoices } from '../../src/modules/purchases/helpers/supplier-payment-allocation.helper';
import { PaymentAllocationService } from '../../src/modules/accounting/services/payment-allocation.service';
import { SupplierPaymentSchedulesService } from '../../src/modules/purchases/services/supplier-payment-schedules.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { up as migration0378 } from '../../src/database/migrations/2040000000378_liquidation2_supplier_schedule_paid_amount';
import { assertQuickAuditVarianceApproval } from '../../src/modules/inventory/helpers/quick-audit-approval.helper';
import { AccountingRecoveryService } from '../../src/modules/accounting/services/accounting-recovery.service';
import { MaritimeFreightInvoicingService } from '../../src/modules/maritime-freight/maritime-freight-invoicing.service';
import { ProductSerialsService } from '../../src/modules/catalog/services/product-serials.service';
import { produceTrackedStock } from '../../src/modules/manufacturing/services/manufacturing-tracked.helper';
import { EtaSubmissionService } from '../../src/modules/tax-integration/services/eta-submission/eta-submission.service';
import { ZatcaSubmissionService } from '../../src/modules/tax-integration/services/zatca/zatca-submission.service';

const auth = {
  tenantId: 't1',
  accountId: 'a1',
  userId: 1,
  username: 'admin',
  role: 'admin',
  permissions: ['accounting', 'inventory', 'purchases', 'treasury'],
} as unknown as AuthContext;

async function makeDb() {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  return { pg, db };
}
const num = (v: unknown) => Number(v || 0);

/* P3a + P3b ------------------------------------------------------- */
async function testSupplierAllocationAndSchedules(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      INSERT INTO settings VALUES ('t1','currency','"EGP"');
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text, supplier_id bigint, doc_no text,
        total numeric, paid_amount numeric, payment_type text, status text, created_at timestamptz DEFAULT NOW(),
        updated_at timestamptz DEFAULT NOW());
      CREATE TABLE payment_allocations (id bigserial PRIMARY KEY, tenant_id text, account_id text, partner_type text,
        partner_id bigint, payment_type text, payment_id bigint, invoice_type text, invoice_id bigint,
        allocated_amount numeric, allocation_date date, notes text, created_by bigint);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, return_type text, invoice_id bigint,
        total numeric, refund_allocations jsonb);
      CREATE TABLE supplier_payments (id bigint PRIMARY KEY, tenant_id text, supplier_id bigint, doc_no text,
        amount numeric, note text, created_at timestamptz DEFAULT NOW(), is_advance boolean DEFAULT false,
        applied_amount numeric DEFAULT 0);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, balance numeric);
      CREATE TABLE supplier_payment_schedules (id bigint PRIMARY KEY, tenant_id text, account_id text, purchase_id bigint,
        supplier_id bigint, installment_no int, due_date date, amount numeric, paid_amount numeric, status text,
        note text, paid_at timestamptz, updated_by bigint, updated_at timestamptz);
      CREATE TABLE supplier_payment_schedule_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        schedule_id bigint, supplier_id bigint, amount numeric, payment_channel text, cash_source text,
        instapay_address text, note text, created_by bigint, created_by_name text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, opened_by bigint, status text,
        branch_id bigint, location_id bigint);
      INSERT INTO purchases (id,tenant_id,supplier_id,doc_no,total,paid_amount,payment_type,status) VALUES
        (1,'t1',7,'CASH-1',500,0,'cash','posted'),
        (2,'t1',7,'BILL-2',1000,200,'credit','posted'),
        (3,'t1',7,'BILL-3',300,300,'credit','posted');
      INSERT INTO suppliers VALUES (7,'t1','Supplier',800);
    `);
    const paidOf = async (id: number) =>
      num(
        (await pg.query<{ paid_amount: string }>(`SELECT paid_amount FROM purchases WHERE id=$1`, [id])).rows[0]
          .paid_amount,
      );

    // P3a: automatic allocation skips the cash purchase entirely.
    const alloc = await db.transaction().execute((trx) =>
      allocateSupplierPaymentToInvoices(trx, {
        tenantId: 't1',
        accountId: 'a1',
        supplierId: 7,
        paymentId: 9,
        amount: 900,
        userId: 1,
      }),
    );
    assert.equal(alloc.allocated, 800, 'only the credit remainder allocates');
    assert.equal(alloc.unallocated, 100);
    assert.equal(await paidOf(1), 0, 'cash purchase untouched');
    assert.equal(await paidOf(2), 1000);

    // Reset to a part-paid credit bill with schedule history beside it.
    await pg.exec(`
      UPDATE purchases SET paid_amount=200 WHERE id=2;
      DELETE FROM payment_allocations;
      INSERT INTO supplier_payment_schedules (id,tenant_id,account_id,purchase_id,supplier_id,installment_no,due_date,amount,paid_amount,status)
        VALUES (50,'t1','a1',2,7,1,'2027-01-01',800,300,'partial');
      INSERT INTO supplier_payments (id,tenant_id,supplier_id,doc_no,amount) VALUES (9,'t1',7,'SP-9',1000);
    `);

    // P3b reader: open bills trust paid_amount alone (remaining 800,
    // not 800-300) and never list the cash purchase.
    const allocationSvc = new PaymentAllocationService(db);
    const open = await allocationSvc.getOpenInvoices('supplier', 7, auth);
    assert.deepEqual(
      open.map((row) => row.id),
      [2],
      'cash and fully-paid purchases are not open bills',
    );
    assert.equal(open[0].remainingAmount, 800);
    assert.equal(open[0].paidAmount, 200);

    // P3a manual allocation refuses the cash purchase, accepts credit.
    await assert.rejects(
      allocationSvc.allocatePayment(
        {
          partnerType: 'supplier',
          partnerId: 7,
          paymentType: 'supplier_payment',
          paymentId: 9,
          allocations: [{ invoiceId: 1, amount: 10 }],
        },
        auth,
      ),
      /النقدية مسددة عند الاستلام/,
    );
    const manual = await allocationSvc.allocatePayment(
      {
        partnerType: 'supplier',
        partnerId: 7,
        paymentType: 'supplier_payment',
        paymentId: 9,
        allocations: [{ invoiceId: 2, amount: 800 }],
      },
      auth,
    );
    assert.equal(manual.totalAllocated, 800);
    assert.equal(await paidOf(2), 1000);

    // P3b writer: payInstallment moves purchases.paid_amount itself.
    await pg.exec(`
      UPDATE purchases SET paid_amount=200 WHERE id=2;
      UPDATE supplier_payment_schedules SET paid_amount=0, status='pending' WHERE id=50;
    `);
    const schedules = new SupplierPaymentSchedulesService(
      db,
      new TransactionHelper(),
      {
        assertNoBlockingThreeWayMatch: async () => undefined,
        addSupplierLedgerEntry: async () => undefined,
        addTreasuryTransaction: async () => undefined,
      } as never,
      { postSupplierPaymentScheduleSettlement: async () => ({ journalEntryId: 1 }) } as never,
      {} as never,
    );
    await schedules.payInstallment(50, { amount: 250, paymentChannel: 'bank' } as never, auth);
    assert.equal(await paidOf(2), 450, 'installment lands on the purchase');
    await schedules.payInstallment(50, { amount: 550, paymentChannel: 'bank' } as never, auth);
    assert.equal(await paidOf(2), 1000, 'second installment completes the purchase');
  } finally {
    await db.destroy();
  }

  // P3b migration 0378 backfill, capped, tenant-scoped, reconciled.
  const mig = await makeDb();
  try {
    await mig.pg.exec(`
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, total numeric, paid_amount numeric);
      CREATE TABLE supplier_payment_schedules (id bigint PRIMARY KEY, tenant_id text, purchase_id bigint, paid_amount numeric);
      INSERT INTO purchases VALUES
        (1,'t1',1000,200),(2,'t1',500,450),(3,'t1',300,350),(4,'t1',500,0),(5,'t2',100,0);
      INSERT INTO supplier_payment_schedules VALUES
        (1,'t1',1,300),(2,'t1',1,100),(3,'t1',2,200),(4,'t1',3,100),(5,'t2',5,50),(6,'t1',NULL,999);
    `);
    await migration0378(mig.db as never);
    const rows = await mig.pg.query(`SELECT id, paid_amount FROM purchases ORDER BY id`);
    assert.deepEqual(
      rows.rows.map((r: any) => num(r.paid_amount)),
      [600, 500, 350, 0, 50],
      'fold capped at total, overpaid never reduced, tenants isolated',
    );
  } finally {
    await mig.db.destroy();
  }
}

/* I1 -------------------------------------------------------------- */
async function testQuickAuditApproval(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, location_id bigint,
        reference_type text, movement_type text, qty numeric, unit_cost numeric, created_by bigint,
        approved_by bigint, created_at timestamptz DEFAULT NOW());
    `);
    const cashier = { ...auth, userId: 2, role: 'cashier' } as unknown as AuthContext;
    const ask = (over: Record<string, unknown>) =>
      db.transaction().execute((trx) =>
        assertQuickAuditVarianceApproval(trx, {
          tenantId: 't1',
          auth: cashier,
          variance: -1,
          unitCost: 10,
          productId: 1,
          locationId: 1,
          ...over,
        } as never),
      );

    assert.equal((await ask({ variance: 0, unitCost: 0 })).approvedById, null, 'zero variance never needs approval');
    assert.equal((await ask({})).approvedById, null, 'small first audit under threshold passes');
    await assert.rejects(ask({ unitCost: 0 }), (e: any) => e.code === 'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED');
    await assert.rejects(
      ask({ auth: { ...cashier, userId: null } }),
      (e: any) => e.code === 'BIN_AUDIT_ACTOR_REQUIRED',
      'null user fails closed',
    );

    // Cumulative: a 490-value unapproved prior at ANOTHER location,
    // 25 hours old, plus this 10 reaches the 500 threshold and gates.
    await pg.exec(`
      INSERT INTO stock_movements (tenant_id,product_id,location_id,reference_type,movement_type,qty,unit_cost,created_by,created_at)
        VALUES ('t1',1,9,'bin_audit','adjust',-49,10,2,NOW() - INTERVAL '25 hours');
    `);
    await assert.rejects(ask({}), (e: any) => e.code === 'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED');
    // Per-user accumulation: the admin's own prior gates the admin,
    // and acting directly is the approval.
    await pg.exec(`
      INSERT INTO stock_movements (tenant_id,product_id,location_id,reference_type,movement_type,qty,unit_cost,created_by,created_at)
        VALUES ('t1',1,9,'bin_audit','adjust',-49,10,1,NOW() - INTERVAL '25 hours');
    `);
    assert.equal((await ask({ auth })).approvedById, 1, 'admin acting directly is the approval');
    // Another user's accumulation is a different key; another product too.
    assert.equal((await ask({ auth: { ...cashier, userId: 3 } })).approvedById, null);
    assert.equal((await ask({ productId: 2, locationId: 2 })).approvedById, null);
    // A manager-approved movement settles the accumulation.
    await pg.exec(`
      INSERT INTO stock_movements (tenant_id,product_id,location_id,reference_type,movement_type,qty,unit_cost,created_by,approved_by)
        VALUES ('t1',1,1,'bin_audit','adjust',-1,10,2,1);
    `);
    assert.equal((await ask({})).approvedById, null, 'approved movement settles prior unapproved sum');
  } finally {
    await db.destroy();
  }
}

/* A1 -------------------------------------------------------------- */
async function testRecoveryCancellation(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await pg.exec(`
      CREATE TABLE accounting_posting_failures (id bigint PRIMARY KEY, tenant_id text, account_id text,
        source_type text, source_id bigint, attempts int, error_message text, resolved_at timestamptz,
        last_attempt_at timestamptz, first_failed_at timestamptz DEFAULT NOW());
      CREATE TABLE journal_entries (id bigint PRIMARY KEY, tenant_id text, source_type text, source_id bigint,
        status text, reversed_by_entry_id bigint);
      CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE hr_payroll_runs (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      CREATE TABLE accounting_cheques (id bigint PRIMARY KEY, tenant_id text, status text, cancelled_at timestamptz);
      INSERT INTO return_documents VALUES (1,'t1','cancelled',NOW());
      INSERT INTO hr_payroll_runs VALUES (5,'t1','cancelled',NOW());
      INSERT INTO accounting_cheques VALUES (9,'t1','cancelled',NOW()),(10,'t1','pending',NULL);
      INSERT INTO accounting_posting_failures (id,tenant_id,account_id,source_type,source_id,attempts,error_message) VALUES
        (1,'t1','a1','sales_return',1,0,'boom'),
        (2,'t1','a1','hr_payroll_accrual',5,0,'boom'),
        (3,'t1','a1','pdc_cheque_issue',9,0,'boom'),
        (4,'t1','a1','pdc_cheque_receive',10,0,'boom');
    `);
    const posted: string[] = [];
    const recovery = new AccountingRecoveryService(
      db,
      {} as never,
      {
        postPdcChequeReceive: async (trx: any, sourceId: number) => {
          posted.push('pdc_cheque_receive');
          // Prompt 2: recovery resolves only over an ACTIVE posted
          // journal, so the stub posts one like the real handler.
          await trx
            .insertInto('journal_entries')
            .values({
              id: 900,
              tenant_id: 't1',
              source_type: 'pdc_cheque_receive',
              source_id: sourceId,
              status: 'posted',
            })
            .execute();
          return { posted: true, journalEntryId: 900 };
        },
      } as never,
    );
    const result = await recovery.retryFailedPostings();
    assert.equal(result.attempted, 4);
    assert.deepEqual(posted, ['pdc_cheque_receive'], 'cancelled documents are never replayed');
    const rows = await pg.query(
      `SELECT id, resolved_at IS NOT NULL AS resolved, error_message FROM accounting_posting_failures ORDER BY id`,
    );
    assert.ok(
      rows.rows.every((r: any) => r.resolved),
      'every failure resolves',
    );
    assert.ok(
      rows.rows.slice(0, 3).every((r: any) => String(r.error_message).includes('Cancelled document')),
      'cancelled rows resolve permanently with the cancelled marker',
    );
  } finally {
    await db.destroy();
  }
}

/* X7 + X6 --------------------------------------------------------- */
async function testMaritimeSettleAndCeiling(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await pg.exec(`
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
      INSERT INTO settings VALUES ('t1','currency','"EGP"');
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, balance numeric);
      CREATE TABLE maritime_jobs (id text PRIMARY KEY, tenant_id text, customer_id bigint, job_number text,
        customer_name text, status text, cost_center_id text, quotation_id text, client_invoiced_total numeric,
        client_paid_total numeric, carrier_cost_total numeric DEFAULT 0, other_costs_total numeric DEFAULT 0,
        net_profit numeric DEFAULT 0, payment_status text, paid_at timestamptz, updated_at timestamptz);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, is_receivable boolean);
      CREATE TABLE journal_entries (id bigint PRIMARY KEY, tenant_id text, entry_no text, source_type text,
        source_id bigint, status text);
      CREATE TABLE journal_entry_lines (id bigint PRIMARY KEY, tenant_id text, journal_entry_id bigint,
        account_id bigint, debit numeric, credit numeric, partner_type text, partner_id bigint);
      CREATE TABLE maritime_job_charges (id bigint PRIMARY KEY, tenant_id text, job_id text, sell_amount numeric);
      CREATE TABLE maritime_quotations (id text PRIMARY KEY, tenant_id text, final_total_local numeric);
      CREATE TABLE maritime_invoice_idempotency (id bigserial PRIMARY KEY, tenant_id text, request_key text,
        job_id text, journal_entry_id bigint, amount numeric);
      CREATE TABLE maritime_credit_allocations (id bigserial PRIMARY KEY, tenant_id text, customer_id bigint,
        job_id text, amount numeric);
      CREATE TABLE maritime_job_milestones (id bigserial PRIMARY KEY, tenant_id text, job_id text, milestone_key text,
        milestone_title text, location text, notes text, recorded_by bigint);
      INSERT INTO customers VALUES (7,'t1',-50);
      INSERT INTO maritime_jobs (id,tenant_id,customer_id,job_number,customer_name,status,cost_center_id,client_invoiced_total,client_paid_total) VALUES
        ('1','t1',7,'JOB-1','Cust','active','1',100,0),
        ('2','t1',7,'JOB-2','Cust','active','1',200,50),
        ('3','t1',7,'JOB-3','Cust','cancelled','1',999,0),
        ('4','t1',7,'JOB-4','Cust','cancelled','1',0,0),
        ('5','t1',7,'JOB-5','Cust','active','1',950,0);
      INSERT INTO accounting_accounts VALUES (1130,'t1','1130',true);
      INSERT INTO journal_entries VALUES (1,'t1','JE-1','customer_payment',1,'posted');
      INSERT INTO journal_entry_lines VALUES (1,'t1',1,1130,0,50,'customer',7);
      INSERT INTO maritime_credit_allocations (tenant_id,customer_id,job_id,amount) VALUES ('t1',7,'2',80);
      INSERT INTO maritime_job_charges VALUES (1,'t1','4',1000),(2,'t1','5',1000);
    `);
    let journalCalls = 0;
    const staleJobs: Record<string, Record<string, unknown>> = {
      '4': {
        id: '4',
        status: 'active',
        customer_id: 7,
        job_number: 'JOB-4',
        customer_name: 'Cust',
        cost_center_id: '1',
        quotation_id: null,
        client_invoiced_total: 0,
      },
      '5': {
        id: '5',
        status: 'active',
        customer_id: 7,
        job_number: 'JOB-5',
        customer_name: 'Cust',
        cost_center_id: '1',
        quotation_id: null,
        client_invoiced_total: 0,
      },
    };
    const svc = new MaritimeFreightInvoicingService({
      db,
      accountingPosting: {
        postDomainJournal: async () => {
          journalCalls += 1;
          return 99;
        },
      } as never,
      getJobById: async (_auth: AuthContext, id: string) => staleJobs[id],
      resolveFreightExchangeRate: async () => 1,
      resolveAccountId: async () => 1130,
      assertMaritimeJournalPeriodOpen: async () => undefined,
    });

    // X7: S sums the unpaid remainder over ALL the customer's
    // non-cancelled jobs — job1 100 + job2 150 + job5 950 (seeded
    // for the X6 ceiling below) = 1200; capacity = 1200 - (-50) =
    // 1250, so 1150 stays available after settling 100. The old
    // allocation-subtracting cap (50 - 80) stranded this advance.
    const settled = await svc.settleJobFromCustomerBalance(auth, '1', { amount: 100 });
    assert.equal(settled.settledAmount, 100);
    assert.equal(settled.customerAvailableCreditAfter, 1150);
    const job1 = await pg.query<{ client_paid_total: string }>(
      `SELECT client_paid_total FROM maritime_jobs WHERE id='1'`,
    );
    assert.equal(num(job1.rows[0].client_paid_total), 100);
    const allocations = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM maritime_credit_allocations`);
    assert.equal(allocations.rows[0].n, 2, 'allocation audit row still written');
    await assert.rejects(svc.settleJobFromCustomerBalance(auth, '2', { amount: 151 }), /يتجاوز المتبقي على الشحنة/);

    // X6: stale snapshot says active / uninvoiced; the locked row wins.
    await assert.rejects(
      svc.issueJobSalesInvoice(auth, '4', { amount: 100, requestKey: 'liq2-job4-key' }),
      /لا يمكن إصدار فاتورة لشحنة ملغاة/,
    );
    await assert.rejects(
      svc.issueJobSalesInvoice(auth, '5', { amount: 100, requestKey: 'liq2-job5-key' }),
      /يتجاوز سقف بنود الشحنة.*950/,
    );
    assert.equal(journalCalls, 0, 'no journal posts past the locked recheck');
  } finally {
    await db.destroy();
  }
}

/* I11 ------------------------------------------------------------- */
async function testSerialLocationBalance(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await pg.exec(`
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, stock_qty numeric, cost_price numeric);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint);
      CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, status text);
      CREATE TABLE purchase_items (id bigint PRIMARY KEY, tenant_id text);
      CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        serial_number text, imei_2 text, status text, branch_id bigint, location_id bigint, cost_price numeric,
        purchase_id bigint, purchase_item_id bigint, warranty_end_date date, notes text);
      CREATE TABLE product_location_stock (id bigint PRIMARY KEY, tenant_id text, product_id bigint,
        location_id bigint, qty numeric);
      CREATE TABLE stock_movements (id bigint PRIMARY KEY, tenant_id text, product_id bigint, qty numeric);
      INSERT INTO products VALUES (1,'t1',10,5);
      INSERT INTO branches VALUES (7,'t1'),(8,'t1');
      INSERT INTO stock_locations VALUES (1,'t1',7),(2,'t1',8);
      INSERT INTO product_location_stock VALUES (1,'t1',1,1,2),(2,'t1',1,2,5);
      INSERT INTO stock_movements VALUES (1,'t1',1,10);
    `);
    let auditCalls = 0;
    const svc = new ProductSerialsService(db, { log: async () => (auditCalls += 1) } as never);

    await assert.rejects(
      svc.addSerials(
        1,
        [
          { serialNumber: 'S1', locationId: 1 },
          { serialNumber: 'S2', locationId: 1 },
          { serialNumber: 'S3', locationId: 1 },
        ],
        auth,
      ),
      (e: any) => e.code === 'SERIAL_COUNT_EXCEEDS_LOCATION_STOCK',
    );
    const added = await svc.addSerials(
      1,
      [
        { serialNumber: 'S1', locationId: 1 },
        { serialNumber: 'S2', locationId: 1 },
      ],
      auth,
    );
    assert.equal(added.count, 2);
    const rows = await pg.query(`SELECT serial_number, branch_id, location_id FROM product_serials ORDER BY id`);
    assert.deepEqual(
      rows.rows.map((r: any) => [r.serial_number, num(r.branch_id), num(r.location_id)]),
      [
        ['S1', 7, 1],
        ['S2', 7, 1],
      ],
      'branch inferred from location is stored on the serial row',
    );
    await assert.rejects(
      svc.addSerials(1, [{ serialNumber: 'S4', locationId: 1 }], auth),
      (e: any) => e.code === 'SERIAL_COUNT_EXCEEDS_LOCATION_STOCK',
    );
    await assert.rejects(
      svc.addSerials(1, [{ serialNumber: 'S5' }], auth),
      (e: any) => e.code === 'SERIAL_LOCATION_REQUIRED',
      'unlocated serial registration rejects',
    );
    // Second successful intake, at the other location (stock 5):
    // the rejected intakes above must not have logged.
    assert.equal((await svc.addSerials(1, [{ serialNumber: 'S6', locationId: 2 }], auth)).count, 1);
    assert.equal(auditCalls, 2, 'audit log runs once per successful intake, outside the transaction');
  } finally {
    await db.destroy();
  }
}

/* I18 ------------------------------------------------------------- */
async function testManufacturingTrackedBatch(): Promise<void> {
  const { pg, db } = await makeDb();
  try {
    await pg.exec(`
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        drug_id bigint, batch_number text, expiry_date date, quantity numeric, unit_cost numeric, location_id bigint,
        supplier_name text, status text, notes text);
    `);
    const scope = { tenantId: 't1', accountId: 'a1' };
    const produce = (over: Record<string, unknown>) =>
      produceTrackedStock(db, scope, {
        productId: 10,
        qty: 5,
        locationId: null,
        unitCost: 2,
        serialPrefix: 'WO-1',
        note: 'spec',
        ...over,
      } as never);

    // First run, explicit batch: opens the inventory ledger.
    await produce({ batchNumber: 'B-1', batchExpiry: '2099-01-01' });
    let rows = await pg.query(`SELECT product_id, batch_number, quantity FROM inventory_batches ORDER BY id`);
    assert.deepEqual(
      rows.rows.map((r: any) => [num(r.product_id), r.batch_number, num(r.quantity)]),
      [[10, 'B-1', 5]],
    );
    // No explicit batch signal and no ledger: nothing is invented.
    await produce({ productId: 11 });
    const noLedger = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM inventory_batches WHERE product_id=11`,
    );
    assert.equal(noLedger.rows[0].n, 0);

    // Pharmacy ledger: expiry always required, never a silent merge.
    await pg.exec(`
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, product_id bigint);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint,
        drug_id bigint, batch_number text, expiry_date date, quantity numeric, unit_cost numeric, location_id bigint,
        supplier_name text, status text, notes text);
      INSERT INTO pharmacy_drugs VALUES (1,'t1',12);
      INSERT INTO pharmacy_batches (tenant_id,account_id,product_id,batch_number,expiry_date,quantity,unit_cost,status)
        VALUES ('t1','a1',12,'OLD','2099-01-01',3,2,'active');
    `);
    await assert.rejects(
      produce({ productId: 12, qty: 2 }),
      (e: any) => e.code === 'MANUFACTURING_BATCH_EXPIRY_REQUIRED',
    );
    await produce({ productId: 12, qty: 2, batchNumber: 'NEW', batchExpiry: '2098-01-01' });
    rows = await pg.query(`SELECT batch_number, quantity FROM pharmacy_batches ORDER BY id`);
    assert.deepEqual(
      rows.rows.map((r: any) => [r.batch_number, num(r.quantity)]),
      [
        ['OLD', 3],
        ['NEW', 2],
      ],
      'each production is its own batch row; the oldest batch is untouched',
    );
  } finally {
    await db.destroy();
  }
}

/* A2 ETA ---------------------------------------------------------- */
async function testEtaAtomicClaim(): Promise<void> {
  const { pg, db } = await makeDb();
  const realFetch = globalThis.fetch;
  try {
    await pg.exec(`
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, eta_status text, eta_uuid text,
        eta_submission_id text, eta_claim_owner_token uuid, eta_claimed_at timestamptz,
        status text, cancelled_at timestamptz, updated_at timestamptz DEFAULT NOW());
      INSERT INTO sales (id,tenant_id,doc_no,eta_status,status) VALUES
        (7,'t1','INV-7','pending','posted'),(8,'t1','INV-8','failed','posted'),
        (9,'t1','INV-9','approved','posted');
    `);
    const serialized: number[] = [];
    let serializeFails = false;
    const svc = new EtaSubmissionService(
      db as never,
      { getAccessToken: async () => 'token-1' } as never,
      {
        serializeSaleToEtaFormat: async (_tenant: string, id: number) => {
          serialized.push(id);
          if (serializeFails) throw new Error('bad doc');
          return {};
        },
      } as never,
      {
        getSettings: async () => ({ client_id: 'cid', client_secret: 'sec', is_active: true, environment: 'sandbox' }),
      } as never,
    );
    let payload: unknown = null;
    let fetchMode: 'ok' | 'throw' | 'http' = 'ok';
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchMode === 'throw') throw new Error('network down');
      return {
        ok: fetchMode === 'ok',
        statusText: fetchMode === 'ok' ? 'OK' : 'Bad Gateway',
        json: async () => (fetchMode === 'ok' ? payload : { message: 'bad' }),
      };
    }) as unknown as typeof fetch;
    const statusOf = async (id: number) =>
      (
        await pg.query<{ eta_status: string; eta_uuid: string | null }>(
          `SELECT eta_status, eta_uuid FROM sales WHERE id=$1`,
          [id],
        )
      ).rows[0];

    // Dedup + sort; accepted submits, unmentioned restores its prior.
    payload = {
      submissionId: 'SUB-1',
      acceptedDocuments: [{ internalId: 'INV-7', uuid: 'uuid-1' }],
      rejectedDocuments: [],
    };
    const r1 = await svc.submitInvoices('t1', ['8', '7', '7']);
    assert.deepEqual(serialized, [7, 8], 'ids deduplicated and sorted before claiming');
    assert.equal(r1.unverifiedCount, 1);
    assert.equal((await statusOf(7)).eta_status, 'submitted');
    assert.equal((await statusOf(8)).eta_status, 'failed', 'unmentioned restores exact prior status');

    await pg.exec(`UPDATE sales SET eta_status='pending', eta_uuid=NULL WHERE id IN (7,8)`);
    fetchMode = 'throw';
    await assert.rejects(svc.submitInvoices('t1', ['7', '8']), /خطأ أثناء الاتصال/);
    assert.equal((await statusOf(7)).eta_status, 'pending', 'network failure releases the claim');
    assert.equal((await statusOf(8)).eta_status, 'pending');

    fetchMode = 'http';
    await assert.rejects(svc.submitInvoices('t1', ['7', '8']), /فشل تقديم الفواتير/);
    assert.equal((await statusOf(7)).eta_status, 'pending', 'HTTP failure releases the claim');

    fetchMode = 'ok';
    serializeFails = true;
    await assert.rejects(svc.submitInvoices('t1', ['7', '8']), /خطأ في معالجة بيانات الفاتورة/);
    assert.equal((await statusOf(7)).eta_status, 'pending', 'serialize failure releases the claim');
    serializeFails = false;

    // Fresh claim refuses a second sender before any network call.
    await pg.exec(`UPDATE sales SET eta_status='submitting', eta_claimed_at=NOW() WHERE id=7`);
    const callsBefore = fetchCalls;
    await assert.rejects(svc.submitInvoices('t1', ['7']), /قيد الإرسال بالفعل/);
    assert.equal(fetchCalls, callsBefore, 'fresh claim rejects pre-network');

    // Stale claim is NEVER auto-reclaimed (closure batch 2 A2): it
    // parks in manual_review and the resend is refused pre-network
    // until ETA verification or explicit manual release.
    await pg.exec(`UPDATE sales SET eta_claimed_at=NOW() - INTERVAL '20 minutes' WHERE id=7`);
    const callsBeforeStale = fetchCalls;
    await assert.rejects(svc.submitInvoices('t1', ['7']), /مراجعة يدوية/);
    assert.equal(fetchCalls, callsBeforeStale, 'stale claim never auto-resent');
    assert.equal((await statusOf(7)).eta_status, 'manual_review', 'stale claim parked in manual_review');
    await svc.releaseManualReviewClaim('t1', 7);
    assert.equal((await statusOf(7)).eta_status, 'pending', 'manual release returns it to pending');

    // Approved is final: never claimed by a resubmit, and a status
    // poll reporting invalid never flips it to failed.
    await pg.exec(`UPDATE sales SET eta_uuid='uuid-9' WHERE id=9`);
    await assert.rejects(svc.submitInvoices('t1', ['9']), /مرسلة\/معتمدة بالفعل/);
    assert.equal((await statusOf(9)).eta_status, 'approved', 'approved invoice is never claimed');
    payload = { documentSummary: [{ uuid: 'uuid-9', status: 'invalid' }] };
    fetchMode = 'ok';
    await svc.checkSubmissionStatus('t1', 'SUB-9');
    assert.equal((await statusOf(9)).eta_status, 'approved', 'approved never flipped to failed by a poll');
  } finally {
    globalThis.fetch = realFetch;
    await db.destroy();
  }
}

/* A4 ZATCA -------------------------------------------------------- */
async function testZatcaAtomicClaim(): Promise<void> {
  const { pg, db } = await makeDb();
  const realFetch = globalThis.fetch;
  try {
    await pg.exec(`
      CREATE TABLE sales (id bigint PRIMARY KEY, tenant_id text, doc_no text, created_at timestamptz, total numeric,
        tax_amount numeric, customer_name text, customer_id bigint, branch_id bigint, zatca_egs_id bigint,
        zatca_status text, zatca_uuid text, zatca_icv bigint, zatca_submitted_at timestamptz,
        zatca_response_json text, zatca_cleared_xml text, zatca_invoice_type text, status text,
        cancelled_at timestamptz, updated_at timestamptz);
      CREATE TABLE zatca_egs_units (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, environment text,
        production_csid text, compliance_csid text, production_secret text, compliance_secret text, status text);
      CREATE TABLE zatca_transmission_logs (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, egs_id bigint,
        action_type text, environment text, request_uuid text, invoice_hash text, http_status int,
        response_status text, validation_results text, raw_response text, created_at timestamptz);
      INSERT INTO zatca_egs_units VALUES (1,'t1',NULL,'sandbox',NULL,'CSID','SECRET-KEY','SECRET',NULL);
      INSERT INTO sales (id,tenant_id,doc_no,created_at,total,tax_amount,status) VALUES
        (1,'t1','INV-1','2026-10-15',1140,140,'posted'),
        (2,'t1','INV-2','2026-10-15',1140,140,'posted'),
        (3,'t1','INV-3','2026-10-15',1140,140,'posted'),
        (4,'t1','INV-4','2026-10-15',1140,140,'posted');
      UPDATE sales SET zatca_status='submitting', zatca_submitted_at=NOW() WHERE id=3;
      UPDATE sales SET zatca_status='submitting', zatca_submitted_at=NOW() - INTERVAL '10 minutes' WHERE id=4;
    `);
    const fakePkg = { invoiceHash: 'aGFzaA==', uuid: '11111111-1111-1111-1111-111111111111', ublXml: '<Invoice/>' };
    const svc = new ZatcaSubmissionService(
      db,
      {
        // Real build stamps 'generated' on a fresh package and reuses
        // the saved package (status untouched) on a claimed retry.
        buildZatcaInvoice: async (_tenant: string, saleId: number) => {
          await pg.query(
            `UPDATE sales SET zatca_status='generated' WHERE id=$1 AND coalesce(zatca_status,'') <> 'submitting'`,
            [saleId],
          );
          return fakePkg;
        },
      } as never,
      { getSettings: async () => ({ environment: 'sandbox' }) } as never,
    );
    let fetchMode: 'throw' | 'report' = 'throw';
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      if (fetchMode === 'throw') throw new Error('network down');
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ reportingStatus: 'REPORTED', validationResults: { warningMessages: [] } }),
      };
    }) as unknown as typeof fetch;
    const statusOf = async (id: number) =>
      (
        await pg.query<{ zatca_status: string | null; zatca_cleared_xml: string | null }>(
          `SELECT zatca_status, zatca_cleared_xml FROM sales WHERE id=$1`,
          [id],
        )
      ).rows[0];

    // Network failure restores the saved prior ('generated'), never clears.
    const failed = await svc.submitInvoice('t1', 1);
    assert.equal(failed.status, 'failed');
    assert.equal((await statusOf(1)).zatca_status, 'generated');
    assert.equal((await statusOf(1)).zatca_cleared_xml, null);
    const pending = await svc.getPendingInvoices('t1');
    assert.ok(pending.some((row) => row.id === '1' && row.zatca_status === 'generated'));

    fetchMode = 'report';
    const reported = await svc.submitInvoice('t1', 2);
    assert.equal(reported.status, 'reported');
    assert.equal((await statusOf(2)).zatca_status, 'reported');

    // Fresh claim: zero-row CAS rejects before any network call.
    const callsBefore = fetchCalls;
    await assert.rejects(svc.submitInvoice('t1', 3), /قيد الإرسال بالفعل/);
    assert.equal(fetchCalls, callsBefore, 'fresh claim rejects pre-network');
    assert.equal((await statusOf(3)).zatca_status, 'submitting');

    // Stale claim reclaims and completes.
    const reclaimed = await svc.submitInvoice('t1', 4);
    assert.equal(reclaimed.status, 'reported');
    assert.equal((await statusOf(4)).zatca_status, 'reported');

    // Approved is final: a reported invoice is never re-claimed or
    // flipped by a duplicate submit, and a cleared invoice likewise
    // — both refuse before build/network, status untouched.
    await pg.exec(`UPDATE sales SET zatca_status='cleared' WHERE id=1`);
    const approvedCalls = fetchCalls;
    await assert.rejects(svc.submitInvoice('t1', 2), /معتمدة\/مُبلَّغة بالفعل/);
    assert.equal((await statusOf(2)).zatca_status, 'reported', 'reported never flipped by a duplicate submit');
    await assert.rejects(svc.submitInvoice('t1', 1), /معتمدة\/مُبلَّغة بالفعل/);
    assert.equal((await statusOf(1)).zatca_status, 'cleared', 'cleared never flipped by a duplicate submit');
    assert.equal(fetchCalls, approvedCalls, 'approved invoices refuse pre-network');
  } finally {
    globalThis.fetch = realFetch;
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await testSupplierAllocationAndSchedules();
  await testQuickAuditApproval();
  await testRecoveryCancellation();
  await testMaritimeSettleAndCeiling();
  await testSerialLocationBalance();
  await testManufacturingTrackedBatch();
  await testEtaAtomicClaim();
  await testZatcaAtomicClaim();
  console.log('liquidation-prompt2-money-tax-tracked.spec: all checks passed');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
