import { sql, type Kysely } from '../../../database/kysely';
import { Database } from '../../../database/database.types';

/*
 * INV-CLOSURE-BATCH2-A1-RECOVERY-GATE: the central mandatory gate
 * every accounting replay/recovery path passes BEFORE posting or
 * rebuilding a journal. For every replayable source type it resolves
 * the source document in the failure row's own tenant and rejects
 * the replay (the caller resolves the failure permanently and logs
 * the reason) when the source is:
 *   - missing (deleted, or never belonged to this tenant),
 *   - cancelled / voided / deleted-flagged / reversed,
 *   - a cheque in a state that forbids the replayed leg (a bounced
 *     cheque never replays its receive/deposit/issue leg; the
 *     payable-bounce leg is the one leg that REQUIRES bounced),
 *   - a duplicate: an active posted journal already exists for the
 *     same (tenant, source_type, source_id).
 * A source type with no gate entry is NOT waved through: it returns
 * 'unknown_source_type' and the caller keeps the loud permanent
 * "No retry handler" failure instead of posting blind.
 * Status/cancelled columns are read through to_jsonb so tables
 * without them read null and simply never match a bad state.
 */

export type RecoveryGateVerdict = { ok: true } | { ok: false; reason: string; permanent: boolean };

interface GateEntry {
  table: string;
  /** Statuses that forbid replaying this leg. */
  forbiddenStatuses: string[];
  /** When set, replay is allowed only from one of these statuses. */
  requiredStatuses?: string[];
}

const CANCELLED_LIKE = ['cancelled', 'canceled', 'void', 'voided', 'deleted', 'reversed'];

export const RECOVERY_GATE_SOURCES: Record<string, GateEntry> = {
  sale: { table: 'sales', forbiddenStatuses: CANCELLED_LIKE },
  purchase: { table: 'purchases', forbiddenStatuses: CANCELLED_LIKE },
  sales_return: { table: 'return_documents', forbiddenStatuses: CANCELLED_LIKE },
  sale_return: { table: 'return_documents', forbiddenStatuses: CANCELLED_LIKE },
  purchase_return: { table: 'return_documents', forbiddenStatuses: CANCELLED_LIKE },
  expense: { table: 'expenses', forbiddenStatuses: CANCELLED_LIKE },
  customer_payment: { table: 'customer_payments', forbiddenStatuses: CANCELLED_LIKE },
  supplier_payment: { table: 'supplier_payments', forbiddenStatuses: CANCELLED_LIKE },
  supplier_bill: { table: 'supplier_bills', forbiddenStatuses: CANCELLED_LIKE },
  stock_count: { table: 'stock_count_sessions', forbiddenStatuses: CANCELLED_LIKE },
  inventory_adjustment: { table: 'stock_movements', forbiddenStatuses: CANCELLED_LIKE },
  damaged_stock: { table: 'damaged_stock_records', forbiddenStatuses: CANCELLED_LIKE },
  shift_variance: { table: 'cashier_shifts', forbiddenStatuses: CANCELLED_LIKE },
  cashier_shift_variance: { table: 'cashier_shifts', forbiddenStatuses: CANCELLED_LIKE },
  food_waste: { table: 'restaurant_food_waste_logs', forbiddenStatuses: CANCELLED_LIKE },
  hr_payroll_accrual: { table: 'hr_payroll_runs', forbiddenStatuses: CANCELLED_LIKE },
  hr_employee_loan_disbursement: { table: 'hr_employee_loans', forbiddenStatuses: CANCELLED_LIKE },
  hr_employee_loan_repayment: { table: 'hr_employee_ledger', forbiddenStatuses: CANCELLED_LIKE },
  manufacturing_work_order: { table: 'manufacturing_work_orders', forbiddenStatuses: CANCELLED_LIKE },
  supplier_payment_schedule_settlement: {
    table: 'supplier_payment_schedule_logs',
    forbiddenStatuses: CANCELLED_LIKE,
  },
  trade_in: { table: 'trade_in_transactions', forbiddenStatuses: CANCELLED_LIKE },
  customer_installment_interest: { table: 'customer_installment_plans', forbiddenStatuses: CANCELLED_LIKE },
  hr_end_of_service_settlement: { table: 'hr_end_of_service_settlements', forbiddenStatuses: CANCELLED_LIKE },
  // Cheque legs: once a cheque bounced / was returned / cancelled,
  // its receive, deposit and issue legs must never be replayed into
  // the books. The payable-bounce leg is the mirror image: it posts
  // BECAUSE the cheque bounced, so bounced is its required state
  // and a cheque that is no longer bounced (restored/collected)
  // must not replay the bounce.
  pdc_cheque_receive: {
    table: 'accounting_cheques',
    forbiddenStatuses: [...CANCELLED_LIKE, 'bounced', 'returned'],
  },
  pdc_cheque_deposit: {
    table: 'accounting_cheques',
    forbiddenStatuses: [...CANCELLED_LIKE, 'bounced', 'returned'],
  },
  pdc_cheque_issue: {
    table: 'accounting_cheques',
    forbiddenStatuses: [...CANCELLED_LIKE, 'bounced', 'returned'],
  },
  pdc_cheque_payable_bounce: {
    table: 'accounting_cheques',
    forbiddenStatuses: CANCELLED_LIKE,
    requiredStatuses: ['bounced'],
  },
};

