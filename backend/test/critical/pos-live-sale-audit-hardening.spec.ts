import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { computeShiftVarianceRestatementPlan } from '../../src/modules/accounting/engines/shift-variance-restatement.engine';
import { evaluateShiftOpeningHandover } from '../../src/modules/cash-drawer/helpers/cash-drawer.helper';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { HeldSalesService } from '../../src/modules/sales/services/sales-held.service';
import { SalesAuthorizationService } from '../../src/modules/sales/services/sales-authorization.service';
import { AuditService } from '../../src/core/audit/audit.service';

const TENANT = 't-live-audit';
const ACCOUNT = 'a-live-audit';

const adminAuth = {
  userId: 1,
  sessionId: 'sess-admin',
  username: 'owner',
  role: 'admin',
  permissions: ['*'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const cashierAuth = {
  userId: 2,
  sessionId: 'sess-cashier',
  username: 'cashier1',
  role: 'cashier',
  permissions: ['sales'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

function sumDrCr(lines: Array<{ debit: number; credit: number }>): { dr: number; cr: number } {
  return lines.reduce(
    (acc, line) => ({
      dr: Number((acc.dr + line.debit).toFixed(3)),
      cr: Number((acc.cr + line.credit).toFixed(3)),
    }),
    { dr: 0, cr: 0 },
  );
}

async function testPureVarianceRestatementEngine(): Promise<void> {
  const accounts = {
    cashAccountId: 1110,
    shortageWithinToleranceAccountId: 7210,
    cashierReceivableAccountId: 1135,
    overageAccountId: 7110,
  };

  // Case 1: Shift closed with +500 overage; late offline cash sale of 500 brings variance to 0.
  const overageToZero = computeShiftVarianceRestatementPlan({
    shiftId: 10,
    saleId: 99,
    previousVariance: 500,
    correctedVariance: 0,
    shortageTolerance: 5,
    custodianUserId: 2,
    accounts,
    digits: 2,
  });
  assert.equal(overageToZero.hasJournalImpact, true);
  assert.equal(overageToZero.nextResolution, null);
  assert.equal(overageToZero.nextChargedToUserId, null);
  assert.deepEqual(sumDrCr(overageToZero.lines), { dr: 500, cr: 500 });
  assert.equal(overageToZero.lines[0]?.accountId, 7110);
  assert.equal(overageToZero.lines[0]?.debit, 500);
  assert.equal(overageToZero.lines[1]?.accountId, 1110);
  assert.equal(overageToZero.lines[1]?.credit, 500);

  // Case 2: Shift closed with 0 variance; late offline cash sale of 200 reveals -200 shortage (> tolerance 5).
  const zeroToShortage = computeShiftVarianceRestatementPlan({
    shiftId: 11,
    saleId: 100,
    previousVariance: 0,
    correctedVariance: -200,
    shortageTolerance: 5,
    custodianUserId: 2,
    accounts,
    digits: 2,
  });
  assert.equal(zeroToShortage.hasJournalImpact, true);
  assert.equal(zeroToShortage.nextResolution, 'charged_to_cashier');
  assert.equal(zeroToShortage.nextChargedToUserId, 2);
  assert.deepEqual(sumDrCr(zeroToShortage.lines), { dr: 200, cr: 200 });
  assert.equal(zeroToShortage.lines[0]?.accountId, 1135);
  assert.equal(zeroToShortage.lines[0]?.partnerId, 2);

  // Case 3: Transition from +100 overage to -50 shortage (> tolerance 5): total balanced legs = 150.
  const overageToShortage = computeShiftVarianceRestatementPlan({
    shiftId: 12,
    saleId: 101,
    previousVariance: 100,
    correctedVariance: -50,
    shortageTolerance: 5,
    custodianUserId: 2,
    accounts,
    digits: 2,
  });
  assert.deepEqual(sumDrCr(overageToShortage.lines), { dr: 150, cr: 150 });
  const netCashEffect = overageToShortage.lines
    .filter((l) => l.accountId === 1110)
    .reduce((sum, l) => sum + l.debit - l.credit, 0);
  assert.equal(netCashEffect, -150, 'GL Cash must decrease by 150 (from +100 overage down to -50 shortage)');
}

async function testPureHandoverEngine(): Promise<void> {
  const recent = [
    { id: 8, doc_no: 'SHIFT-261129-0008', branch_id: 1, terminal_code: 'T2', counted_cash: 900 },
    { id: 7, doc_no: 'SHIFT-261129-0007', branch_id: 1, terminal_code: 'T1', counted_cash: 1500 },
  ];

  // Exact match on T1 -> no discrepancy
  const exact = evaluateShiftOpeningHandover({
    openingCash: 1500,
    branchId: 1,
    terminalCode: 'T1',
    recentClosedShifts: recent,
    digits: 2,
  });
  assert.equal(exact.hasDiscrepancy, false);
  assert.equal(exact.delta, 0);
  assert.equal(exact.stampText, null);

  // Missing 500 between shifts on T1 -> flagged with exact delta -500
  const shortHandover = evaluateShiftOpeningHandover({
    openingCash: 1000,
    branchId: 1,
    terminalCode: 'T1',
    recentClosedShifts: recent,
    digits: 2,
  });
  assert.equal(shortHandover.hasDiscrepancy, true);
  assert.equal(shortHandover.matchedPreviousShiftId, 7);
  assert.equal(shortHandover.previousCountedCash, 1500);
  assert.equal(shortHandover.delta, -500);
  assert.ok(shortHandover.stampText?.includes('SHIFT-261129-0007'));
  assert.ok(shortHandover.stampText?.includes('-500'));
}

async function testBlindCloseMaskingAndHeldRecallOnPGlite(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, timezone text);
      INSERT INTO tenants VALUES ('${TENANT}', 'Africa/Cairo');
      CREATE TABLE settings (tenant_id text, key text, value text);
      INSERT INTO settings VALUES ('${TENANT}', 'currency', 'EGP');
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean, exchange_rate numeric);
      INSERT INTO currency_exchange_rates VALUES ('${TENANT}', 'EGP', true, 1);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      INSERT INTO branches VALUES (1, '${TENANT}', 'Main');
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, name text);
      INSERT INTO stock_locations VALUES (1, '${TENANT}', 1, 'Store');
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text, default_branch_id bigint);
      INSERT INTO users VALUES (1, '${TENANT}', 'owner', 'admin', 1), (2, '${TENANT}', 'cashier1', 'cashier', 1);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint, rep_type text, phone text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, account_id text);
      CREATE TABLE cashier_shifts (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, branch_id bigint, location_id bigint,
        opened_by bigint, opening_cash numeric, opening_note text, status text, terminal_code text,
        expected_cash numeric, counted_cash numeric, variance numeric, close_note text,
        closed_by bigint, closed_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz
      );
      CREATE TABLE treasury_transactions (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text, amount numeric, note text,
        reference_type text, reference_id bigint, payment_channel text, return_document_id bigint,
        branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE sales (
        id bigserial PRIMARY KEY, tenant_id text, status text, created_by bigint, created_at timestamptz DEFAULT NOW(),
        branch_id bigint, location_id bigint, subtotal numeric, discount numeric, total numeric, paid_amount numeric,
        payment_type text, payment_channel text, collection_status text, delivery_fee numeric, delivery_fee_mode text, tip_amount numeric, pos_terminal_code text
      );
      CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, line_discount numeric);
      CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, payment_channel text, amount numeric);
      CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric);
      CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, doc_no text, note text, return_type text, created_by bigint, created_at timestamptz, branch_id bigint, location_id bigint, total numeric, settlement_mode text, refund_method text, refund_allocations jsonb);
      CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, created_by bigint, payment_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, expense_date timestamptz, created_at timestamptz, branch_id bigint, location_id bigint, amount numeric, title text, note text, cancelled_at timestamptz);
      CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, created_at timestamptz, branch_id bigint, location_id bigint, payment_channel text, amount numeric, note text);
      CREATE TABLE held_sales (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, created_by bigint, branch_id bigint,
        discount numeric DEFAULT 0, delivery_fee numeric DEFAULT 0, table_number text, created_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE held_sale_items (
        id bigserial PRIMARY KEY, tenant_id text, held_sale_id bigint REFERENCES held_sales(id) ON DELETE CASCADE,
        product_id bigint, product_name text, qty numeric, unit_price numeric, unit_name text
      );
      CREATE TABLE pos_audit_events (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, event_type text, user_id bigint,
        sale_id bigint, product_id bigint, amount numeric, reason text, metadata jsonb, created_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE audit_logs (
        id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text,
        created_by bigint, impersonated_by bigint, idempotency_key text, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW()
      );
    `);

    // Seed an open shift for cashier 2 with a 350 EGP cash sale and a 120 EGP customer collection
    await pg.exec(`
      INSERT INTO cashier_shifts (id, tenant_id, account_id, doc_no, branch_id, location_id, opened_by, opening_cash, expected_cash, status, terminal_code, created_at)
      VALUES (1, '${TENANT}', '${ACCOUNT}', 'SHIFT-261129-0001', 1, 1, 2, 500, 970, 'open', 'T1', '2026-11-29T08:00:00Z');
      INSERT INTO sales (id, tenant_id, status, created_by, created_at, branch_id, location_id, subtotal, discount, total, paid_amount, payment_type, payment_channel, collection_status, delivery_fee, delivery_fee_mode, tip_amount)
      VALUES (10, '${TENANT}', 'posted', 2, '2026-11-29T09:00:00Z', 1, 1, 350, 0, 350, 350, 'cash', 'cash', '', 0, 'store_fleet', 25);
      INSERT INTO sale_payments (id, tenant_id, sale_id, payment_channel, amount) VALUES (1, '${TENANT}', 10, 'cash', 350);
      INSERT INTO treasury_transactions (tenant_id, account_id, txn_type, amount, note, reference_type, reference_id, payment_channel, branch_id, location_id, created_by, created_at)
      VALUES ('${TENANT}', '${ACCOUNT}', 'sale_payment', 350, 'فاتورة S-10', 'sale', 10, 'cash', 1, 1, 2, '2026-11-29T09:00:00Z');
      INSERT INTO customer_payments (tenant_id, created_by, created_at, branch_id, location_id, payment_channel, amount, note)
      VALUES ('${TENANT}', 2, '2026-11-29T09:30:00Z', 1, 1, 'cash', 120, 'تحصيل آجل');
    `);

    const foundation = {
      ensureForAuth: async () => {},
      ensureForScope: async () => {},
    } as unknown as AccountingTenantFoundationService;
    const posting = new AccountingPostingService(foundation);
    const drawer = new CashDrawerService(db, new TransactionHelper(), posting);

    // Admin sees full movementItems + expectedCash + customerCollectionsTotal
    const adminList = await drawer.listCashierShifts({}, adminAuth);
    const adminRow = (adminList.cashierShifts as Array<Record<string, unknown>>)[0];
    assert.equal(Number(adminRow.expectedCash), 970);
    assert.equal(Number(adminRow.customerCollectionsTotal), 120);
    assert.ok(Array.isArray(adminRow.movementItems) && adminRow.movementItems.length >= 2);

    // Cashier receives strictly blinded row — zero movementItems, zero collections, zero tips!
    const cashierList = await drawer.listCashierShifts({}, cashierAuth);
    const cashierRow = (cashierList.cashierShifts as Array<Record<string, unknown>>)[0];
    assert.equal(Number(cashierRow.expectedCash), 0);
    assert.equal(Number(cashierRow.customerCollectionsTotal), 0);
    assert.equal(cashierRow.customerCollectionsByChannel, null);
    assert.equal(Number(cashierRow.tipSalesTotal), 0);
    assert.deepEqual(cashierRow.movementItems, [], 'Blind close must strip movementItems from cashier responses');

    // Held sale recall vs genuine delete
    await pg.exec(`
      INSERT INTO held_sales (id, tenant_id, account_id, created_by, branch_id, discount, delivery_fee)
      VALUES (101, '${TENANT}', '${ACCOUNT}', 2, 1, 0, 0),
             (102, '${TENANT}', '${ACCOUNT}', 2, 1, 0, 0);
      INSERT INTO held_sale_items (tenant_id, held_sale_id, product_id, product_name, qty, unit_price, unit_name)
      VALUES ('${TENANT}', 101, 5, 'Milk', 2, 40, 'علبة'),
             ('${TENANT}', 102, 5, 'Milk', 3, 40, 'علبة');
    `);

    const audit = new AuditService(db);
    const authz = new SalesAuthorizationService(db);
    const heldService = new HeldSalesService({
      db,
      tx: new TransactionHelper(),
      audit,
      authz,
      query: { listHeldSales: async () => ({ heldSales: [] }) },
    } as unknown as ConstructorParameters<typeof HeldSalesService>[0]);

    // 1) Recalling held draft #101 deletes the row WITHOUT logging POS_HELD_SALE_DELETED
    await heldService.deleteHeldSale(101, cashierAuth, { recalled: true });
    const eventsAfterRecall = await db.selectFrom('pos_audit_events').selectAll().execute();
    assert.equal(eventsAfterRecall.length, 0, 'Legitimate recallDraft must never log a held_sale_delete fraud event');

    // 2) Genuinely deleting held draft #102 DOES log held_sale_delete with full value (120)
    await heldService.deleteHeldSale(102, cashierAuth, { recalled: false });
    const eventsAfterDelete = await db.selectFrom('pos_audit_events').selectAll().execute();
    assert.equal(eventsAfterDelete.length, 1);
    assert.equal(eventsAfterDelete[0]?.event_type, 'held_sale_delete');
    assert.equal(Number(eventsAfterDelete[0]?.amount), 120);
  } finally {
    await db.destroy();
  }
}

async function main(): Promise<void> {
  await testPureVarianceRestatementEngine();
  await testPureHandoverEngine();
  await testBlindCloseMaskingAndHeldRecallOnPGlite();
  console.log('pos-live-sale-audit-hardening.spec.ts: ALL TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
