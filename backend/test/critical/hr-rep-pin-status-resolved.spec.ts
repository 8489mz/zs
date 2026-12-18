/*
 * INV-HR-REP-PIN-STATUS-RESOLVED: HR must never report "PIN not set"
 * for a person who has an active van-rep PIN.
 *
 * THE BUG (Round 9 P2 #16ii): HR and the van center disagree about the
 * same person — HR says the PIN is "not set" while the van center
 * says it is "active". There are two pin_hash columns and no sync:
 * delivery_representatives.pin_hash (the rep PIN, set when the rep is
 * created) and hr_employees.pin_hash (the HR PIN, set only when
 * someone opens the HR profile and sets one). HR computed hasPinCode
 * as Boolean(hr_employees.pin_hash) alone, so every rep who never had
 * an HR PIN set showed as "not set" in HR while his rep PIN was
 * active all along.
 *
 * THE RULE: the rep PIN is the single source of truth for whether a
 * van rep has a PIN set. HR resolves PIN status for a rep through the
 * shared phone/user link — the employee's primary contact phone, the
 * linked login user's phone, or the linked login user's username,
 * matched against the phones of the tenant's reps that have a PIN
 * set, with the same Egyptian-prefix normalization as the rep
 * identity gate. It is a read-time resolution, never a write-through:
 * no HR read ever writes pin_hash into hr_employees, so the rep row
 * stays the only store. A failed rep/user lookup reads as "no linked
 * rep PIN" — the HR list/profile must never fail because the van
 * tables are unavailable.
 *
 * WHAT THIS PINS, driving the REAL HrService facade on PGlite:
 * List (hasPinCode per employee):
 * 1. THE BUG — no HR PIN + rep, same contact phone, PIN set -> true.
 * 2. HR PIN set, no rep at all -> true (unchanged).
 * 3. No HR PIN, no linked rep -> false.
 * 4. Rep PIN exists but for a different phone -> false.
 * 5. Rep with the same phone but NO PIN (pin_hash NULL) -> false.
 * 6. Username leg — no contact phone; rep.phone == users.username,
 *    PIN set -> true.
 * 7. User-phone leg — no contact phone; rep.phone == users.phone,
 *    PIN set -> true.
 * 8. Cross-tenant — same phone, rep PIN in another tenant -> false.
 * 9. Format leg — contact '+20...' vs rep '01...' -> true
 *    (Egyptian-prefix normalization, same as the rep gate).
 * Profile (getEmployeeProfile):
 * 10. The bug employee -> true; the no-rep employee -> false; the
 *     username-leg employee -> true.
 * 11. No write-through — hr_employees.pin_hash stays NULL for the
 *     resolved employees after list + profile reads.
 * Fault tolerance (second PGlite WITHOUT delivery_representatives and
 * WITHOUT users.phone — a database predating the van tables):
 * 12. listEmployees still returns; hasPinCode falls back to the HR
 *     PIN alone (true for the PIN employee, false otherwise).
 * Source + invariant pins:
 * 13. Source pins: the service resolves through the shared matcher
 *     (import + both call sites) and fetches the rep PIN phones and
 *     the linked users from the shared rep-linked-user util in both
 *     read paths; the util queries only reps with a PIN set, scoped
 *     by tenant, and the matcher uses phoneIdentifiersMatch.
 * 14. The invariant entry exists exactly once in
 *     ARCHITECTURE_INVARIANTS.md; the guard tail carries the new INV
 *     exactly once.
 *
 * RED: run this spec BEFORE the fix — cases 1, 6, 7, 9 (list) and 10
 * (profile) fail: hasPinCode is false wherever only the rep PIN is
 * set. After the fix, the whole spec turns green.
 *
 * Run: `npx ts-node test/critical/hr-rep-pin-status-resolved.spec.ts`
 * from `backend/`. It is not in the `test:critical` chain in
 * package.json: wiring is a separate later step, like the other
 * unwired van specs.
 */

import 'reflect-metadata';
import { GUARD_TAIL_INV } from '../pins';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { freshPGlite } from '../helpers/pglite-clone';
import { Kysely } from 'kysely';
import { PGliteDialect } from 'kysely-pglite-dialect';
import { Database } from '../../src/database/database.types';
import { HrService } from '../../src/modules/hr/hr.service';
import { TransactionHelper } from '../../src/database/helpers/transaction.helper';
import { AuthContext } from '../../src/core/auth/interfaces/auth-context.interface';

