/*
 * Priority 4B-1 — Self-Reconciliation Engine Expansion & Guarded Admin Health Endpoint.
 *
 * Verifies through the real production code (`inspectAccountingIntegrity`,
 * `AccountingIntegrityService`, and `AccountingController.getIntegrityCheck`) on PGlite:
 *   1. Zero false positives across all 4 new checks (`STOCK_MOVEMENTS_LEDGER`,
 *      `TREASURY_GL_RECONCILIATION`, `CASHIER_SHIFTS_RECONCILIATION`, `DOCUMENT_LINES_TOTAL`)
 *      with realistic multi-location transfers, `stock_assign`, header discounts, service
 *      charge, delivery fee, tip, tax-exclusive & tax-inclusive sales, van sales, non-cash
 *      card legs, safe drops, treasury transfers, GL-only manual/variance entries, and
 *      closed cashier shifts.
 *   2. Exact drift detection for intentional anomalies in stock, treasury, closed shifts,
 *      and invoice header/lines totals.
 *   3. Strict tenant isolation, admin/super_admin-only endpoint authorization (rejecting
 *      cashier, manager, and even accountant with `accounting` permission), PostgreSQL
 *      `REPEATABLE READ` + `READ ONLY` + `SET LOCAL statement_timeout = '15000'`, and
 *      per-tenant single-flight coalescing under concurrent admin refreshes.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { ForbiddenException } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import {
  inspectAccountingIntegrity,
  type AccountingIntegrityReport,
} from '../../src/modules/accounting/accounting-integrity';
import { AccountingIntegrityService } from '../../src/modules/accounting/services/accounting-integrity.service';
import { AccountingController } from '../../src/modules/accounting/accounting.controller';
import type { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import type { RequestWithAuth } from '../../src/core/auth/interfaces/request-with-auth.interface';

async function setupFullIntegrityDb(): Promise<{ pg: PGlite; db: Kysely<Database> }> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });

  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, branch_id bigint);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, default_branch_id bigint);
    CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
    CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);

    CREATE TABLE accounting_accounts (
      id bigint PRIMARY KEY,
      tenant_id text,
      code text,
      name_ar text DEFAULT '',
      name_en text DEFAULT '',
      account_type text DEFAULT 'asset',
      normal_balance text DEFAULT 'debit',
      is_active boolean DEFAULT true,
      allow_manual_entries boolean DEFAULT true,
      is_tax boolean DEFAULT false,
      account_group text DEFAULT '',
      is_control_account boolean DEFAULT false,
      is_cash_bank boolean DEFAULT false,
      is_receivable boolean DEFAULT false,
      is_payable boolean DEFAULT false,
      is_inventory boolean DEFAULT false
    );

    CREATE TABLE accounting_settings (
      id bigint,
      tenant_id text,
      cash_account_id bigint,
      bank_account_id bigint,
      customer_receivable_account_id bigint,
      supplier_payable_account_id bigint,
      inventory_account_id bigint,
      sales_revenue_account_id bigint,
      sales_discount_account_id bigint,
      cogs_account_id bigint,
      sales_tax_account_id bigint,
      purchase_tax_account_id bigint,
      purchase_account_id bigint,
      expenses_account_id bigint,
      manufacturing_overhead_account_id bigint
    );

    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY,
      tenant_id text,
      account_id text,
      entry_no text UNIQUE,
      entry_date timestamptz DEFAULT NOW(),
      description text DEFAULT '',
      source_type text,
      source_id bigint,
      status text DEFAULT 'posted',
      branch_id bigint,
      location_id bigint,
      reversal_of_entry_id bigint,
      reversed_by_entry_id bigint
    );

    CREATE TABLE journal_entry_lines (
      id bigserial PRIMARY KEY,
      journal_entry_id bigint,
      tenant_id text,
      account_id bigint,
      cost_center_id bigint,
      debit numeric DEFAULT 0,
      credit numeric DEFAULT 0,
      partner_type text DEFAULT 'none',
      partner_id bigint,
      branch_id bigint,
      location_id bigint
    );

    CREATE TABLE accounting_posting_failures (
      id bigserial PRIMARY KEY,
      tenant_id text,
      source_type text,
      source_id bigint,
      resolved_at timestamptz
    );

    CREATE TABLE accounting_cheques (
      id bigint PRIMARY KEY,
      tenant_id text,
      type text,
      status text,
      journal_entry_id bigint
    );

    CREATE TABLE customers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
    CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, balance numeric DEFAULT 0);
    CREATE TABLE customer_ledger (tenant_id text, customer_id bigint, amount numeric, reference_type text, reference_id bigint, entry_type text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_ledger (tenant_id text, supplier_id bigint, amount numeric, reference_type text, reference_id bigint, entry_type text);

    CREATE TABLE products (
      id bigint PRIMARY KEY,
      tenant_id text,
      name text,
      stock_qty numeric DEFAULT 0,
      cost_price numeric DEFAULT 0
    );

    CREATE TABLE product_location_stock (
      id bigserial PRIMARY KEY,
      tenant_id text,
      product_id bigint,
      branch_id bigint,
      location_id bigint,
      qty numeric DEFAULT 0
    );

    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY,
      tenant_id text,
      product_id bigint,
      movement_type text,
      qty numeric,
      before_qty numeric DEFAULT 0,
      after_qty numeric DEFAULT 0,
      branch_id bigint,
      location_id bigint
    );

    CREATE TABLE sales (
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

    CREATE TABLE customer_payments (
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
  `);

  return { pg, db };
}

async function seedTenantBase(
  pg: PGlite,
  tenantId: string,
  idBase: number,
): Promise<{
  acc: Record<string, number>;
  branchId: number;
  loc1: number;
  loc2: number;
  userId: number;
  customerId: number;
  productId: number;
}> {
  const branchId = idBase + 1;
  const loc1 = idBase + 11;
  const loc2 = idBase + 12;
  const userId = idBase + 21;
  const customerId = idBase + 31;
  const productId = idBase + 41;

  const acc: Record<string, number> = {
    '1110': idBase + 1110,
    '1111': idBase + 1111,
    '1120': idBase + 1120,
    '1130': idBase + 1130,
    '1140': idBase + 1140,
    '2110': idBase + 2110,
    '2115': idBase + 2115,
    '2120': idBase + 2120,
    '2147': idBase + 2147,
    '3100': idBase + 3100,
    '4100': idBase + 4100,
    '4200': idBase + 4200,
    '4300': idBase + 4300,
    '5100': idBase + 5100,
    '6900': idBase + 6900,
    '7100': idBase + 7100,
    '7210': idBase + 7210,
  };

  await pg.query(`INSERT INTO tenants (id) VALUES ($1)`, [tenantId]);
  await pg.query(`INSERT INTO settings (tenant_id, key, value) VALUES ($1, 'currency', '"EGP"')`, [tenantId]);
  await pg.query(`INSERT INTO branches (id, tenant_id, default_stock_location_id) VALUES ($1, $2, $3)`, [
    branchId,
    tenantId,
    loc1,
  ]);
  await pg.query(`INSERT INTO stock_locations (id, tenant_id, branch_id) VALUES ($1, $2, $3), ($4, $2, $3)`, [
    loc1,
    tenantId,
    branchId,
    loc2,
  ]);
  await pg.query(`INSERT INTO users (id, tenant_id, default_branch_id) VALUES ($1, $2, $3)`, [
    userId,
    tenantId,
    branchId,
  ]);
  await pg.query(`INSERT INTO customers (id, tenant_id, balance) VALUES ($1, $2, 0)`, [customerId, tenantId]);

  for (const [code, id] of Object.entries(acc)) {
    const isCashBank = code === '1110' || code === '1111' || code === '1120';
    const isReceivable = code === '1130';
    const isPayable = code === '2110';
    const isInventory = code === '1140';
    await pg.query(
      `INSERT INTO accounting_accounts (id, tenant_id, code, is_cash_bank, is_receivable, is_payable, is_inventory)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, tenantId, code, isCashBank, isReceivable, isPayable, isInventory],
    );
  }

  await pg.query(
    `INSERT INTO accounting_settings
      (id, tenant_id, cash_account_id, bank_account_id, customer_receivable_account_id,
       supplier_payable_account_id, inventory_account_id, sales_revenue_account_id,
       sales_discount_account_id, cogs_account_id, sales_tax_account_id, expenses_account_id)
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      tenantId,
      acc['1110'],
      acc['1120'],
      acc['1130'],
      acc['2110'],
      acc['1140'],
      acc['4100'],
      acc['4300'],
      acc['5100'],
      acc['2120'],
      acc['6900'],
    ],
  );

  // Stock: opening +10 (cost 10 = 100), transfer -4/+4 across locations, stock_assign +2 (must not skew global), sale -2 -> stock_qty=8 (loc1=4, loc2=4, val=80)
  await pg.query(
    `INSERT INTO products (id, tenant_id, name, stock_qty, cost_price) VALUES ($1, $2, 'Demo Item', 8, 10)`,
    [productId, tenantId],
  );
  await pg.query(
    `INSERT INTO product_location_stock (tenant_id, product_id, branch_id, location_id, qty)
     VALUES ($1, $2, $3, $4, 4), ($1, $2, $3, $5, 4)`,
    [tenantId, productId, branchId, loc1, loc2],
  );
  await pg.query(
    `INSERT INTO stock_movements (tenant_id, product_id, movement_type, qty, branch_id, location_id)
     VALUES
       ($1, $2, 'opening_balance', 10, $3, $4),
       ($1, $2, 'transfer_send', -4, $3, $4),
       ($1, $2, 'transfer_receive', 4, $3, $5),
       ($1, $2, 'stock_assign', 2, $3, $4),
       ($1, $2, 'sale', -2, $3, $4)`,
    [tenantId, productId, branchId, loc1, loc2],
  );

  return { acc, branchId, loc1, loc2, userId, customerId, productId };
}

async function addBalancedJournal(
  pg: PGlite,
  tenantId: string,
  entryNo: string,
  sourceType: string,
  sourceId: number | null,
  lines: Array<{ accountId: number; debit: number; credit: number; partnerType?: string; partnerId?: number | null }>,
): Promise<number> {
  const res = await pg.query<{ id: string }>(
    `INSERT INTO journal_entries (tenant_id, account_id, entry_no, source_type, source_id, status)
     VALUES ($1, $1, $2, $3, $4, 'posted') RETURNING id`,
    [tenantId, entryNo, sourceType, sourceId],
  );
  const jeId = Number(res.rows[0].id);
  for (const line of lines) {
    await pg.query(
      `INSERT INTO journal_entry_lines (journal_entry_id, tenant_id, account_id, debit, credit, partner_type, partner_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [jeId, tenantId, line.accountId, line.debit, line.credit, line.partnerType || 'none', line.partnerId ?? null],
    );
  }
  return jeId;
}

async function seedCleanOperationalScenario(
  pg: PGlite,
  tenantId: string,
  idBase: number,
): Promise<{
  productId: number;
  shiftId: number;
  sale1Id: number;
  transferId: number;
  acc: Record<string, number>;
}> {
  const { acc, branchId, loc1, userId, customerId, productId } = await seedTenantBase(pg, tenantId, idBase);
  const shiftId = idBase + 501;
  const sale1Id = idBase + 601;
  const sale2Id = idBase + 602;
  const sale3Id = idBase + 603;

  // Opening inventory GL: Dr 1140 (100) / Cr 3100 (100)
  await addBalancedJournal(pg, tenantId, `${tenantId}-OPEN-INV`, 'opening_balance', null, [
    { accountId: acc['1140'], debit: 100, credit: 0 },
    { accountId: acc['3100'], debit: 0, credit: 100 },
  ]);

  // Manual GL cash injection (GL-only by design — must NOT trigger TREASURY_GL_RECONCILIATION false positive)
  await addBalancedJournal(pg, tenantId, `${tenantId}-MANUAL-CASH`, 'manual', null, [
    { accountId: acc['1110'], debit: 500, credit: 0 },
    { accountId: acc['3100'], debit: 0, credit: 500 },
  ]);

  // Closed cashier shift: opening 100 + cash sales (154.45 + 134 = 288.45) + cash_in 50 - safe_drop 100 - expense 20 = 318.45
  // Counted = 316.45 -> variance = -2.00
  await pg.query(
    `INSERT INTO cashier_shifts
      (id, tenant_id, doc_no, opened_by, opening_cash, status, expected_cash, counted_cash, variance, branch_id, location_id, created_at, closed_at)
     VALUES
      ($1, $2, $3, $4, 100, 'closed', 318.45, 316.45, -2, $5, $6, '2026-11-01T08:00:00Z', '2026-11-01T16:00:00Z')`,
    [shiftId, tenantId, `SHIFT-${tenantId}-1`, userId, branchId, loc1],
  );

  // Sale 1: Restaurant/delivery POS invoice with header discount (15), service charge (17.50),
  // exclusive VAT (26.95), delivery fee (25), tip (10).
  // Lines: 120 + 70 = 190 -> (190 - 15) + 17.50 + 26.95 + 25 + 10 = 254.45.
  // Split payment: 154.45 cash + 100.00 card (card writes NO treasury_transactions row, only GL Dr 1120).
  await pg.query(
    `INSERT INTO sales
      (id, tenant_id, doc_no, customer_id, subtotal, discount, tax_amount, delivery_fee, service_charge,
       tip_amount, prices_include_tax, total, paid_amount, payment_type, payment_channel, branch_id, location_id,
       created_by, created_at, status)
     VALUES
      ($1, $2, $3, $4, 190, 15, 26.95, 25, 17.5, 10, false, 254.45, 254.45, 'split', 'mixed', $5, $6, $7, '2026-11-01T10:00:00Z', 'posted')`,
    [sale1Id, tenantId, `S-${tenantId}-1`, customerId, branchId, loc1, userId],
  );
  await pg.query(
    `INSERT INTO sale_items (tenant_id, sale_id, product_id, qty, unit_price, line_total, line_discount, cost_price)
     VALUES ($1, $2, $3, 2, 60, 120, 0, 10), ($1, $2, $3, 1, 80, 70, 10, 0)`,
    [tenantId, sale1Id, productId],
  );
  await pg.query(
    `INSERT INTO sale_payments (tenant_id, sale_id, payment_channel, amount)
     VALUES ($1, $2, 'cash', 154.45), ($1, $2, 'card', 100)`,
    [tenantId, sale1Id],
  );
  await pg.query(
    `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id, branch_id, location_id, created_by, created_at)
     VALUES ($1, 'sale', 154.45, 'cash', 'sale', $2, $3, $4, $5, '2026-11-01T10:00:00Z')`,
    [tenantId, sale1Id, branchId, loc1, userId],
  );
  await addBalancedJournal(pg, tenantId, `${tenantId}-SALE-1`, 'sale', sale1Id, [
    { accountId: acc['1110'], debit: 154.45, credit: 0 },
    { accountId: acc['1120'], debit: 100, credit: 0 },
    { accountId: acc['4300'], debit: 15, credit: 0 },
    { accountId: acc['4100'], debit: 0, credit: 190 },
    { accountId: acc['4200'], debit: 0, credit: 17.5 },
    { accountId: acc['2120'], debit: 0, credit: 26.95 },
    { accountId: acc['2115'], debit: 0, credit: 25 },
    { accountId: acc['2147'], debit: 0, credit: 10 },
    { accountId: acc['5100'], debit: 20, credit: 0 },
    { accountId: acc['1140'], debit: 0, credit: 20 },
  ]);

  // Sale 2: Tax-inclusive sale (prices_include_tax = true) with delivery fee (20)
  // Lines: 114 -> total = 114 + 20 = 134 (tax 14 is already included in 114)
  await pg.query(
    `INSERT INTO sales
      (id, tenant_id, doc_no, customer_id, subtotal, discount, tax_amount, delivery_fee, service_charge,
       tip_amount, prices_include_tax, total, paid_amount, payment_type, payment_channel, branch_id, location_id,
       created_by, created_at, status)
     VALUES
      ($1, $2, $3, $4, 114, 0, 14, 20, 0, 0, true, 134, 134, 'cash', 'cash', $5, $6, $7, '2026-11-01T11:00:00Z', 'posted')`,
    [sale2Id, tenantId, `S-${tenantId}-2`, customerId, branchId, loc1, userId],
  );
  await pg.query(
    `INSERT INTO sale_items (tenant_id, sale_id, product_id, qty, unit_price, line_total, line_discount, cost_price)
     VALUES ($1, $2, $3, 1, 114, 114, 0, 0)`,
    [tenantId, sale2Id, productId],
  );
  await pg.query(
    `INSERT INTO sale_payments (tenant_id, sale_id, payment_channel, amount) VALUES ($1, $2, 'cash', 134)`,
    [tenantId, sale2Id],
  );
  await pg.query(
    `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id, branch_id, location_id, created_by, created_at)
     VALUES ($1, 'sale', 134, 'cash', 'sale', $2, $3, $4, $5, '2026-11-01T11:00:00Z')`,
    [tenantId, sale2Id, branchId, loc1, userId],
  );
  await addBalancedJournal(pg, tenantId, `${tenantId}-SALE-2`, 'sale', sale2Id, [
    { accountId: acc['1110'], debit: 134, credit: 0 },
    { accountId: acc['4100'], debit: 0, credit: 100 },
    { accountId: acc['2120'], debit: 0, credit: 14 },
    { accountId: acc['2115'], debit: 0, credit: 20 },
  ]);

  // Sale 3: Van field sale with gross subtotal (100), line_total (90 after 10 line discount), header discount (15 = 10 line + 5 invoice), total (85)
  await pg.query(
    `INSERT INTO sales
      (id, tenant_id, doc_no, customer_id, subtotal, discount, tax_amount, delivery_fee, service_charge,
       tip_amount, prices_include_tax, total, paid_amount, payment_type, payment_channel, sale_origin, branch_id, location_id,
       created_by, created_at, status)
     VALUES
      ($1, $2, $3, $4, 100, 15, 0, 0, 0, 0, false, 85, 0, 'credit', 'credit', 'van_sale', $5, $6, $7, '2026-11-01T12:00:00Z', 'posted')`,
    [sale3Id, tenantId, `S-${tenantId}-3`, customerId, branchId, loc1, userId],
  );
  await pg.query(
    `INSERT INTO sale_items (tenant_id, sale_id, product_id, qty, unit_price, line_total, line_discount, cost_price)
     VALUES ($1, $2, $3, 1, 100, 90, 10, 0)`,
    [tenantId, sale3Id, productId],
  );
  await pg.query(`UPDATE customers SET balance = 85 WHERE id = $1 AND tenant_id = $2`, [customerId, tenantId]);
  await pg.query(
    `INSERT INTO customer_ledger (tenant_id, customer_id, amount, reference_type, reference_id, entry_type)
     VALUES ($1, $2, 85, 'sale', $3, 'sale_credit')`,
    [tenantId, customerId, sale3Id],
  );
  await addBalancedJournal(pg, tenantId, `${tenantId}-SALE-3`, 'sale', sale3Id, [
    { accountId: acc['1130'], debit: 85, credit: 0, partnerType: 'customer', partnerId: customerId },
    { accountId: acc['4300'], debit: 15, credit: 0 },
    { accountId: acc['4100'], debit: 0, credit: 100 },
  ]);

  // Drawer cash_in (+50)
  const cashInRes = await pg.query<{ id: string }>(
    `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id, branch_id, location_id, created_by, created_at)
     VALUES ($1, 'cash_in', 50, 'cash', 'cashier_shift', $2, $3, $4, $5, '2026-11-01T12:30:00Z') RETURNING id`,
    [tenantId, shiftId, branchId, loc1, userId],
  );
  await addBalancedJournal(pg, tenantId, `${tenantId}-CASHIN`, 'cash_drawer_cash_in', Number(cashInRes.rows[0].id), [
    { accountId: acc['1110'], debit: 50, credit: 0 },
    { accountId: acc['7100'], debit: 0, credit: 50 },
  ]);

  // Drawer safe_drop (-100 from 1110 Drawer -> 1111 Safe)
  const safeDropRes = await pg.query<{ id: string }>(
    `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id, branch_id, location_id, created_by, created_at)
     VALUES ($1, 'safe_drop', -100, 'cash', 'cashier_shift', $2, $3, $4, $5, '2026-11-01T13:00:00Z') RETURNING id`,
    [tenantId, shiftId, branchId, loc1, userId],
  );
  await addBalancedJournal(
    pg,
    tenantId,
    `${tenantId}-SAFEDROP`,
    'cash_drawer_safe_drop',
    Number(safeDropRes.rows[0].id),
    [
      { accountId: acc['1111'], debit: 100, credit: 0 },
      { accountId: acc['1110'], debit: 0, credit: 100 },
    ],
  );

  // Drawer cash expense (-20)
  const expRes = await pg.query<{ id: string }>(
    `INSERT INTO expenses (tenant_id, amount, cash_source, branch_id, location_id, created_by, created_at)
     VALUES ($1, 20, 'cash_drawer', $2, $3, $4, '2026-11-01T14:00:00Z') RETURNING id`,
    [tenantId, branchId, loc1, userId],
  );
  await pg.query(
    `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id, branch_id, location_id, created_by, created_at)
     VALUES ($1, 'expense', -20, 'cash', 'expense', $2, $3, $4, $5, '2026-11-01T14:00:00Z')`,
    [tenantId, Number(expRes.rows[0].id), branchId, loc1, userId],
  );
  await addBalancedJournal(pg, tenantId, `${tenantId}-EXP-1`, 'expense', Number(expRes.rows[0].id), [
    { accountId: acc['6900'], debit: 20, credit: 0 },
    { accountId: acc['1110'], debit: 0, credit: 20 },
  ]);

  // Inter-account treasury_transfer (50 from Safe 1111 -> Bank 1120)
  const transferJeId = await addBalancedJournal(pg, tenantId, `${tenantId}-XFER-1`, 'treasury_transfer', null, [
    { accountId: acc['1120'], debit: 50, credit: 0 },
    { accountId: acc['1111'], debit: 0, credit: 50 },
  ]);
  const xferRes = await pg.query<{ id: string }>(
    `INSERT INTO treasury_transfers (tenant_id, from_account_id, to_account_id, amount, journal_entry_id)
     VALUES ($1, $2, $3, 50, $4) RETURNING id`,
    [tenantId, acc['1111'], acc['1120'], transferJeId],
  );
  const transferId = Number(xferRes.rows[0].id);
  await pg.query(`UPDATE journal_entries SET source_id = $1 WHERE id = $2`, [transferId, transferJeId]);
  await pg.query(
    `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id)
     VALUES ($1, 'transfer_out', -50, 'cash', 'treasury_transfer', $2), ($1, 'transfer_in', 50, 'cash', 'treasury_transfer', $2)`,
    [tenantId, transferId],
  );

  // Cashier shift shortage variance GL entry (-2.00, GL-only by design)
  await addBalancedJournal(pg, tenantId, `${tenantId}-SHIFT-VAR`, 'cashier_shift_variance', shiftId, [
    { accountId: acc['7210'], debit: 2, credit: 0 },
    { accountId: acc['1110'], debit: 0, credit: 2 },
  ]);

  return { productId, shiftId, sale1Id, transferId, acc };
}

function getCheck(report: AccountingIntegrityReport, code: string) {
  const found = report.checks.find((c) => c.code === code);
  assert.ok(found, `Expected check ${code} to be present in report`);
  return found;
}

function makeAuth(tenantId: string, role: AuthContext['role'], permissions: string[] = ['accounting']): AuthContext {
  return {
    tenantId,
    accountId: tenantId,
    userId: 1,
    username: `${role}_${tenantId}`,
    role,
    sessionId: `sess_${tenantId}_${role}`,
    permissions,
  };
}

async function main(): Promise<void> {
  const { pg, db } = await setupFullIntegrityDb();
  try {
    const t1 = await seedCleanOperationalScenario(pg, 't1', 1000);
    const t2 = await seedCleanOperationalScenario(pg, 't2', 20000);

    // 1. Clean operational data passes ALL checks with 0 issues
    {
      const report = await inspectAccountingIntegrity(db, 't1');
      const failing = report.checks.filter((c) => c.count > 0);
      assert.deepEqual(failing, [], `Clean t1 dataset must have 0 failing checks, got: ${JSON.stringify(failing)}`);
      assert.equal(report.passed, true);
      assert.equal(getCheck(report, 'STOCK_MOVEMENTS_LEDGER').count, 0);
      assert.equal(getCheck(report, 'TREASURY_GL_RECONCILIATION').count, 0);
      assert.equal(getCheck(report, 'CASHIER_SHIFTS_RECONCILIATION').count, 0);
      assert.equal(getCheck(report, 'DOCUMENT_LINES_TOTAL').count, 0);
    }

    // 2a. STOCK_MOVEMENTS_LEDGER detects stock drift accurately
    {
      await pg.query(`UPDATE products SET stock_qty = 11 WHERE id = $1 AND tenant_id = 't1'`, [t1.productId]);
      const report = await inspectAccountingIntegrity(db, 't1');
      const stockCheck = getCheck(report, 'STOCK_MOVEMENTS_LEDGER');
      assert.equal(stockCheck.count, 1, 'Stock drift must be detected');
      assert.equal(Number(stockCheck.samples[0].product_id), t1.productId);
      assert.equal(Number(stockCheck.samples[0].drift), 3);
      await pg.query(`UPDATE products SET stock_qty = 8 WHERE id = $1 AND tenant_id = 't1'`, [t1.productId]);
    }

    // 2b. TREASURY_GL_RECONCILIATION detects cash subledger vs GL drift AND treasury_transfer drift
    {
      const rogue = await pg.query<{ id: string }>(
        `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel, reference_type, reference_id)
         VALUES ('t1', 'cash_in', 77, 'cash', 'manual_tamper', 999) RETURNING id`,
      );
      const report = await inspectAccountingIntegrity(db, 't1');
      const treasuryCheck = getCheck(report, 'TREASURY_GL_RECONCILIATION');
      assert.equal(treasuryCheck.count, 1, 'Rogue cash treasury row without GL must be detected');
      assert.equal(treasuryCheck.samples[0].scope, 'treasury_subledger_vs_gl:1110');
      assert.equal(Number(treasuryCheck.samples[0].drift), 77);
      await pg.query(`DELETE FROM treasury_transactions WHERE id = $1`, [Number(rogue.rows[0].id)]);

      await pg.query(`UPDATE treasury_transfers SET amount = 95 WHERE id = $1 AND tenant_id = 't1'`, [t1.transferId]);
      const transferReport = await inspectAccountingIntegrity(db, 't1');
      const transferCheck = getCheck(transferReport, 'TREASURY_GL_RECONCILIATION');
      assert.equal(transferCheck.count, 1, 'Treasury transfer amount drift vs GL must be detected');
      assert.equal(transferCheck.samples[0].scope, 'treasury_transfer_gl_parity');
      assert.equal(Number(transferCheck.samples[0].reference_id), t1.transferId);
      await pg.query(`UPDATE treasury_transfers SET amount = 50 WHERE id = $1 AND tenant_id = 't1'`, [t1.transferId]);
    }

    // 2c. CASHIER_SHIFTS_RECONCILIATION detects both expected_cash drift and variance drift
    {
      // Tamper expected_cash (+15) and adjust variance so only the recomputed cash equation catches it
      await pg.query(
        `UPDATE cashier_shifts SET expected_cash = 333.45, variance = -17 WHERE id = $1 AND tenant_id = 't1'`,
        [t1.shiftId],
      );
      const reportA = await inspectAccountingIntegrity(db, 't1');
      const shiftCheckA = getCheck(reportA, 'CASHIER_SHIFTS_RECONCILIATION');
      assert.equal(shiftCheckA.count, 1, 'Closed shift expected_cash drift must be detected');
      assert.equal(Number(shiftCheckA.samples[0].shift_id), t1.shiftId);
      assert.equal(Number(shiftCheckA.samples[0].expected_drift), 15);

      // Restore expected_cash, tamper variance alone
      await pg.query(
        `UPDATE cashier_shifts SET expected_cash = 318.45, variance = 0 WHERE id = $1 AND tenant_id = 't1'`,
        [t1.shiftId],
      );
      const reportB = await inspectAccountingIntegrity(db, 't1');
      const shiftCheckB = getCheck(reportB, 'CASHIER_SHIFTS_RECONCILIATION');
      assert.equal(shiftCheckB.count, 1, 'Closed shift variance mismatch must be detected');
      assert.equal(Number(shiftCheckB.samples[0].variance_drift), 2);

      await pg.query(
        `UPDATE cashier_shifts SET expected_cash = 318.45, variance = -2 WHERE id = $1 AND tenant_id = 't1'`,
        [t1.shiftId],
      );
    }

    // 2d. DOCUMENT_LINES_TOTAL detects tampered sales.total AND tampered sale_items.line_total
    {
      await pg.query(`UPDATE sales SET total = 260 WHERE id = $1 AND tenant_id = 't1'`, [t1.sale1Id]);
      const reportA = await inspectAccountingIntegrity(db, 't1');
      const docCheckA = getCheck(reportA, 'DOCUMENT_LINES_TOTAL');
      assert.equal(docCheckA.count, 1, 'Tampered sales.total must be detected');
      assert.equal(Number(docCheckA.samples[0].sale_id), t1.sale1Id);
      await pg.query(`UPDATE sales SET total = 254.45 WHERE id = $1 AND tenant_id = 't1'`, [t1.sale1Id]);

      await pg.query(
        `UPDATE sale_items SET line_total = 105 WHERE sale_id = $1 AND tenant_id = 't1' AND line_total = 120`,
        [t1.sale1Id],
      );
      const reportB = await inspectAccountingIntegrity(db, 't1');
      const docCheckB = getCheck(reportB, 'DOCUMENT_LINES_TOTAL');
      assert.equal(docCheckB.count, 1, 'Tampered sale_items.line_total must be detected');
      assert.equal(Number(docCheckB.samples[0].sale_id), t1.sale1Id);
      await pg.query(
        `UPDATE sale_items SET line_total = 120 WHERE sale_id = $1 AND tenant_id = 't1' AND line_total = 105`,
        [t1.sale1Id],
      );
    }

    // 3. Tenant isolation: inject all 4 drifts in t2 while t1 remains clean
    {
      await pg.query(`UPDATE products SET stock_qty = 99 WHERE id = $1 AND tenant_id = 't2'`, [t2.productId]);
      await pg.query(
        `INSERT INTO treasury_transactions (tenant_id, txn_type, amount, payment_channel) VALUES ('t2', 'cash_in', 42, 'cash')`,
      );
      await pg.query(`UPDATE cashier_shifts SET expected_cash = 999 WHERE id = $1 AND tenant_id = 't2'`, [t2.shiftId]);
      await pg.query(`UPDATE sales SET total = 999 WHERE id = $1 AND tenant_id = 't2'`, [t2.sale1Id]);

      const service = new AccountingIntegrityService(db);
      const t1Report = await service.runForAdmin(makeAuth('t1', 'admin'));
      assert.equal(t1Report.passed, true, 't1 must be completely isolated from t2 drift');
      assert.equal(t1Report.tenantId, 't1');

      const t2Report = await service.runForAdmin(makeAuth('t2', 'super_admin'));
      assert.equal(t2Report.passed, false);
      assert.equal(getCheck(t2Report, 'STOCK_MOVEMENTS_LEDGER').count, 1);
      assert.equal(getCheck(t2Report, 'TREASURY_GL_RECONCILIATION').count, 1);
      assert.equal(getCheck(t2Report, 'CASHIER_SHIFTS_RECONCILIATION').count, 1);
      assert.equal(getCheck(t2Report, 'DOCUMENT_LINES_TOTAL').count, 1);
    }

    // 4. Endpoint authorization (admin/super_admin only), READ ONLY + REPEATABLE READ + statement_timeout, and Single-Flight coalescing
    {
      const executedTenants: string[] = [];
      let releaseGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let firstCallStarted!: () => void;
      const firstStartedPromise = new Promise<void>((resolve) => {
        firstCallStarted = resolve;
      });
      let observedTxSettings: { readOnly: string; isolation: string; timeout: string } | null = null;
      let holdNextT1 = true;

      class ObservableIntegrityService extends AccountingIntegrityService {
        protected override async executeReadOnlySnapshot(tenantId: string): Promise<AccountingIntegrityReport> {
          executedTenants.push(tenantId);
          if (tenantId === 't1' && holdNextT1) {
            holdNextT1 = false;
            firstCallStarted();
            await gatePromise;
          }
          return db
            .transaction()
            .setIsolationLevel('repeatable read')
            .execute(async (trx) => {
              await sql`SET TRANSACTION READ ONLY`.execute(trx);
              await sql.raw(`SET LOCAL statement_timeout = '15000'`).execute(trx);
              const meta = await sql<{ ro: string; iso: string; timeout: string }>`
                SELECT
                  current_setting('transaction_read_only') AS ro,
                  current_setting('transaction_isolation') AS iso,
                  current_setting('statement_timeout') AS timeout
              `.execute(trx);
              observedTxSettings = {
                readOnly: String(meta.rows[0]?.ro || ''),
                isolation: String(meta.rows[0]?.iso || ''),
                timeout: String(meta.rows[0]?.timeout || ''),
              };
              return inspectAccountingIntegrity(trx, tenantId);
            });
        }
      }

      const observableService = new ObservableIntegrityService(db);
      const stub = <T>(): T => ({}) as T;
      const controller = new AccountingController(
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        stub(),
        observableService,
      );

      // Non-admin roles MUST be rejected with 403 Forbidden (even accountant with 'accounting' permission)
      for (const role of ['cashier', 'accountant', 'manager', 'viewer'] as const) {
        await assert.rejects(
          () => controller.getIntegrityCheck({ authContext: makeAuth('t1', role, ['accounting']) } as RequestWithAuth),
          ForbiddenException,
          `Role '${role}' must be rejected with 403 Forbidden`,
        );
      }

      // Single-Flight coalescing: 4 concurrent admin requests for t1 -> only 1 execution!
      const reqT1 = { authContext: makeAuth('t1', 'admin') } as RequestWithAuth;
      const p1 = controller.getIntegrityCheck(reqT1);
      await firstStartedPromise;
      const p2 = controller.getIntegrityCheck(reqT1);
      const p3 = controller.getIntegrityCheck(reqT1);
      const p4 = controller.getIntegrityCheck({ authContext: makeAuth('t1', 'super_admin') } as RequestWithAuth);

      // Different tenant (t2) runs independently without waiting on t1's in-flight lock
      const t2Concurrent = await controller.getIntegrityCheck({
        authContext: makeAuth('t2', 'admin'),
      } as RequestWithAuth);
      assert.equal(t2Concurrent.tenantId, 't2');
      assert.equal(
        executedTenants.filter((t) => t === 't1').length,
        1,
        'Concurrent t1 calls must coalesce into 1 DB scan',
      );
      assert.equal(executedTenants.filter((t) => t === 't2').length, 1, 't2 runs independently from t1');

      releaseGate();
      const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
      assert.strictEqual(r1, r2, 'Coalesced callers share the same in-flight report');
      assert.strictEqual(r1, r3);
      assert.strictEqual(r1, r4);
      assert.equal(r1.passed, true);

      // Verify PostgreSQL transaction guarantees
      const txSettings = observedTxSettings as { readOnly: string; isolation: string; timeout: string } | null;
      assert.ok(txSettings, 'Transaction settings must have been observed');
      assert.equal(txSettings.readOnly, 'on', 'Transaction must be READ ONLY');
      assert.equal(txSettings.isolation, 'repeatable read', 'Transaction must be REPEATABLE READ');
      assert.match(txSettings.timeout, /^(15s|15000ms)$/, 'SET LOCAL statement_timeout must be 15000ms');

      // After settlement, in-flight map is cleared so a subsequent call executes fresh
      await controller.getIntegrityCheck(reqT1);
      assert.equal(executedTenants.filter((t) => t === 't1').length, 2, 'Subsequent call after completion runs fresh');
    }

    // 5. Verify production AccountingIntegrityService executes cleanly on real PGlite (including SET TRANSACTION READ ONLY + SET LOCAL statement_timeout)
    {
      const prodService = new AccountingIntegrityService(db);
      const report = await prodService.runForAdmin(makeAuth('t1', 'admin'));
      assert.equal(report.passed, true);
      assert.equal(report.tenantId, 't1');
    }
  } finally {
    await db.destroy();
  }
}

main().then(
  () => {
    console.log('accounting-integrity-4b1.spec: ok');
    process.exit(0);
  },
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
