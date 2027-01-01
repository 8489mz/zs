import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';

/**
 * INV-DRAWER-MONEY-IN-NO-PASSWORD (owner decision): money-IN drawer
 * movements (`cash_in` and `safe_replenishment`) increase expected cash
 * owed by the drawer and require NO PIN or password from any operator
 * (cashier or admin). Every `cash_in` still requires a note and writes an
 * explicit audit row inside the same transaction via `logCashInApprovalAudit`.
 */
export async function assertCashInNamedManagerApproval(
  _db: Kysely<Database>,
  auth: AuthContext,
  _managerPin: string | null | undefined,
): Promise<string | null> {
  return String(auth.username || '') || null;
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
    'داخل نقدي للدرج' as never,
    `داخل نقدي ${params.amount} على وردية ${params.shiftLabel} بواسطة ${params.auth.username || params.approvedByName || 'المستخدم'} — السبب: ${params.note}` as never,
    params.auth as never,
  );
}