const NEW_INV = 'INV-HR-REP-PIN-STATUS-RESOLVED';
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const BACKEND = path.join(REPO_ROOT, 'backend');
const SERVICE = path.join(BACKEND, 'src', 'modules', 'hr', 'services', 'hr-employees.service.ts');
const UTIL = path.join(BACKEND, 'src', 'common', 'utils', 'rep-linked-user.util.ts');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');
const GUARD_SPEC = path.join(BACKEND, 'test', 'critical', 'architecture-guard.spec.ts');

const AUTH = {
  userId: 1,
  sessionId: 'sess-spec',
  username: 'actor-1',
  role: 'admin',
  permissions: [],
  tenantId: 't1',
  accountId: 'a1',
} as unknown as AuthContext;

type ListResult = {
  employees: { id: string; hasPinCode: boolean }[];
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number };
  summary: { totalItems: number; activeCount: number };
};

async function list(hr: HrService, query: Record<string, unknown>, auth: AuthContext): Promise<ListResult> {
  return (await hr.listEmployees(query, auth)) as unknown as ListResult;
}

type ProfileResult = { employee: { id: string; hasPinCode: boolean } };

async function profile(hr: HrService, id: number, auth: AuthContext): Promise<ProfileResult> {
  return (await hr.getEmployeeProfile(id, auth)) as unknown as ProfileResult;
}

const BASE_DDL = `
  CREATE TABLE settings (id bigserial PRIMARY KEY, tenant_id text, key text, value text);
  CREATE TABLE hr_employees (id bigint PRIMARY KEY, tenant_id text, account_id text, employee_no text, national_id text, pin_hash text, pin_salt text, user_id bigint, first_name text, last_name text, display_name text, status text, department_id bigint, job_title_id bigint, position_id bigint, branch_id bigint, location_id bigint, hire_date date, end_of_service_date date, notes text, compensation_type text, pay_frequency text, hourly_rate numeric, expected_daily_hours numeric, scheduled_check_in_time text, scheduled_check_out_time text, grace_minutes int, overtime_policy text, attendance_policy text, commission_type text, commission_value numeric, commission_target numeric, delay_policy text, has_social_insurance boolean, insurance_salary numeric, has_income_tax boolean, bank_name text, bank_account_number text, iban text, bank_swift_code text, annual_leave_balance numeric, used_annual_leaves numeric, created_by bigint, updated_by bigint, created_at timestamptz, updated_at timestamptz);
  CREATE TABLE hr_departments (id bigint PRIMARY KEY, tenant_id text, name text);
  CREATE TABLE hr_job_titles (id bigint PRIMARY KEY, tenant_id text, name text);
  CREATE TABLE hr_positions (id bigint PRIMARY KEY, tenant_id text, name text);
  CREATE TABLE branches (id bigint PRIMARY KEY, tenant_id text, name text);
  CREATE TABLE stock_locations (id bigint PRIMARY KEY, tenant_id text, name text);
  CREATE TABLE hr_employee_contacts (id bigint PRIMARY KEY, tenant_id text, account_id text, employee_id bigint, contact_type text, value text, label text, is_primary boolean, notes text, created_by bigint, updated_by bigint);
  CREATE TABLE hr_employee_documents (id bigint PRIMARY KEY, tenant_id text, account_id text, employee_id bigint, title text, document_type text, file_url text, expiry_date date, notes text, uploaded_by bigint);
  CREATE TABLE hr_leave_types (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, code text, description text, is_paid boolean, is_active boolean, deducts_from_balance boolean, created_by bigint, updated_by bigint, created_at timestamptz, updated_at timestamptz);
  CREATE TABLE hr_leave_requests (id bigserial PRIMARY KEY, tenant_id text, account_id text, employee_id bigint, leave_type_id bigint, leave_type text, start_date date, end_date date, days_count numeric, status text, reason text, notes text, decision_notes text, decided_by bigint, decided_at timestamptz, created_by bigint, updated_by bigint, created_at timestamptz, updated_at timestamptz);
  CREATE TABLE hr_payroll_runs (id bigint PRIMARY KEY, tenant_id text, account_id text, period_month text, start_date date, end_date date, pay_frequency text, status text, updated_at timestamptz);
  CREATE TABLE hr_payroll_run_items (id bigint PRIMARY KEY, tenant_id text, account_id text, run_id bigint, employee_id bigint, contract_id bigint, base_salary numeric, allowance_amount numeric, deduction_amount numeric, loan_deduction_amount numeric, asset_recovery_deduction_amount numeric, employee_social_insurance numeric, employer_social_insurance numeric, income_tax numeric, penalty_deduction numeric, carried_forward_deduction numeric, gross_pay numeric, net_pay numeric, status text, notes text, paid_at timestamptz, paid_by bigint, payment_channel text, journal_entry_id bigint, updated_at timestamptz);
  CREATE TABLE hr_employment_contracts (id bigserial PRIMARY KEY, tenant_id text, employee_id bigint, contract_no text, contract_type text, status text, start_date text, end_date text, base_salary numeric, currency text);
  CREATE TABLE hr_compensation_packages (id bigserial PRIMARY KEY, tenant_id text, account_id text, employee_id bigint, contract_id bigint, package_name text, allowance_amount numeric, deduction_amount numeric, effective_from text, effective_to text, notes text);
  CREATE TABLE hr_employee_loans (id bigint PRIMARY KEY, tenant_id text, employee_id bigint, remaining_amount numeric, status text);
  CREATE TABLE hr_employee_assets (id bigint PRIMARY KEY, tenant_id text, employee_id bigint, asset_type text, asset_name text, asset_code text, serial_no text, assigned_at text, status text);
  INSERT INTO settings (tenant_id, key, value) VALUES ('t1', 'currency', 'EGP');
  INSERT INTO hr_departments (id, tenant_id, name) VALUES (1, 't1', 'Sales'), (2, 't1', 'Warehouse');
  INSERT INTO hr_job_titles (id, tenant_id, name) VALUES (1, 't1', 'Manager'), (2, 't1', 'Clerk');
`;

