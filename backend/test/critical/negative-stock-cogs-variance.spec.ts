/*
 * Package 2 — Negative Stock COGS Variance (INV-NEGATIVE-STOCK-COGS-VARIANCE).
 *
 * Drives the REAL production engines & services on PGlite with ZERO duplicated
 * business math, verifying all 5 mandatory scenarios, GRN posting, landed-cost
 * stock-flow allocation, 3-decimal currency precision, and inspectAccountingIntegrity
 * (0 drift in INVENTORY_GL_VALUATION, POSTED_JOURNAL_BALANCE, JOURNAL_MONEY_VALID):
 *
 * 1. beforeQty = -5,  beforeCost = 0  <- buy 10 @ 100 => afterQty = +5, newCost = 100 (not 200), variance = +500, GL 1140 = 500.
 * 2. beforeQty = -5,  beforeCost = 80 <- buy 10 @ 100 => afterQty = +5, newCost = 100,           variance = +100, GL 1140 = 500.
 * 3. beforeQty = -5,  beforeCost = 0  <- buy  5 @ 100 => afterQty =  0, newCost = 100,           variance = +500, GL 1140 = 0.
 * 4. beforeQty = -10, beforeCost = 80 <- buy  5 @ 100 => afterQty = -5, newCost = 80  (not 60),  variance = +100, GL 1140 = -400.
 * 5. beforeQty = -5,  beforeCost = 80 <- buy  6 @ 50  => afterQty = +1, newCost = 50,            variance = -150, GL 1140 = +50.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import {
  computeWeightedReceiptValuation,
  weightedReceiptCost,
} from '../../src/modules/accounting/engines/inventory-valuation.engine';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { inspectAccountingIntegrity } from '../../src/modules/accounting/accounting-integrity';
import { PurchasesWriteCreateService } from '../../src/modules/purchases/services/purchases-write-create.service';
import { PurchasesFinanceService } from '../../src/modules/purchases/services/purchases-finance.service';
import { GoodsReceiptPostService } from '../../src/modules/purchases/services/goods-receipt-post.service';
import { PurchaseLandedCostsService } from '../../src/modules/purchases/services/purchase-landed-costs.service';
import { allocateReceiptCostByStockFlow } from '../../src/modules/purchases/engines/landed-cost-wac.engine';

const TENANT = 't-neg-var';
const ACCOUNT = 'a-neg-var';

const ADMIN_AUTH = {
  userId: 1,
  sessionId: 'spec-neg-var',
  username: 'admin',
  role: 'admin',
  permissions: ['purchases', 'inventory', 'accounting', 'canEditPrice', 'canDiscount'],
  tenantId: TENANT,
  accountId: ACCOUNT,
} as unknown as AuthContext;

async function createTestDb(currency = 'EGP'): Promise<{
  pg: InstanceType<typeof PGlite>;
  db: Kysely<Database>;
  posting: AccountingPostingService;
  purchaseCreator: PurchasesWriteCreateService;
  grnPoster: GoodsReceiptPostService;
  landedCosts: PurchaseLandedCostsService;
}> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY, name text, business_name text, owner_phone text);
    INSERT INTO tenants VALUES ('${TENANT}', 'NegVar Tenant', 'NegVar Tenant', NULL);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    INSERT INTO settings VALUES ('${TENANT}', 'currency', '"${currency}"'), ('${TENANT}', 'currentLocationId', '10');
    INSERT INTO currency_exchange_rates (tenant_id, currency_code, exchange_rate, is_base) VALUES ('${TENANT}', '${currency}', 1, true);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, account_id text, username text, default_branch_id bigint, role text, is_active boolean DEFAULT true);
    INSERT INTO users VALUES (1, '${TENANT}', '${ACCOUNT}', 'admin', 1, 'admin', true);
    CREATE TABLE user_branches (user_id bigint, branch_id bigint, tenant_id text);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, default_stock_location_id bigint, is_active boolean DEFAULT true);
    INSERT INTO branches VALUES (1, '${TENANT}', '${ACCOUNT}', 'Main', 10, true);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, location_type text, is_active boolean DEFAULT true);
    INSERT INTO stock_locations VALUES (10, '${TENANT}', '${ACCOUNT}', 1, 'Main WH', 'MAIN', 'internal_warehouse', true);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true);
    CREATE TABLE accounting_accounts (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text, name_en text,
      account_type text, account_group text, normal_balance text DEFAULT 'debit', is_active boolean DEFAULT true,
      is_system boolean DEFAULT true, is_tax boolean DEFAULT false, allow_manual_entries boolean DEFAULT true,
      is_control_account boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false,
      is_inventory boolean DEFAULT false, is_cash_bank boolean DEFAULT false, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW(),
      UNIQUE (tenant_id, code)
    );
    INSERT INTO accounting_accounts (id, tenant_id, account_id, code, name_ar, name_en, account_type, account_group, is_active, is_tax, is_receivable, is_payable, is_inventory, is_cash_bank) VALUES
      (1110, '${TENANT}', '${ACCOUNT}', '1110', 'الخزينة', 'Cash', 'asset', 'cash_bank', true, false, false, false, false, true),
      (1120, '${TENANT}', '${ACCOUNT}', '1120', 'البنك', 'Bank', 'asset', 'cash_bank', true, false, false, false, false, true),
      (1130, '${TENANT}', '${ACCOUNT}', '1130', 'العملاء', 'AR', 'asset', 'receivable', true, false, true, false, false, false),
      (1140, '${TENANT}', '${ACCOUNT}', '1140', 'المخزون', 'Inventory', 'asset', 'current_assets', true, false, false, false, true, false),
      (1150, '${TENANT}', '${ACCOUNT}', '1150', 'ضريبة مشتريات', 'Input VAT', 'asset', 'tax', true, true, false, false, false, false),
      (2110, '${TENANT}', '${ACCOUNT}', '2110', 'الموردون', 'AP', 'liability', 'payable', true, false, false, true, false, false),
      (2120, '${TENANT}', '${ACCOUNT}', '2120', 'ضريبة مبيعات', 'Output VAT', 'liability', 'tax', true, true, false, false, false, false),
      (2125, '${TENANT}', '${ACCOUNT}', '2125', 'بضاعة مستلمة غير مفوترة', 'GRNI', 'liability', 'current_liabilities', true, false, false, false, false, false),
      (2150, '${TENANT}', '${ACCOUNT}', '2150', 'دفعات مقدمة من العملاء', 'Customer Advances', 'liability', 'current_liabilities', true, false, false, false, false, false),
      (3100, '${TENANT}', '${ACCOUNT}', '3100', 'رأس المال', 'Capital', 'equity', 'equity', true, false, false, false, false, false),
      (4100, '${TENANT}', '${ACCOUNT}', '4100', 'المبيعات', 'Sales', 'revenue', 'income', true, false, false, false, false, false),
      (4300, '${TENANT}', '${ACCOUNT}', '4300', 'خصم مبيعات', 'Sales Discount', 'contra_revenue', 'income', true, false, false, false, false, false),
      (4400, '${TENANT}', '${ACCOUNT}', '4400', 'مردودات مبيعات', 'Sales Returns', 'contra_revenue', 'income', true, false, false, false, false, false),
      (5100, '${TENANT}', '${ACCOUNT}', '5100', 'تكلفة بضاعة مباعة', 'COGS', 'expense', 'cogs', true, false, false, false, false, false),
      (5190, '${TENANT}', '${ACCOUNT}', '5190', 'فروق سعر الشراء والمرتجعات', 'Purchase Price Variance', 'expense', 'cogs', true, false, false, false, false, false),
      (5200, '${TENANT}', '${ACCOUNT}', '5200', 'فروق تكلفة مخزون', 'Inventory Cost Variance', 'expense', 'cogs', true, false, false, false, false, false),
      (5300, '${TENANT}', '${ACCOUNT}', '5300', 'هالك وتالف مخزون', 'Damaged Inventory', 'expense', 'cogs', true, false, false, false, false, false),
      (6000, '${TENANT}', '${ACCOUNT}', '6000', 'المصروفات', 'Expenses', 'expense', 'operating_expenses', true, false, false, false, false, false),
      (6900, '${TENANT}', '${ACCOUNT}', '6900', 'مواد تشغيل مصروفة', 'Operating Materials', 'expense', 'operating_expenses', true, false, false, false, false, false),
      (7110, '${TENANT}', '${ACCOUNT}', '7110', 'زيادة الصندوق', 'Cash Over', 'revenue', 'income', true, false, false, false, false, false),
      (7210, '${TENANT}', '${ACCOUNT}', '7210', 'عجز الصندوق', 'Cash Short', 'expense', 'operating_expenses', true, false, false, false, false, false),
      (7290, '${TENANT}', '${ACCOUNT}', '7290', 'فروق التقريب المحاسبي', 'Rounding Differences', 'expense', 'operating_expenses', true, false, false, false, false, false);
    SELECT setval('accounting_accounts_id_seq', 9000);
    CREATE TABLE accounting_settings (
      id bigint PRIMARY KEY, tenant_id text, account_id text,
      cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint,
      supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint,
      sales_discount_account_id bigint, cogs_account_id bigint, purchase_account_id bigint,
      expenses_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint,
      manufacturing_overhead_account_id bigint, lock_date_all date, lock_date_non_adviser date,
      lock_date_tax date, updated_at timestamptz
    );
    INSERT INTO accounting_settings (
      id, tenant_id, account_id, cash_account_id, bank_account_id, customer_receivable_account_id,
      supplier_payable_account_id, inventory_account_id, sales_revenue_account_id, sales_discount_account_id,
      cogs_account_id, purchase_account_id, expenses_account_id, sales_tax_account_id, purchase_tax_account_id
    ) VALUES (1, '${TENANT}', '${ACCOUNT}', 1110, 1120, 1130, 2110, 1140, 4100, 4300, 5100, 5100, 6000, 2120, 1150);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, fiscal_year_id bigint, name text, period_number int, start_date date, end_date date, status text);
    CREATE TABLE accounting_cheques (id bigserial PRIMARY KEY, tenant_id text, status text, journal_entry_id bigint, posting_sequence int DEFAULT 1);
    CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text, source_id bigint, resolved_at timestamptz);
    CREATE TABLE journal_entries (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text UNIQUE, dedup_key text,
      entry_date timestamptz, description text, source_type text, source_id bigint, status text,
      branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz,
      reversal_of_entry_id bigint, reversed_by_entry_id bigint, cash_flow_category text, updated_at timestamptz
    );
    CREATE TABLE journal_entry_lines (
      id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint,
      cost_center_id bigint, description text, debit numeric, credit numeric,
      partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false
    );
    CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, is_active boolean DEFAULT true, credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
    CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, customer_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE suppliers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, balance numeric DEFAULT 0, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE supplier_bills (id bigserial PRIMARY KEY, tenant_id text, supplier_id bigint, doc_no text, supplier_invoice_no text, normalized_invoice_number text);
    INSERT INTO suppliers (id, tenant_id, account_id, name, balance, is_active) VALUES (1, '${TENANT}', '${ACCOUNT}', 'Supplier A', 0, true);
    CREATE TABLE supplier_ledger (id bigserial PRIMARY KEY, supplier_id bigint, entry_type text, amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, txn_type text, amount numeric, payment_channel text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
    CREATE TABLE products (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, item_type text DEFAULT 'product',
      item_kind text DEFAULT 'standard', style_code text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0,
      cost_price numeric(19,6) DEFAULT 0, retail_price numeric DEFAULT 0, wholesale_price numeric DEFAULT 0,
      default_location_id bigint DEFAULT 10, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE product_units (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, name text,
      multiplier numeric, is_base_unit boolean DEFAULT false);
    CREATE TABLE product_location_stock (
      id bigserial PRIMARY KEY, product_id bigint, branch_id bigint, location_id bigint,
      qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, tenant_id text, account_id text, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE stock_movements (
      id bigserial PRIMARY KEY, product_id bigint, branch_id bigint, location_id bigint,
      movement_type text, qty numeric, before_qty numeric, after_qty numeric,
      unit_cost numeric(19,6), total_cost numeric, reference_type text, reference_id bigint,
      reason text, note text, created_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE product_serials (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, serial_number text, status text);
    CREATE TABLE pharmacy_drugs (id bigserial PRIMARY KEY, tenant_id text, product_id bigint);
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, location_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, status text);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, product_id bigint, location_id bigint, batch_number text, expiry_date text, quantity numeric, unit_cost numeric, status text);
    CREATE TABLE sales (id bigserial PRIMARY KEY, tenant_id text, status text, total numeric, exchange_return_id bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE sale_items (id bigserial PRIMARY KEY, tenant_id text, sale_id bigint, qty numeric, cost_price numeric);
    CREATE TABLE return_documents (id bigserial PRIMARY KEY, tenant_id text, return_type text, total numeric, created_at timestamptz DEFAULT NOW());
    CREATE TABLE return_items (id bigserial PRIMARY KEY, tenant_id text, return_document_id bigint, qty numeric, cost_price numeric);
    CREATE TABLE purchases (
      id bigserial PRIMARY KEY, doc_no text, supplier_id bigint, payment_type text, subtotal numeric,
      discount numeric DEFAULT 0, tax_rate numeric DEFAULT 0, tax_amount numeric DEFAULT 0,
      prices_include_tax boolean DEFAULT false, total numeric, status text DEFAULT 'posted',
      lifecycle_status text DEFAULT 'posted', matched_status text DEFAULT 'matched', three_way_match_status text,
      supplier_invoice_no text, duplicate_override_reason text, duplicate_overridden_by bigint,
      note text, cancel_reason text, created_by bigint, branch_id bigint, location_id bigint, po_id bigint, grn_id bigint,
      required_date timestamptz, currency text, company_name text, contact_id bigint,
      shipping_address_id bigint, cost_center_id bigint, project_id bigint, import_project_id bigint,
      terms_template text, landed_cost_total numeric DEFAULT 0, landed_cost_allocation_method text,
      landed_cost_notes text, landed_cost_applied_at timestamptz,
      tenant_id text, account_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE purchase_items (
      id bigserial PRIMARY KEY, purchase_id bigint, product_id bigint, product_name text, qty numeric,
      unit_cost numeric(19,6), line_total numeric, unit_name text, unit_multiplier numeric DEFAULT 1,
      category_id bigint, location_id bigint, received_qty numeric DEFAULT 0, serials text,
      batch_number text, allocated_landed_cost numeric DEFAULT 0, landed_unit_cost numeric(19,6),
      grn_line_id bigint, grni_amount numeric, tenant_id text, account_id text
    );
    CREATE TABLE purchase_landed_costs (
      id bigserial PRIMARY KEY, tenant_id text, purchase_id bigint, cost_type text, description text,
      amount numeric, vendor_id bigint, allocation_method text, created_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE purchase_attachments (id bigserial PRIMARY KEY, purchase_id bigint, tenant_id text, account_id text, file_name text, file_url text, file_size bigint, file_type text);
    CREATE TABLE goods_receipt_notes (
      id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, purchase_order_id bigint,
      supplier_id bigint, branch_id bigint, location_id bigint, status text, received_at timestamptz,
      freight_amount numeric DEFAULT 0, pending_review boolean DEFAULT false, pending_review_reason text,
      grni_journal_entry_id bigint, updated_at timestamptz DEFAULT NOW()
    );
    CREATE TABLE goods_receipt_lines (
      id bigserial PRIMARY KEY, tenant_id text, grn_id bigint, purchase_order_item_id bigint,
      product_id bigint, accepted_qty numeric, unit_cost numeric(19,6), quarantine_location_id bigint,
      batch_number text, expiry_date text, allocated_landed_cost numeric DEFAULT 0, landed_unit_cost numeric(19,6)
    );
    CREATE TABLE purchase_orders (id bigserial PRIMARY KEY, tenant_id text, status text);
    CREATE TABLE purchase_order_items (id bigserial PRIMARY KEY, tenant_id text, purchase_order_id bigint, quantity numeric, received_quantity numeric);
  `);

  const foundation = new AccountingTenantFoundationService();
  const posting = new AccountingPostingService(foundation);
  const tx = new TransactionHelper();
  const audit = { log: async () => undefined, logWithExecutor: async () => undefined } as any;
  const financeService = new PurchasesFinanceService();
  const idempotency = {
    reserveOperation: async () => ({ status: 'new' }),
    commitOperation: async () => undefined,
    recordFailure: async () => undefined,
  } as any;

  const purchaseCreator = new PurchasesWriteCreateService({
    db,
    tx,
    audit,
    financeService,
    accountingPosting: posting,
    idempotency,
    buildPurchaseRepricingCandidate: () => ({}) as any,
    buildPurchaseRepricingInsights: () => null,
    hasPermission: () => true,
    buildPurchaseMutationResponse: async (purchaseId) => ({ ok: true, id: purchaseId }),
  });

  const grnPoster = new GoodsReceiptPostService({
    db,
    accountingPosting: posting,
    tenantPredicate: (_auth, alias) =>
      sql<boolean>`${alias ? sql.ref(`${alias}.tenant_id`) : sql.ref('tenant_id')} = ${TENANT}`,
    validateGrnFreight: (freight) => Number(freight || 0),
    getGoodsReceipt: async (grnId, _auth, externalTrx) => {
      const q = externalTrx || db;
      const header: any = await q
        .selectFrom('goods_receipt_notes')
        .selectAll()
        .where('id', '=', grnId)
        .executeTakeFirstOrThrow();
      const lines: any[] = await q.selectFrom('goods_receipt_lines').selectAll().where('grn_id', '=', grnId).execute();
      return {
        id: Number(header.id),
        docNo: header.doc_no,
        purchaseOrderId: header.purchase_order_id ? Number(header.purchase_order_id) : null,
        supplierId: Number(header.supplier_id || 0),
        branchId: header.branch_id ? Number(header.branch_id) : 1,
        locationId: Number(header.location_id || 10),
        status: header.status,
        receivedAt: header.received_at,
        freightAmount: Number(header.freight_amount || 0),
        lines: lines.map((l) => ({
          id: Number(l.id),
          purchaseOrderItemId: l.purchase_order_item_id ? Number(l.purchase_order_item_id) : null,
          productId: Number(l.product_id),
          acceptedQty: Number(l.accepted_qty),
          unitCost: Number(l.unit_cost),
          quarantineLocationId: l.quarantine_location_id ? Number(l.quarantine_location_id) : null,
          batchNumber: l.batch_number,
          expiryDate: l.expiry_date,
        })),
      };
    },
    resolveAccountByCode: async (trx, tenantId, _accountId, code) => {
      const row: any = await trx
        .selectFrom('accounting_accounts')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('code', '=', code)
        .executeTakeFirst();
      return row ? Number(row.id) : null;
    },
  });

  const landedCosts = new PurchaseLandedCostsService(db, posting);
  return { pg, db, posting, purchaseCreator, grnPoster, landedCosts };
}

async function seedOversoldProduct(
  db: Kysely<Database>,
  posting: AccountingPostingService,
  productId: number,
  name: string,
  beforeQty: number,
  beforeCost: number,
): Promise<void> {
  await db
    .insertInto('products')
    .values({
      id: productId,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name,
      stock_qty: beforeQty,
      reserved_qty: 0,
      cost_price: beforeCost,
      retail_price: 200,
      wholesale_price: 150,
      default_location_id: 10,
      is_active: true,
    } as any)
    .execute();
  await db
    .insertInto('product_location_stock')
    .values({
      product_id: productId,
      branch_id: 1,
      location_id: 10,
      qty: beforeQty,
      reserved_qty: 0,
      tenant_id: TENANT,
      account_id: ACCOUNT,
    } as any)
    .execute();
  await db
    .insertInto('stock_movements')
    .values({
      product_id: productId,
      branch_id: 1,
      location_id: 10,
      movement_type: 'sale',
      qty: beforeQty,
      before_qty: 0,
      after_qty: beforeQty,
      unit_cost: beforeCost,
      total_cost: Math.abs(beforeQty * beforeCost),
      reference_type: 'sale',
      reference_id: productId,
      reason: 'oversell_seed',
      note: 'Seed negative stock prior to replenishment',
      created_by: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
    } as any)
    .execute();

  // Seed matching initial GL 1140 = beforeQty * beforeCost (Dr 5100 COGS / Cr 1140 Inventory)
  const initialCogs = Math.abs(beforeQty * beforeCost);
  if (initialCogs > 0) {
    await db.transaction().execute(async (trx) => {
      await posting.postDomainJournal(trx, {
        sourceType: 'opening_balance',
        sourceId: productId,
        tenantId: TENANT,
        accountId: ACCOUNT,
        entryDate: new Date(),
        description: `Seed short-sale COGS for ${name}`,
        branchId: 1,
        locationId: 10,
        createdBy: 1,
        postedBy: 1,
        lines: [
          {
            accountId: 5100,
            description: 'Seed short-sale COGS',
            debit: initialCogs,
            credit: 0,
            partnerType: 'none',
            partnerId: null,
          },
          {
            accountId: 1140,
            description: 'Seed negative inventory',
            debit: 0,
            credit: initialCogs,
            partnerType: 'none',
            partnerId: null,
          },
        ],
      });
    });
  }
}

async function getGlAccountNet(db: Kysely<Database>, code: string): Promise<number> {
  const row = await sql<{ net: string }>`
    SELECT COALESCE(SUM(l.debit - l.credit), 0)::text AS net
    FROM journal_entry_lines l
    JOIN journal_entries j ON j.id = l.journal_entry_id AND j.tenant_id = l.tenant_id
    JOIN accounting_accounts a ON a.id = l.account_id AND a.tenant_id = l.tenant_id
    WHERE l.tenant_id = ${TENANT} AND j.status = 'posted' AND a.code = ${code}
  `.execute(db);
  return Number(row.rows[0]?.net || 0);
}

async function assertCleanIntegrity(db: Kysely<Database>, label: string): Promise<void> {
  const report = await inspectAccountingIntegrity(db, TENANT);
  const invCheck = report.checks.find((c) => c.code === 'INVENTORY_GL_VALUATION');
  assert.ok(invCheck, `${label}: INVENTORY_GL_VALUATION check exists`);
  assert.equal(
    invCheck.count,
    0,
    `${label}: INVENTORY_GL_VALUATION drift must be 0, got ${JSON.stringify(invCheck.samples)}`,
  );
  const balCheck = report.checks.find((c) => c.code === 'POSTED_JOURNAL_BALANCE');
  assert.equal(balCheck?.count, 0, `${label}: POSTED_JOURNAL_BALANCE must be 0`);
  const moneyCheck = report.checks.find((c) => c.code === 'JOURNAL_MONEY_VALID');
  assert.equal(moneyCheck?.count, 0, `${label}: JOURNAL_MONEY_VALID must be 0`);
  assert.equal(
    report.passed,
    true,
    `${label}: inspectAccountingIntegrity failed: ${JSON.stringify(report.checks.filter((c) => c.count > 0))}`,
  );
}

async function main(): Promise<void> {
  // =========================================================================
  // PART 1: Pure Engine Unit Tests — All 5 Mandatory Scenarios + Edge Cases
  // =========================================================================
  {
    // Scenario 1: beforeQty=-5, beforeCost=0 <- buy 10 @ 100
    const s1 = computeWeightedReceiptValuation(-5, 0, 10, 1000);
    assert.equal(s1.coveredShortfall, 5);
    assert.equal(s1.positiveQty, 5);
    assert.equal(s1.afterQty, 5);
    assert.equal(s1.newCost, 100);
    assert.equal(s1.cogsVariance, 500);
    assert.equal(weightedReceiptCost(-5, 0, 10, 1000), 100);

    // Scenario 2: beforeQty=-5, beforeCost=80 <- buy 10 @ 100
    const s2 = computeWeightedReceiptValuation(-5, 80, 10, 1000);
    assert.equal(s2.coveredShortfall, 5);
    assert.equal(s2.positiveQty, 5);
    assert.equal(s2.afterQty, 5);
    assert.equal(s2.newCost, 100);
    assert.equal(s2.cogsVariance, 100);

    // Scenario 3: beforeQty=-5, beforeCost=0 <- buy 5 @ 100 (exact zeroing)
    const s3 = computeWeightedReceiptValuation(-5, 0, 5, 500);
    assert.equal(s3.coveredShortfall, 5);
    assert.equal(s3.positiveQty, 0);
    assert.equal(s3.afterQty, 0);
    assert.equal(s3.newCost, 100);
    assert.equal(s3.cogsVariance, 500);

    // Scenario 4: beforeQty=-10, beforeCost=80 <- buy 5 @ 100 (partial recovery)
    const s4 = computeWeightedReceiptValuation(-10, 80, 5, 500);
    assert.equal(s4.coveredShortfall, 5);
    assert.equal(s4.positiveQty, 0);
    assert.equal(s4.afterQty, -5);
    assert.equal(s4.newCost, 80);
    assert.equal(s4.cogsVariance, 100);

    // Scenario 5: beforeQty=-5, beforeCost=80 <- buy 6 @ 50 (price drop)
    const s5 = computeWeightedReceiptValuation(-5, 80, 6, 300);
    assert.equal(s5.coveredShortfall, 5);
    assert.equal(s5.positiveQty, 1);
    assert.equal(s5.afterQty, 1);
    assert.equal(s5.newCost, 50);
    assert.equal(s5.cogsVariance, -150);

    // Same cost on negative pool -> zero variance, no unnecessary journal
    const sZeroVar = computeWeightedReceiptValuation(-5, 80, 10, 800);
    assert.equal(sZeroVar.newCost, 80);
    assert.equal(sZeroVar.cogsVariance, 0);
  }
  console.log('  Part 1: Pure engine 5 scenarios passed');

  // =========================================================================
  // PART 2: PGlite Integration — All 5 Scenarios via createPurchase + Integrity
  // =========================================================================
  const scenarios = [
    {
      id: 1,
      label: 'Scenario 1 (-5@0 + 10@100)',
      beforeQty: -5,
      beforeCost: 0,
      buyQty: 10,
      buyCost: 100,
      expectedAfterQty: 5,
      expectedNewCost: 100,
      expectedVariance: 500,
      expectedGl1140: 500,
    },
    {
      id: 2,
      label: 'Scenario 2 (-5@80 + 10@100)',
      beforeQty: -5,
      beforeCost: 80,
      buyQty: 10,
      buyCost: 100,
      expectedAfterQty: 5,
      expectedNewCost: 100,
      expectedVariance: 100,
      expectedGl1140: 500,
    },
    {
      id: 3,
      label: 'Scenario 3 (-5@0 + 5@100 exact zero)',
      beforeQty: -5,
      beforeCost: 0,
      buyQty: 5,
      buyCost: 100,
      expectedAfterQty: 0,
      expectedNewCost: 100,
      expectedVariance: 500,
      expectedGl1140: 0,
    },
    {
      id: 4,
      label: 'Scenario 4 (-10@80 + 5@100 partial)',
      beforeQty: -10,
      beforeCost: 80,
      buyQty: 5,
      buyCost: 100,
      expectedAfterQty: -5,
      expectedNewCost: 80,
      expectedVariance: 100,
      expectedGl1140: -400,
    },
    {
      id: 5,
      label: 'Scenario 5 (-5@80 + 6@50 price drop)',
      beforeQty: -5,
      beforeCost: 80,
      buyQty: 6,
      buyCost: 50,
      expectedAfterQty: 1,
      expectedNewCost: 50,
      expectedVariance: -150,
      expectedGl1140: 50,
    },
  ];

  for (const sc of scenarios) {
    const { db, posting, purchaseCreator } = await createTestDb('EGP');
    try {
      await seedOversoldProduct(db, posting, sc.id, sc.label, sc.beforeQty, sc.beforeCost);
      await purchaseCreator.createPurchase(
        {
          supplierId: 1,
          paymentType: 'credit',
          supplierInvoiceNo: `NEG-INV-${sc.id}`,
          confirmedDuplicateWarning: true,
          branchId: 1,
          locationId: 10,
          items: [{ productId: sc.id, qty: sc.buyQty, cost: sc.buyCost, locationId: 10 }],
        } as any,
        ADMIN_AUTH,
      );

      const prod = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', sc.id)
        .executeTakeFirstOrThrow();
      assert.equal(Number(prod.stock_qty), sc.expectedAfterQty, `${sc.label}: stock_qty`);
      assert.equal(Number(prod.cost_price), sc.expectedNewCost, `${sc.label}: cost_price`);

      const gl1140 = await getGlAccountNet(db, '1140');
      assert.equal(gl1140, sc.expectedGl1140, `${sc.label}: GL 1140`);

      const gl5190 = await getGlAccountNet(db, '5190');
      assert.equal(gl5190, sc.expectedVariance, `${sc.label}: GL 5190 COGS variance`);

      const varJournals = await db
        .selectFrom('journal_entries')
        .select(['id', 'source_type'])
        .where('tenant_id', '=', TENANT)
        .where('source_type', '=', 'negative_stock_cogs_variance')
        .execute();
      assert.equal(varJournals.length, 1, `${sc.label}: exactly 1 variance journal posted`);

      await assertCleanIntegrity(db, sc.label);
    } finally {
      await db.destroy();
    }
  }
  console.log('  Part 2: All 5 PGlite purchase scenarios + inspectAccountingIntegrity passed');

  // =========================================================================
  // PART 3: PGlite Integration — GRN Post (GoodsReceiptPostService) + Integrity
  // =========================================================================
  {
    const { db, posting, grnPoster } = await createTestDb('EGP');
    try {
      await seedOversoldProduct(db, posting, 50, 'GRN Oversold Item', -5, 80);
      await db
        .insertInto('goods_receipt_notes')
        .values({
          id: 500,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          doc_no: 'GRN-261214-0001',
          supplier_id: 1,
          branch_id: 1,
          location_id: 10,
          status: 'draft',
          received_at: new Date(),
          freight_amount: 0,
        } as any)
        .execute();
      await db
        .insertInto('goods_receipt_lines')
        .values({
          id: 501,
          tenant_id: TENANT,
          grn_id: 500,
          product_id: 50,
          accepted_qty: 6,
          unit_cost: 50,
        } as any)
        .execute();

      await grnPoster.postGoodsReceipt(500, ADMIN_AUTH);
      const prod = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 50)
        .executeTakeFirstOrThrow();
      assert.equal(Number(prod.stock_qty), 1);
      assert.equal(Number(prod.cost_price), 50);
      assert.equal(await getGlAccountNet(db, '1140'), 50);
      assert.equal(await getGlAccountNet(db, '5190'), -150);
      await assertCleanIntegrity(db, 'GRN negative-stock price drop');
    } finally {
      await db.destroy();
    }
  }
  console.log('  Part 3: GRN negative-stock COGS variance + inspectAccountingIntegrity passed');

  // =========================================================================
  // PART 4: Landed Cost Stock Flow (`allocateReceiptCostByStockFlow`) + PGlite
  // =========================================================================
  {
    // Pure engine: negative stock healed to positive (-5 -> +10 -> +5)
    const healed = allocateReceiptCostByStockFlow({
      currentStock: 5,
      movements: [{ id: 1, globalDelta: 10 }],
      receipts: [{ key: 1, movementId: 1, receivedQty: 10, allocatedCost: 100 }],
    });
    assert.deepEqual(healed.get(1), { inventory: 50, cogs: 50 });

    // Pure engine: negative stock healed + subsequent sale (-5 -> +10 -> -2 -> +3)
    const healedAndSold = allocateReceiptCostByStockFlow({
      currentStock: 3,
      movements: [
        { id: 1, globalDelta: 10 },
        { id: 2, globalDelta: -2 },
      ],
      receipts: [{ key: 2, movementId: 1, receivedQty: 10, allocatedCost: 100 }],
    });
    assert.deepEqual(healedAndSold.get(2), { inventory: 30, cogs: 70 });

    // Pure engine: negative stock exact zeroing (-5 -> +5 -> 0) -> 100% COGS
    const zeroed = allocateReceiptCostByStockFlow({
      currentStock: 0,
      movements: [{ id: 1, globalDelta: 5 }],
      receipts: [{ key: 3, movementId: 1, receivedQty: 5, allocatedCost: 100 }],
    });
    assert.deepEqual(zeroed.get(3), { inventory: 0, cogs: 100 });

    // Pure engine: partial recovery still negative (-10 -> +5 -> -5) -> 100% COGS
    const stillNeg = allocateReceiptCostByStockFlow({
      currentStock: -5,
      movements: [{ id: 1, globalDelta: 5 }],
      receipts: [{ key: 4, movementId: 1, receivedQty: 5, allocatedCost: 100 }],
    });
    assert.deepEqual(stillNeg.get(4), { inventory: 0, cogs: 100 });

    // PGlite integration: applyPurchaseLandedCosts on a purchase that healed -5 -> +5
    const { db, posting, purchaseCreator, landedCosts } = await createTestDb('EGP');
    try {
      await seedOversoldProduct(db, posting, 70, 'Landed Neg Item', -5, 80);
      const created: any = await purchaseCreator.createPurchase(
        {
          supplierId: 1,
          paymentType: 'credit',
          supplierInvoiceNo: 'NEG-INV-70',
          confirmedDuplicateWarning: true,
          branchId: 1,
          locationId: 10,
          items: [{ productId: 70, qty: 10, cost: 100, locationId: 10 }],
        } as any,
        ADMIN_AUTH,
      );
      await landedCosts.applyPurchaseLandedCosts(
        Number(created.id),
        {
          allocationMethod: 'value',
          costs: [{ costType: 'freight', description: 'Freight', amount: 100, vendorId: 1 }],
        } as any,
        ADMIN_AUTH,
      );
      const prod = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 70)
        .executeTakeFirstOrThrow();
      assert.equal(Number(prod.stock_qty), 5);
      // Only the 5 surviving units capitalize 50 (10/unit) -> cost_price = 110; the 5 oversold units expense 50 to COGS
      assert.equal(Number(prod.cost_price), 110);
      assert.equal(await getGlAccountNet(db, '1140'), 550);
      await assertCleanIntegrity(db, 'Post-receipt landed cost after negative stock recovery');
    } finally {
      await db.destroy();
    }
  }
  console.log('  Part 4: Landed cost after negative-stock receipt + inspectAccountingIntegrity passed');

  // =========================================================================
  // PART 5: 3-Decimal Currency (KWD) Precision & Penny Consistency
  // =========================================================================
  {
    const { db, posting, purchaseCreator } = await createTestDb('KWD');
    try {
      await seedOversoldProduct(db, posting, 90, 'KWD Item', -3, 1.25);
      await purchaseCreator.createPurchase(
        {
          supplierId: 1,
          paymentType: 'credit',
          supplierInvoiceNo: 'NEG-INV-90',
          confirmedDuplicateWarning: true,
          branchId: 1,
          locationId: 10,
          items: [{ productId: 90, qty: 5, cost: 1.375, locationId: 10 }],
        } as any,
        ADMIN_AUTH,
      );
      const prod = await db
        .selectFrom('products')
        .select(['stock_qty', 'cost_price'])
        .where('id', '=', 90)
        .executeTakeFirstOrThrow();
      assert.equal(Number(prod.stock_qty), 2);
      assert.equal(Number(prod.cost_price), 1.375);
      // variance = 3 * (1.375 - 1.25) = 0.375 KWD
      assert.equal(await getGlAccountNet(db, '5190'), 0.375);
      assert.equal(await getGlAccountNet(db, '1140'), 2.75);
      await assertCleanIntegrity(db, 'KWD 3-decimal negative-stock COGS variance');
    } finally {
      await db.destroy();
    }
  }
  console.log('  Part 5: 3-decimal KWD precision + inspectAccountingIntegrity passed');

  console.log('All Negative Stock COGS Variance tests passed!');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
