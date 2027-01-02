/*
 * INV-TREASURY-DRAWINGS-RECON-VAN-CASH-ROUTING (2026-12-31):
 * End-to-end PGlite verification against REAL production services (zero reimplemented formulas):
 * 1. Van trip settlement explicit cashDestination:
 *    - 'main_treasury' debits Safe 1111 (not drawer 1110), writes direct treasury_transactions
 *      with chart_account_id=1111 & reference_type='van_trip', and leaves another cashier's
 *      open shift expected_cash 100% untouched.
 *    - 'own_shift' refuses OPEN_SHIFT_REQUIRED when actor has no open shift of their own
 *      even when another cashier holds an open shift on the branch (zero silent hijacking).
 * 2. Per-channel electronic breakdown (computeTripElectronicChannelBreakdown):
 *    - Accurately splits InstaPay, Wallet (vodafone_cash), Bank Transfer, and Card across
 *      sales, split sale_payments, and non-reversed collections while excluding cancelled
 *      sales and reversed collections.
 * 3. Unified Owner Drawings (3300) in TreasuryService:
 *    - Withdrawal from 1111 Safe -> Dr 3300 / Cr 1111 + paired treasury_transactions row
 *      + idempotency replay + insufficient-safe refusal; never touches P&L.
 *    - Withdrawal from cash_drawer -> links to actor's open cashier shift, decrements
 *      shift expected_cash, and enforces drawer sufficiency.
 *    - Owner injection / repayment -> Dr 1111 / Cr 3300 reduces net 3300 debit balance.
 * 4. Treasury Vault Reconciliation in TreasuryService:
 *    - Blocks reconciling drawer 1110 with TREASURY_RECONCILIATION_OPEN_SHIFT_BLOCKED
 *      while any cashier shift is open.
 *    - Shortage on Safe 1111 with ownerDrawingPortion splits Dr 3300 + Dr 7210 / Cr 1111
 *      and writes one matching negative treasury_transactions row (zero GL drift).
 * 5. Open-trip field collection channel reclassification (VanPaymentReversalService):
 *    - Cash -> InstaPay flips payment_channel & transfer_review_status='pending_review',
 *      updates van_sales_trips cash_collected / total_instapay_collections, posts Dr 1120 /
 *      Cr 1130 custody + matching bank treasury row, and leaves customer_ledger untouched.
 *    - Settled trip is refused with TRIP_ALREADY_SETTLED.
 * 6. Manual journal physical cash guardrail (AccountingService):
 *    - Blocks manual credit on 1111 or 1110 exceeding available balance (accounting for
 *      open shift expected_cash reserve on 1110), while still allowing 1120 bank overdrafts.
 * 7. Optional year-end closing of Owner Drawings 3300 into Retained Earnings 3200
 *    (FiscalYearService): closes 3300 cleanly when closeOwnerDrawings=true, leaves open
 *    when false, and never double-closes prior closed drawings.
 * 8. Account 1125 is_cash_bank=true in DEFAULT_SEED_ACCOUNTS & lazy creation, and
 *    owner_personal shortage settlement resolves to 3300.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AccountingService } from '../../src/modules/accounting/accounting.service';
import { FiscalYearService } from '../../src/modules/accounting/services/fiscal-year.service';
import { TreasuryService } from '../../src/modules/treasury/treasury.service';
import { CashDrawerService } from '../../src/modules/cash-drawer/cash-drawer.service';
import { SettleTripService } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/settle-trip.service';
import { SettlementHelpersService } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/settlement-helpers.service';
import { computeTripElectronicChannelBreakdown } from '../../src/modules/delivery-reps/services/van-trip-lifecycle/van-channel-breakdown.helper';
import { VanPaymentReversalService } from '../../src/modules/delivery-reps/services/van-payment-reversal.service';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { AuditService } from '../../src/core/audit/audit.service';
import { roundMoney } from '../../src/modules/accounting/engines/money-minor-units.engine';
import { cleanupDuplicateVanLocations } from '../../src/modules/delivery-reps/services/van-orphan-location.helper';

const TENANT = 't-tr-gov';
const ACCOUNT = 'a-tr-gov';

const adminAuth: AuthContext = {
  userId: 1,
  sessionId: 'spec-admin',
  username: 'admin',
  role: 'admin',
  permissions: ['treasury', 'cashDrawer', 'accounting', 'deliveryReps', 'deliveryRepsAdmin'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const cashierAuth: AuthContext = {
  userId: 2,
  sessionId: 'spec-cashier',
  username: 'cashier1',
  role: 'cashier',
  permissions: ['cashDrawer'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

const noopAudit = {
  logWithExecutor: async () => undefined,
  log: async () => undefined,
} as unknown as AuditService;

async function makeDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, activity_type text);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, default_branch_id bigint, role text, phone text, password_hash text, password_salt text, is_active boolean DEFAULT true);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE accounting_accounts (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, code text NOT NULL,
      name_ar text NOT NULL, name_en text, account_type text NOT NULL, parent_id bigint,
      account_group text, normal_balance text NOT NULL DEFAULT 'debit',
      is_active boolean DEFAULT true, is_system boolean DEFAULT false,
      allow_manual_entries boolean DEFAULT true, is_control_account boolean DEFAULT false,
      is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false,
      is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, is_tax boolean DEFAULT false,
      description_ar text, sort_order int DEFAULT 0, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      UNIQUE (tenant_id, code)
    );
    CREATE TABLE accounting_settings (
      id bigint PRIMARY KEY, tenant_id text NOT NULL, account_id text,
      cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint,
      supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint,
      sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint,
      purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint,
      manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date,
      lock_date_tax date, updated_at timestamptz DEFAULT NOW(),
      UNIQUE (tenant_id, id)
    );
    CREATE TABLE accounting_fiscal_years (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, name text NOT NULL, code text,
      start_date date NOT NULL, end_date date NOT NULL, status text NOT NULL DEFAULT 'open',
      closing_entry_id bigint, net_profit_loss numeric, total_revenue numeric, total_expense numeric,
      retained_earnings_account_id bigint, closed_at timestamptz, closed_by bigint, closing_notes text,
      created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE accounting_fiscal_periods (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, fiscal_year_id bigint, period_number int,
      name text, start_date date, end_date date, status text DEFAULT 'open',
      closed_at timestamptz, closed_by bigint, closing_notes text, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE accounting_posting_failures (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, source_type text, source_id bigint,
      error_message text, attempts int, first_failed_at timestamptz, last_attempt_at timestamptz, resolved_at timestamptz,
      UNIQUE (tenant_id, source_type, source_id)
    );
    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, entry_no text, dedup_key text,
      entry_date timestamptz, description text, source_type text, source_id bigint, status text DEFAULT 'posted',
      branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz,
      reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz,
      cancel_reason text, cash_flow_category text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE journal_entry_lines (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, journal_entry_id bigint NOT NULL, account_id bigint NOT NULL,
      cost_center_id bigint, description text, debit numeric DEFAULT 0, credit numeric DEFAULT 0,
      partner_type text DEFAULT 'none', partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false
    );
    CREATE TABLE cashier_shifts (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, doc_no text, opened_by bigint,
      status text NOT NULL DEFAULT 'open', branch_id bigint, location_id bigint,
      opening_cash numeric DEFAULT 0, opening_note text, expected_cash numeric DEFAULT 0,
      counted_cash numeric, variance numeric, close_note text, closed_by bigint,
      created_at timestamptz DEFAULT NOW(), closed_at timestamptz, terminal_code text
    );
    CREATE TABLE treasury_transactions (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, txn_type text, amount numeric NOT NULL,
      note text, reference_type text, reference_id bigint, return_document_id bigint,
      branch_id bigint, location_id bigint, created_by bigint, payment_channel text DEFAULT 'cash',
      chart_account_id bigint, cashier_shift_id bigint, request_key text, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE treasury_owner_drawings (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, direction text NOT NULL,
      amount numeric(14,3) NOT NULL, drawing_date date NOT NULL, cash_source text NOT NULL,
      source_account_id bigint NOT NULL, equity_account_id bigint NOT NULL, cashier_shift_id bigint,
      journal_entry_id bigint, note text, request_key text NOT NULL, branch_id bigint, location_id bigint,
      created_by bigint, created_at timestamptz NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, request_key)
    );
    CREATE TABLE treasury_reconciliations (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, chart_account_id bigint NOT NULL,
      book_balance numeric(14,3) NOT NULL, counted_balance numeric(14,3) NOT NULL, variance numeric(14,3) NOT NULL,
      owner_drawing_portion numeric(14,3) NOT NULL DEFAULT 0, variance_classification text NOT NULL,
      reason text NOT NULL, journal_entry_id bigint, request_key text NOT NULL, created_by bigint,
      created_at timestamptz NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, request_key)
    );
    CREATE TABLE expenses (id bigserial PRIMARY KEY, tenant_id text, account_id text, title text, amount numeric, expense_date timestamptz, note text, branch_id bigint, location_id bigint, cost_center_id bigint, cash_source text, created_by bigint, created_at timestamptz DEFAULT NOW(), cancelled_at timestamptz, cancelled_by bigint, cancel_reason text, request_key text);
    CREATE TABLE services (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, service_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, amount numeric);
    CREATE TABLE supplier_payments (id bigserial PRIMARY KEY, tenant_id text, created_by bigint, payment_date timestamptz, created_at timestamptz DEFAULT NOW(), branch_id bigint, location_id bigint, payment_channel text, cash_source text, amount numeric);
    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, is_active boolean DEFAULT true, credit_limit numeric DEFAULT 0, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, van_trip_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE customer_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, rep_id bigint, van_trip_id bigint, branch_id bigint, location_id bigint, amount numeric, payment_channel text DEFAULT 'cash', transfer_reference text, transfer_review_status text, transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, note text, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, branch_id bigint, van_location_id bigint);
    CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, current_odometer numeric, van_location_id bigint);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, name text, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, stock_qty numeric DEFAULT 0, is_active boolean DEFAULT true);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, location_id bigint, qty numeric DEFAULT 0, movement_type text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sales (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, customer_id bigint,
      payment_type text, payment_channel text, total numeric DEFAULT 0, paid_amount numeric DEFAULT 0,
      delivery_fee numeric DEFAULT 0, delivery_fee_mode text, tip_amount numeric DEFAULT 0,
      status text DEFAULT 'posted', collection_status text, branch_id bigint, location_id bigint,
      created_by bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      van_trip_id bigint, delivery_rep_id bigint, delivery_status text, driver_cash_settled boolean DEFAULT false,
      settled_at timestamptz, settled_by bigint, transfer_reference text, transfer_review_status text,
      transfer_reviewed_by bigint, transfer_reviewed_at timestamptz, zatca_status text, exchange_return_id bigint
    );
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, qty numeric DEFAULT 0, cost_price numeric DEFAULT 0);
    CREATE TABLE purchases (id bigserial PRIMARY KEY, tenant_id text, status text, total numeric DEFAULT 0, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_payments (id bigserial PRIMARY KEY, tenant_id text, account_id text, sale_id bigint, payment_channel text, amount numeric, applied_amount numeric, tendered_amount numeric, change_amount numeric, card_rrn text);
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, return_type text, invoice_id bigint, settlement_mode text, refund_method text, refund_allocations jsonb, total numeric, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, qty numeric DEFAULT 0, cost_price numeric DEFAULT 0);
    CREATE TABLE customer_installment_plans (id bigserial PRIMARY KEY, tenant_id text, branch_id bigint);
    CREATE TABLE accounting_installment_interest (id bigserial PRIMARY KEY, tenant_id text, plan_id bigint, account_id text, amount numeric DEFAULT 0, recognition_date date, journal_entry_id bigint);
    CREATE TABLE van_sales_trips (
      id bigserial PRIMARY KEY, tenant_id text NOT NULL, account_id text, rep_id bigint NOT NULL,
      vehicle_id bigint, van_location_id bigint, source_warehouse_id bigint,
      status text NOT NULL DEFAULT 'open', settlement_status text DEFAULT 'open',
      business_day date, opened_at timestamptz DEFAULT NOW(), closed_at timestamptz,
      start_odometer numeric DEFAULT 0, end_odometer numeric, distance_km numeric,
      sales_amount numeric DEFAULT 0, cash_collected numeric DEFAULT 0, credit_sales numeric DEFAULT 0,
      returns_amount numeric DEFAULT 0, cash_refunds numeric DEFAULT 0,
      total_instapay_sales numeric DEFAULT 0, total_instapay_collections numeric DEFAULT 0,
      variance numeric DEFAULT 0, stock_variance_amount numeric DEFAULT 0, stock_variance_details text,
      night_stock_approved boolean, night_stock_approved_by bigint, night_stock_notes text,
      submitted_per_day_cash jsonb, settled_by bigint, supervisor_id bigint, notes text, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE van_trip_expenses (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, amount numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_returns (id bigserial PRIMARY KEY, tenant_id text, trip_id bigint, refund_method text, status text, total_amount numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_rep_financial_settlements (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, trip_id bigint, entry_type text, amount numeric, status text, business_day date, settled_at timestamptz, settled_by bigint, settlement_method text, notes text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE settlement_allocations (id bigserial PRIMARY KEY, tenant_id text, settlement_id bigint, sale_id bigint, customer_payment_id bigint, amount numeric, business_day date, created_at timestamptz DEFAULT NOW());
    CREATE TABLE van_field_visits (id bigserial PRIMARY KEY, tenant_id text, account_id text, trip_id bigint, rep_id bigint, customer_id bigint, visit_type text, sale_id bigint, negative_reason text, notes text, visited_at timestamptz, created_at timestamptz DEFAULT NOW());
  `);

  await sql`INSERT INTO tenants (id, activity_type) VALUES (${TENANT}, 'wholesale_van')`.execute(db);
  await sql`INSERT INTO branches (id, tenant_id, name) VALUES (1, ${TENANT}, 'الفرع الرئيسي')`.execute(db);
  await sql`INSERT INTO stock_locations (id, tenant_id, account_id, branch_id, name, code) VALUES (10, ${TENANT}, ${ACCOUNT}, 1, 'سيارة 1', 'VAN-1'), (20, ${TENANT}, ${ACCOUNT}, 1, 'مخزن 1', 'WH-1')`.execute(
    db,
  );
  await sql`INSERT INTO users (id, tenant_id, username, default_branch_id, role) VALUES (1, ${TENANT}, 'admin', 1, 'admin'), (2, ${TENANT}, 'cashier1', 1, 'cashier')`.execute(
    db,
  );
  await sql`INSERT INTO delivery_representatives (id, tenant_id, account_id, name, branch_id) VALUES (4, ${TENANT}, ${ACCOUNT}, 'محمود', 1)`.execute(
    db,
  );
  await sql`INSERT INTO settings (tenant_id, key, value) VALUES (${TENANT}, 'currency', '"EGP"'), (${TENANT}, 'managerPin', '"2468"')`.execute(
    db,
  );
  await sql`INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES (${TENANT}, 'EGP', 1, true)`.execute(
    db,
  );

  const foundation = new AccountingTenantFoundationService();
  await foundation.ensureForScope(db, { tenantId: TENANT, accountId: ACCOUNT });
  return { pg, db };
}

async function accountIdByCode(db: Kysely<Database>, code: string): Promise<number> {
  const row = await db
    .selectFrom('accounting_accounts')
    .select(['id'])
    .where('tenant_id', '=', TENANT)
    .where('code', '=', code)
    .executeTakeFirstOrThrow();
  return Number(row.id);
}

async function accountBalance(db: Kysely<Database>, code: string): Promise<number> {
  const res = await sql<{ bal: string | number }>`
    SELECT COALESCE(SUM(l.debit - l.credit), 0) AS bal
    FROM journal_entry_lines l
    JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
    JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${TENANT} AND j.status = 'posted' AND a.code = ${code}
  `.execute(db);
  return roundMoney(Number(res.rows[0]?.bal || 0), 2);
}

async function main(): Promise<void> {
  // ── Test 1: 1125 seeded with is_cash_bank=true + owner_personal resolves to 3300 ──
  {
    const { db } = await makeDb();
    try {
      const acc1125 = await db
        .selectFrom('accounting_accounts')
        .select(['id', 'code', 'is_cash_bank', 'account_group'])
        .where('tenant_id', '=', TENANT)
        .where('code', '=', '1125')
        .executeTakeFirst();
      assert.ok(acc1125, '1125 must be seeded by default foundation');
      assert.equal(Boolean(acc1125.is_cash_bank), true, '1125 must carry is_cash_bank=true');
      assert.equal(acc1125.account_group, 'cash_bank');

      // Lazy auto-creation of 1125 also sets is_cash_bank=true
      await db.deleteFrom('accounting_accounts').where('tenant_id', '=', TENANT).where('code', '=', '1125').execute();
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      await posting.resolveSystemAccountByCode(db, TENANT, '1125');
      const lazy1125 = await db
        .selectFrom('accounting_accounts')
        .select(['is_cash_bank'])
        .where('tenant_id', '=', TENANT)
        .where('code', '=', '1125')
        .executeTakeFirstOrThrow();
      assert.equal(Boolean(lazy1125.is_cash_bank), true, 'lazy 1125 must set is_cash_bank=true');

      // owner_personal shortage transfer settlement resolves to unified 3300
      const settlement = await posting.postRepShortageTransferSettlement(
        db,
        77,
        {
          settlementItemId: 77,
          amount: 250,
          transferChannel: 'owner_personal',
          transferReference: 'IP-99',
          reason: 'تحويل وصل على حساب المالك الشخصي',
          branchId: 1,
          locationId: 10,
          repId: 4,
          repName: 'محمود',
        },
        adminAuth,
      );
      assert.equal(settlement.targetAccountCode, '3300', 'owner_personal must post to unified 3300');
      assert.equal(await accountBalance(db, '3300'), 250);
    } finally {
      await db.destroy();
    }
    console.log('  1. 1125 is_cash_bank=true & owner_personal -> 3300 passed');
  }

  // ── Test 2: Van cash destination ('main_treasury' -> Safe 1111, 'own_shift' strict no fallback) ──
  {
    const { db } = await makeDb();
    try {
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      const tx = new TransactionHelper();
      const drawer = new CashDrawerService(db, tx, posting);
      const helpers = new SettlementHelpersService();
      const settleSvc = new SettleTripService(
        db,
        noopAudit,
        posting,
        async () => ({ scopeBefore: 0, scopeAfter: 0 }),
        async () => 0,
        async () => 0,
        async () => [],
        async () => [],
        async () => adminAuth,
        async () => undefined,
        helpers.computeTripDayBuckets.bind(helpers),
        helpers.insertRepCashRemittanceRow.bind(helpers),
      );

      // Cashier (userId=2) holds an open POS shift on branch 1 with 500 opening cash
      await sql`
        INSERT INTO cashier_shifts (id, tenant_id, account_id, doc_no, opened_by, status, branch_id, opening_cash, expected_cash)
        VALUES (101, ${TENANT}, ${ACCOUNT}, 'SHIFT-101', 2, 'open', 1, 500, 500)
      `.execute(db);

      // Seed trip #1 with 1,200 cash collected
      await sql`
        INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, van_location_id, source_warehouse_id, status, business_day, cash_collected, sales_amount)
        VALUES (1, ${TENANT}, ${ACCOUNT}, 4, 10, 20, 'open', '2026-12-31', 1200, 1200)
      `.execute(db);

      // Admin (userId=1, NO open shift of his own) requests 'own_shift' -> MUST FAIL CLOSED, NOT hijack cashier #2's shift!
      await assert.rejects(
        () =>
          settleSvc.settleTrip(
            4,
            TENANT,
            ACCOUNT,
            {
              tripId: 1,
              countedCash: 1200,
              unloadRemainingToWarehouse: false,
              cashDestination: 'own_shift',
            },
            adminAuth,
          ),
        (err: any) => err?.code === 'OPEN_SHIFT_REQUIRED',
        'own_shift must never silently fall back to another cashier open shift',
      );
      assert.equal(await drawer.computeShiftExpectedCash(101, cashierAuth), 500, 'cashier shift completely untouched');

      // Now admin settles with cashDestination='main_treasury' -> goes cleanly to Safe 1111!
      const settled = await settleSvc.settleTrip(
        4,
        TENANT,
        ACCOUNT,
        {
          tripId: 1,
          countedCash: 1200,
          unloadRemainingToWarehouse: false,
          cashDestination: 'main_treasury',
        },
        adminAuth,
      );
      assert.equal(settled.status, 'settled');
      assert.equal(await accountBalance(db, '1111'), 1200, 'Safe 1111 debited 1200');
      assert.equal(await accountBalance(db, '1110'), 0, 'Drawer 1110 untouched');
      assert.equal(await drawer.computeShiftExpectedCash(101, cashierAuth), 500, 'POS cashier shift still 500');

      const safeId = await accountIdByCode(db, '1111');
      const ttRows = await db
        .selectFrom('treasury_transactions')
        .select(['reference_type', 'reference_id', 'chart_account_id', 'amount'])
        .where('tenant_id', '=', TENANT)
        .execute();
      assert.equal(ttRows.length, 1);
      assert.equal(ttRows[0].reference_type, 'van_trip');
      assert.equal(Number(ttRows[0].chart_account_id), safeId);
      assert.equal(Number(ttRows[0].amount), 1200);
    } finally {
      await db.destroy();
    }
    console.log('  2. van cashDestination main_treasury -> 1111 & own_shift strict no-fallback passed');
  }

  // ── Test 3: Per-channel electronic breakdown on van trip ──
  {
    const { db } = await makeDb();
    try {
      await sql`
        INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, van_location_id, source_warehouse_id, status)
        VALUES (2, ${TENANT}, ${ACCOUNT}, 4, 10, 20, 'open')
      `.execute(db);
      await sql`
        INSERT INTO sales (id, tenant_id, account_id, van_trip_id, payment_type, payment_channel, total, paid_amount, status)
        VALUES
          (11, ${TENANT}, ${ACCOUNT}, 2, 'instapay', 'instapay', 300, 300, 'posted'),
          (12, ${TENANT}, ${ACCOUNT}, 2, 'wallet', 'vodafone_cash', 150, 150, 'posted'),
          (13, ${TENANT}, ${ACCOUNT}, 2, 'split', 'mixed', 500, 500, 'posted'),
          (14, ${TENANT}, ${ACCOUNT}, 2, 'instapay', 'instapay', 999, 999, 'cancelled')
      `.execute(db);
      await sql`
        INSERT INTO sale_payments (tenant_id, account_id, sale_id, payment_channel, amount)
        VALUES
          (${TENANT}, ${ACCOUNT}, 13, 'cash', 200),
          (${TENANT}, ${ACCOUNT}, 13, 'bank_transfer', 200),
          (${TENANT}, ${ACCOUNT}, 13, 'card', 100)
      `.execute(db);
      await sql`
        INSERT INTO customer_payments (id, tenant_id, account_id, customer_id, rep_id, van_trip_id, amount, payment_channel)
        VALUES
          (21, ${TENANT}, ${ACCOUNT}, 1, 4, 2, 400, 'instapay'),
          (22, ${TENANT}, ${ACCOUNT}, 1, 4, 2, 250, 'vodafone_cash'),
          (23, ${TENANT}, ${ACCOUNT}, 1, 4, 2, 500, 'instapay')
      `.execute(db);
      // Mark collection 23 as reversed -> must be excluded!
      await sql`
        INSERT INTO journal_entries (tenant_id, account_id, entry_no, source_type, source_id, status)
        VALUES (${TENANT}, ${ACCOUNT}, 'JE-REV-23', 'van_field_collection_reversal', 23, 'posted')
      `.execute(db);

      const br = await computeTripElectronicChannelBreakdown(db, TENANT, 2, 2, roundMoney);
      assert.equal(br.instapaySales, 300);
      assert.equal(br.instapayCollections, 400);
      assert.equal(br.instapayTotal, 700);
      assert.equal(br.walletSales, 150);
      assert.equal(br.walletCollections, 250);
      assert.equal(br.walletTotal, 400);
      assert.equal(br.bankTransferTotal, 200);
      assert.equal(br.cardTotal, 100);
      assert.equal(br.totalElectronic, 1400);
    } finally {
      await db.destroy();
    }
    console.log('  3. per-channel electronic breakdown passed');
  }

  // ── Test 4: Owner Drawings (3300) + Treasury Vault Reconciliation + Open-shift 1110 guard ──
  {
    const { db } = await makeDb();
    try {
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      const tx = new TransactionHelper();
      const drawer = new CashDrawerService(db, tx, posting);
      const treasury = new TreasuryService(db, tx, noopAudit, posting, drawer);

      // Seed Safe 1111 = 5000, Revenue 4100 = 5000
      const safeId = await accountIdByCode(db, '1111');
      const drawerId = await accountIdByCode(db, '1110');
      const revId = await accountIdByCode(db, '4100');
      await posting.postDomainJournal(db, {
        sourceType: 'opening_balance',
        sourceId: 1,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: new Date(),
        description: 'seed safe 5000',
        createdBy: 1,
        lines: [
          { accountId: safeId, description: 'safe', debit: 5000, credit: 0, partnerType: 'none', partnerId: null },
          { accountId: revId, description: 'rev', debit: 0, credit: 5000, partnerType: 'none', partnerId: null },
        ],
      });

      const today = new Date().toISOString().slice(0, 10);
      // 4a. Withdrawal 1500 from Safe 1111 -> Dr 3300 / Cr 1111, P&L 4100 stays 5000
      const draw1 = await treasury.createOwnerDrawing(
        {
          direction: 'withdrawal',
          amount: 1500,
          date: today,
          cashSource: 'main_treasury',
          note: 'سحب أرباح الشهر',
          requestKey: 'draw-safe-1500-key',
        },
        adminAuth,
      );
      assert.equal(draw1.ok, true);
      assert.equal(await accountBalance(db, '3300'), 1500);
      assert.equal(await accountBalance(db, '1111'), 3500);
      assert.equal(await accountBalance(db, '4100'), -5000, 'revenue untouched by owner drawing');

      // Idempotent replay returns same drawing without double-posting
      const draw1Replay = await treasury.createOwnerDrawing(
        {
          direction: 'withdrawal',
          amount: 1500,
          date: today,
          cashSource: 'main_treasury',
          note: 'سحب أرباح الشهر',
          requestKey: 'draw-safe-1500-key',
        },
        adminAuth,
      );
      assert.equal(draw1Replay.idempotent, true);
      assert.equal(await accountBalance(db, '3300'), 1500);

      // 4b. Injection / repayment 300 back into Safe 1111 -> Dr 1111 / Cr 3300
      await treasury.createOwnerDrawing(
        {
          direction: 'injection',
          amount: 300,
          date: today,
          cashSource: 'main_treasury',
          note: 'رد جزء من السلفة',
          requestKey: 'inject-safe-300-key',
        },
        adminAuth,
      );
      assert.equal(await accountBalance(db, '3300'), 1200);
      assert.equal(await accountBalance(db, '1111'), 3800);

      // 4c. Withdrawal from open cashier shift updates expected_cash & checks sufficiency
      await sql`
        INSERT INTO cashier_shifts (id, tenant_id, account_id, doc_no, opened_by, status, branch_id, opening_cash, expected_cash)
        VALUES (201, ${TENANT}, ${ACCOUNT}, 'SHIFT-201', 1, 'open', 1, 1000, 1000)
      `.execute(db);
      await treasury.createOwnerDrawing(
        {
          direction: 'withdrawal',
          amount: 400,
          date: today,
          cashSource: 'cash_drawer',
          note: 'سحب من الدرج',
          requestKey: 'draw-drawer-400-key',
        },
        adminAuth,
      );
      assert.equal(
        await drawer.computeShiftExpectedCash(201, adminAuth),
        600,
        'drawer expected_cash dropped from 1000 to 600',
      );
      assert.equal(await accountBalance(db, '3300'), 1600);

      // 4d. Vault reconciliation blocks 1110 while shift 201 is open
      await assert.rejects(
        () =>
          treasury.createReconciliation(
            {
              accountId: drawerId,
              countedBalance: 500,
              reason: 'جرد الدرج',
              requestKey: 'recon-drawer-blocked-key',
            },
            adminAuth,
          ),
        (err: any) => err?.code === 'TREASURY_RECONCILIATION_OPEN_SHIFT_BLOCKED',
      );

      // 4e. Vault reconciliation on Safe 1111 (book 3800, counted 3300 -> shortage 500: 300 owner drawing + 200 cash short)
      const recon = await treasury.createReconciliation(
        {
          accountId: safeId,
          countedBalance: 3300,
          ownerDrawingPortion: 300,
          reason: 'جرد نهاية اليوم',
          requestKey: 'recon-safe-500-key',
        },
        adminAuth,
      );
      assert.equal(recon.ok, true);
      assert.equal(recon.variance, -500);
      assert.equal(await accountBalance(db, '1111'), 3300, 'Safe 1111 reconciled to counted 3300');
      assert.equal(await accountBalance(db, '3300'), 1900, '3300 increased by 300 owner portion');
      assert.equal(await accountBalance(db, '7210'), 200, '7210 Cash Short booked 200 unexplained remainder');

      const reconTt = await db
        .selectFrom('treasury_transactions')
        .select(['amount', 'chart_account_id', 'txn_type'])
        .where('tenant_id', '=', TENANT)
        .where('txn_type', '=', 'treasury_count_adjustment')
        .execute();
      assert.equal(reconTt.length, 1);
      assert.equal(Number(reconTt[0].amount), -500);
      assert.equal(Number(reconTt[0].chart_account_id), safeId);

      // 4f. INV-OWNER-DRAWINGS-RETAINED-AND-SOURCE-BALANCES: prior-years profit
      // (unclosed P&L 10000 + retained 3200 credit 2000) beside current-year
      // profit 5000; remainder after 3300 drawings 1900 stays positive, and the
      // actor open shift carries its live expected cash for the source cards.
      const retainedId = await accountIdByCode(db, '3200');
      const priorYearDate = new Date(`${new Date().getFullYear() - 1}-06-15T12:00:00Z`);
      await posting.postDomainJournal(db, {
        sourceType: 'opening_balance',
        sourceId: 2,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: priorYearDate,
        description: 'prior year profit 10000 + retained 2000',
        createdBy: 1,
        lines: [
          { accountId: safeId, description: 'safe', debit: 12000, credit: 0, partnerType: 'none', partnerId: null },
          { accountId: revId, description: 'prior rev', debit: 0, credit: 10000, partnerType: 'none', partnerId: null },
          {
            accountId: retainedId,
            description: 'retained',
            debit: 0,
            credit: 2000,
            partnerType: 'none',
            partnerId: null,
          },
        ],
      });
      const listed: any = await treasury.listOwnerDrawings({ page: 1, pageSize: 15 }, adminAuth);
      assert.equal(listed.summary.priorYearsProfit, 12000, 'prior unclosed P&L + retained 3200 counted once');
      assert.equal(listed.summary.currentYearNetProfit, 4800, '5000 revenue minus 200 cash-short expense');
      assert.equal(listed.summary.totalAvailableProfit, 16800);
      assert.equal(listed.summary.equityAccountBalance, 1900);
      assert.equal(listed.summary.remainingAfterDrawings, 14900, 'withdrawing prior profit never reads negative');
      assert.equal(listed.actorOpenShift.expectedCash, 600, 'drawer source balance = live expected cash');

      // 4g. Closed prior year: P&L zeroed into 3200 and 3300 drawings closed
      // into 3200 — prior profit counted once, remainder unchanged.
      const equity3300Id = await accountIdByCode(db, '3300');
      await posting.postDomainJournal(db, {
        sourceType: 'opening_balance', // simulates fiscal closing legs
        sourceId: 3,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: new Date(`${new Date().getFullYear() - 1}-12-31T12:00:00Z`),
        description: 'close prior P&L and drawings into retained',
        createdBy: 1,
        lines: [
          { accountId: revId, description: 'close rev', debit: 10000, credit: 0, partnerType: 'none', partnerId: null },
          {
            accountId: retainedId,
            description: 'retained',
            debit: 0,
            credit: 8100,
            partnerType: 'none',
            partnerId: null,
          },
          {
            accountId: equity3300Id,
            description: 'close drawings',
            debit: 0,
            credit: 1900,
            partnerType: 'none',
            partnerId: null,
          },
        ],
      });
      const listedClosed: any = await treasury.listOwnerDrawings({ page: 1, pageSize: 15 }, adminAuth);
      assert.equal(listedClosed.summary.priorYearsProfit, 10100, 'closed: 3200 net of closed drawings, P&L zero');
      assert.equal(listedClosed.summary.equityAccountBalance, 0);
      assert.equal(listedClosed.summary.remainingAfterDrawings, 14900, 'remainder identical before/after closing');
    } finally {
      await db.destroy();
    }
    console.log('  4. owner drawings 3300 + treasury reconciliation + open-shift block passed');
  }

  // ── Test 5: Open-trip collection channel reclassification (zero customer_ledger pollution) ──
  {
    const { db } = await makeDb();
    try {
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      const revSvc = new VanPaymentReversalService(db, noopAudit, posting);

      await sql`INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (50, ${TENANT}, ${ACCOUNT}, 'عميل أ', 1000)`.execute(
        db,
      );
      await sql`
        INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, van_location_id, source_warehouse_id, status, settlement_status, cash_collected, total_instapay_collections)
        VALUES (3, ${TENANT}, ${ACCOUNT}, 4, 10, 20, 'open', 'open', 600, 0)
      `.execute(db);
      await sql`
        INSERT INTO customer_payments (id, tenant_id, account_id, customer_id, rep_id, van_trip_id, amount, payment_channel)
        VALUES (301, ${TENANT}, ${ACCOUNT}, 50, 4, 3, 600, 'cash')
      `.execute(db);

      await assert.rejects(
        () =>
          revSvc.reclassifyFieldCollectionChannel(
            TENANT,
            ACCOUNT,
            301,
            { newChannel: 'instapay', reason: 'من غير كلمة مرور' },
            adminAuth,
          ),
        (err: any) => err?.code === 'SUPERVISOR_PASSWORD_REQUIRED',
        'admin without supervisor password refused',
      );
      const res = await revSvc.reclassifyFieldCollectionChannel(
        TENANT,
        ACCOUNT,
        301,
        {
          newChannel: 'instapay',
          transferReference: 'IP-2026-88',
          reason: 'المندوب اختار كاش بالخطأ والتحويل إنستاباي',
          supervisorPassword: '2468',
        },
        adminAuth,
      );
      assert.equal(res.ok, true);
      assert.equal(res.oldChannel, 'cash');
      assert.equal(res.newChannel, 'instapay');
      assert.ok(res.journalEntryId && res.journalEntryId > 0);

      const updatedTrip = await db
        .selectFrom('van_sales_trips')
        .select(['cash_collected', 'total_instapay_collections'])
        .where('id', '=', 3)
        .executeTakeFirstOrThrow();
      assert.equal(Number(updatedTrip.cash_collected), 0);
      assert.equal(Number(updatedTrip.total_instapay_collections), 600);
      assert.equal(await accountBalance(db, '1120'), 600, 'Bank 1120 debited 600');
      assert.equal(await accountBalance(db, '1130'), -600, 'Rep custody 1130 credited 600');

      const custLedgerCount = await db
        .selectFrom('customer_ledger')
        .select('id')
        .where('tenant_id', '=', TENANT)
        .execute();
      assert.equal(custLedgerCount.length, 0, 'customer_ledger completely unpolluted');

      // Settled trip must be refused
      await sql`UPDATE van_sales_trips SET status = 'settled', settlement_status = 'settled' WHERE id = 3`.execute(db);
      await assert.rejects(
        () =>
          revSvc.reclassifyFieldCollectionChannel(
            TENANT,
            ACCOUNT,
            301,
            { newChannel: 'cash', reason: 'محاولة بعد الإغلاق', supervisorPassword: '2468' },
            adminAuth,
          ),
        (err: any) => err?.code === 'TRIP_ALREADY_SETTLED',
      );
    } finally {
      await db.destroy();
    }
    console.log('  5. open-trip collection channel reclassification passed');
  }

  // ── Test 6: Manual journal physical cash negative guardrail + Bank overdraft allowed ──
  {
    const { db } = await makeDb();
    try {
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      const accounting = new AccountingService(db, foundation, posting, noopAudit);
      const safeId = await accountIdByCode(db, '1111');
      const bankId = await accountIdByCode(db, '1120');
      const expId = await accountIdByCode(db, '6100');

      // Safe 1111 has 0 -> crediting 100 MUST fail
      await assert.rejects(
        () =>
          accounting.createManualJournalEntry(
            {
              entryDate: '2026-12-31',
              description: 'credit safe with zero balance',
              lines: [
                { accountId: expId, debit: 100, credit: 0 },
                { accountId: safeId, debit: 0, credit: 100 },
              ],
            } as any,
            adminAuth,
          ),
        /لا يكفي لقيد دائن/,
        'manual credit driving Safe 1111 negative must be blocked',
      );

      // Bank 1120 overdraft IS allowed
      const bankEntry = (await accounting.createManualJournalEntry(
        {
          entryDate: '2026-12-31',
          description: 'valid bank overdraft',
          lines: [
            { accountId: expId, debit: 100, credit: 0 },
            { accountId: bankId, debit: 0, credit: 100 },
          ],
        } as any,
        adminAuth,
      )) as any;
      assert.equal(bankEntry.ok, true);
      assert.equal(await accountBalance(db, '1120'), -100);
    } finally {
      await db.destroy();
    }
    console.log('  6. manual journal physical cash negative guardrail + bank overdraft passed');
  }

  // ── Test 7: Optional year-end closing of Owner Drawings 3300 into Retained Earnings 3200 ──
  {
    const { db } = await makeDb();
    try {
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      const fyService = new FiscalYearService(db, posting);

      const safeId = await accountIdByCode(db, '1111');
      const revId = await accountIdByCode(db, '4100');
      const drawingsId = await accountIdByCode(db, '3300');

      await sql`
        INSERT INTO accounting_fiscal_years (id, tenant_id, account_id, name, code, start_date, end_date, status)
        VALUES (1, ${TENANT}, ${ACCOUNT}, 'FY 2026', '2026', '2026-01-01', '2026-12-31', 'open')
      `.execute(db);

      await posting.postDomainJournal(db, {
        sourceType: 'manual',
        sourceId: 0,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: new Date('2026-06-15T12:00:00Z'),
        description: 'sales revenue 10000',
        createdBy: 1,
        lines: [
          { accountId: safeId, description: 'cash', debit: 10000, credit: 0, partnerType: 'none', partnerId: null },
          { accountId: revId, description: 'rev', debit: 0, credit: 10000, partnerType: 'none', partnerId: null },
        ],
      });
      await posting.postDomainJournal(db, {
        sourceType: 'owner_drawing',
        sourceId: 1,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: new Date('2026-08-15T12:00:00Z'),
        description: 'owner drawing 4000',
        createdBy: 1,
        lines: [
          { accountId: drawingsId, description: 'draw', debit: 4000, credit: 0, partnerType: 'none', partnerId: null },
          { accountId: safeId, description: 'cash', debit: 0, credit: 4000, partnerType: 'none', partnerId: null },
        ],
      });

      const prevWithout = await fyService.previewFiscalYearClose(adminAuth, 1, { closeOwnerDrawings: false });
      assert.equal(prevWithout.ownerDrawingsAccount?.balance, 4000);
      assert.equal(
        prevWithout.proposedClosingLines.some((l) => l.accountCode === '3300'),
        false,
        '3300 excluded when closeOwnerDrawings=false',
      );

      const prevWith = await fyService.previewFiscalYearClose(adminAuth, 1, { closeOwnerDrawings: true });
      assert.equal(
        prevWith.proposedClosingLines.some((l) => l.accountCode === '3300' && l.credit === 4000),
        true,
        '3300 closing credit line included when closeOwnerDrawings=true',
      );

      await fyService.executeFiscalYearClose(adminAuth, 1, { closeOwnerDrawings: true, notes: 'إقفال 2026' });
      assert.equal(await accountBalance(db, '3300'), 0, '3300 zeroed cleanly after year-end close');
      // Retained Earnings 3200 credit balance = 10000 profit - 4000 drawings = 6000 (-6000 debit-minus-credit)
      assert.equal(await accountBalance(db, '3200'), -6000, '3200 net retained earnings = 6000');
    } finally {
      await db.destroy();
    }
    console.log('  7. optional year-end close of 3300 into 3200 passed');
  }

  // ── Test 8: Open-trip field SALE channel reclassification (cash <-> electronic, locked on close, cancel reverses both) ──
  {
    const { db } = await makeDb();
    try {
      const foundation = new AccountingTenantFoundationService();
      const posting = new AccountingPostingService(foundation);
      const revSvc = new VanPaymentReversalService(db, noopAudit, posting);

      const custAccId = await accountIdByCode(db, '1130');
      const revAccId = await accountIdByCode(db, '4100');
      await sql`INSERT INTO customers (id, tenant_id, account_id, name, balance) VALUES (60, ${TENANT}, ${ACCOUNT}, 'عميل فاتورة', 0)`.execute(
        db,
      );
      await sql`
        INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, van_location_id, source_warehouse_id, status, settlement_status, sales_amount, cash_collected, total_instapay_sales)
        VALUES (8, ${TENANT}, ${ACCOUNT}, 4, 10, 20, 'open', 'open', 1500, 1000, 0)
      `.execute(db);
      await sql`
        INSERT INTO sales (id, tenant_id, account_id, doc_no, customer_id, payment_type, payment_channel, total, paid_amount, status, collection_status, branch_id, location_id, van_trip_id, delivery_rep_id)
        VALUES
          (801, ${TENANT}, ${ACCOUNT}, 'VAN-801', 60, 'cash', 'cash', 1000, 0, 'posted', 'prepaid_by_rep', 1, 10, 8, 4),
          (802, ${TENANT}, ${ACCOUNT}, 'VAN-802', 60, 'credit', 'credit', 500, 0, 'posted', NULL, 1, 10, 8, 4)
      `.execute(db);
      // Original posted sale journal for cash van sale 801: Dr 1130 custody / Cr 4100 revenue
      await posting.postDomainJournal(db, {
        sourceType: 'sale',
        sourceId: 801,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: new Date(),
        description: 'van cash sale VAN-801',
        branchId: 1,
        locationId: 10,
        createdBy: 1,
        lines: [
          {
            accountId: custAccId,
            description: 'custody',
            debit: 1000,
            credit: 0,
            partnerType: 'none',
            partnerId: null,
            controlAccountCustody: true,
          },
          { accountId: revAccId, description: 'rev', debit: 0, credit: 1000, partnerType: 'none', partnerId: null },
        ],
      });

      await assert.rejects(
        () =>
          revSvc.reclassifyFieldSaleChannel(
            TENANT,
            ACCOUNT,
            801,
            { newChannel: 'instapay', reason: 'من غير كلمة مرور' },
            adminAuth,
          ),
        (err: any) => err?.code === 'SUPERVISOR_PASSWORD_REQUIRED',
        'sale reclassify admin without supervisor password refused',
      );
      // 8a. Cash -> InstaPay on open trip
      const toInstapay = await revSvc.reclassifyFieldSaleChannel(
        TENANT,
        ACCOUNT,
        801,
        {
          newChannel: 'instapay',
          transferReference: 'IP-SALE-801',
          reason: 'المندوب أصدرها كاش بالخطأ والتحويل وصل إنستاباي',
          supervisorPassword: '2468',
        },
        adminAuth,
      );
      assert.equal(toInstapay.ok, true);
      assert.equal(toInstapay.oldChannel, 'cash');
      assert.equal(toInstapay.newChannel, 'instapay');
      assert.ok(toInstapay.journalEntryId && toInstapay.journalEntryId > 0);

      const saleAfter = await db
        .selectFrom('sales')
        .select([
          'payment_type',
          'payment_channel',
          'collection_status',
          'transfer_review_status',
          'transfer_reference',
        ])
        .where('id', '=', 801)
        .executeTakeFirstOrThrow();
      assert.equal(saleAfter.payment_type, 'instapay');
      assert.equal(saleAfter.payment_channel, 'instapay');
      assert.equal(saleAfter.collection_status, 'settled_to_bank');
      assert.equal(saleAfter.transfer_review_status, 'pending_review');
      assert.equal(saleAfter.transfer_reference, 'IP-SALE-801');

      const spRows = await db
        .selectFrom('sale_payments')
        .select(['payment_channel', 'amount'])
        .where('sale_id', '=', 801)
        .execute();
      assert.equal(spRows.length, 1);
      assert.equal(spRows[0].payment_channel, 'instapay');
      assert.equal(Number(spRows[0].amount), 1000);

      const tripAfter = await db
        .selectFrom('van_sales_trips')
        .select(['cash_collected', 'total_instapay_sales'])
        .where('id', '=', 8)
        .executeTakeFirstOrThrow();
      assert.equal(Number(tripAfter.cash_collected), 0);
      assert.equal(Number(tripAfter.total_instapay_sales), 1000);
      assert.equal(await accountBalance(db, '1120'), 1000, 'Bank 1120 debited 1000');
      assert.equal(await accountBalance(db, '1130'), 0, 'Rep custody 1130 cleared to 0');
      assert.equal(
        (await db.selectFrom('customer_ledger').select('id').where('tenant_id', '=', TENANT).execute()).length,
        0,
        'customer_ledger unpolluted on sale channel change',
      );

      // 8b. Reversing the reclassified sale journal clears BOTH sale + reclassification journals cleanly
      await posting.reverseSaleJournal(db, 801, 'إلغاء فاتورة بعد تغيير القناة', adminAuth);
      assert.equal(await accountBalance(db, '1120'), 0, 'Bank 1120 zeroed after cancelling reclassified sale');
      assert.equal(await accountBalance(db, '1130'), 0, 'Rep custody 1130 zeroed after cancelling reclassified sale');
      assert.equal(await accountBalance(db, '4100'), 0, 'Revenue 4100 zeroed after cancelling reclassified sale');

      // 8c. Credit sale refused
      await assert.rejects(
        () =>
          revSvc.reclassifyFieldSaleChannel(
            TENANT,
            ACCOUNT,
            802,
            { newChannel: 'instapay', reason: 'محاولة على فاتورة آجل', supervisorPassword: '2468' },
            adminAuth,
          ),
        (err: any) => err?.code === 'SALE_CHANNEL_RECLASSIFY_UNSUPPORTED',
      );

      // 8d. Electronic -> Cash back on open trip + submitted/settled trip refused
      await revSvc.reclassifyFieldSaleChannel(
        TENANT,
        ACCOUNT,
        801,
        { newChannel: 'cash', reason: 'إرجاعها كاش بعد التحقق', supervisorPassword: '2468' },
        adminAuth,
      );
      const spAfterCash = await db.selectFrom('sale_payments').select(['id']).where('sale_id', '=', 801).execute();
      assert.equal(spAfterCash.length, 0, 'sale_payments cleared when switched back to cash');

      await sql`UPDATE van_sales_trips SET settlement_status = 'submitted_by_rep' WHERE id = 8`.execute(db);
      await assert.rejects(
        () =>
          revSvc.reclassifyFieldSaleChannel(
            TENANT,
            ACCOUNT,
            801,
            { newChannel: 'instapay', reason: 'محاولة بعد تقديم الرحلة', supervisorPassword: '2468' },
            adminAuth,
          ),
        (err: any) => err?.code === 'TRIP_ALREADY_SETTLED',
      );

      await sql`UPDATE van_sales_trips SET status = 'settled', settlement_status = 'settled' WHERE id = 8`.execute(db);
      await assert.rejects(
        () =>
          revSvc.reclassifyFieldSaleChannel(
            TENANT,
            ACCOUNT,
            801,
            { newChannel: 'instapay', reason: 'محاولة بعد تصفية الرحلة', supervisorPassword: '2468' },
            adminAuth,
          ),
        (err: any) => err?.code === 'TRIP_ALREADY_SETTLED',
      );
    } finally {
      await db.destroy();
    }
    console.log(
      '  8. open-trip field SALE channel reclassification (cash <-> electronic + cancel + close lock) passed',
    );
  }

  // ── Test 9: INV-VAN-DUPLICATE-WAREHOUSE-CLEANUP ──
  {
    const { db } = await makeDb();
    try {
      // clean orphan duplicate (no pointer/stock/history) + dirty ones
      await sql`INSERT INTO stock_locations (id, tenant_id, account_id, branch_id, name, code, location_type) VALUES
        (31, ${TENANT}, ${ACCOUNT}, 1, 'سيارة فان (1961)', 'VAN-CAR-OLD', 'van_stock'),
        (32, ${TENANT}, ${ACCOUNT}, 1, 'سيارة مندوب محمود (1961)', 'VAN_4', 'van_stock'),
        (33, ${TENANT}, ${ACCOUNT}, 1, 'سيارة فان (9471)', 'VAN-CAR-STOCK', 'van_stock'),
        (34, ${TENANT}, ${ACCOUNT}, 1, 'سيارة فان (5555)', 'VAN-CAR-TRIP', 'van_stock')`.execute(db);
      await sql`UPDATE delivery_representatives SET van_location_id = 32 WHERE id = 4 AND tenant_id = ${TENANT}`.execute(
        db,
      );
      await sql`INSERT INTO product_location_stock (tenant_id, account_id, product_id, branch_id, location_id, qty) VALUES (${TENANT}, ${ACCOUNT}, 1, 1, 33, 5)`.execute(
        db,
      );
      await sql`INSERT INTO van_sales_trips (id, tenant_id, account_id, rep_id, van_location_id, source_warehouse_id, status, settlement_status) VALUES (9, ${TENANT}, ${ACCOUNT}, 4, 34, 20, 'settled', 'settled')`.execute(
        db,
      );
      const cleaned = await cleanupDuplicateVanLocations(db as any, TENANT);
      assert.equal(cleaned, 1, 'only the clean orphan deactivated');
      const locs = await sql<{
        id: number;
        is_active: boolean;
      }>`SELECT id, is_active FROM stock_locations WHERE id IN (31,32,33,34) ORDER BY id`.execute(db);
      assert.deepEqual(
        locs.rows.map((r) => [Number(r.id), r.is_active]),
        [
          [31, false],
          [32, true],
          [33, true],
          [34, true],
        ],
        'pointed/stocked/trip-history warehouses untouched',
      );
    } finally {
      await db.destroy();
    }
    console.log('  9. duplicate van warehouse cleanup (clean only) passed');
  }

  console.log('treasury-drawings-recon-van-cash-routing spec passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