async function main(): Promise<void> {
  const pg = await freshPGlite();
  const db = new Kysely<Database>({ dialect: new PGliteDialect(pg) });
  const hr = new HrService(
    db,
    new TransactionHelper(),
    { log: async () => {} } as never,
    {} as never,
    {} as never,
    undefined,
  );

  try {
    await pg.exec(`
      ${BASE_DDL}
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text, phone text);
      CREATE TABLE delivery_representatives (id bigint PRIMARY KEY, tenant_id text, account_id text, name text, phone text, pin_hash text, pin_salt text, is_active boolean, branch_id bigint, rep_type text, permissions jsonb, metadata jsonb, is_van_rep boolean DEFAULT false);
      INSERT INTO users (id, tenant_id, username, phone) VALUES
        (1, 't1', 'mohsen', NULL),
        (2, 't1', 'mona.s', NULL),
        (3, 't1', 'omar.h', NULL),
        (4, 't1', 'four.u', NULL),
        (5, 't1', 'five.u', NULL),
        (6, 't1', '01077777777', NULL),
        (7, 't1', 'rep.seven', '01088888888'),
        (8, 't1', 'eight.u', NULL),
        (9, 't1', 'nine.u', NULL);
      INSERT INTO hr_employee_contacts (id, tenant_id, account_id, employee_id, contact_type, value, label, is_primary, notes, created_by, updated_by)
        VALUES (1, 't1', 'a1', 1, 'mobile', '01011111111', 'primary', true, '', 1, 1),
               (2, 't1', 'a1', 2, 'mobile', '01022222222', 'primary', true, '', 1, 1),
               (3, 't1', 'a1', 3, 'mobile', '01033333333', 'primary', true, '', 1, 1),
               (4, 't1', 'a1', 4, 'mobile', '01044444444', 'primary', true, '', 1, 1),
               (5, 't1', 'a1', 5, 'mobile', '01066666666', 'primary', true, '', 1, 1),
               (8, 't1', 'a1', 8, 'mobile', '01099999999', 'primary', true, '', 1, 1),
               (9, 't1', 'a1', 9, 'mobile', '+201001234567', 'primary', true, '', 1, 1);
      INSERT INTO hr_employees (id, tenant_id, employee_no, first_name, last_name, display_name, hire_date, status, department_id, job_title_id, user_id, pin_hash, compensation_type, pay_frequency, annual_leave_balance, used_annual_leaves)
        VALUES (1, 't1', 'E001', 'Mohsen', 'Rep', 'Mohsen Rep', '2020-01-01', 'active', 1, 1, 1, NULL, 'monthly', 'monthly', 21, 0),
               (2, 't1', 'E002', 'Mona', 'Saeed', 'Mona Saeed', '2020-01-01', 'active', 2, 2, 2, 'h2hash', 'monthly', 'monthly', 21, 0),
               (3, 't1', 'E003', 'Omar', 'Hassan', 'Omar Hassan', '2020-01-01', 'active', 1, 2, 3, NULL, 'monthly', 'monthly', 21, 0),
               (4, 't1', 'E004', 'Emp', 'Four', 'Emp Four', '2020-01-01', 'active', NULL, NULL, 4, NULL, 'monthly', 'monthly', 21, 0),
               (5, 't1', 'E005', 'Emp', 'Five', 'Emp Five', '2020-01-01', 'active', NULL, NULL, 5, NULL, 'monthly', 'monthly', 21, 0),
               (6, 't1', 'E006', 'Emp', 'Six', 'Emp Six', '2020-01-01', 'active', NULL, NULL, 6, NULL, 'monthly', 'monthly', 21, 0),
               (7, 't1', 'E007', 'Emp', 'Seven', 'Emp Seven', '2020-01-01', 'active', NULL, NULL, 7, NULL, 'monthly', 'monthly', 21, 0),
               (8, 't1', 'E008', 'Emp', 'Eight', 'Emp Eight', '2020-01-01', 'active', NULL, NULL, 8, NULL, 'monthly', 'monthly', 21, 0),
               (9, 't1', 'E009', 'Emp', 'Nine', 'Emp Nine', '2020-01-01', 'active', NULL, NULL, 9, NULL, 'monthly', 'monthly', 21, 0);
      INSERT INTO delivery_representatives (id, tenant_id, account_id, name, phone, pin_hash, is_active) VALUES
        (1, 't1', 'a1', 'Mohsen', '01011111111', 'h1', true),
        (4, 't1', 'a1', 'Other Rep', '01055555555', 'h4', true),
        (5, 't1', 'a1', 'No Pin Rep', '01066666666', NULL, true),
        (6, 't1', 'a1', 'Username Rep', '01077777777', 'h6', true),
        (7, 't1', 'a1', 'User Phone Rep', '01088888888', 'h7', true),
        (8, 't2', 'a1', 'Other Tenant Rep', '01099999999', 'h8', true),
        (9, 't1', 'a1', 'Format Rep', '01001234567', 'h9', true);
    `);

    const listed = await list(hr, { pageSize: 25 }, AUTH);
    assert.equal(listed.pagination.totalItems, 9, 'the list must hold all 9 seeded employees');
    const byId = new Map(listed.employees.map((row) => [row.id, row.hasPinCode]));

    // 1. THE BUG — no HR PIN + rep, same contact phone, PIN set.
    assert.equal(byId.get('1'), true, 'employee 1 must show a PIN: his rep PIN is active');
    // 2. HR PIN set, no rep at all.
    assert.equal(byId.get('2'), true, 'employee 2 keeps her HR PIN status');
    // 3. No HR PIN, no linked rep.
    assert.equal(byId.get('3'), false, 'employee 3 has no PIN anywhere');
    // 4. Rep PIN exists but for a different phone.
    assert.equal(byId.get('4'), false, 'employee 4 must not inherit another rep PIN');
    // 5. Rep with the same phone but NO PIN.
    assert.equal(byId.get('5'), false, 'employee 5 must stay unset: his rep has no PIN');
    // 6. Username leg — no contact phone; rep.phone == users.username.
    assert.equal(byId.get('6'), true, 'employee 6 must show a PIN via the username link');
    // 7. User-phone leg — no contact phone; rep.phone == users.phone.
    assert.equal(byId.get('7'), true, 'employee 7 must show a PIN via the user-phone link');
    // 8. Cross-tenant — same phone, rep PIN in another tenant.
    assert.equal(byId.get('8'), false, 'employee 8 must not inherit a PIN from another tenant');
    // 9. Format leg — contact '+20...' vs rep '01...'.
    assert.equal(byId.get('9'), true, 'employee 9 must show a PIN across phone formats');

    // 10. Profile resolves the same way as the list.
    assert.equal((await profile(hr, 1, AUTH)).employee.hasPinCode, true, 'profile 1 must show a PIN');
    assert.equal((await profile(hr, 3, AUTH)).employee.hasPinCode, false, 'profile 3 must stay unset');
    assert.equal((await profile(hr, 6, AUTH)).employee.hasPinCode, true, 'profile 6 must show a PIN via username');
    assert.equal((await profile(hr, 7, AUTH)).employee.hasPinCode, true, 'profile 7 must show a PIN via user phone');

    // 11. No write-through — the HR rows still carry no PIN after
    // the reads; the rep row stays the only store.
    const stored = await pg.query(`SELECT id, pin_hash FROM hr_employees WHERE id IN (1, 6, 7, 9) ORDER BY id`);
    for (const row of stored.rows as { id: number; pin_hash: string | null }[]) {
      assert.equal(row.pin_hash, null, `employee ${row.id} must keep a NULL HR PIN after the reads`);
    }

    // 13. Source pins: the service resolves through the shared
    // matcher in both read paths, fetching the rep PIN phones and the
    // linked users from the shared rep-linked-user util; the util
    // queries only reps with a PIN set, scoped by tenant, and the
    // matcher uses the established phone match.
    const serviceSrc = readFileSync(SERVICE, 'utf8');
    assert.ok(serviceSrc.includes('employeeHasLinkedRepPin'), 'the service must call the linked-rep-PIN matcher');
    assert.equal(
      (serviceSrc.match(/employeeHasLinkedRepPin\(/g) || []).length,
      2,
      'the matcher must be called in both the list and the profile path',
    );
    assert.equal(
      (serviceSrc.match(/linkedRepPinPhones\(/g) || []).length,
      2,
      'the service must fetch the rep PIN phones in both read paths',
    );
    assert.equal(
      (serviceSrc.match(/linkedUserPhonesById\(/g) || []).length,
      2,
      'the service must fetch the linked users in both read paths',
    );
    const utilSrc = readFileSync(UTIL, 'utf8');
    assert.ok(
      utilSrc.includes('export function employeeHasLinkedRepPin'),
      'the matcher must live in the shared rep-linked-user util',
    );
    assert.ok(
      utilSrc.includes('phoneIdentifiersMatch(identifier, repPhone)'),
      'the matcher must use the established phone match',
    );
    assert.ok(
      utilSrc.includes('export async function linkedRepPinPhones'),
      'the rep PIN phone lookup must live in the shared util',
    );
    assert.ok(
      utilSrc.includes("selectFrom('delivery_representatives')"),
      'the rep PIN lookup must read delivery_representatives',
    );
    assert.ok(utilSrc.includes(".where('pin_hash', 'is not', null)"), 'the rep PIN lookup must be PIN-only');
    assert.ok(
      utilSrc.includes('export async function linkedUserPhonesById'),
      'the linked-user lookup must live in the shared util',
    );

    // 14. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md;
    // the guard assertion pins the newest tail id.
    const invariants = readFileSync(INVARIANTS, 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
    const guard = readFileSync(GUARD_SPEC, 'utf8');
    const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
    assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
    assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');

    console.log('HR rep PIN status resolution tests passed.');
  } finally {
    await db.destroy();
  }

  // 12. Fault tolerance — a database predating the van tables (no
  // delivery_representatives, no users.phone): the HR list still
  // returns and hasPinCode falls back to the HR PIN alone.
  const pg2 = await freshPGlite();
  const db2 = new Kysely<Database>({ dialect: new PGliteDialect(pg2) });
  const hr2 = new HrService(
    db2,
    new TransactionHelper(),
    { log: async () => {} } as never,
    {} as never,
    {} as never,
    undefined,
  );
  try {
    await pg2.exec(`
      ${BASE_DDL}
      CREATE TABLE users (id bigint PRIMARY KEY, tenant_id text, username text);
      INSERT INTO users (id, tenant_id, username) VALUES (1, 't1', 'ahmed.k'), (2, 't1', 'mona.s');
      INSERT INTO hr_employee_contacts (id, tenant_id, account_id, employee_id, contact_type, value, label, is_primary, notes, created_by, updated_by)
        VALUES (1, 't1', 'a1', 1, 'mobile', '01011111111', 'primary', true, '', 1, 1),
               (2, 't1', 'a1', 2, 'mobile', '01022222222', 'primary', true, '', 1, 1);
      INSERT INTO hr_employees (id, tenant_id, employee_no, first_name, last_name, display_name, hire_date, status, department_id, job_title_id, user_id, pin_hash, compensation_type, pay_frequency, annual_leave_balance, used_annual_leaves)
        VALUES (1, 't1', 'E001', 'Ahmed', 'Khaled', 'Ahmed Khaled', '2020-01-01', 'active', 1, 1, 1, NULL, 'monthly', 'monthly', 21, 0),
               (2, 't1', 'E002', 'Mona', 'Saeed', 'Mona Saeed', '2020-01-01', 'active', 2, 2, 2, 'h2hash', 'monthly', 'monthly', 21, 0);
    `);
    const listed2 = await list(hr2, { pageSize: 25 }, AUTH);
    assert.equal(listed2.pagination.totalItems, 2, 'the fallback list must hold both employees');
    const byId2 = new Map(listed2.employees.map((row) => [row.id, row.hasPinCode]));
    assert.equal(byId2.get('1'), false, 'without the van tables, employee 1 falls back to no HR PIN');
    assert.equal(byId2.get('2'), true, 'without the van tables, employee 2 keeps her HR PIN');
    assert.equal(
      (await profile(hr2, 2, AUTH)).employee.hasPinCode,
      true,
      'without the van tables, profile 2 keeps her HR PIN',
    );
    console.log('HR rep PIN fault-tolerance tests passed.');
  } finally {
    await db2.destroy();
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
