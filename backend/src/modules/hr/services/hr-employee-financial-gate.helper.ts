import { Kysely, sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { Database } from '../../../database/database.types';
import { UpsertEmployeeDto } from '../dto/hr.dto';
import { canManageEmployeeFinancials, clean, toId, type CompensationType } from '../hr-helpers';

/**
 * hr-employee-financial-gate.helper.ts — cohesive employee write/read
 * gates extracted from HrEmployeesService (file-size guard): same-tenant
 * reference checks, which financial fields a create/edit payload really
 * writes, the permission gate on those writes, and the shared
 * list/profile row masking. Pure move — bodies are identical to the
 * former private methods / inline row objects; callers pass the
 * executor, tenant, payload and auth explicitly.
 */

/**
 * Every reference id supplied on create/edit (user, department, job
 * title, position, branch, warehouse location) must belong to the
 * caller's tenant. A foreign-tenant id satisfies the FK but links
 * the employee across tenants, so it is rejected before save with a
 * field-specific error. Clearing a reference (null/0) stays allowed;
 * an omitted field keeps the stored value and is not re-validated.
 */
export async function assertEmployeeRefsBelongToTenant(
  trx: Kysely<Database>,
  payload: UpsertEmployeeDto,
  tenantId: string,
): Promise<void> {
  const refs: Array<{ label: string; code: string; id: number | null; check: () => Promise<{ rows: unknown[] }> }> = [
    {
      label: 'المستخدم المرتبط بالموظف',
      code: 'HR_EMPLOYEE_USER_TENANT_INVALID',
      id: payload.userId === undefined ? null : toId(payload.userId),
      check: () =>
        sql`SELECT id FROM users WHERE id = ${toId(payload.userId)} AND tenant_id = ${tenantId} LIMIT 1`.execute(trx),
    },
    {
      label: 'قسم الموظف',
      code: 'HR_EMPLOYEE_DEPARTMENT_TENANT_INVALID',
      id: payload.departmentId === undefined ? null : toId(payload.departmentId),
      check: () =>
        sql`SELECT id FROM hr_departments WHERE id = ${toId(payload.departmentId)} AND tenant_id = ${tenantId} LIMIT 1`.execute(
          trx,
        ),
    },
    {
      label: 'المسمى الوظيفي للموظف',
      code: 'HR_EMPLOYEE_JOB_TITLE_TENANT_INVALID',
      id: payload.jobTitleId === undefined ? null : toId(payload.jobTitleId),
      check: () =>
        sql`SELECT id FROM hr_job_titles WHERE id = ${toId(payload.jobTitleId)} AND tenant_id = ${tenantId} LIMIT 1`.execute(
          trx,
        ),
    },
    {
      label: 'منصب الموظف',
      code: 'HR_EMPLOYEE_POSITION_TENANT_INVALID',
      id: payload.positionId === undefined ? null : toId(payload.positionId),
      check: () =>
        sql`SELECT id FROM hr_positions WHERE id = ${toId(payload.positionId)} AND tenant_id = ${tenantId} LIMIT 1`.execute(
          trx,
        ),
    },
    {
      label: 'فرع الموظف',
      code: 'HR_EMPLOYEE_BRANCH_TENANT_INVALID',
      id: payload.branchId === undefined ? null : toId(payload.branchId),
      check: () =>
        sql`SELECT id FROM branches WHERE id = ${toId(payload.branchId)} AND tenant_id = ${tenantId} LIMIT 1`.execute(
          trx,
        ),
    },
    {
      label: 'مخزن/موقع الموظف',
      code: 'HR_EMPLOYEE_LOCATION_TENANT_INVALID',
      id: payload.locationId === undefined ? null : toId(payload.locationId),
      check: () =>
        sql`SELECT id FROM stock_locations WHERE id = ${toId(payload.locationId)} AND tenant_id = ${tenantId} LIMIT 1`.execute(
          trx,
        ),
    },
  ];
  for (const ref of refs) {
    if (!ref.id) continue;
    const found = await ref.check();
    if (!found.rows.length) {
      throw new AppError(`${ref.label} غير تابع لمنشأتك؛ اختر قيمة من منشأتك`, ref.code, 400);
    }
  }
}

/**
 * Financial fields a create payload actually sets (non-default
 * values). Defaults the forms always echo — commission 'inherit',
 * insurance/tax off, empty bank — are not a financial write.
 */
export function createdFinancialFields(payload: UpsertEmployeeDto): string[] {
  const fields: string[] = [];
  if (payload.initialContractBaseSalary !== undefined) fields.push('الراتب الأساسي');
  if (clean(payload.compensationType) === 'hourly' || payload.hourlyRate != null) fields.push('أجر الساعة');
  if (
    (payload.commissionType !== undefined &&
      clean(payload.commissionType) &&
      clean(payload.commissionType) !== 'inherit') ||
    payload.commissionValue != null ||
    payload.commissionTarget != null
  ) {
    fields.push('العمولة');
  }
  if (payload.hasSocialInsurance === true || payload.insuranceSalary != null) fields.push('التأمينات');
  if (payload.hasIncomeTax === true) fields.push('ضريبة الدخل');
  if (
    clean(payload.bankName) ||
    clean(payload.bankAccountNumber) ||
    clean(payload.iban) ||
    clean(payload.bankSwiftCode)
  ) {
    fields.push('الحساب البنكي');
  }
  return fields;
}

/**
 * Financial fields an edit payload actually CHANGES versus the
 * stored row. Echoing the stored values back (what the edit form
 * does) is not a financial write, so a directory-only holder can
 * still fix a name/phone; changing or clearing a financial value
 * is. A masked echo (commission 'inherit', insurance off) against a
 * stored financial value counts as a change and is blocked rather
 * than silently wiping it.
 */
export function changedFinancialFields(
  payload: UpsertEmployeeDto,
  existing: Record<string, unknown>,
  compensationType: CompensationType,
  hourlyRate: number | null,
): string[] {
  const fields: string[] = [];
  const numEq = (a: unknown, b: unknown): boolean => (a == null ? null : Number(a)) === (b == null ? null : Number(b));
  if (payload.compensationType !== undefined && compensationType !== (clean(existing.compensation_type) || 'monthly')) {
    fields.push('نوع الأجر');
  }
  if (payload.compensationType !== undefined || payload.hourlyRate !== undefined) {
    const nextHourly = compensationType === 'hourly' ? Number(hourlyRate || 0) : null;
    if (!numEq(nextHourly, existing.hourly_rate)) fields.push('أجر الساعة');
  }
  if (
    (payload.commissionType !== undefined &&
      (clean(payload.commissionType) || 'inherit') !== (clean(existing.commission_type) || 'inherit')) ||
    (payload.commissionValue !== undefined && !numEq(payload.commissionValue, existing.commission_value)) ||
    (payload.commissionTarget !== undefined && !numEq(payload.commissionTarget, existing.commission_target))
  ) {
    fields.push('العمولة');
  }
  if (
    (payload.hasSocialInsurance !== undefined &&
      Boolean(payload.hasSocialInsurance) !== (existing.has_social_insurance === true)) ||
    (payload.insuranceSalary !== undefined && !numEq(payload.insuranceSalary, existing.insurance_salary))
  ) {
    fields.push('التأمينات');
  }
  if (payload.hasIncomeTax !== undefined && Boolean(payload.hasIncomeTax) !== (existing.has_income_tax === true)) {
    fields.push('ضريبة الدخل');
  }
  if (
    (payload.bankName !== undefined && clean(payload.bankName) !== clean(existing.bank_name)) ||
    (payload.bankAccountNumber !== undefined &&
      clean(payload.bankAccountNumber) !== clean(existing.bank_account_number)) ||
    (payload.iban !== undefined && clean(payload.iban) !== clean(existing.iban)) ||
    (payload.bankSwiftCode !== undefined && clean(payload.bankSwiftCode) !== clean(existing.bank_swift_code))
  ) {
    fields.push('الحساب البنكي');
  }
  return fields;
}

export function assertCanWriteFinancialFields(fields: string[], auth: AuthContext): void {
  if (!fields.length || canManageEmployeeFinancials(auth)) return;
  throw new AppError(
    `تعديل بيانات الموظف المالية (${fields.join('، ')}) يحتاج صلاحية إدارة بيانات الراتب أو إدارة مسير الرواتب`,
    'HR_EMPLOYEE_FINANCIAL_FIELDS_FORBIDDEN',
    403,
  );
}

/** Permission + resolved values the shared employee-row masking needs. */
export interface EmployeeRowMasking {
  canViewEmployeeFiles: boolean;
  canViewSalaryFields: boolean;
  canViewBankFields: boolean;
  hasPinCode: boolean;
  usedAnnualLeaves: number;
}

/**
 * The one employee-row shape returned by both the list and the single
 * profile fetch, masked identically: salary/commission/insurance need a
 * salary-view permission, bank + national id need a salary/payroll
 * holder, phone/notes need the employee-file permission. The caller
 * resolves hasPinCode (linked rep PIN) and the reconciled
 * usedAnnualLeaves, which differ per surface.
 */
export function maskEmployeeRow(row: Record<string, unknown>, masking: EmployeeRowMasking): Record<string, unknown> {
  const { canViewEmployeeFiles, canViewSalaryFields, canViewBankFields, hasPinCode, usedAnnualLeaves } = masking;
  return {
    id: String(row.id),
    employeeNo: clean(row.employee_no),
    nationalId: canViewBankFields ? clean(row.national_id) : '',
    // الرمز نفسه لا يُعاد أبداً — حالة وجوده فقط (البند O20)
    hasPinCode,
    firstName: clean(row.first_name),
    lastName: clean(row.last_name),
    displayName: clean(row.display_name) || `${clean(row.first_name)} ${clean(row.last_name)}`.trim(),
    status: clean(row.status) || 'active',
    phone: canViewEmployeeFiles ? clean(row.primary_phone) : '',
    mobile: canViewEmployeeFiles ? clean(row.primary_phone) : '',
    userId: row.user_id ? String(row.user_id) : '',
    username: clean(row.username),
    departmentId: row.department_id ? String(row.department_id) : '',
    departmentName: clean(row.department_name),
    jobTitleId: row.job_title_id ? String(row.job_title_id) : '',
    jobTitleName: clean(row.job_title_name),
    positionId: row.position_id ? String(row.position_id) : '',
    positionName: clean(row.position_name),
    branchId: row.branch_id ? String(row.branch_id) : '',
    branchName: clean(row.branch_name),
    locationId: row.location_id ? String(row.location_id) : '',
    locationName: clean(row.location_name),
    hireDate: clean(row.hire_date_text),
    compensationType: clean(row.compensation_type) || 'monthly',
    payFrequency: clean(row.pay_frequency) || 'monthly',
    hourlyRate: canViewSalaryFields && row.hourly_rate != null ? Number(row.hourly_rate) : null,
    expectedDailyHours: row.expected_daily_hours != null ? Number(row.expected_daily_hours) : null,
    scheduledCheckInTime: clean(row.scheduled_check_in_time),
    scheduledCheckOutTime: clean(row.scheduled_check_out_time),
    graceMinutes: Number(row.grace_minutes || 0),
    overtimePolicy: clean(row.overtime_policy) || 'review_only',
    attendancePolicy: clean(row.attendance_policy) || 'strict',
    commissionType: canViewSalaryFields ? clean(row.commission_type) || 'inherit' : 'inherit',
    commissionValue: canViewSalaryFields && row.commission_value != null ? Number(row.commission_value) : null,
    commissionTarget: canViewSalaryFields && row.commission_target != null ? Number(row.commission_target) : null,
    delayPolicy: clean(row.delay_policy) || 'inherit',
    hasSocialInsurance: canViewSalaryFields ? row.has_social_insurance === true : false,
    insuranceSalary: canViewSalaryFields && row.insurance_salary != null ? Number(row.insurance_salary) : null,
    hasIncomeTax: canViewSalaryFields ? row.has_income_tax === true : false,
    bankName: canViewBankFields ? clean(row.bank_name) : '',
    bankAccountNumber: canViewBankFields ? clean(row.bank_account_number) : '',
    iban: canViewBankFields ? clean(row.iban) : '',
    bankSwiftCode: canViewBankFields ? clean(row.bank_swift_code) : '',
    annualLeaveBalance: row.annual_leave_balance == null ? 21 : Number(row.annual_leave_balance),
    usedAnnualLeaves,
    notes: canViewEmployeeFiles ? clean(row.notes) : '',
  };
}
