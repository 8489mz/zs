/*
 * Prompt 1 items 3+5 [5-1,5-6,5-8,5-4,5-5]: HR employee financial
 * fields + quick-cash advance/wage payout hardening.
 *
 * THE GAPS:
 * - hrEmployees alone could create/edit base salary (initial
 *   contract), commission, insurance and bank account, and the
 *   single-employee fetch returned salary/commission/insurance/bank/
 *   national-id unmasked (the list masked salary fields only).
 * - Employee reference ids (user/department/job title/position/
 *   branch/warehouse) were saved without a same-tenant check.
 * - The quick wage payout read the approved run item with no row
 *   lock and settled it with no status condition, while the payroll
 *   pay paths took no hr-payroll coordination lock — a parallel
 *   payroll payment could settle the same item twice (drawer cash +
 *   2140 journal twice).
 * - The advance-cap override verified a plaintext pos_manager_pin
 *   with unlimited guesses, and a sales-only caller could use it.
 *
 * THE FIXES PINNED HERE, driving the REAL HrService on PGlite:
 * - Financial create/change needs hrSalaryManage/hrPayrollManage
 *   (tenant admin by role); echoing stored values on a directory
 *   edit stays allowed, changing/clearing is blocked specifically.
 * - Profile + list mask salary/commission/insurance for
 *   non-salary-view holders and bank/national-id for non
 *   salary/payroll holders.
 * - Foreign-tenant reference ids are rejected per field before save.
 * - Quick wage payout locks run+item FOR UPDATE under the hr-payroll
 *   advisory lock and settles with status='approved'; both payroll
 *   pay paths take the same advisory lock first (source pins for the
 *   lock text, behaviour for exactly-one settlement).
 * - Advance override needs a finance/HR permission on the caller
 *   (sales alone is refused before any PIN check) and the manager
 *   secret goes through authorizeManagerSecret: 5 wrong PINs lock
 *   the 6th attempt even when correct. Direct within-cap advance
 *   for a cashier/sales caller still works.
 */

import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { AccountingPostingService } from '../../src/modules/accounting/accounting-posting.service';
import { AccountingTenantFoundationService } from '../../src/modules/accounting/accounting-tenant-foundation.service';
import { HrService } from '../../src/modules/hr/hr.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

function auth(userId: number, role: string, permissions: string[]): AuthContext {
  return {
    userId,
    sessionId: `sess-${userId}`,
    username: `user-${userId}`,
    role,
    permissions,
    tenantId: 't1',
    accountId: 'a1',
  } as unknown as AuthContext;
}

const ADMIN = auth(1, 'admin', []);
const DIRECTORY = auth(2, 'cashier', ['hrEmployees']);
const PAYROLL = auth(3, 'cashier', ['hrEmployees', 'hrSalaryManage']);
const SALES = auth(4, 'cashier', ['sales', 'cashDrawer']);
const HR_LOANS = auth(5, 'cashier', ['hrLoans', 'cashDrawer']);
const HR_LOANS_2 = auth(6, 'cashier', ['hrLoans', 'cashDrawer']);

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.equal((error as { code?: string }).code, code, `expected ${code}, got ${String(error)}`);
    return true;
  });
}

