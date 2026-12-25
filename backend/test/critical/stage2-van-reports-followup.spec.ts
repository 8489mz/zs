/*
 * Stage 2 after Van Reports V1 (2026-12-21) — closed five-task pack.
 *
 * Drives the REAL production code on PGlite / the real global pipe:
 * 1. Taxable van invoice 1140 (tax 140) + approved van return 228:
 *    general reports net-before-tax equals Van Reports V1
 *    netBeforeTax (800) — the return's proportional tax share (28)
 *    is excluded, not the tax-inclusive 228.
 * 2. clientTxId is mandatory on field sale / field collection / trip
 *    settlement (driver settle + submit-settlement): missing is a
 *    400 at the pipe; the same clientTxId resent settles once, and
 *    the sale/collection dedup lookups find the original row.
 * 3. Unassigned-pool link writes paired stock_assign movements
 *    through recordStockMovement; accounting-integrity stock checks
 *    report zero drift afterwards.
 * 4. Archive-retention settings keys are refused by saveSettings and
 *    never readable through getSettings; SAAS_CAPABILITIES.md no
 *    longer cites the nonexistent migration 0373.
 * 5. Security Scan runs weekly (Sunday 03:00 UTC), manual dispatch
 *    kept.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { ReportsService } from '../../src/modules/reports/reports.service';
import { aggregateVanReports } from '../../src/modules/delivery-reps/van-reports/van-reports-aggregate.engine';
import { requestValidationPipe } from '../../src/common/pipes/request-validation.pipe';
import {
  ExecuteSaleDto,
  RecordCollectionDto,
  SettleTripDriverDto,
  SubmitTripSettlementDto,
} from '../../src/modules/delivery-reps/dto/van-driver-orders.dto';
import {
  findFieldCollectionByClientTxId,
  findSaleByClientTxId,
} from '../../src/modules/delivery-reps/services/van-client-tx-idempotency.helper';
import { VanSalesDriverTripsSettleSlice } from '../../src/modules/delivery-reps/van-sales-driver/van-sales-driver-trips-settle';
import { InventoryTransferService } from '../../src/modules/inventory/services/inventory-transfer.service';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuditService } from '../../src/core/audit/audit.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { IdempotencyService } from '../../src/core/idempotency/idempotency.service';
import { inspectAccountingIntegrity } from '../../src/modules/accounting/accounting-integrity';
import { SettingsSave } from '../../src/modules/settings/settings/settings-save';
import { isSettingKeyReadable } from '../../src/modules/settings/settings/settings-read-allowlist';

const TENANT = 'tenant-a';
const AUTH = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: [],
  tenantId: TENANT,
  accountId: 'account-a',
} as unknown as AuthContext;

async function makeReportsDb(): Promise<Kysely<Database>> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE IF NOT EXISTS journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, status text, source_type text, entry_date timestamptz, branch_id bigint, location_id bigint, created_by bigint);
    CREATE TABLE IF NOT EXISTS journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, account_id bigint, journal_entry_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0);
    CREATE TABLE IF NOT EXISTS accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text, name_en text, account_type text, account_group text, is_active boolean DEFAULT true);
    CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
    CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
    CREATE TABLE sales (van_trip_id bigint, payment_channel text, transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigint PRIMARY KEY, tenant_id text, account_id text, doc_no text, total numeric, tax_amount numeric DEFAULT 0, discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, delivery_fee_mode text, delivery_rep_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text, payment_type text, note text, client_tx_id text);
    CREATE TABLE purchases (id bigint PRIMARY KEY, tenant_id text, account_id text, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz, status text);
    CREATE TABLE services (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, service_date timestamptz, is_active boolean DEFAULT true);
    CREATE TABLE expenses (id bigint PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, expense_date timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, total_cost numeric, movement_type text, reason text, created_at timestamptz);
    CREATE TABLE return_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, return_type text, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, sale_item_id bigint, product_id bigint, qty numeric, cost_price numeric, allocated_tax numeric);
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, amount numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz);
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, product_id bigint, product_name text, qty numeric, line_total numeric, cost_price numeric, unit_multiplier numeric DEFAULT 1);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, cost_price numeric);
    CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, van_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint);
    CREATE TABLE van_field_returns (id bigint PRIMARY KEY, tenant_id text, sale_id bigint, trip_id bigint, rep_id bigint, status text, total_amount numeric, items_json text, approved_at timestamptz, created_at timestamptz);
    CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, id bigint PRIMARY KEY, tenant_id text, amount numeric, note text, customer_id bigint, van_trip_id bigint, client_tx_id text);
    INSERT INTO stock_locations VALUES (1, '${TENANT}', 1);
    INSERT INTO van_sales_trips VALUES (1, '${TENANT}', 1);
    INSERT INTO sales (id, tenant_id, account_id, doc_no, total, tax_amount, discount, delivery_fee, delivery_rep_id, branch_id, location_id, created_by, created_at, status, payment_type, client_tx_id)
      VALUES (1, '${TENANT}', 'account-a', 'VAN-1', 1140, 140, 0, 0, 7, 1, 1, 1, '2026-04-01T10:00:00Z', 'posted', 'cash', 'van_sale_tx-1');
    INSERT INTO sale_items (tenant_id, sale_id, product_id, product_name, qty, line_total, cost_price) VALUES ('${TENANT}', 1, 1, 'A', 10, 1000, 50);
    INSERT INTO products VALUES (1, '${TENANT}', 50);
    INSERT INTO van_field_returns VALUES (1, '${TENANT}', 1, 1, 7, 'approved', 228, '[{"productId":1,"qty":2,"saleItemId":1}]', '2026-04-02T10:00:00Z', '2026-04-02T09:00:00Z');
    INSERT INTO customer_payments (id, tenant_id, amount, note, customer_id, van_trip_id, client_tx_id) VALUES (1, '${TENANT}', 300, 'col', 5, 1, 'van_col_tx-1');
  `);
  return db;
}

async function testVanReturnTax(): Promise<void> {
  const db = await makeReportsDb();
  try {
    const summary = await new ReportsService(db).reportSummary(
      { from: '2026-04-01T00:00:00.000Z', to: '2026-04-30T23:59:59.999Z' },
      AUTH,
    );
    const tax = summary.tax as { salesTaxTotal: number; salesReturnTaxTotal: number; returnsNetOfTax: number };
    assert.equal(tax.salesTaxTotal, 140);
    assert.equal(tax.salesReturnTaxTotal, 28, 'van return tax share 228*140/1140');
    assert.equal(tax.returnsNetOfTax, 200);
    const generalNetBeforeTax = (summary.sales as { netSales: number }).netSales;
    assert.equal(generalNetBeforeTax, 800);

    const v1 = aggregateVanReports({
      reps: [{ repId: 7, repName: 'مندوب' }],
      sales: [{ repId: 7, total: 1140, taxAmount: 140, paymentType: 'cash', splitCreditLeg: null }],
      collections: [],
      approvedReturns: [{ repId: 7, totalAmount: 228, refundMethod: 'cash', taxShare: 28 }],
      trips: [],
      settlements: [],
      swaps: [],
      visits: [],
      pendingReturnsByRep: new Map(),
      openTripRepIds: new Set(),
      posOnTripCount: 0,
    });
    assert.equal(v1.totals.netBeforeTax, 800);
    assert.equal(generalNetBeforeTax, v1.totals.netBeforeTax, 'general reports match V1 before-tax');

    // Resend dedup lookups find the original sale / collection.
    const sale = await findSaleByClientTxId(db, TENANT, 'van_sale_tx-1');
    assert.equal(Number(sale.id), 1);
    const col = await findFieldCollectionByClientTxId(db, TENANT, 'van_col_tx-1');
    assert.equal(Number(col.id), 1);
    console.log('1. van-return tax matches V1 before-tax (800) + dedup lookups, passed');
  } finally {
    await db.destroy();
  }
}

async function pipeRejects400(metatype: never, body: Record<string, unknown>, label: string): Promise<void> {
  let status = 0;
  try {
    await requestValidationPipe.transform(body, { type: 'body', metatype, data: '' });
  } catch (err) {
    status = Number((err as { getStatus?: () => number }).getStatus?.() || 0);
  }
  assert.equal(status, 400, `${label}: missing clientTxId must be 400, got ${status}`);
}

async function testClientTxIdMandatory(): Promise<void> {
  await pipeRejects400(
    ExecuteSaleDto as never,
    { tripId: 1, paymentMethod: 'cash', items: [{ productId: 1, qty: 1 }] },
    'field sale',
  );
  await pipeRejects400(RecordCollectionDto as never, { tripId: 1, customerId: 5, amount: 100 }, 'field collection');
  await pipeRejects400(
    SettleTripDriverDto as never,
    { tripId: 1, countedCash: 100, unloadRemainingToWarehouse: true },
    'trip settlement',
  );
  await pipeRejects400(
    SubmitTripSettlementDto as never,
    { tripId: 1, countedCash: 100, unloadRemainingToWarehouse: true },
    'submit settlement',
  );
  await pipeRejects400(
    ExecuteSaleDto as never,
    { tripId: 1, paymentMethod: 'cash', items: [], clientTxId: '' },
    'empty clientTxId',
  );

  // Same clientTxId resent: settlement runs once, stored result replayed.
  let settleRuns = 0;
  const stored = new Map<string, unknown>();
  const idempotency = {
    executeIdempotent: async (params: { idempotencyKey: string }, handler: () => Promise<unknown>) => {
      if (stored.has(params.idempotencyKey)) return stored.get(params.idempotencyKey);
      const result = await handler();
      stored.set(params.idempotencyKey, result);
      return result;
    },
  };
  const slice = new VanSalesDriverTripsSettleSlice(
    {
      settleTrip: async () => {
        settleRuns += 1;
        return { ok: true, tripId: 1, status: 'settled' };
      },
    } as never,
    {
      verifyDriverTokenForSettlement: async () => ({ repId: 7, tenantId: TENANT, accountId: 'account-a' }),
      assertDriverPinChanged: async () => {},
    } as never,
    async () => ({ repId: 7, tenantId: TENANT, accountId: 'account-a', name: 'r', phone: '0' }),
    idempotency as never,
  );
  const body = { tripId: 1, countedCash: 912, unloadRemainingToWarehouse: true, clientTxId: 'van_settle_tx-1' };
  const first = await slice.settleTrip('Bearer x', body);
  const second = await slice.settleTrip('Bearer x', body);
  assert.equal(settleRuns, 1, 'resent clientTxId must not settle twice');
  assert.deepEqual(second, first);
  console.log('2. clientTxId mandatory (400) + settle resend deduplicated, passed');
}

async function testUnassignedTransferIntegrity(): Promise<void> {
  const pg: PGlite = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const service = new InventoryTransferService(
    db as never,
    new TransactionHelper(),
    new AuditService(db as never),
    new InventoryScopeService(db as never),
    { check: async () => null } as unknown as IdempotencyService,
    new AccountingPostingService(foundation),
  );
  const auth = { ...AUTH, tenantId: 't1', accountId: 'a1', permissions: ['canAdjustInventory'] } as AuthContext;
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY);
      INSERT INTO tenants VALUES ('t1');
      CREATE TABLE settings (tenant_id text, key text, value text);
      CREATE TABLE IF NOT EXISTS import_shipments (id text PRIMARY KEY, tenant_id text, shipping_expense_id bigint, customs_expense_id bigint, transport_expense_id bigint);
      INSERT INTO settings VALUES ('t1','currency','"EGP"');
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      INSERT INTO currency_exchange_rates VALUES ('t1','EGP',true,1);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text DEFAULT '', name_en text DEFAULT '', account_type text DEFAULT 'asset', account_group text DEFAULT '', is_active boolean DEFAULT true, is_tax boolean DEFAULT false, normal_balance text DEFAULT 'debit', allow_manual_entries boolean DEFAULT true, is_control_account boolean DEFAULT false, is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false);
      CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date);
      INSERT INTO accounting_settings VALUES (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
      CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text, period_number int, start_date date, end_date date);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, entry_date timestamptz, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, reversal_of_entry_id bigint, reversed_by_entry_id bigint);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint, tenant_id text, account_id bigint, cost_center_id bigint, debit numeric DEFAULT 0, credit numeric DEFAULT 0, partner_type text DEFAULT 'none', partner_id bigint, branch_id bigint, location_id bigint);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
      CREATE TABLE accounting_cheques (id bigint PRIMARY KEY, tenant_id text, type text, status text, journal_entry_id bigint);
      CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, default_stock_location_id bigint);
      INSERT INTO branches VALUES (1,'t1','Main',1),(2,'t1','Dest',2);
      CREATE TABLE stock_locations (id bigserial PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
      INSERT INTO stock_locations VALUES (1,'t1','a1',1,'Main','MAIN',true,'branch_stock'),(2,'t1','a1',2,'Dest','DEST',true,'branch_stock');
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, password_hash text, password_salt text, is_active boolean DEFAULT true);
      INSERT INTO users VALUES (1,'t1','admin',1,'admin','','',true);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0);
      CREATE TABLE customer_ledger (tenant_id text, customer_id bigint, amount numeric, reference_type text, reference_id bigint, entry_type text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE supplier_ledger (tenant_id text, supplier_id bigint, amount numeric, reference_type text, reference_id bigint, entry_type text);
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, is_active boolean DEFAULT true, track_serials boolean DEFAULT false, category_id bigint, updated_at timestamptz);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, from_location_id bigint, to_location_id bigint, from_branch_id bigint, to_branch_id bigint, status text, note text, created_by bigint, received_by bigint, received_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE stock_transfer_items (id bigserial PRIMARY KEY, transfer_id bigint, tenant_id text, account_id text, product_id bigint, product_name text, qty numeric, serial_tracking text, batch_tracking text);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, reference_type text, reference_id bigint, created_by bigint, branch_id bigint, location_id bigint, unit_cost numeric, total_cost numeric, import_receipt_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, status text, branch_id bigint, location_id bigint);
      CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, location_id bigint, status text);
      CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, quantity numeric, location_id bigint, status text);
      CREATE TABLE pharmacy_drugs (id bigint PRIMARY KEY, tenant_id text, product_id bigint);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE import_inventory_lots (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, status text, remaining_quantity numeric, location_id bigint, receipt_date date);
CREATE TABLE sales (van_trip_id bigint, transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, 
      id bigint PRIMARY KEY,
      tenant_id text,
      doc_no text,
      customer_id bigint,
      subtotal numeric DEFAULT 0,
      discount numeric DEFAULT 0,
      tax_amount numeric DEFAULT 0,
      delivery_fee numeric DEFAULT 0,
      service_charge numeric DEFAULT 0,
      tip_amount numeric DEFAULT 0,
      prices_include_tax boolean DEFAULT false,
      total numeric DEFAULT 0,
      paid_amount numeric DEFAULT 0,
      store_credit_used numeric DEFAULT 0,
      exchange_return_id bigint,
      payment_type text DEFAULT 'cash',
      payment_channel text DEFAULT 'cash',
      collection_status text,
      delivery_rep_id bigint,
      sale_origin text,
      pos_terminal_code text,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz,
      status text DEFAULT 'posted'
    );
CREATE TABLE sale_items (
      id bigserial PRIMARY KEY,
      tenant_id text,
      sale_id bigint,
      product_id bigint,
      qty numeric,
      unit_price numeric DEFAULT 0,
      line_total numeric DEFAULT 0,
      line_discount numeric DEFAULT 0,
      cost_price numeric DEFAULT 0
    );
CREATE TABLE sale_payments (
      id bigserial PRIMARY KEY,
      tenant_id text,
      sale_id bigint,
      payment_channel text,
      amount numeric
    );
CREATE TABLE purchases (
      id bigint PRIMARY KEY,
      tenant_id text,
      total numeric DEFAULT 0,
      created_at timestamptz DEFAULT NOW(),
      status text DEFAULT 'posted'
    );
CREATE TABLE return_documents (
      id bigint PRIMARY KEY,
      tenant_id text,
      return_type text,
      settlement_mode text,
      refund_method text,
      total numeric DEFAULT 0,
      created_by bigint,
      branch_id bigint,
      location_id bigint,
      created_at timestamptz DEFAULT NOW()
    );
CREATE TABLE return_items (
      id bigserial PRIMARY KEY,
      tenant_id text,
      return_document_id bigint,
      qty numeric DEFAULT 0,
      cost_price numeric DEFAULT 0
    );
CREATE TABLE treasury_transactions (
      id bigserial PRIMARY KEY,
      tenant_id text,
      txn_type text,
      amount numeric,
      payment_channel text DEFAULT 'cash',
      note text DEFAULT '',
      request_key text,
      reference_type text,
      reference_id bigint,
      return_document_id bigint,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz DEFAULT NOW()
    );
CREATE TABLE treasury_transfers (
      id bigserial PRIMARY KEY,
      tenant_id text,
      from_account_id bigint,
      to_account_id bigint,
      amount numeric,
      journal_entry_id bigint
    );
CREATE TABLE cashier_shifts (
      id bigint PRIMARY KEY,
      tenant_id text,
      doc_no text,
      opened_by bigint,
      opening_cash numeric DEFAULT 0,
      status text DEFAULT 'open',
      terminal_code text,
      expected_cash numeric,
      counted_cash numeric,
      variance numeric,
      branch_id bigint,
      location_id bigint,
      created_at timestamptz,
      closed_at timestamptz
    );
CREATE TABLE expenses (
      id bigserial PRIMARY KEY,
      tenant_id text,
      amount numeric,
      cash_source text DEFAULT 'cash_drawer',
      cancelled_at timestamptz,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz
    );
CREATE TABLE services (
      id bigserial PRIMARY KEY,
      tenant_id text,
      amount numeric,
      payment_channel text DEFAULT 'cash',
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz
    );
CREATE TABLE customer_payments (transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, 
      id bigserial PRIMARY KEY,
      tenant_id text,
      amount numeric,
      payment_channel text DEFAULT 'cash',
      van_trip_id bigint,
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz
    );
CREATE TABLE supplier_payments (
      id bigserial PRIMARY KEY,
      tenant_id text,
      amount numeric,
      payment_channel text DEFAULT 'cash',
      cash_source text DEFAULT 'cash_drawer',
      branch_id bigint,
      location_id bigint,
      created_by bigint,
      created_at timestamptz
    );
      INSERT INTO products (id, tenant_id, account_id, name, stock_qty, cost_price) VALUES (10,'t1','a1','P10',100,10);
      INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty) VALUES ('t1','a1',10,NULL,NULL,100);
      -- Opening ledger row for the floating stock (already counted globally).
      INSERT INTO stock_movements (tenant_id, account_id, product_id, movement_type, qty, before_qty, after_qty, reason, reference_type, branch_id, location_id, unit_cost, total_cost)
        VALUES ('t1','a1',10,'opening',100,0,100,'opening','opening',NULL,NULL,10,1000);
    `);
    await service.internalTransferProducts(
      { items: [{ productId: 10, qty: 10 }], fromLocationId: -1, toLocationId: 2 },
      auth,
    );
    const movs = await sql<{ qty: string; location_id: number | null }>`
      SELECT qty, location_id FROM stock_movements WHERE product_id = 10 AND movement_type = 'stock_assign' ORDER BY id
    `.execute(db);
    assert.equal(movs.rows.length, 2, 'paired source + destination stock_assign legs');
    assert.equal(Number(movs.rows[0].qty), -10);
    assert.equal(movs.rows[0].location_id, null);
    assert.equal(Number(movs.rows[1].qty), 10);
    assert.equal(Number(movs.rows[1].location_id), 2);

    const report = await inspectAccountingIntegrity(db, 't1');
    const stockChecks = report.checks.filter((c) => c.code.includes('STOCK'));
    assert.ok(stockChecks.length > 0, 'stock integrity checks ran');
    for (const check of stockChecks) {
      assert.equal(check.count, 0, `${check.code} drift after unassigned link: ${JSON.stringify(check.samples)}`);
    }
    console.log(
      `3. paired transfer movement + integrity stock checks zero drift (${stockChecks.length} checks), passed`,
    );
  } finally {
    await db.destroy();
  }
}

async function testArchiveLockAndScan(): Promise<void> {
  const save = new SettingsSave({} as never, {} as never, {} as never, {
    getSettings: async () => ({}),
    invalidatePlanFeaturesCache: () => {},
    invalidateSettingsCache: () => {},
    loadFeatureOverride: async () => null,
    scope: () => ({ tenantId: TENANT, accountId: 'account-a' }) as never,
    tenantPredicate: () => sql<boolean>`true`,
  });
  for (const key of ['tenantArchiveRetention', 'archive_purge_after', 'archived_at']) {
    await assert.rejects(
      save.saveSettings({ [key]: '{"purgeAfter":"2020-01-01"}' }, AUTH),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number };
        return e.code === 'ARCHIVE_RETENTION_SETTING_FORBIDDEN' && e.statusCode === 400;
      },
      `${key} must be refused`,
    );
    assert.equal(isSettingKeyReadable(key, true), false, `${key} never readable via getSettings`);
    assert.equal(isSettingKeyReadable(key, false), false);
  }
  const root = path.resolve(__dirname, '../../..');
  const saas = fs.readFileSync(path.join(root, 'SAAS_CAPABILITIES.md'), 'utf8');
  assert.ok(!saas.includes('0373'), 'SAAS_CAPABILITIES must not cite nonexistent migration 0373');
  assert.ok(saas.includes('tenantArchiveRetention'));
  const scan = fs.readFileSync(path.join(root, '.github/workflows/security-scan.yml'), 'utf8');
  assert.ok(scan.includes("cron: '0 3 * * 0'"), 'weekly Sunday 03:00 UTC');
  assert.ok(scan.includes('workflow_dispatch'), 'manual dispatch kept');
  console.log('4+5. archive-retention lock + docs fix + weekly security scan, passed');
}

async function main(): Promise<void> {
  await testVanReturnTax();
  await testClientTxIdMandatory();
  await testUnassignedTransferIntegrity();
  await testArchiveLockAndScan();
  console.log('stage2-van-reports-followup.spec: ok');
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
