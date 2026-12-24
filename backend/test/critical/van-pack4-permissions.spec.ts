/*
 * Van Package 4 slice B: permissions (P1-08..10 / P1-43..47 + rep
 * branch). Drives the REAL services/helpers on PGlite:
 * - Credit terms + rep assignment need explicit server permission on
 *   back-office customer create/update; a cashier's cash customer
 *   stays free; credit_days clamps 0..365; a metadata-less update
 *   never wipes metadata; supervisor assignment validates rep ids in
 *   tenant; a restricted rep needs can_add_customers and is stamped
 *   as himself whatever the payload claims.
 * - Driver create: injected metadata cannot override assignment /
 *   created_by / credit_days; a phone-normalized match on another
 *   rep's customer refuses instead of silently auto-assigning.
 * - Overdue: sale_credit debits aged FIFO minus collections/returns,
 *   split + partial included, one helper for gate and statement;
 *   the over-limit amount is reported on the overdue branch too, so
 *   an overdue PIN cannot waive can_sell_over_credit_limit.
 * - Branch NULL = central scope needing canManageBranchStock on top
 *   of assigned branches; zero-branch restricted sees nothing in
 *   locations/stocks/movements/bins; no-location adjustment is
 *   scope-checked.
 * - Rep identity: pinCode/phone/permissions/branchId changes need
 *   deliveryRepsAdmin, discount flags admin only, phone preserved on
 *   absence, duplicate rep phone refuses, login-linked phone warns,
 *   audit names changed fields.
 * - Branch grants subset/self/default; settings cannot convert
 *   van_stock; reordering FK + branch scope; rep branch load scope
 *   (bound enforced, NULL bound by executing user), branch-aware
 *   default warehouse + driver list.
 * Teardown is db.destroy() only.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuditService } from '../../src/core/audit/audit.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { CustomerCrudSlice } from '../../src/modules/partners/partners/customer-crud.slice';
import { generatePhoneSearchVariants } from '../../src/core/utils/phone-utils';
import { computeCustomerOverdueFromLedger } from '../../src/common/utils/customer-overdue-ledger.util';
import { branchRowVisible } from '../../src/common/utils/branch-scope-predicate.util';
import { evaluateCreditLimitCheck } from '../../src/modules/delivery-reps/van-trip-reconciliation/evaluate-credit-limit-check.slice';
import { VanExpensesPackagingCustomersService } from '../../src/modules/delivery-reps/services/van-expenses-packaging-customers.service';
import { assertCustomerPhoneIsNotRepPhone } from '../../src/common/utils/rep-linked-user.util';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DeliveryRepsAdminService } from '../../src/modules/delivery-reps/delivery-reps-admin.service';
import { InventoryScopeService } from '../../src/modules/inventory/services/inventory-scope.service';
import { InventoryCountService } from '../../src/modules/inventory/services/inventory-count.service';
import { InventoryAdjustmentService } from '../../src/modules/inventory/services/inventory-adjustment.service';
import { WarehouseBinsService } from '../../src/modules/inventory/services/warehouse-bins.service';
import { ReorderingRulesService } from '../../src/modules/inventory/services/reordering-rules.service';
import { SettingsLocationsAdmin } from '../../src/modules/settings/settings/settings-locations-admin';
import { UsersService } from '../../src/modules/users/users.service';
import {
  assertVanLoadBranchScope,
  getDriverWarehouses,
  resolveDefaultVanLoadWarehouseId,
} from '../../src/modules/delivery-reps/services/van-requisitions-driver-warehouses.helper';

const TENANT = 't-pack4-perm';
const ACCOUNT = 'a-pack4-perm';

function auth(userId: number, role: string, permissions: string[]): AuthContext {
  return {
    userId,
    sessionId: 'spec',
    username: `user-${userId}`,
    role,
    permissions,
    tenantId: TENANT,
    accountId: ACCOUNT,
  } as unknown as AuthContext;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function main(): Promise<void> {
  // ---- pure: overdue FIFO + clamp + split/partial ----
  {
    const now = new Date('2026-12-18T12:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    const entries = [
      // split credit leg 60 days ago, full credit 40 days ago
      { id: 1, entry_type: 'sale_credit', amount: 100, created_at: new Date(now.getTime() - 60 * day) },
      { id: 2, entry_type: 'sale_credit', amount: 50, created_at: new Date(now.getTime() - 40 * day) },
      // partial collection 30 + return 20 relieve the oldest first
      { id: 3, entry_type: 'customer_collection', amount: -30, created_at: new Date(now.getTime() - 10 * day) },
      { id: 4, entry_type: 'return', amount: -20, created_at: new Date(now.getTime() - 5 * day) },
      // fresh credit not overdue
      { id: 5, entry_type: 'sale_credit', amount: 25, created_at: new Date(now.getTime() - 2 * day) },
    ];
    const res = computeCustomerOverdueFromLedger(entries as any, 30, now);
    assert.equal(res.hasOverdueInvoices, true);
    assert.equal(res.overdueCount, 2);
    assert.equal(res.totalOverdueAmount, 100); // (100-50) + 50
    assert.equal(res.oldestOverdueDays, 60);
    // clamp: 999 -> 365, so nothing is overdue; negative -> 0
    assert.equal(computeCustomerOverdueFromLedger(entries as any, 999, now).allowedCreditDays, 365);
    assert.equal(computeCustomerOverdueFromLedger(entries as any, 999, now).hasOverdueInvoices, false);
    assert.equal(computeCustomerOverdueFromLedger(entries as any, -5, now).allowedCreditDays, 0);
  }

  // ---- pure: overdue branch still reports the limit overrun ----
  {
    const res = evaluateCreditLimitCheck({
      currentBalance: 900,
      creditLimit: 1000,
      requestedCreditAmount: 300,
      isCreditBlocked: false,
      hasOverdueInvoices: true,
      moneyDigits: 2,
    } as any);
    assert.equal(res.allowed, false);
    assert.equal(res.exceededAmount, 200);
  }

  // ---- pure: central predicate matrix ----
  {
    const cashier = { role: 'cashier', permissions: [] as string[] };
    const central = { role: 'cashier', permissions: ['canManageBranchStock'] };
    assert.equal(branchRowVisible(cashier, [1], 1), true);
    assert.equal(branchRowVisible(cashier, [1], 2), false);
    assert.equal(branchRowVisible(cashier, [1], null), false);
    assert.equal(branchRowVisible(central, [1], null), true);
    assert.equal(branchRowVisible(central, [], null), false); // zero branches = nothing
    assert.equal(branchRowVisible(central, [], 1), false);
    assert.equal(branchRowVisible({ role: 'admin', permissions: [] }, [], null), true);
  }

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const anyDb = db as any;
  try {
    await pg.exec(`
      CREATE TABLE tenants (id text PRIMARY KEY, plan_id text, status text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, account_id text, username text, phone text, role text, permissions_json text DEFAULT '[]', default_branch_id bigint, is_active boolean DEFAULT true, password_hash text DEFAULT '', password_salt text DEFAULT '', display_name text DEFAULT '', must_change_password boolean DEFAULT false, failed_login_count int DEFAULT 0, locked_until timestamptz, last_login_at timestamptz, created_at timestamptz DEFAULT NOW());
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, code text, is_active boolean DEFAULT true, default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, account_id text, branch_id bigint, name text, code text, is_active boolean DEFAULT true, location_type text, created_at timestamptz DEFAULT NOW(), updated_at timestamptz);
      CREATE TABLE customers (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, address text, balance numeric DEFAULT 0, credit_limit numeric DEFAULT 0, customer_type text, price_list_id bigint, store_credit_balance numeric DEFAULT 0, company_name text, tax_number text, metadata text, is_active boolean DEFAULT true, is_credit_blocked boolean DEFAULT false, updated_at timestamptz);
      CREATE TABLE customer_ledger (id bigserial PRIMARY KEY, tenant_id text, account_id text, customer_id bigint, entry_type text, amount numeric, balance_after numeric, created_at timestamptz DEFAULT NOW());
      CREATE TABLE delivery_representatives (id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text, full_name text, national_id text, address text, vehicle_plate text, pin_hash text, pin_salt text, rep_type text, is_van_rep boolean DEFAULT false, is_active boolean DEFAULT true, branch_id bigint, van_location_id bigint, max_cash_custody_limit numeric, permissions jsonb, metadata jsonb, updated_at timestamptz DEFAULT NOW());
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text, target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE products (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, barcode text, stock_qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, cost_price numeric DEFAULT 0, retail_price numeric DEFAULT 0, is_active boolean DEFAULT true, supplier_id bigint, category_id bigint, updated_at timestamptz);
      CREATE TABLE suppliers (id bigint PRIMARY KEY, tenant_id text, name text, phone text);
      CREATE TABLE product_location_stock (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, branch_id bigint, location_id bigint, qty numeric DEFAULT 0, reserved_qty numeric DEFAULT 0, updated_at timestamptz);
      CREATE TABLE stock_movements (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, movement_type text, qty numeric, before_qty numeric, after_qty numeric, reason text, note text, branch_id bigint, location_id bigint, created_by bigint, reference_type text, reference_id bigint, created_at timestamptz DEFAULT NOW());
      CREATE TABLE stock_transfers (id bigint PRIMARY KEY, tenant_id text, from_branch_id bigint, to_branch_id bigint, status text);
      CREATE TABLE warehouse_bins (id bigint PRIMARY KEY, tenant_id text, location_id bigint, code text, barcode text, aisle text, rack text, shelf text, bin text, capacity numeric, is_active boolean DEFAULT true, notes text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE product_bin_allocations (id bigserial PRIMARY KEY, tenant_id text, bin_id bigint, product_id bigint, quantity numeric DEFAULT 0);
      CREATE TABLE reordering_rules (id bigserial PRIMARY KEY, tenant_id text, account_id text, product_id bigint, warehouse_id bigint, branch_id bigint, min_qty numeric, max_qty numeric, qty_multiple numeric DEFAULT 1, preferred_supplier_id bigint, action_mode text, is_active boolean DEFAULT true, notes text, created_by bigint, last_run_at timestamptz, last_trigger_status text, last_generated_po_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE purchase_orders (id bigint PRIMARY KEY, tenant_id text, status text, warehouse_id bigint);
      CREATE TABLE purchase_order_items (id bigint PRIMARY KEY, tenant_id text, purchase_order_id bigint, product_id bigint, qty numeric, quantity numeric DEFAULT 0, received_quantity numeric DEFAULT 0);
      CREATE TABLE van_sales_trips (id bigint PRIMARY KEY, tenant_id text, rep_id bigint, source_warehouse_id bigint, van_location_id bigint, status text);
      CREATE TABLE van_load_requisitions (id bigint PRIMARY KEY, tenant_id text, rep_id bigint, source_warehouse_id bigint, status text);
      CREATE TABLE sessions (id text PRIMARY KEY, user_id bigint, tenant_id text);
      CREATE TABLE fleet_vehicles (id bigint PRIMARY KEY, tenant_id text, assigned_rep_id bigint, van_location_id bigint, plate_number text);
      CREATE TABLE fleet_vehicle_drivers (id bigint PRIMARY KEY, tenant_id text, rep_id bigint, vehicle_id bigint, van_location_id bigint, shift_name text, is_active boolean DEFAULT true);
    `);
    await anyDb.insertInto('tenants').values({ id: TENANT }).execute();
    await anyDb
      .insertInto('branches')
      .values([
        { id: 1, tenant_id: TENANT, name: 'فرع أ' },
        { id: 2, tenant_id: TENANT, name: 'فرع ب' },
      ])
      .execute();
    await anyDb
      .insertInto('stock_locations')
      .values([
        {
          id: 10,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          branch_id: 1,
          name: 'مخزن فرع أ',
          location_type: 'branch_stock',
        },
        {
          id: 11,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          branch_id: 2,
          name: 'مخزن فرع ب',
          location_type: 'branch_stock',
        },
        {
          id: 12,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          branch_id: null,
          name: 'المخزن المركزي',
          location_type: 'internal_warehouse',
        },
        { id: 13, tenant_id: TENANT, account_id: ACCOUNT, branch_id: 1, name: 'فان مندوب', location_type: 'van_stock' },
      ])
      .execute();
    // users: 1 admin, 2 cashier branch1, 3 cashier branch1+central, 4 cashier zero-branch+central,
    // 5 accounting, 6 supervisor deliveryRepsAdmin, 7 rep-linked (phone = rep 7), 8 rep-linked blocked
    await anyDb
      .insertInto('users')
      .values([
        { id: 1, tenant_id: TENANT, account_id: ACCOUNT, username: 'admin', role: 'admin', permissions_json: '[]' },
        {
          id: 2,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: 'cashier2',
          role: 'cashier',
          permissions_json: '["customers","inventory","canAdjustInventory"]',
        },
        {
          id: 3,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: 'cashier3',
          role: 'cashier',
          permissions_json: '["customers","inventory","canManageBranchStock"]',
        },
        {
          id: 4,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: 'cashier4',
          role: 'cashier',
          permissions_json: '["customers","inventory","canManageBranchStock"]',
        },
        {
          id: 5,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: 'acct5',
          role: 'cashier',
          permissions_json: '["customers","accounting"]',
        },
        {
          id: 6,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: 'sup6',
          role: 'cashier',
          permissions_json: '["deliveryReps","deliveryRepsAdmin"]',
        },
        {
          id: 7,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: '01011111111',
          phone: '01011111111',
          role: 'cashier',
          permissions_json: '["customers"]',
        },
        {
          id: 8,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: '01022222222',
          phone: '01022222222',
          role: 'cashier',
          permissions_json: '["customers"]',
        },
        {
          id: 9,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          username: '01066666666',
          phone: '01066666666',
          role: 'cashier',
          permissions_json: '["customers"]',
        },
      ])
      .execute();
    await anyDb
      .insertInto('user_branches')
      .values([
        { tenant_id: TENANT, user_id: 2, branch_id: 1 },
        { tenant_id: TENANT, user_id: 3, branch_id: 1 },
      ])
      .execute();
    await anyDb
      .insertInto('delivery_representatives')
      .values([
        {
          id: 7,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'مندوب سبعة',
          phone: '01011111111',
          rep_type: 'van',
          is_van_rep: true,
          branch_id: 1,
          permissions: JSON.stringify({ can_add_customers: true }),
        },
        {
          id: 8,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'مندوب تمانية',
          phone: '01022222222',
          rep_type: 'van',
          is_van_rep: true,
          branch_id: null,
          permissions: JSON.stringify({ can_add_customers: false }),
        },
        {
          id: 9,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'مندوب تسعة',
          phone: '01033333333',
          rep_type: 'van',
          is_van_rep: true,
          branch_id: 2,
          permissions: JSON.stringify({ can_add_customers: true }),
        },
      ])
      .execute();

    const audit = new AuditService(db);
    const slice = new CustomerCrudSlice(db, audit, {
      tenantPredicate: () => sql<boolean>`tenant_id = ${TENANT}`,
      tenantId: () => TENANT,
      tenantFields: () => ({ tenant_id: TENANT, account_id: ACCOUNT }),
      customerNameExists: async (name, _actor, excludeId) => {
        let q = anyDb
          .selectFrom('customers')
          .select(['id'])
          .where('is_active', '=', true)
          .where(sql`LOWER(name)`, '=', name.toLowerCase())
          .where('tenant_id', '=', TENANT);
        if (excludeId) q = q.where('id', '!=', excludeId);
        return Boolean(await q.executeTakeFirst());
      },
      findCustomerByPhone: async (phone, _actor, excludeId) => {
        const variants = generatePhoneSearchVariants(String(phone || '').trim());
        if (!variants.length) return null;
        let q = anyDb
          .selectFrom('customers')
          .select(['id', 'name', 'phone'])
          .where('is_active', '=', true)
          .where('tenant_id', '=', TENANT)
          .where('phone', 'in', variants);
        if (excludeId) q = q.where('id', '!=', excludeId);
        const row = await q.orderBy('id', 'asc').executeTakeFirst();
        return row ? { id: Number(row.id), name: row.name, phone: row.phone || '' } : null;
      },
      buildDuplicatePhoneWarning: (existing) => ({ message: 'duplicate', existingCustomer: existing }),
      addCustomerOpeningBalance: async () => {},
      listCustomers: async () => ({ customers: [] }),
    });
    const cashier = auth(2, 'cashier', ['customers']);
    const accounting = auth(5, 'cashier', ['customers', 'accounting']);
    const admin = auth(1, 'admin', []);
    const metaOf = async (id: number) => {
      const row = await anyDb.selectFrom('customers').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
      return { row, meta: JSON.parse(row.metadata || '{}') };
    };

    // cashier cash customer: free. credit type / limit / days: refused.
    const cashRes: any = await slice.createCustomer(
      { name: 'عميل نقدي', phone: '01099990001', creditLimit: 0 } as any,
      cashier,
    );
    assert.ok(Number(cashRes.id) > 0);
    await expectCode(
      slice.createCustomer({ name: 'عميل آجل', type: 'credit', creditLimit: 0 } as any, cashier),
      'CUSTOMER_CREDIT_TERMS_FORBIDDEN',
    );
    await expectCode(
      slice.createCustomer({ name: 'عميل حد', creditLimit: 500 } as any, cashier),
      'CUSTOMER_CREDIT_TERMS_FORBIDDEN',
    );
    await expectCode(
      slice.createCustomer({ name: 'عميل أيام', creditLimit: 0, metadata: { credit_days: 45 } } as any, cashier),
      'CUSTOMER_CREDIT_TERMS_FORBIDDEN',
    );
    // accounting may grant credit terms; days clamp to 365.
    const creditRes: any = await slice.createCustomer(
      {
        name: 'عميل آجل معتمد',
        phone: '01099990002',
        type: 'credit',
        creditLimit: 1000,
        metadata: { credit_days: 999 },
      } as any,
      accounting,
    );
    const creditId = Number(creditRes.id);
    assert.equal((await metaOf(creditId)).meta.credit_days, 365);
    // assignment: cashier refused; admin with foreign rep refused; admin valid ok.
    await expectCode(
      slice.createCustomer(
        { name: 'عميل إسناد كاشير', creditLimit: 0, metadata: { assigned_rep_ids: [7] } } as any,
        cashier,
      ),
      'CUSTOMER_REP_ASSIGNMENT_FORBIDDEN',
    );
    await expectCode(
      slice.createCustomer(
        { name: 'عميل إسناد غريب', creditLimit: 0, metadata: { assigned_rep_ids: [777] } } as any,
        admin,
      ),
      'CUSTOMER_REP_ASSIGNMENT_INVALID',
    );
    const assignedRes: any = await slice.createCustomer(
      {
        name: 'عميل مسند',
        phone: '01099990003',
        creditLimit: 0,
        metadata: { assigned_rep_ids: [9], district: 'حي أول' },
      } as any,
      admin,
    );
    const assignedId = Number(assignedRes.id);
    // metadata-less update preserves assignment + district; creator/code stamps survive injection.
    await slice.updateCustomer(assignedId, { name: 'عميل مسند', creditLimit: 0 } as any, admin);
    let assigned = await metaOf(assignedId);
    assert.deepEqual(assigned.meta.assigned_rep_ids, [9]);
    assert.equal(assigned.meta.district, 'حي أول');
    await slice.updateCustomer(
      assignedId,
      {
        name: 'عميل مسند',
        creditLimit: 0,
        metadata: { assigned_rep_ids: [9], created_by_rep_id: 7, customer_code: 'HACK' },
      } as any,
      admin,
    );
    assigned = await metaOf(assignedId);
    assert.notEqual(assigned.meta.created_by_rep_id, 7);
    assert.notEqual(assigned.meta.customer_code, 'HACK');
    // credit_days edit by cashier refused; same-value round-trip passes.
    await expectCode(
      slice.updateCustomer(
        creditId,
        { name: 'عميل آجل معتمد', type: 'credit', creditLimit: 1000, metadata: { credit_days: 10 } } as any,
        cashier,
      ),
      'CUSTOMER_CREDIT_TERMS_FORBIDDEN',
    );
    await slice.updateCustomer(
      creditId,
      { name: 'عميل آجل معتمد', type: 'credit', creditLimit: 1000, metadata: { credit_days: 365 } } as any,
      cashier,
    );
    // restricted rep: can_add_customers off refused; on -> stamped self despite payload.
    await expectCode(
      slice.createCustomer({ name: 'عميل مندوب محظور', creditLimit: 0 } as any, auth(8, 'cashier', ['customers'])),
      'REP_CANNOT_ADD_CUSTOMERS',
    );
    const repRes: any = await slice.createCustomer(
      { name: 'عميل مندوب', phone: '01099990004', creditLimit: 0, metadata: { assigned_rep_ids: [9] } } as any,
      auth(7, 'cashier', ['customers']),
    );
    const repMeta = (await metaOf(Number(repRes.id))).meta;
    assert.deepEqual(repMeta.assigned_rep_ids, [7]);
    assert.equal(repMeta.created_by_rep_id, 7);

    // ---- driver create: injection stripped, other-rep match refused ----
    const driverSvc = new VanExpensesPackagingCustomersService({
      db,
      audit,
      verifySupervisorPin: async () => ({}),
      recordSuspicionEvent: async () => {},
      assertTripOwnedByRep: async () => {},
      assertRepServedCustomer: async () => {},
      getOrCreateVanLocation: async () => ({ id: 13, name: 'فان' }),
      resolveRepLinkedUserId: async () => null,
    } as any);
    const drv: any = await driverSvc.createDriverCustomer(7, TENANT, ACCOUNT, {
      name: 'عميل ميداني',
      phone: '+20 109 999 0005',
      metadata: {
        assigned_rep_ids: [9],
        created_by_rep_id: 9,
        credit_days: 90,
        credit_limit: 5000,
        district: 'حي تاني',
      },
    } as any);
    const drvMeta = (await metaOf(Number(drv.customer?.id || drv.id))).meta;
    assert.deepEqual(drvMeta.assigned_rep_ids, [7]);
    assert.equal(drvMeta.created_by_rep_id, 7);
    assert.equal(drvMeta.credit_days, undefined);
    assert.equal(drvMeta.credit_limit, undefined);
    // phone-variant match on rep 9's customer -> refused for rep 7, no auto-assign.
    await expectCode(
      driverSvc.createDriverCustomer(7, TENANT, ACCOUNT, { name: 'اسم مختلف', phone: '00201099990003' } as any),
      'CUSTOMER_ASSIGNED_TO_OTHER_REP',
    );
    assert.deepEqual((await metaOf(assignedId)).meta.assigned_rep_ids, [9]);
    // can_add_customers off on driver path.
    await expectCode(
      driverSvc.createDriverCustomer(8, TENANT, ACCOUNT, { name: 'عميل محظور ميداني' } as any),
      'REP_CANNOT_ADD_CUSTOMERS',
    );
    // Owner Neon package 2026-12-24: the rep's OWN phone can never
    // become a customer's phone (invented-customer shape). Rep 7's
    // phone is 01011111111; the +20 spelling is the same number.
    await expectCode(
      driverSvc.createDriverCustomer(7, TENANT, ACCOUNT, { name: 'محل وهمي', phone: '+20 101 111 1111' } as any),
      'CUSTOMER_PHONE_IS_REP_PHONE',
    );
    const repPhoneCustomers = await anyDb
      .selectFrom('customers')
      .select(['id'])
      .where('tenant_id', '=', TENANT)
      .where('phone', '=', '01011111111')
      .execute();
    assert.equal(repPhoneCustomers.length, 0);
    // The shared guard itself: different/empty phones pass, the
    // 0020 spelling of the rep's own number refuses.
    await assertCustomerPhoneIsNotRepPhone(anyDb, TENANT, 7, '01099990005');
    await assertCustomerPhoneIsNotRepPhone(anyDb, TENANT, 7, '');
    await expectCode(
      assertCustomerPhoneIsNotRepPhone(anyDb, TENANT, 7, '00201011111111'),
      'CUSTOMER_PHONE_IS_REP_PHONE',
    );
    // The other two van customer-creation paths (field-sale new
    // customer, pre-sales auto-create) call the same guard before
    // their customers insert — census: these are the only three
    // insertInto('customers') sites under delivery-reps.
    for (const rel of [
      '../../src/modules/delivery-reps/services/van-field-sales/execute-field-sale-internal.ts',
      '../../src/modules/delivery-reps/services/van-pre-sales/create-pre-sales-order.ts',
    ]) {
      const src = readFileSync(resolve(__dirname, rel), 'utf8');
      const guardAt = src.indexOf('assertCustomerPhoneIsNotRepPhone(trxAny');
      const insertAt = src.indexOf("insertInto('customers')");
      assert.ok(guardAt >= 0 && insertAt > guardAt, `${rel} must guard before creating the customer`);
    }

    // ---- branch NULL = central scope ----
    const scopeSvc = new InventoryScopeService(db);
    const branchCashier = auth(2, 'cashier', ['inventory', 'canAdjustInventory']);
    const centralCashier = auth(3, 'cashier', ['inventory', 'canManageBranchStock']);
    const zeroBranch = auth(4, 'cashier', ['inventory', 'canManageBranchStock']);
    const locIds = (res: any) => (res.locations || []).map((l: any) => Number(l.id)).sort();
    assert.deepEqual(locIds(await scopeSvc.listLocations(branchCashier)), [10, 13]);
    assert.deepEqual(locIds(await scopeSvc.listLocations(centralCashier)), [10, 12, 13]);
    assert.deepEqual(locIds(await scopeSvc.listLocations(zeroBranch)), []);
    assert.deepEqual(locIds(await scopeSvc.listLocations(admin)), [10, 11, 12, 13]);

    await anyDb
      .insertInto('products')
      .values([
        {
          id: 100,
          tenant_id: TENANT,
          account_id: ACCOUNT,
          name: 'صنف',
          stock_qty: 30,
          cost_price: 5,
          retail_price: 10,
        },
      ])
      .execute();
    await anyDb
      .insertInto('product_location_stock')
      .values([
        { tenant_id: TENANT, account_id: ACCOUNT, product_id: 100, branch_id: 1, location_id: 10, qty: 10 },
        { tenant_id: TENANT, account_id: ACCOUNT, product_id: 100, branch_id: 2, location_id: 11, qty: 10 },
        { tenant_id: TENANT, account_id: ACCOUNT, product_id: 100, branch_id: null, location_id: 12, qty: 10 },
      ])
      .execute();
    const stockLocIds = (res: any) =>
      (res.stocks || res.locationStocks || res.rows || [])
        .map((r: any) => Number(r.locationId ?? r.location_id))
        .sort();
    assert.deepEqual(stockLocIds(await scopeSvc.getAllLocationStocks(branchCashier)), [10]);
    assert.deepEqual(stockLocIds(await scopeSvc.getAllLocationStocks(centralCashier)), [10, 12]);
    assert.deepEqual(stockLocIds(await scopeSvc.getAllLocationStocks(zeroBranch)), []);

    // movements: zero-branch leak closed, central needs permission.
    await anyDb
      .insertInto('stock_movements')
      .values([
        {
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: 100,
          movement_type: 'in',
          qty: 1,
          branch_id: 1,
          location_id: 10,
        },
        {
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: 100,
          movement_type: 'in',
          qty: 1,
          branch_id: 2,
          location_id: 11,
        },
        {
          tenant_id: TENANT,
          account_id: ACCOUNT,
          product_id: 100,
          movement_type: 'in',
          qty: 1,
          branch_id: null,
          location_id: 12,
        },
      ])
      .execute();
    const countSvc = new InventoryCountService(db, new TransactionHelper(), audit, scopeSvc, {} as any, {} as any);
    const movementBranches = async (actor: AuthContext) => {
      const res: any = await countSvc.listStockMovements({}, actor);
      const rows = res.stockMovements || [];
      return rows
        .map((r: any) => (r.branchId ? Number(r.branchId) : null))
        .sort((a: any, b: any) => String(a).localeCompare(String(b)));
    };
    assert.deepEqual(await movementBranches(branchCashier), [1]);
    assert.deepEqual(await movementBranches(centralCashier), [1, null]);
    assert.deepEqual(await movementBranches(zeroBranch), []);

    // bins follow the same predicate.
    await anyDb
      .insertInto('warehouse_bins')
      .values([
        { id: 1, tenant_id: TENANT, location_id: 10, code: 'A1' },
        { id: 2, tenant_id: TENANT, location_id: 11, code: 'B1' },
        { id: 3, tenant_id: TENANT, location_id: 12, code: 'C1' },
      ])
      .execute();
    const binsSvc = new WarehouseBinsService(db, new TransactionHelper(), {} as any, scopeSvc);
    assert.deepEqual(
      (await binsSvc.listBins({}, branchCashier)).map((b: any) => Number(b.id)),
      [1],
    );
    assert.deepEqual((await binsSvc.listBins({}, centralCashier)).map((b: any) => Number(b.id)).sort(), [1, 3]);
    assert.deepEqual(await binsSvc.listBins({}, zeroBranch), []);

    // no-location adjustment writes central: refused without central scope.
    const adjSvc = new InventoryAdjustmentService(
      db,
      new TransactionHelper(),
      audit,
      countSvc,
      scopeSvc,
      {} as any,
      {} as any,
    );
    await expectCode(
      adjSvc.createInventoryAdjustment(
        { productId: 100, qty: 1, actionType: 'add', reason: 'spec' } as any,
        branchCashier,
      ),
      'LOCATION_SCOPE_FORBIDDEN',
    );
    await expectCode(
      adjSvc.createInventoryAdjustment(
        { productId: 100, qty: 1, actionType: 'add', reason: 'spec' } as any,
        zeroBranch,
      ),
      'LOCATION_SCOPE_FORBIDDEN',
    );

    // ---- rep identity field gates ----
    const repAdmin = new DeliveryRepsAdminService({
      db,
      audit,
      tenantPredicate: () => sql<boolean>`tenant_id = ${TENANT}`,
      tenantFields: () => ({ tenant_id: TENANT, account_id: ACCOUNT }),
    } as any);
    const plainHolder = auth(2, 'cashier', ['deliveryReps']);
    const supervisor = auth(6, 'cashier', ['deliveryReps', 'deliveryRepsAdmin']);
    // name-only edit by plain holder passes; phone preserved on absence.
    await repAdmin.update(9, { name: 'مندوب تسعة المعدل' } as any, plainHolder);
    let rep9 = await anyDb
      .selectFrom('delivery_representatives')
      .selectAll()
      .where('id', '=', 9)
      .executeTakeFirstOrThrow();
    assert.equal(rep9.phone, '01033333333');
    // phone / pin / permissions / branch changes need deliveryRepsAdmin.
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', phone: '01044444444' } as any, plainHolder),
      'REP_IDENTITY_FIELD_FORBIDDEN',
    );
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', pinCode: '1357' } as any, plainHolder),
      'REP_IDENTITY_FIELD_FORBIDDEN',
    );
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', permissions: { can_collect_cash: false } } as any, plainHolder),
      'REP_IDENTITY_FIELD_FORBIDDEN',
    );
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', branchId: 1 } as any, plainHolder),
      'REP_IDENTITY_FIELD_FORBIDDEN',
    );
    // discount flags admin-only even for the supervisor.
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', permissions: { can_give_discount: true } } as any, supervisor),
      'REP_DISCOUNT_FLAGS_ADMIN_ONLY',
    );
    await repAdmin.update(9, { name: 'مندوب تسعة المعدل', permissions: { can_give_discount: true } } as any, admin);
    // duplicate rep phone (variant spelling) refuses; login-linked warns.
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', phone: '+201011111111' } as any, supervisor),
      'REP_PHONE_DUPLICATE',
    );
    const linked: any = await repAdmin.create({ name: 'مندوب مرتبط', phone: '01066666666' } as any, supervisor);
    assert.ok(String(linked.phoneLinkWarning || '').includes('01066666666'));
    // foreign branch refuses; audit names changed fields.
    await expectCode(
      repAdmin.update(9, { name: 'مندوب تسعة المعدل', branchId: 777 } as any, supervisor),
      'REP_BRANCH_INVALID',
    );
    await repAdmin.update(9, { name: 'مندوب تسعة المعدل', phone: '01055555555' } as any, supervisor);
    const auditRows = await anyDb
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'تعديل مندوب توصيل')
      .orderBy('id', 'desc')
      .execute();
    assert.ok(String(auditRows[0].details).includes('phone'), `audit names phone: ${auditRows[0].details}`);
    rep9 = await anyDb.selectFrom('delivery_representatives').selectAll().where('id', '=', 9).executeTakeFirstOrThrow();
    assert.equal(rep9.phone, '01055555555');
    assert.equal(Number(rep9.branch_id), 2);

    // ---- branch grants ----
    const usersSvc = new UsersService(db, new TransactionHelper(), audit);
    const grant = (payload: any, actor: AuthContext, target?: number) =>
      (usersSvc as any).assertGrantWithinActorScope(anyDb, payload, actor, target);
    // actor 2 holds branch 1 only: granting branch 2 refuses, branch 1 passes.
    await expectCode(
      grant({ branchIds: [2], permissions: [], role: 'cashier' }, auth(2, 'cashier', ['canManageUsers'])),
      'GRANT_BRANCH_EXCEEDS_ACTOR',
    );
    await grant(
      { branchIds: [1], defaultBranchId: 1, permissions: [], role: 'cashier' },
      auth(2, 'cashier', ['canManageUsers']),
    );
    await expectCode(
      grant({ branchIds: [1], defaultBranchId: 2, permissions: [], role: 'cashier' }, admin),
      'DEFAULT_BRANCH_NOT_IN_BRANCHES',
    );
    // foreign/nonexistent default branch refuses as cross-tenant first,
    // never masked by the branchIds-membership refusal (CORE-007).
    await expectCode(
      grant({ defaultBranchId: 999999, permissions: [], role: 'cashier' }, admin),
      'CROSS_TENANT_BRANCH_FORBIDDEN',
    );
    // unrestricted admin may grant any branch.
    await grant({ branchIds: [2], defaultBranchId: 2, permissions: [], role: 'cashier' }, admin);

    // ---- settings: van_stock conversion refused both ways ----
    const settingsAdmin = new SettingsLocationsAdmin(db, audit, {
      invalidateBranchesCache: () => {},
      invalidateLocationsCache: () => {},
      listBranches: async () => ({}),
      listLocations: async () => ({ locations: [] }),
      scope: () => ({ tenantId: TENANT, accountId: ACCOUNT }),
      tenantPredicate: () => sql<boolean>`tenant_id = ${TENANT}`,
    } as any);
    await expectCode(
      settingsAdmin.updateLocation(13, { name: 'فان', locationType: 'internal_warehouse' } as any, admin),
      'VAN_STOCK_TYPE_CONVERSION_FORBIDDEN',
    );
    await expectCode(
      settingsAdmin.updateLocation(12, { name: 'مركزي', locationType: 'van_stock' } as any, admin),
      'VAN_STOCK_TYPE_CONVERSION_FORBIDDEN',
    );

    // ---- reordering: FK tenant scope + branch scope + scheduler ----
    const reorder = new ReorderingRulesService(db, audit);
    await expectCode(
      reorder.createRule({ productId: 999, minQty: 1, maxQty: 5 } as any, admin),
      'REORDERING_RULE_REFERENCE_INVALID',
    );
    await expectCode(
      reorder.createRule({ productId: 100, warehouseId: 11, branchId: 1, minQty: 1, maxQty: 5 } as any, admin),
      'REORDERING_RULE_BRANCH_MISMATCH',
    );
    await expectCode(
      reorder.createRule({ productId: 100, branchId: 2, minQty: 1, maxQty: 5 } as any, branchCashier),
      'REORDERING_RULE_BRANCH_FORBIDDEN',
    );
    await reorder.createRule({ productId: 100, warehouseId: 10, branchId: 1, minQty: 50, maxQty: 60 } as any, admin);
    await reorder.createRule({ productId: 100, warehouseId: 12, branchId: null, minQty: 50, maxQty: 60 } as any, admin);
    const branchRules = await reorder.listRules({}, branchCashier);
    assert.equal(branchRules.rules.length, 1);
    assert.equal(Number(branchRules.rules[0].branchId ?? branchRules.rules[0].branch_id), 1);
    const zeroRules = await reorder.listRules({}, zeroBranch);
    assert.equal(zeroRules.rules.length, 0);
    const scheduler = auth(0, 'admin', ['*']);
    const allRules = await reorder.listRules({}, scheduler);
    assert.equal(allRules.rules.length, 2);

    // ---- rep branch load scope ----
    // bound rep 7 (branch 1): branch 2 source refuses, own + central pass.
    await expectCode(assertVanLoadBranchScope(anyDb, TENANT, 7, 2), 'INVALID_SOURCE_WAREHOUSE');
    await assertVanLoadBranchScope(anyDb, TENANT, 7, 1);
    await assertVanLoadBranchScope(anyDb, TENANT, 7, null);
    // unbound rep 8 bound by executing user: branch cashier (branch 1, no central).
    await assertVanLoadBranchScope(anyDb, TENANT, 8, 1, 2);
    await expectCode(assertVanLoadBranchScope(anyDb, TENANT, 8, 2, 2), 'INVALID_SOURCE_WAREHOUSE');
    await expectCode(assertVanLoadBranchScope(anyDb, TENANT, 8, null, 2), 'INVALID_SOURCE_WAREHOUSE');
    await assertVanLoadBranchScope(anyDb, TENANT, 8, null, 3); // central permission + branch
    await expectCode(assertVanLoadBranchScope(anyDb, TENANT, 8, null, 4), 'INVALID_SOURCE_WAREHOUSE'); // zero-branch
    await assertVanLoadBranchScope(anyDb, TENANT, 8, 2, 1); // admin unrestricted
    // branch-aware default + driver list: bound rep 9 (branch 2) defaults to 11, list excludes 10.
    assert.equal(await resolveDefaultVanLoadWarehouseId(anyDb, TENANT, 9), 11);
    assert.equal(await resolveDefaultVanLoadWarehouseId(anyDb, TENANT, 7), 10);
    const driverWh = await getDriverWarehouses(anyDb, TENANT, 9);
    const driverWhIds = driverWh.map((w: any) => Number(w.id)).sort();
    assert.ok(!driverWhIds.includes(10), `bound rep list excludes other branch: ${driverWhIds}`);
    assert.ok(driverWhIds.includes(11) && driverWhIds.includes(12));

    console.log('van-pack4-permissions: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
