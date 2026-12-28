/*
 * Endpoint authorization hardening: drives the REAL services on
 * PGlite and pins who may perform three administration writes and
 * who may read salary figures in the advance preview.
 *
 * - Employee PIN writes (mobile-punch + credentials) require an
 *   admin role or the hrEmployees permission; attendance/daily
 *   permissions alone are refused with HR_EMPLOYEE_PIN_FORBIDDEN
 *   and the stored PIN is unchanged. The employee's own portal
 *   change still requires the current PIN and still works.
 * - The withdrawal-balance preview stays readable for the daily
 *   advance workflow, but baseSalary/hourlyRate (and the salary
 *   figure inside calculationText) are present only with
 *   salary-view entitlement (canViewSalary).
 * - Delivery-rep administration writes (create/update/remove,
 *   including PIN, permissions, custody limit and active toggle in
 *   the payload) require an admin role or deliveryRepsAdmin;
 *   deliveryReps alone is refused with REP_ADMIN_WRITE_FORBIDDEN.
 * Teardown is db.destroy() only.
 */
import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely, sql } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { MobileAttendanceService } from '../../src/modules/hr/mobile-attendance.service';
import { EmployeePortalService } from '../../src/modules/hr/employee-portal.service';
import { HrEmployeesService } from '../../src/modules/hr/services/hr-employees.service';
import { HrAdvancesService } from '../../src/modules/hr/services/hr-advances.service';
import { DeliveryRepsService } from '../../src/modules/delivery-reps/delivery-reps.service';
import { createPasswordRecord } from '../../src/core/auth/utils/password-hasher';
import { requireTenantScope } from '../../src/core/auth/utils/tenant-boundary';

const TENANT = 't-authz';
const ACCOUNT = 'a-authz';

// The cashier default template (frontend DEFAULT_CASHIER_PERMS),
// copied because backend specs cannot import the frontend bundle.
const CASHIER_PERMS = [
  'sales',
  'kitchen',
  'cashDrawer',
  'customers',
  'suppliers',
  'accounts',
  'purchases',
  'products',
  'returns',
  'deliveryReps',
  'hr',
  'hrAttendance',
  'canPrint',
  'services',
  'treasury',
  'dashboard',
  'inventory',
  'pricingCenterView',
  'canDiscount',
  'canDirectReturn',
  'canEditPrice',
  'canSellWholesale',
  'canManageBranchStock',
  'canAdjustInventory',
];
const ADMIN_PERMS = [
  ...CASHIER_PERMS,
  'hrEmployees',
  'hrSalaryView',
  'hrSalaryManage',
  'deliveryRepsAdmin',
  'canManageUsers',
  'canManageSettings',
  'settings',
];

function auth(userId: number, role: string, permissions: string[]): AuthContext {
  return {
    userId,
    sessionId: 'spec',
    username: `user-${userId}`,
    role,
    permissions,
    tenantId: TENANT,
    accountId: ACCOUNT,
  } as AuthContext;
}

const cashier = auth(1, 'cashier', CASHIER_PERMS);
const admin = auth(2, 'admin', ADMIN_PERMS);
const hrDelegate = auth(3, 'cashier', [...CASHIER_PERMS, 'hrEmployees']);
const vanSupervisor = auth(4, 'cashier', [...CASHIER_PERMS, 'deliveryRepsAdmin']);

