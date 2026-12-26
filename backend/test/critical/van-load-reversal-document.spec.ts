/*
 * INV-VAN-LOAD-REVERSAL-DOCUMENT (2026-12-26, owner live: a loaded
 * permit item could only be taken back through a long manual
 * transfer round-trip): a dispatched load permit is a posted
 * document — never edited or deleted. The supervisor returns a
 * quantity from the permit preview with quantity + supervisor
 * password only, and the server posts a NEW linked reversal
 * document (received stock_transfer van -> source warehouse)
 * with paired movements, a balanced unload journal keyed on the
 * reversal, trip loaded_amount reduced, and an audit row.
 *
 * Pins, on PGlite with the real service + accounting posting:
 * 1. Happy return: van stock down, warehouse stock up, reversal
 *    document + item + movements + journal + audit exist, permit
 *    row/approved_items byte-identical, loaded_amount reduced.
 * 2. Sold guard: returning more than is physically on the van
 *    refuses RETURN_QTY_EXCEEDS_VAN_STOCK, nothing moves.
 * 3. Permit cap: returning more than (loaded − prior reversals)
 *    refuses RETURN_QTY_EXCEEDS_PERMIT.
 * 4. Wrong supervisor password refuses MANAGER_AUTH_INVALID,
 *    nothing moves. Pending permit refuses
 *    REQUISITION_NOT_DISPATCHED.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import type { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { VanLoadReversalService } from '../../src/modules/delivery-reps/services/van-load-reversal.service';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';

const TENANT = 't1';
const ACCOUNT = 'a1';
const WH = 4;
const VAN = 7;
const REP = 101;
const P1 = 1;

const adminAuth: any = {
  userId: 1,
  sessionId: 'spec',
  username: 'admin',
  role: 'admin',
  permissions: ['accounting'],
  tenantId: TENANT,
  accountId: ACCOUNT,
};

async function makeDb(): Promise<Kysely<Database>> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const origDestroy = db.destroy.bind(db);
  (db as any).destroy = async () => {
    try {
      await origDestroy();
    } finally {
      try {
        await pg.close();
      } catch {
        /* already closed */
      }
    }
  };
  await pg.exec(`
    CREATE TABLE tenants (id text PRIMARY KEY);
    CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, role text, is_active boolean DEFAULT true, password_hash text, password_salt text);
    CREATE TABLE settings (tenant_id text, key text, value text);
    CREATE TABLE currency_exchange_rates (id bigserial PRIMARY KEY, tenant_id text, currency_code text, exchange_rate numeric, is_base boolean);
    CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, is_active boolean DEFAULT true, default_stock_location_id bigint);
    CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text);
    CREATE TABLE accounting_settings (id bigint PRIMARY KEY, tenant_id text, account_id text, cash_account_id bigint, bank_account_id bigint, customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint, sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint, sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint, expenses_account_id bigint, lock_date_all date, lock_date_non_adviser date, lock_date_tax date, updated_at timestamptz);
    CREATE TABLE accounting_accounts (id bigserial PRIMARY KEY, tenant_id text, account_id text, code text, name_ar text, name_en text, account_type text, parent_id bigint, normal_balance text, is_active boolean, is_system boolean DEFAULT false, is_tax boolean, account_group text, is_control_account boolean DEFAULT false, is_cash_bank boolean DEFAULT false, is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false, allow_manual_entries boolean DEFAULT true, description_ar text, sort_order int);
    CREATE UNIQUE INDEX uq_accounting_accounts_tenant_code ON accounting_accounts(tenant_id, code);
    CREATE TABLE accounting_fiscal_periods (id bigserial PRIMARY KEY, tenant_id text, status text, name text, period_number int, start_date date, end_date date);
    CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text, closing_entry_id bigint);
    CREATE TABLE cost_centers (id bigint PRIMARY KEY, tenant_id text, code text, name text);
    CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text, dedup_key text, entry_date date, description text, source_type text, source_id bigint, status text, branch_id bigint, location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz, cancel_reason text, cash_flow_category text, updated_at timestamptz);
    CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, tenant_id text, journal_entry_id bigint, account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric, partner_type text, partner_id bigint, branch_id bigint, location_id bigint, is_reconciled boolean DEFAULT false);
    CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, name_en text, barcode text, supplier_id bigint, category_id bigint, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, is_active boolean DEFAULT true, default_location_id bigint, metadata text, updated_at timestamptz);
    CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
    CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric DEFAULT 0, before_qty numeric DEFAULT 0, after_qty numeric DEFAULT 0, unit_cost numeric DEFAULT 0, total_cost numeric DEFAULT 0, reason text, note text, reference_type text, reference_id bigint, branch_id bigint, location_id bigint, created_by bigint, created_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_transfers (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, from_location_id bigint, to_location_id bigint, from_branch_id bigint, to_branch_id bigint, status text, note text, recipient_name text, carrier_employee_id bigint, carrier_name text, in_transit_alerted_at timestamptz, created_by bigint, received_by bigint, cancelled_by bigint, received_at timestamptz, cancelled_at timestamptz, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE stock_transfer_items (id bigserial PRIMARY KEY, tenant_id text, account_id text, transfer_id bigint, product_id bigint, product_name text, qty numeric, dispatched_qty numeric, received_qty numeric, variance_qty numeric, variance_reason text, serial_tracking jsonb, batch_tracking jsonb);
    CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, full_name text, phone text, vehicle_plate text, van_location_id bigint, employee_id bigint, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, updated_at timestamptz DEFAULT NOW());
    CREATE TABLE van_sales_trips (id bigserial PRIMARY KEY, tenant_id text, account_id text, rep_id bigint, vehicle_id bigint, van_location_id bigint, source_warehouse_id bigint, status text, settlement_status text, business_day date, loaded_amount numeric DEFAULT 0, notes text, opened_at timestamptz, updated_at timestamptz);
    CREATE TABLE van_load_requisitions (id bigserial PRIMARY KEY, tenant_id text, account_id text, doc_no text, rep_id bigint, source_warehouse_id bigint, status text, requested_items text, approved_items text, notes text, customer_id bigint, rejection_reason text, trip_id bigint, reviewed_by bigint, reviewed_at timestamptz, client_tx_id text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
    CREATE TABLE pharmacy_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, drug_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, location_id bigint, status text, unit_cost numeric DEFAULT 0, supplier_name text, updated_at timestamptz);
    CREATE TABLE inventory_batches (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, batch_number text, expiry_date text, quantity numeric DEFAULT 0, location_id bigint, status text, unit_cost numeric DEFAULT 0, supplier_name text, updated_at timestamptz);
    CREATE TABLE audit_logs (id bigserial PRIMARY KEY, tenant_id text, account_id text, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, created_at timestamptz DEFAULT NOW());
  `);
  return db;
}

