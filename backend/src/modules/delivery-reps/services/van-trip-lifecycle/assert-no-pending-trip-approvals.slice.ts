import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';

/**
 * INV-VAN-SETTLE-PENDING-APPROVALS-GATE: a trip cannot be submitted
 * for settlement or settled while a field return or a damaged swap
 * on it still waits for a supervisor decision
 * (status='pending_approval'). Approving such a return after the
 * trip closed would move stock and money into a settled trip whose
 * count, unload, and journal are already final — the returned units
 * would sit in the van uncounted and the refund legs would land
 * after the cash was handed over. The supervisor approves or
 * rejects first; only then does settlement run, so the returned
 * units are inside the count/unload and the journal agrees with
 * the stock that physically remains.
 *
 * Called INSIDE the settlement transaction, after the trip row is
 * locked and its status checked, before any stock or money moves.
 * The counts read WITHOUT FOR UPDATE: locking return/swap rows here
 * while their approval path locks the trip first would invert the
 * lock order and deadlock against a concurrent approval. A return
 * submitted concurrently after this count is the approval path's
 * own locked re-check to govern, exactly as before this gate.
 *
 * Minimal test schemas may lack one or both tables (or the status
 * column on legacy fixtures): probe information_schema for the
 * columns the count needs and count only what exists — a missing
 * table means no pending approvals can exist in it. Never a blanket
 * try/catch: a real query failure still fails the settlement.
 */
export async function assertNoPendingTripApprovals(trxAny: any, tenantId: string, tripId: number): Promise<void> {
  const probeRows = await trxAny
    .selectFrom('information_schema.columns')
    .select(['table_name', 'column_name'])
    .where('table_schema', '=', 'public')
    .where('table_name', 'in', ['van_field_returns', 'van_damaged_swaps'])
    .where('column_name', 'in', ['tenant_id', 'trip_id', 'status'])
    .execute();
  const readyFor = (table: string) =>
    new Set(probeRows.filter((r: any) => r.table_name === table).map((r: any) => r.column_name)).size === 3;
  const ready = { returns_ready: readyFor('van_field_returns'), swaps_ready: readyFor('van_damaged_swaps') };

  const countPending = async (table: string): Promise<number> => {
    const row = await trxAny
      .selectFrom(table)
      .select(sql<number>`cast(count(*) as numeric)`.as('cnt'))
      .where('tenant_id', '=', tenantId)
      .where('trip_id', '=', tripId)
      .where('status', '=', 'pending_approval')
      .executeTakeFirst();
    return Number(row?.cnt || 0);
  };

  const pendingReturns = ready?.returns_ready ? await countPending('van_field_returns') : 0;
  const pendingSwaps = ready?.swaps_ready ? await countPending('van_damaged_swaps') : 0;
  if (pendingReturns > 0 || pendingSwaps > 0) {
    throw new AppError(
      `لا يمكن تصفية الرحلة الآن: يوجد ${pendingReturns} مرتجع ميداني و${pendingSwaps} استبدال تالف بانتظار اعتماد المشرف. يجب على المشرف اعتمادها أو رفضها أولاً ثم إعادة التصفية.`,
      'TRIP_HAS_PENDING_APPROVALS',
      409,
    );
  }
}