async function expectCode(promise: Promise<unknown>, code: string, status: number): Promise<void> {
  try {
    await promise;
  } catch (err: any) {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    assert.equal(err?.status ?? err?.statusCode, status, `expected HTTP ${status} for ${code}`);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function main(): Promise<void> {
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'endpoint-authorization-spec-secret';
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg as unknown as PGlite) });
  try {
    await pg.exec(`
      CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE hr_employees (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, employee_no text,
        display_name text, compensation_type text DEFAULT 'monthly', pay_frequency text DEFAULT 'monthly',
        hourly_rate numeric, expected_daily_hours numeric DEFAULT 8, hire_date date,
        status text DEFAULT 'active', pin_hash text, pin_salt text, pin_version integer DEFAULT 0,
        mobile_punch_enabled boolean DEFAULT false, updated_by bigint, updated_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE hr_employee_contacts (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, employee_id bigint,
        contact_type text, value text, label text, is_primary boolean DEFAULT false,
        notes text, created_by bigint, updated_by bigint, updated_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE hr_employment_contracts (
        id bigserial PRIMARY KEY, tenant_id text, employee_id bigint,
        base_salary numeric, currency text, status text, start_date date, end_date date
      );
      CREATE TABLE hr_payroll_runs (
        id bigint PRIMARY KEY, tenant_id text, status text, period_month text,
        start_date date, end_date date
      );
      CREATE TABLE hr_payroll_run_items (
        id bigint PRIMARY KEY, tenant_id text, run_id bigint, employee_id bigint, status text,
        base_salary numeric, allowance_amount numeric, gross_pay numeric,
        deduction_amount numeric, loan_deduction_amount numeric, net_pay numeric
      );
      CREATE TABLE hr_attendance_records (
        id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, status text,
        check_in_at timestamptz, check_out_at timestamptz, work_date date
      );
      CREATE TABLE hr_employee_loans (
        id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, loan_type text,
        principal_amount numeric, remaining_amount numeric, issue_date date, status text
      );
      CREATE TABLE delivery_representatives (
        id bigserial PRIMARY KEY, tenant_id text, account_id text, name text, phone text,
        full_name text, national_id text, address text, vehicle_plate text,
        pin_hash text, pin_salt text, rep_type text, is_van_rep boolean DEFAULT false,
        is_active boolean DEFAULT true, branch_id bigint, van_location_id bigint,
        max_cash_custody_limit numeric, permissions jsonb, metadata jsonb,
        updated_at timestamptz DEFAULT NOW()
      );
      CREATE TABLE fleet_vehicles (
        id bigint PRIMARY KEY, tenant_id text, plate_number text,
        assigned_rep_id bigint, van_location_id bigint, is_active boolean DEFAULT true
      );
      CREATE TABLE fleet_vehicle_drivers (
        id bigint PRIMARY KEY, tenant_id text, vehicle_id bigint, rep_id bigint,
        shift_name text, is_active boolean DEFAULT true
      );
    `);

    await sql`INSERT INTO settings (tenant_id, key, value) VALUES (${TENANT}, 'currency', 'EGP')`.execute(db);
    const initialPin = await createPasswordRecord('97531');
    const emp = await sql<{ id: number }>`
      INSERT INTO hr_employees (tenant_id, account_id, employee_no, display_name, hire_date, pin_hash, pin_salt)
      VALUES (${TENANT}, ${ACCOUNT}, '001', 'Employee One', '2026-01-01', ${initialPin.hash}, ${initialPin.salt})
      RETURNING id
    `.execute(db);
    const employeeId = Number(emp.rows[0].id);
    await sql`
      INSERT INTO hr_employment_contracts (tenant_id, employee_id, base_salary, currency, status, start_date)
      VALUES (${TENANT}, ${employeeId}, 12345, 'EGP', 'active', '2026-01-01')
    `.execute(db);
    const pinHash = async (): Promise<string> => {
      const row = await sql<{ pin_hash: string }>`
        SELECT pin_hash FROM hr_employees WHERE id = ${employeeId}
      `.execute(db);
      return row.rows[0].pin_hash;
    };

    // ---- employee PIN write: mobile-punch path ----
    const mobile = new MobileAttendanceService(db);
    await expectCode(mobile.setEmployeePin(employeeId, cashier, '86420'), 'HR_EMPLOYEE_PIN_FORBIDDEN', 403);
    assert.equal(await pinHash(), initialPin.hash, 'refused PIN write must not change the stored PIN');
    const adminPin = await mobile.setEmployeePin(employeeId, admin, '86420');
    assert.equal(adminPin.ok, true);
    assert.notEqual(await pinHash(), initialPin.hash, 'admin PIN write must store the new PIN');
    const delegatePin = await mobile.setEmployeePin(employeeId, hrDelegate, '97531');
    assert.equal(delegatePin.ok, true, 'hrEmployees delegate keeps the employee-files workflow');

    // ---- employee PIN write: credentials path ----
    const auditStub = { log: async () => undefined } as any;
    const employees = new HrEmployeesService({
      db,
      tx: new TransactionHelper(),
      audit: auditStub,
      scope: (a: AuthContext) => requireTenantScope(a),
      tenantPredicate: () => sql<boolean>`true` as any,
      assertEmployeeBelongsToTenant: async () => undefined,
      listCompensation: async () => ({}),
      listContacts: async () => ({}),
      listContracts: async () => ({}),
      listDocuments: async () => ({}),
      listLoans: async () => ({}),
      deductibleApprovedLeaveDaysByEmployee: async () => new Map(),
      reconciledUsedAnnualLeaves: async () => 0,
      invalidateReviewedPayrollForNewHire: async () => undefined,
    } as any);
    const hashBeforeCred = await pinHash();
    await expectCode(
      employees.updateEmployeeCredentials(employeeId, { pinCode: '13579' } as any, cashier),
      'HR_EMPLOYEE_PIN_FORBIDDEN',
      403,
    );
    assert.equal(await pinHash(), hashBeforeCred, 'refused credentials write must not change the stored PIN');
    // The credentials write returns the employee list; stub only that
    // read-back so the PIN write itself runs for real.
    (employees as any).listEmployees = async () => ({ employees: [] });
    const cred = await employees.updateEmployeeCredentials(employeeId, { pinCode: '13579' } as any, admin);
    assert.equal(cred.ok, true);
    assert.notEqual(await pinHash(), hashBeforeCred, 'admin credentials write must store the new PIN');

    // ---- employee self-service: current PIN still required, still works ----
    const portal = new EmployeePortalService(db);
    const portalUser = {
      employeeId,
      employeeNo: '001',
      name: 'Employee One',
      phone: '01000000000',
      branchId: null,
      branchName: '',
      departmentName: '',
      positionName: '',
      hireDate: null,
      status: 'active',
      tenantId: TENANT,
      accountId: ACCOUNT,
      mustChangePin: false,
    } as any;
    await expectCode(portal.changePin(portalUser, { currentPin: '00000', newPin: '24680' }), 'INVALID_PIN', 401);
    const changed = await portal.changePin(portalUser, { currentPin: '13579', newPin: '24680' });
    assert.equal(changed.mustChangePin, false, 'employee self change with current PIN must keep working');

    // ---- withdrawal preview: salary fields follow canViewSalary ----
    const advances = new HrAdvancesService({
      db,
      tx: new TransactionHelper(),
      audit: auditStub,
      accountingPosting: {} as any,
      getPayrollPolicies: async () => ({}),
      rebuildPayrollRunItems: async () => undefined,
      invalidatePayrollRunReview: async () => undefined,
    } as any);
    const cashierPreview: any = await advances.getEmployeeWithdrawalBalance(employeeId, cashier);
    assert.equal('baseSalary' in cashierPreview.employee, false, 'salary must be absent without salary-view');
    assert.equal('hourlyRate' in cashierPreview.employee, false);
    assert.equal('baseSalary' in cashierPreview.accrual, false);
    assert.equal('hourlyRate' in cashierPreview.accrual, false);
    assert.ok(
      !String(cashierPreview.accrual.calculationText).includes('12345'),
      'calculation text must not carry the salary',
    );
    assert.equal(typeof cashierPreview.netAvailableBalance, 'number', 'advance amounts stay readable');
    assert.equal(typeof cashierPreview.maxDirectAdvance, 'number');
    const adminPreview: any = await advances.getEmployeeWithdrawalBalance(employeeId, admin);
    assert.equal(adminPreview.employee.baseSalary, 12345, 'salary-view holder keeps the salary figures');
    assert.equal(adminPreview.accrual.baseSalary, 12345);

    // ---- delivery-rep administration writes ----
    const reps = new DeliveryRepsService(db, auditStub, {} as any, {} as any);
    await expectCode(
      reps.create(
        {
          name: 'Rep One',
          phone: '01111111111',
          pinCode: '97531',
          isVanRep: true,
          maxCashCustodyLimit: 999999,
          permissions: { can_sell_over_credit_limit: true },
        } as any,
        cashier,
      ),
      'REP_ADMIN_WRITE_FORBIDDEN',
      403,
    );
    const repCount = await sql<{ n: string }>`SELECT COUNT(*) AS n FROM delivery_representatives`.execute(db);
    assert.equal(Number(repCount.rows[0].n), 0, 'refused rep create must not insert a row');

    const created: any = await reps.create(
      { name: 'Rep One', phone: '01111111111', pinCode: '97531', isVanRep: true } as any,
      vanSupervisor,
    );
    assert.equal(created.ok, true, 'deliveryRepsAdmin holder keeps rep administration');
    const repId = Number(created.deliveryReps[0].id);

    await expectCode(
      reps.update(repId, { name: 'Rep One', maxCashCustodyLimit: 999999 } as any, cashier),
      'REP_ADMIN_WRITE_FORBIDDEN',
      403,
    );
    await expectCode(
      reps.update(repId, { name: 'Rep One', isActive: false } as any, cashier),
      'REP_ADMIN_WRITE_FORBIDDEN',
      403,
    );
    await expectCode(reps.remove(repId, cashier), 'REP_ADMIN_WRITE_FORBIDDEN', 403);
    const repRow = await sql<{ is_active: boolean; max_cash_custody_limit: string | null }>`
      SELECT is_active, max_cash_custody_limit FROM delivery_representatives WHERE id = ${repId}
    `.execute(db);
    assert.equal(repRow.rows[0].is_active, true, 'refused toggle/remove must not deactivate the rep');
    assert.equal(repRow.rows[0].max_cash_custody_limit, null, 'refused custody change must not store a limit');

    const updated: any = await reps.update(repId, { name: 'Rep One', maxCashCustodyLimit: 5000 } as any, admin);
    assert.equal(updated.ok, true, 'admin keeps rep administration');
    const removed: any = await reps.remove(repId, admin);
    assert.equal(removed.ok, true);

    console.log('endpoint-authorization-hardening: all cases passed');
  } finally {
    await db.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