async function seed(db: Kysely<Database>): Promise<void> {
  const anyDb = db as any;
  await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
  await anyDb.insertInto('settings').values({ tenant_id: TENANT, key: 'currency', value: 'EGP' }).execute();
  await anyDb
    .insertInto('currency_exchange_rates')
    .values({ tenant_id: TENANT, currency_code: 'EGP', exchange_rate: 1, is_base: true })
    .execute();
  const record = await createPasswordRecord('supervisor-pass-1');
  await anyDb
    .insertInto('users')
    .values({
      id: 1,
      tenant_id: TENANT,
      username: 'admin',
      role: 'admin',
      is_active: true,
      password_hash: record.hash,
      password_salt: record.salt || '',
    })
    .execute();
  await anyDb.insertInto('branches').values({ id: 1, tenant_id: TENANT, name: 'Main', is_active: true }).execute();
  for (const [id, code, type] of [
    [1110, '1110', 'asset'],
    [1130, '1130', 'asset'],
    [1140, '1140', 'asset'],
    [4100, '4100', 'revenue'],
    [5100, '5100', 'expense'],
  ] as const) {
    await anyDb
      .insertInto('accounting_accounts')
      .values({ id, tenant_id: TENANT, code, name_ar: code, account_type: type, is_active: true, is_tax: false })
      .execute();
  }
  await anyDb
    .insertInto('accounting_settings')
    .values({
      id: 1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      cash_account_id: 1110,
      customer_receivable_account_id: 1130,
      inventory_account_id: 1140,
      sales_revenue_account_id: 4100,
      cogs_account_id: 5100,
    })
    .execute();
  await anyDb
    .insertInto('stock_locations')
    .values([
      {
        id: WH,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Warehouse',
        code: 'WH',
        is_active: true,
        location_type: 'branch_stock',
      },
      {
        id: VAN,
        tenant_id: TENANT,
        account_id: ACCOUNT,
        branch_id: 1,
        name: 'Van',
        code: 'VAN',
        is_active: true,
        location_type: 'van_stock',
      },
    ])
    .execute();
  await anyDb
    .insertInto('delivery_representatives')
    .values({ id: REP, tenant_id: TENANT, account_id: ACCOUNT, name: 'Rep', van_location_id: VAN, is_van_rep: true })
    .execute();
  await anyDb
    .insertInto('products')
    .values({
      id: P1,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      name: 'Item One',
      cost_price: 10,
      retail_price: 20,
      stock_qty: 100,
      reserved_qty: 0,
      is_active: true,
    })
    .execute();
  // 90 in warehouse + 10 loaded on the van by the dispatched permit.
  await anyDb
    .insertInto('product_location_stock')
    .values([
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: P1,
        branch_id: 1,
        location_id: WH,
        qty: 90,
        reserved_qty: 0,
      },
      {
        tenant_id: TENANT,
        account_id: ACCOUNT,
        product_id: P1,
        branch_id: 1,
        location_id: VAN,
        qty: 10,
        reserved_qty: 0,
      },
    ])
    .execute();
  await anyDb
    .insertInto('van_sales_trips')
    .values({
      id: 55,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      rep_id: REP,
      van_location_id: VAN,
      source_warehouse_id: WH,
      status: 'open',
      settlement_status: null,
      loaded_amount: 200,
    })
    .execute();
  const items = JSON.stringify([{ productId: P1, qty: 10, sourceWarehouseId: WH }]);
  await anyDb
    .insertInto('van_load_requisitions')
    .values({
      id: 77,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: 'REQ-261226-0001',
      rep_id: REP,
      source_warehouse_id: WH,
      status: 'dispatched',
      requested_items: items,
      approved_items: items,
      trip_id: 55,
    })
    .execute();
  await anyDb
    .insertInto('van_load_requisitions')
    .values({
      id: 78,
      tenant_id: TENANT,
      account_id: ACCOUNT,
      doc_no: 'REQ-261226-0002',
      rep_id: REP,
      source_warehouse_id: WH,
      status: 'pending',
      requested_items: items,
      approved_items: items,
      trip_id: null,
    })
    .execute();
}

