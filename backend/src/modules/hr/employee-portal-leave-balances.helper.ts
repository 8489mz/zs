import { sql } from '../../database/kysely';
import { deductibleApprovedLeaveDays, type ApprovedLeaveDeductionRow } from './engines/leave-balance.engine';

/**
 * رصيد الإجازات المتاح للموظف.
 *
 * كان هذا يُقرأ من جدول `hr_leave_balances` — وهو جدول **غير موجود في أي هجرة**،
 * فكانت لوحة البوابة و شاشة الإجازات تنهار بالكامل وقت التشغيل، والخطأ مخفي خلف
 * `this.db as any`. المصدر الحقيقي هو `hr_employees.annual_leave_balance`
 * (هجرة `2030000000006-hr-leave-balances`) مع `used_annual_leaves` المحدث ذرياً عند الاعتماد والإلغاء.
 */
export async function computeEmployeeLeaveBalances(
  anyDb: any,
  employeeId: number,
  tenantId: string,
): Promise<
  Array<{
    leave_type_id: number | null;
    leave_type_name: string;
    total_days: number;
    used_days: number;
    remaining_days: number;
  }>
> {
  const employee = await anyDb
    .selectFrom('hr_employees')
    .select(['annual_leave_balance', 'used_annual_leaves'])
    .where('id', '=', employeeId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();

  const annualType = await anyDb
    .selectFrom('hr_leave_types')
    .select(['id', 'name'])
    .where('tenant_id', '=', tenantId)
    .where(sql`LOWER(COALESCE(code, ''))`, '=', 'annual')
    .executeTakeFirst();

  // HR approval/cancellation atomically updates this counter, but
  // approvals posted before the forward deduction existed never
  // moved it — so the read reconciles the stored counter against
  // the approved requests under the ONE shared rule
  // (leave-balance.engine), taking the MAX. Summing every approved
  // request would count sick/unpaid leave as annual leave; the
  // shared rule filters to deductible requests only, so this agrees
  // with the balance enforcement used by the HR approval endpoint.
  // INV-LEAVE-BALANCE-NOT-DEDUCTING.
  const approvedRows = await anyDb
    .selectFrom('hr_leave_requests as req')
    .leftJoin('hr_leave_types as t', (join: any) =>
      join.onRef('t.id', '=', 'req.leave_type_id').onRef('t.tenant_id', '=', 'req.tenant_id'),
    )
    .select([
      'req.days_count',
      'req.leave_type_id',
      'req.leave_type',
      't.code as leave_type_code',
      't.name as leave_type_name',
      't.deducts_from_balance',
    ])
    .where('req.employee_id', '=', employeeId)
    .where('req.tenant_id', '=', tenantId)
    .where('req.status', '=', 'approved')
    .execute();
  const deductibleRows: ApprovedLeaveDeductionRow[] = (approvedRows as Array<Record<string, unknown>>).map((row) => ({
    daysCount: Number((row as { days_count?: unknown }).days_count || 0),
    leaveTypeId: (row as { leave_type_id?: number | null }).leave_type_id ?? null,
    leaveTypeCode: (row as { leave_type_code?: string | null }).leave_type_code ?? null,
    leaveTypeName: (row as { leave_type_name?: string | null }).leave_type_name ?? null,
    leaveTypeText: (row as { leave_type?: string | null }).leave_type ?? null,
    deductsFromBalance: (row as { deducts_from_balance?: boolean | null }).deducts_from_balance ?? null,
  }));
  const deductibleDays = deductibleApprovedLeaveDays(deductibleRows);
  const totalDays = Math.max(0, Number(employee?.annual_leave_balance ?? 0));
  const usedDays = Math.max(0, Number(employee?.used_annual_leaves || 0), deductibleDays);

  return [
    {
      leave_type_id: annualType?.id != null ? Number(annualType.id) : null,
      leave_type_name: annualType?.name || 'إجازة سنوية',
      total_days: totalDays,
      used_days: usedDays,
      remaining_days: Math.max(0, totalDays - usedDays),
    },
  ];
}