async function main(): Promise<void> {
  // Source pins for the coordination/row locks (a single-connection
  // PGlite cannot prove the parallel interleaving by timing alone).
  const advancesSrc = readFileSync(resolve(__dirname, '../../src/modules/hr/services/hr-advances.service.ts'), 'utf8');
  const postingSrc = readFileSync(
    resolve(__dirname, '../../src/modules/hr/services/hr-payroll-posting.service.ts'),
    'utf8',
  );
  assert.match(advancesSrc, /FOR UPDATE OF i, r/, 'quick wage payout must row-lock run+item');
  assert.match(
    advancesSrc,
    /WHERE id = \$\{wageItem\.id\} AND tenant_id = \$\{tenantId\} AND status = 'approved'/,
    'quick wage payout settle must carry the explicit status condition',
  );
  assert.equal(
    (postingSrc.match(/pg_advisory_xact_lock\(hashtext\(\$\{'hr-payroll:' \+ auth\.tenantId\}\)\)/g) || []).length >= 2,
    true,
    'both payroll pay paths must take the hr-payroll coordination lock',
  );
  assert.match(
    postingSrc,
    /WHERE id = \$\{itemId\} AND tenant_id = \$\{auth\.tenantId\} AND status = 'approved'/,
    'payroll item pay must carry the explicit status condition',
  );

  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const foundation = {
    ensureForAuth: async () => {},
    ensureForScope: async () => {},
  } as unknown as AccountingTenantFoundationService;
  const service = new HrService(
    db,
    new TransactionHelper(),
    { log: async () => {} } as never,
    {} as never,
    new AccountingPostingService(foundation),
    undefined,
  );
  // Eligibility read stub (pre-transaction authorization read, not the
  // posting under test) — mutable so each case sets its own cap.
  let balance = {
    schedule: { isPayoutDue: true, nextPayoutDate: '2026-12-01' },
    maxDirectAdvance: 100,
    netAvailableBalance: 100000,
    currencyLabel: 'EGP',
  };
  (service as unknown as Record<string, any>).advancesService.getEmployeeWithdrawalBalance = async () => balance;

  try {
    await pg.exec(`
      CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
      CREATE TABLE tenants (id text PRIMARY KEY);
      CREATE TABLE audit_logs (id bigserial PRIMARY KEY, action text, details text, event_code text,
        target_tenant_id text, created_by bigint, impersonated_by bigint, tenant_id text, account_id text);
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, display_name text, phone text,
        role text, is_active boolean DEFAULT true, password_hash text DEFAULT '', password_salt text DEFAULT '',
        default_branch_id bigint);
      CREATE TABLE hr_departments (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE hr_job_titles (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE hr_positions (id bigint PRIMARY KEY, tenant_id text, name text);
      CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text, default_stock_location_id bigint);
      CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text, branch_id bigint);
      CREATE TABLE hr_employees (id bigserial PRIMARY KEY, tenant_id text, account_id text, employee_no text,
        national_id text, pin_hash text, pin_salt text, pin_version integer DEFAULT 0, user_id bigint, first_name text, last_name text,
        display_name text, status text, department_id bigint, job_title_id bigint, position_id bigint,
        branch_id bigint, location_id bigint, hire_date date, notes text, compensation_type text,
        pay_frequency text, hourly_rate numeric, expected_daily_hours numeric, scheduled_check_in_time text,
        scheduled_check_out_time text, grace_minutes int, overtime_policy text, attendance_policy text,
        commission_type text, commission_value numeric, commission_target numeric, delay_policy text,
        has_social_insurance boolean, insurance_salary numeric, has_income_tax boolean, bank_name text,
        bank_account_number text, iban text, bank_swift_code text, annual_leave_balance numeric,
        used_annual_leaves numeric, created_by bigint, updated_by bigint, created_at timestamptz DEFAULT NOW(),
        updated_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_employee_contacts (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        employee_id bigint, contact_type text, value text, label text, is_primary boolean, notes text,
        created_by bigint, updated_by bigint);
      CREATE TABLE hr_employee_documents (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        employee_id bigint, title text, document_type text, file_url text, expiry_date date, notes text,
        uploaded_by bigint);
      CREATE TABLE hr_leave_requests (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        employee_id bigint, leave_type_id bigint, leave_type text, start_date date, end_date date,
        days_count numeric, status text);
      CREATE TABLE hr_leave_types (id bigint PRIMARY KEY, tenant_id text, code text, name text,
        deducts_from_balance boolean);
      CREATE TABLE hr_employment_contracts (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        employee_id bigint, contract_no text, contract_type text, status text, start_date date, end_date date,
        base_salary numeric, currency text, notes text, created_by bigint, updated_by bigint);
      CREATE TABLE hr_payroll_runs (id bigint PRIMARY KEY, tenant_id text, account_id text, period_month text,
        start_date date, end_date date, pay_frequency text, status text, paid_by bigint, paid_at timestamptz,
        payment_channel text, payment_reference text, payment_notes text, created_at timestamptz DEFAULT NOW(),
        reviewed_at timestamptz, approved_at timestamptz, updated_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_payroll_run_items (id bigint PRIMARY KEY, tenant_id text, run_id bigint, employee_id bigint,
        contract_id bigint, base_salary numeric, allowance_amount numeric, deduction_amount numeric,
        loan_deduction_amount numeric, asset_recovery_deduction_amount numeric, employee_social_insurance numeric,
        employer_social_insurance numeric, income_tax numeric, penalty_deduction numeric,
        carried_forward_deduction numeric, gross_pay numeric, net_pay numeric, status text, notes text,
        paid_at timestamptz, paid_by bigint, payment_channel text, payment_reference text, shift_id bigint,
        journal_entry_id bigint, created_at timestamptz DEFAULT NOW(), updated_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_payroll_item_adjustments (id bigserial PRIMARY KEY, tenant_id text, payroll_item_id bigint,
        created_at timestamptz DEFAULT NOW());
      CREATE TABLE hr_employee_loans (id bigserial PRIMARY KEY, tenant_id text, account_id text, employee_id bigint,
        loan_no text, loan_type text, principal_amount numeric, remaining_amount numeric, installment_count int,
        installment_amount numeric, repayment_mode text, issue_date date, disbursed_at timestamptz, status text,
        notes text, created_by bigint, updated_by bigint);
      CREATE TABLE hr_employee_loan_installments (id bigserial PRIMARY KEY, tenant_id text, account_id text,
        loan_id bigint, installment_no int, due_date date, amount numeric, status text);
      CREATE TABLE hr_employee_ledger (id bigserial PRIMARY KEY, employee_id bigint, entry_type text,
        amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
        created_by bigint, tenant_id text, account_id text);
      CREATE TABLE cashier_shifts (id bigint PRIMARY KEY, tenant_id text, branch_id bigint, location_id bigint,
        opened_by bigint, expected_cash numeric, status text);
      CREATE TABLE treasury_transactions (id bigserial PRIMARY KEY, tenant_id text, account_id text, txn_type text,
        amount numeric, payment_channel text, note text, reference_type text, reference_id bigint, branch_id bigint,
        location_id bigint, created_by bigint);
      CREATE TABLE accounting_accounts (id bigint PRIMARY KEY, tenant_id text, code text, name_ar text DEFAULT '',
        name_en text DEFAULT '', is_active boolean DEFAULT true, allow_manual_entries boolean DEFAULT true,
        is_tax boolean DEFAULT false, account_group text DEFAULT '', is_control_account boolean DEFAULT false,
        is_receivable boolean DEFAULT false, is_payable boolean DEFAULT false, is_inventory boolean DEFAULT false,
        account_type text DEFAULT '');
      CREATE TABLE accounting_settings (id bigint, tenant_id text, cash_account_id bigint, bank_account_id bigint,
        customer_receivable_account_id bigint, supplier_payable_account_id bigint, inventory_account_id bigint,
        sales_revenue_account_id bigint, sales_discount_account_id bigint, cogs_account_id bigint,
        sales_tax_account_id bigint, purchase_tax_account_id bigint, purchase_account_id bigint,
        expenses_account_id bigint, manufacturing_overhead_account_id bigint, lock_date_all date,
        lock_date_non_adviser date, lock_date_tax date);
      CREATE TABLE accounting_fiscal_periods (tenant_id text, status text, name text, period_number int,
        start_date date, end_date date);
      CREATE TABLE accounting_fiscal_years (id bigint PRIMARY KEY, tenant_id text, status text,
        closing_entry_id bigint);
      CREATE TABLE journal_entries (id bigserial PRIMARY KEY, tenant_id text, account_id text, entry_no text UNIQUE,
        entry_date timestamptz, description text, source_type text, source_id bigint, status text, branch_id bigint,
        location_id bigint, created_by bigint, posted_by bigint, posted_at timestamptz, updated_at timestamptz,
        reversal_of_entry_id bigint, reversed_by_entry_id bigint, cancelled_by bigint, cancelled_at timestamptz,
        cancel_reason text, dedup_key text, cash_flow_category text);
      CREATE TABLE journal_entry_lines (id bigserial PRIMARY KEY, journal_entry_id bigint, tenant_id text,
        account_id bigint, cost_center_id bigint, description text, debit numeric, credit numeric,
        partner_type text, partner_id bigint, branch_id bigint, location_id bigint,
        is_reconciled boolean DEFAULT false);
      CREATE TABLE cost_centers (id bigint, tenant_id text, code text, name text);
      CREATE TABLE currency_exchange_rates (tenant_id text, currency_code text, is_base boolean,
        exchange_rate numeric);
      CREATE TABLE user_branches (tenant_id text, user_id bigint, branch_id bigint);
      CREATE TABLE customer_ledger (tenant_id text, customer_id bigint, amount numeric, reference_type text,
        reference_id bigint, entry_type text, created_at timestamptz DEFAULT NOW());
      CREATE TABLE supplier_ledger (tenant_id text, account_id text, supplier_id bigint, entry_type text,
        amount numeric, balance_after numeric, note text, reference_type text, reference_id bigint,
        branch_id bigint, location_id bigint, created_by bigint);
      CREATE TABLE accounting_posting_failures (id bigserial PRIMARY KEY, tenant_id text, source_type text,
        source_id bigint, resolved_at timestamptz);
      CREATE TABLE customers (id bigint, tenant_id text, name text, balance numeric DEFAULT 0,
        credit_limit numeric DEFAULT 0, address text, metadata text, customer_type text);
      CREATE TABLE customer_installment_plans (id bigint PRIMARY KEY, tenant_id text, plan_number text,
        customer_id bigint, financed_amount numeric, interest_amount numeric, branch_id bigint, created_by bigint,
        created_at timestamptz);
      CREATE TABLE customer_installments (id bigint PRIMARY KEY, tenant_id text, plan_id bigint,
        installment_number int, amount numeric, due_date date);
      CREATE TABLE accounting_installment_interest (id bigserial PRIMARY KEY, tenant_id text, plan_id bigint,
        installment_id bigint, recognition_date date, amount numeric, account_id text, journal_entry_id bigint,
        UNIQUE(tenant_id, installment_id));

      INSERT INTO tenants VALUES ('t1'), ('t2');
      INSERT INTO settings (tenant_id, key, value) VALUES
        ('t1', 'currency', 'EGP'), ('t1', 'managerPin', '"4321"');
      INSERT INTO currency_exchange_rates VALUES ('t1', 'EGP', true, 1);
      INSERT INTO accounting_settings VALUES
        (1,'t1',1110,1120,1130,2110,1140,4100,4300,5100,2120,1150,NULL,NULL,NULL,NULL,NULL,NULL);
      INSERT INTO users (id, tenant_id, username, display_name, role) VALUES
        (1,'t1','admin','Admin','admin'), (2,'t1','dir','Directory','cashier'),
        (3,'t1','pay','Payroll','cashier'), (4,'t1','sales','Sales','cashier'),
        (5,'t1','loans','Loans','cashier'), (6,'t1','loans2','Loans Two','cashier'),
        (99,'t2','foreign','Foreign','cashier');
      INSERT INTO hr_departments VALUES (1,'t1','Ops'), (99,'t2','Foreign');
      INSERT INTO hr_job_titles VALUES (1,'t1','Clerk'), (99,'t2','Foreign');
      INSERT INTO hr_positions VALUES (1,'t1','Senior'), (99,'t2','Foreign');
      INSERT INTO branches (id, tenant_id, name) VALUES (1,'t1','Main'), (99,'t2','Foreign');
      INSERT INTO stock_locations (id, tenant_id, name) VALUES (1,'t1','WH'), (99,'t2','Foreign');
      INSERT INTO cashier_shifts VALUES (1,'t1',1,1,4,100000,'open');
      INSERT INTO hr_employees (id, tenant_id, account_id, employee_no, national_id, first_name, last_name,
        display_name, status, department_id, hire_date, compensation_type, pay_frequency, commission_type,
        commission_value, has_social_insurance, insurance_salary, has_income_tax, bank_name, bank_account_number,
        iban, annual_leave_balance, used_annual_leaves)
      VALUES (10,'t1','a1','010','12345678901234','Mona','Saeed','Mona Saeed','active',1,'2024-01-01',
        'monthly','monthly','percentage',5,true,4000,true,'Bank','ACC-1','EG00',21,0),
        (20,'t1','a1','020',NULL,'Advance','Emp','Advance Emp','active',1,'2024-01-01','monthly','monthly',
        'inherit',NULL,false,NULL,false,NULL,NULL,NULL,21,0),
        (21,'t1','a1','021',NULL,'Wage','One','Wage One','active',1,'2024-01-01','monthly','monthly',
        'inherit',NULL,false,NULL,false,NULL,NULL,NULL,21,0),
        (22,'t1','a1','022',NULL,'Wage','Two','Wage Two','active',1,'2024-01-01','monthly','monthly',
        'inherit',NULL,false,NULL,false,NULL,NULL,NULL,21,0);
      INSERT INTO hr_employee_contacts (tenant_id, account_id, employee_id, contact_type, value, label,
        is_primary, notes, created_by, updated_by)
      VALUES ('t1','a1',10,'mobile','01011111111','primary',true,'',1,1);
      INSERT INTO hr_employment_contracts (tenant_id, account_id, employee_id, contract_no, contract_type, status,
        start_date, base_salary, currency, notes, created_by, updated_by)
      VALUES ('t1','a1',20,'CON-20','standard','active','2024-01-01',10000,'EGP','',1,1);
      INSERT INTO hr_payroll_runs (id, tenant_id, account_id, period_month, start_date, end_date, pay_frequency,
        status) VALUES
        (7,'t1','a1','2026-11','2026-11-01','2026-11-30','monthly','approved'),
        (8,'t1','a1','2026-11','2026-11-01','2026-11-30','monthly','approved');
      INSERT INTO hr_payroll_run_items (id, tenant_id, run_id, employee_id, base_salary, gross_pay, net_pay,
        status, notes) VALUES
        (1,'t1',7,21,3000,3000,3000,'approved',''),
        (2,'t1',8,22,2000,2000,2000,'approved','');
    `);
    for (const code of [1110, 1120, 1160, 2140]) {
      await pg.query('INSERT INTO accounting_accounts(id,tenant_id,code,account_type) VALUES ($1,$2,$3,$4)', [
        code,
        't1',
        String(code),
        '',
      ]);
    }
    const count = async (sqlText: string): Promise<number> => {
      const r = await pg.query<{ c: string }>(sqlText);
      return Number(r.rows[0].c);
    };

    // ---- Masking: profile + list ----
    const dirProfile = (await service.getEmployeeProfile(10, DIRECTORY)) as any;
    assert.equal(dirProfile.employee.nationalId, '', 'directory holder must not see national id');
    assert.equal(dirProfile.employee.bankAccountNumber, '', 'directory holder must not see bank account');
    assert.equal(dirProfile.employee.bankName, '');
    assert.equal(dirProfile.employee.commissionValue, null, 'directory holder must not see commission');
    assert.equal(dirProfile.employee.insuranceSalary, null);
    assert.equal(dirProfile.employee.hasSocialInsurance, false);
    assert.equal(dirProfile.employee.phone, '01011111111', 'employee-file holder still sees phone');
    const payProfile = (await service.getEmployeeProfile(10, PAYROLL)) as any;
    assert.equal(payProfile.employee.nationalId, '12345678901234');
    assert.equal(payProfile.employee.bankAccountNumber, 'ACC-1');
    assert.equal(payProfile.employee.commissionValue, 5);
    assert.equal(payProfile.employee.insuranceSalary, 4000);
    const dirList = (await service.listEmployees({}, DIRECTORY)) as any;
    const listed = dirList.employees.find((e: any) => e.id === '10');
    assert.equal(listed.nationalId, '', 'list must not leak national id either');
    assert.equal(listed.bankAccountNumber, '', 'list must not leak bank account either');
    assert.equal(listed.commissionValue, null);

    // ---- Financial write gate: create ----
    await expectCode(
      service.upsertEmployee(
        null,
        {
          firstName: 'New',
          hireDate: '2026-01-01',
          initialContractBaseSalary: 6000,
          initialContractCurrency: 'EGP',
        } as never,
        DIRECTORY,
      ),
      'HR_EMPLOYEE_FINANCIAL_FIELDS_FORBIDDEN',
    );
    await expectCode(
      service.upsertEmployee(
        null,
        { firstName: 'New', hireDate: '2026-01-01', bankAccountNumber: 'X1' } as never,
        DIRECTORY,
      ),
      'HR_EMPLOYEE_FINANCIAL_FIELDS_FORBIDDEN',
    );
    await expectCode(
      service.upsertEmployee(
        null,
        { firstName: 'New', hireDate: '2026-01-01', commissionType: 'percentage', commissionValue: 3 } as never,
        DIRECTORY,
      ),
      'HR_EMPLOYEE_FINANCIAL_FIELDS_FORBIDDEN',
    );
    const plain = (await service.upsertEmployee(
      null,
      { firstName: 'Plain', hireDate: '2026-01-01', commissionType: 'inherit', hasSocialInsurance: false } as never,
      DIRECTORY,
    )) as any;
    assert.equal(plain.ok, true, 'directory holder can still create a plain employee file');
    const withSalary = (await service.upsertEmployee(
      null,
      {
        firstName: 'Paid',
        hireDate: '2026-01-01',
        initialContractBaseSalary: 6000,
        initialContractCurrency: 'EGP',
        bankAccountNumber: 'ACC-9',
      } as never,
      PAYROLL,
    )) as any;
    assert.equal(withSalary.ok, true, 'payroll holder can create with salary + bank');
    const adminCreate = (await service.upsertEmployee(
      null,
      {
        firstName: 'AdminMade',
        hireDate: '2026-01-01',
        initialContractBaseSalary: 7000,
        initialContractCurrency: 'EGP',
      } as never,
      ADMIN,
    )) as any;
    assert.equal(adminCreate.ok, true, 'tenant admin passes the financial gate by role');

    // ---- Financial write gate: edit (echo allowed, change blocked) ----
    const echo = (await service.upsertEmployee(
      10,
      {
        firstName: 'Mona2',
        commissionType: 'percentage',
        commissionValue: 5,
        hasSocialInsurance: true,
        insuranceSalary: 4000,
        bankAccountNumber: 'ACC-1',
      } as never,
      DIRECTORY,
    )) as any;
    assert.equal(echo.ok, true, 'echoing stored financial values is not a financial write');
    await expectCode(
      service.upsertEmployee(10, { firstName: 'Mona2', commissionValue: 9 } as never, DIRECTORY),
      'HR_EMPLOYEE_FINANCIAL_FIELDS_FORBIDDEN',
    );
    await expectCode(
      service.upsertEmployee(10, { firstName: 'Mona2', bankAccountNumber: '' } as never, DIRECTORY),
      'HR_EMPLOYEE_FINANCIAL_FIELDS_FORBIDDEN',
    );
    const stored = await pg.query<{ commission_value: string; bank_account_number: string }>(
      'SELECT commission_value::text, bank_account_number FROM hr_employees WHERE id=10',
    );
    assert.equal(Number(stored.rows[0].commission_value), 5, 'blocked edit must not change commission');
    assert.equal(stored.rows[0].bank_account_number, 'ACC-1', 'blocked edit must not clear bank account');
    const payEdit = (await service.upsertEmployee(
      10,
      { firstName: 'Mona2', commissionValue: 9 } as never,
      PAYROLL,
    )) as any;
    assert.equal(payEdit.ok, true, 'payroll holder can change commission');

    // ---- Same-tenant reference validation ----
    const foreignRefs: Array<[Record<string, unknown>, string]> = [
      [{ userId: 99 }, 'HR_EMPLOYEE_USER_TENANT_INVALID'],
      [{ departmentId: 99 }, 'HR_EMPLOYEE_DEPARTMENT_TENANT_INVALID'],
      [{ jobTitleId: 99 }, 'HR_EMPLOYEE_JOB_TITLE_TENANT_INVALID'],
      [{ positionId: 99 }, 'HR_EMPLOYEE_POSITION_TENANT_INVALID'],
      [{ branchId: 99 }, 'HR_EMPLOYEE_BRANCH_TENANT_INVALID'],
      [{ locationId: 99 }, 'HR_EMPLOYEE_LOCATION_TENANT_INVALID'],
    ];
    for (const [ref, code] of foreignRefs) {
      await expectCode(
        service.upsertEmployee(null, { firstName: 'Foreign', hireDate: '2026-01-01', ...ref } as never, PAYROLL),
        code,
      );
    }
    await expectCode(
      service.upsertEmployee(10, { firstName: 'Mona2', branchId: 99 } as never, PAYROLL),
      'HR_EMPLOYEE_BRANCH_TENANT_INVALID',
    );
    const ownRefs = (await service.upsertEmployee(
      null,
      {
        firstName: 'OwnRefs',
        hireDate: '2026-01-01',
        departmentId: 1,
        jobTitleId: 1,
        positionId: 1,
        branchId: 1,
        locationId: 1,
        userId: 2,
      } as never,
      DIRECTORY,
    )) as any;
    assert.equal(ownRefs.ok, true, 'same-tenant references save normally');

    // ---- Advance-cap override ----
    balance = { ...balance, maxDirectAdvance: 100, netAvailableBalance: 1000 };
    await expectCode(
      service.createQuickCashAdvance(
        { employeeId: 20, amount: 500, notes: 'سلفة', actionType: 'advance', shiftId: 1, managerPassword: '4321' },
        SALES,
      ),
      'HR_ADVANCE_OVERRIDE_PERMISSION_REQUIRED',
    );
    assert.equal(await count('SELECT COUNT(*)::text AS c FROM hr_employee_loans'), 0, 'sales override wrote no loan');
    await expectCode(
      service.createQuickCashAdvance(
        { employeeId: 20, amount: 500, notes: 'سلفة', actionType: 'advance', shiftId: 1 },
        HR_LOANS,
      ),
      'HR_ADVANCE_OVER_DIRECT_CAP_REQUIRES_MANAGER_APPROVAL',
    );
    await expectCode(
      service.createQuickCashAdvance(
        { employeeId: 20, amount: 500, notes: 'سلفة', actionType: 'advance', shiftId: 1, managerPassword: '0000' },
        HR_LOANS,
      ),
      'MANAGER_AUTH_INVALID',
    );
    const override = (await service.createQuickCashAdvance(
      { employeeId: 20, amount: 500, notes: 'سلفة', actionType: 'advance', shiftId: 1, managerPassword: '4321' },
      HR_LOANS,
    )) as any;
    assert.equal(override.success, true, 'finance/HR caller + manager PIN overrides the cap');
    // Attempt limit + lock: 5 wrong PINs, then even the correct PIN is locked.
    for (let i = 0; i < 5; i += 1) {
      await expectCode(
        service.createQuickCashAdvance(
          { employeeId: 20, amount: 500, notes: 'سلفة', actionType: 'advance', shiftId: 1, managerPassword: '0000' },
          HR_LOANS_2,
        ),
        'MANAGER_AUTH_INVALID',
      );
    }
    await expectCode(
      service.createQuickCashAdvance(
        { employeeId: 20, amount: 500, notes: 'سلفة', actionType: 'advance', shiftId: 1, managerPassword: '4321' },
        HR_LOANS_2,
      ),
      'MANAGER_AUTH_RATE_LIMITED',
    );
    // Direct within-cap advance for the cashier/sales caller still works.
    const direct = (await service.createQuickCashAdvance(
      { employeeId: 20, amount: 50, notes: 'سلفة مباشرة', actionType: 'advance', shiftId: 1 },
      SALES,
    )) as any;
    assert.equal(direct.success, true, 'within-cap direct advance stays open to the cashier');

    // ---- Double payroll: quick payout vs payroll item pay ----
    balance = { ...balance, maxDirectAdvance: 100000, netAvailableBalance: 100000 };
    const wage = (await service.createQuickCashAdvance(
      { employeeId: 21, amount: 3000, notes: 'صرف أجر', actionType: 'wage_payout', shiftId: 1 },
      ADMIN,
    )) as any;
    assert.equal(wage.success, true);
    assert.equal(Number(wage.payrollRunItemId), 1);
    await expectCode(
      service.payPayrollRunItem(1, { paymentChannel: 'drawer', shiftId: 1 } as never, ADMIN),
      'HR_PAYROLL_ITEM_ALREADY_PAID',
    );
    assert.equal(
      await count(
        "SELECT COUNT(*)::text AS c FROM journal_entries WHERE source_type='hr_payroll_item_payment' AND source_id=1",
      ),
      1,
      'exactly one payroll payment journal for the item',
    );
    // Reverse order: payroll item pay first, quick payout then finds no approved item.
    await service.payPayrollRunItem(2, { paymentChannel: 'drawer', shiftId: 1 } as never, ADMIN);
    await expectCode(
      service.createQuickCashAdvance(
        { employeeId: 22, amount: 2000, notes: 'صرف أجر', actionType: 'wage_payout', shiftId: 1 },
        ADMIN,
      ),
      'HR_WAGE_PAYOUT_NO_APPROVED_ITEM',
    );
    assert.equal(
      await count(
        "SELECT COUNT(*)::text AS c FROM journal_entries WHERE source_type='hr_payroll_item_payment' AND source_id=2",
      ),
      1,
      'exactly one payroll payment journal for the second item',
    );

    console.log('Prompt1 HR employees/advances tests passed.');
  } finally {
    await db.destroy();
    await pg.close().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
