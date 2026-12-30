import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { authorizeManagerSecret } from '../../../common/utils/manager-approval';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';

/**
 * INV-DRAWER-CASH-IN-NAMED-MANAGER-APPROVAL (2026-12-30): cash_in
 * posts Dr drawer cash / Cr revenue 7100, so an unapproved entry
 * manufactures profit and inflates expected cash (defeating the
 * no-negative-outflow guard). It requires a NAMED manager's login
 * password — the shared manager PIN identifies nobody and the
 * cashier's own password (assertCashDrawerApproval) is not an
 * approval. admin/super_admin/manager actors are the approval.
 * safe_replenishment stays secret-free by owner decision and never
 * reaches this gate. Returns the approver's name for the audit row.
 */
export async function assertCashInNamedManagerApproval(
  db: Kysely<Database>,
  auth: AuthContext,
  managerPin: string | null | undefined,
): Promise<string | null> {
  const role = String(auth.role || '').trim();
  if (role === 'admin' || role === 'super_admin' || role === 'manager') {
    return String(auth.username || '') || null;
  }
  const secret = String(managerPin || '').trim();
  if (!secret) {
    throw new AppError(
      'تسجيل داخل نقدي للدرج (يُرحَّل إيراداً) يتطلب اعتماداً بكلمة مرور مدير محدد؛ أو استخدم «تغذية الدرج من الخزنة» لنقل نقدية الخزنة بدون إيراد',
      'DRAWER_CASH_IN_MANAGER_APPROVAL_REQUIRED',
      403,
    );
  }
  let approval: Awaited<ReturnType<typeof authorizeManagerSecret>> | null = null;
  try {
    approval = await authorizeManagerSecret(db, auth, secret);
  } catch {
    approval = null;
  }
  if (!approval || approval.mode !== 'account' || !approval.authorizedById) {
    throw new AppError(
      'رمز المدير المشترك أو كلمة مرور الكاشير لا يكفيان؛ اعتماد الداخل النقدي يتطلب كلمة مرور حساب مدير محدد',
      'DRAWER_CASH_IN_MANAGER_PASSWORD_REQUIRED',
      403,
    );
  }
  return approval.authorizedByName;
}

/** Audit row for a posted cash_in, inside the movement transaction. */
export async function logCashInApprovalAudit(params: {
  audit?: { logWithExecutor?: (...args: never[]) => Promise<unknown> } | null;
  trx: unknown;
  amount: number;
  shiftLabel: string | number;
  auth: AuthContext;
  approvedByName: string | null;
  note: string;
}): Promise<void> {
  if (!params.audit || typeof params.audit.logWithExecutor !== 'function') return;
  await params.audit.logWithExecutor(
    params.trx as never,
    'داخل نقدي للدرج باعتماد مدير' as never,
    `داخل نقدي ${params.amount} على وردية ${params.shiftLabel} بواسطة ${params.auth.username} باعتماد ${params.approvedByName || 'الإدارة'} — السبب: ${params.note}` as never,
    params.auth as never,
  );
}