async function expectCode(promise: Promise<unknown>, code: string, label: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err.code, code, `${label}: expected ${code}, got ${err.code} (${err.message})`);
    return;
  }
  assert.fail(`${label}: expected ${code}, but the call succeeded`);
}

async function locationQty(db: any, loc: number): Promise<number> {
  const row = await db
    .selectFrom('product_location_stock')
    .select('qty')
    .where('product_id', '=', P1)
    .where('location_id', '=', loc)
    .where('tenant_id', '=', TENANT)
    .executeTakeFirst();
  return Number(row?.qty || 0);
}

async function main(): Promise<void> {
  const db = await makeDb();
  const anyDb = db as any;
  try {
    await seed(db);
    const accounting = new AccountingPostingService(new AccountingTenantFoundationService());
    const auditCalls: any[] = [];
    const auditStub: any = {
      logWithExecutor: async (_trx: any, action: string, details: string, actor: any, opts: any) => {
        auditCalls.push({ action, details, actor, opts });
      },
    };
    const service = new VanLoadReversalService(db, auditStub, accounting);
    const permitBefore = await anyDb
      .selectFrom('van_load_requisitions')
      .selectAll()
      .where('id', '=', 77)
      .executeTakeFirst();

    // Wrong supervisor password: refused, nothing moves.
    await expectCode(
      service.returnDispatchedLoadItem(
        TENANT,
        ACCOUNT,
        77,
        { productId: P1, qty: 4, supervisorPassword: 'wrong-pass-9' },
        adminAuth,
      ),
      'MANAGER_AUTH_INVALID',
      'wrong supervisor password',
    );
    assert.equal(await locationQty(anyDb, VAN), 10);
    assert.equal(await locationQty(anyDb, WH), 90);

    // Pending permit: refused (edit before dispatch instead).
    await expectCode(
      service.returnDispatchedLoadItem(
        TENANT,
        ACCOUNT,
        78,
        { productId: P1, qty: 1, supervisorPassword: 'supervisor-pass-1' },
        adminAuth,
      ),
      'REQUISITION_NOT_DISPATCHED',
      'pending permit',
    );

    // Happy return of 4: linked reversal document, stock back,
    // journal balanced, loaded_amount 200 -> 120, permit untouched.
    const res: any = await service.returnDispatchedLoadItem(
      TENANT,
      ACCOUNT,
      77,
      { productId: P1, qty: 4, supervisorPassword: 'supervisor-pass-1' },
      adminAuth,
    );
    assert.equal(res.ok, true);
    assert.equal(res.returnedQty, 4);
    assert.equal(res.remainingOnPermit, 6);
    assert.equal(res.documents.length, 1);
    assert.match(res.documents[0].docNo, /^VLR-/);
    assert.equal(await locationQty(anyDb, VAN), 6);
    assert.equal(await locationQty(anyDb, WH), 94);

    const transfer = await anyDb
      .selectFrom('stock_transfers')
      .selectAll()
      .where('id', '=', res.documents[0].transferId)
      .executeTakeFirst();
    assert.equal(transfer.status, 'received');
    assert.equal(Number(transfer.from_location_id), VAN);
    assert.equal(Number(transfer.to_location_id), WH);
    assert.ok(String(transfer.note).includes('REQ-261226-0001'), 'reversal note names the permit');
    const transferItems = await anyDb
      .selectFrom('stock_transfer_items')
      .selectAll()
      .where('transfer_id', '=', res.documents[0].transferId)
      .execute();
    assert.equal(transferItems.length, 1);
    assert.equal(Number(transferItems[0].qty), 4);

    const movements = await anyDb
      .selectFrom('stock_movements')
      .selectAll()
      .where('reference_type', '=', 'transfer')
      .where('reference_id', '=', res.documents[0].transferId)
      .execute();
    assert.equal(movements.length, 2, 'paired out/in movements');

    const legs = await anyDb
      .selectFrom('journal_entry_lines as l')
      .innerJoin('journal_entries as e', 'e.id', 'l.journal_entry_id')
      .select(['l.debit', 'l.credit', 'l.location_id as locationId'])
      .where('e.tenant_id', '=', TENANT)
      .where('e.source_type', '=', 'van_load_reversal')
      .where('e.source_id', '=', res.documents[0].transferId)
      .execute();
    assert.equal(legs.length, 2, 'balanced unload journal');
    const debit = legs.reduce((sum: number, l: any) => sum + Number(l.debit), 0);
    const credit = legs.reduce((sum: number, l: any) => sum + Number(l.credit), 0);
    assert.equal(debit, 40);
    assert.equal(credit, 40);
    assert.equal(Number(legs.find((l: any) => Number(l.debit) > 0).locationId), WH);
    assert.equal(Number(legs.find((l: any) => Number(l.credit) > 0).locationId), VAN);

    const trip = await anyDb.selectFrom('van_sales_trips').selectAll().where('id', '=', 55).executeTakeFirst();
    assert.equal(Number(trip.loaded_amount), 120, 'loaded_amount reduced by returned retail value');

    const permitAfter = await anyDb
      .selectFrom('van_load_requisitions')
      .selectAll()
      .where('id', '=', 77)
      .executeTakeFirst();
    assert.equal(permitAfter.approved_items, permitBefore.approved_items, 'permit items never edited');
    assert.equal(permitAfter.status, 'dispatched');
    assert.equal(auditCalls.length, 1);
    assert.equal(auditCalls[0].opts.eventCode, 'VAN_LOAD_ITEM_RETURNED');

    // Permit cap: 6 remain on the permit, returning 7 refuses.
    await expectCode(
      service.returnDispatchedLoadItem(
        TENANT,
        ACCOUNT,
        77,
        { productId: P1, qty: 7, supervisorPassword: 'supervisor-pass-1' },
        adminAuth,
      ),
      'RETURN_QTY_EXCEEDS_PERMIT',
      'permit cap',
    );

    // Sold guard: 3 of the remaining 6 sell off the van, so only 3
    // are physically there; returning 4 refuses, nothing moves.
    await anyDb
      .updateTable('product_location_stock')
      .set({ qty: 3 })
      .where('product_id', '=', P1)
      .where('location_id', '=', VAN)
      .where('tenant_id', '=', TENANT)
      .execute();
    await expectCode(
      service.returnDispatchedLoadItem(
        TENANT,
        ACCOUNT,
        77,
        { productId: P1, qty: 4, supervisorPassword: 'supervisor-pass-1' },
        adminAuth,
      ),
      'RETURN_QTY_EXCEEDS_VAN_STOCK',
      'sold guard',
    );
    assert.equal(await locationQty(anyDb, VAN), 3);
    assert.equal(await locationQty(anyDb, WH), 94);

    console.log('van-load-reversal-document: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