export async function checkRecoveryGate(
  trx: Kysely<Database>,
  tenantId: string,
  sourceType: string,
  sourceId: number,
  opts: { skipDuplicateCheck?: boolean } = {},
): Promise<RecoveryGateVerdict> {
  const entry = RECOVERY_GATE_SOURCES[sourceType];
  if (!entry) {
    return { ok: false, reason: `unknown_source_type:${sourceType}`, permanent: false };
  }

  // Duplicate: an active posted journal already covers this source.
  const duplicate = opts.skipDuplicateCheck
    ? null
    : await trx
        .selectFrom('journal_entries')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('source_type', '=', sourceType)
        .where('source_id', '=', sourceId)
        .where('status', '=', 'posted')
        .where('reversed_by_entry_id', 'is', null)
        .executeTakeFirst();
  if (duplicate) {
    return { ok: false, reason: `duplicate:active journal ${duplicate.id} already posted`, permanent: true };
  }

  const rows = (
    await sql<{
      doc_status: string | null;
      cancelled_at: string | null;
      deleted_at: string | null;
      is_deleted: string | null;
    }>`
      SELECT to_jsonb(t)->>'status' AS doc_status,
             to_jsonb(t)->>'cancelled_at' AS cancelled_at,
             to_jsonb(t)->>'deleted_at' AS deleted_at,
             to_jsonb(t)->>'is_deleted' AS is_deleted
      FROM ${sql.raw(entry.table)} t
      WHERE t.tenant_id = ${tenantId} AND t.id = ${sourceId}
    `.execute(trx)
  ).rows;
  const row = rows[0];
  if (!row) {
    return { ok: false, reason: `deleted:source ${sourceType} ${sourceId} not found in tenant`, permanent: true };
  }
  const status = String(row.doc_status || '').toLowerCase();
  if (row.cancelled_at != null || status === 'cancelled' || status === 'canceled') {
    return { ok: false, reason: `cancelled:source ${sourceType} ${sourceId} is cancelled`, permanent: true };
  }
  if (row.deleted_at != null || row.is_deleted === 'true') {
    return { ok: false, reason: `deleted:source ${sourceType} ${sourceId} is deleted`, permanent: true };
  }
  if (status === 'bounced' && entry.forbiddenStatuses.includes('bounced')) {
    return {
      ok: false,
      reason: `bounced:cheque ${sourceId} bounced; ${sourceType} leg never replays`,
      permanent: true,
    };
  }
  if (status && entry.forbiddenStatuses.includes(status)) {
    return { ok: false, reason: `invalid_state:source ${sourceType} ${sourceId} status=${status}`, permanent: true };
  }
  if (entry.requiredStatuses && !entry.requiredStatuses.includes(status)) {
    return {
      ok: false,
      reason: `invalid_state:source ${sourceType} ${sourceId} status=${status || 'null'} not in ${entry.requiredStatuses.join('/')}`,
      permanent: true,
    };
  }
  return { ok: true };
}
