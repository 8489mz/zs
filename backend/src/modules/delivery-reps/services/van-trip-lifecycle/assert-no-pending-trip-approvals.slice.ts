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
 * The same gate guards the supervisor vehicle-stock return
 * (assertNoPendingRepApprovals): emptying the vehicle while a
 * field return / damaged swap for the rep still waits for a
 * decision would let the later approval move stock and money
 * against a vehicle the supervisor already emptied and journalled.
 *
 * Called INSIDE the caller's transaction, after the trip/rep row
 * is locked and its status checked, before any stock or money
 * moves. The counts read WITHOUT FOR UPDATE: locking return/swap
 * rows here while their approval path locks them before the trip
 * would invert the lock order and deadlock against a concurrent
 * approval. A return submitted concurrently after this count is
 * the approval path's own locked re-check to govern, exactly as
 * before this gate.
 *
 * Minimal test schemas may lack one or both tables (or a column
 * on legacy fixtures): probe information_schema for the columns
 * the count needs and count only what exists — a missing table
 * means no pending approvals can exist in it. Never a blanket
 * try/catch: a real query failure still fails the caller.
 */
async function countPendingApprovals(
  trxAny: any,
  tenantId: string,
  scope: { tripId?: number | null; repId?: number | null },
): Promise<{ pendingReturns: number; pendingSwaps: number }> {
  const probeRows = await trxAny
    .selectFrom('information_schema.columns')
    .select(['table_name', 'column_name'])
    .where('table_schema', '=', 'public')
    .where('table_name', 'in', ['van_field_returns', 'van_damaged_swaps'])
    .where('column_name', 'in', ['tenant_id', 'trip_id', 'rep_id', 'status'])
    .execute();
  const columnsFor = (table: string) =>
    new Set(probeRows.filter((r: any) => r.table_name === table).map((r: any) => r.column_name));

  const countPending = async (table: string): Promise<number> => {
    const columns = columnsFor(table);
    if (!columns.has('tenant_id') || !columns.has('status')) return 0;
    const byRep = scope.repId != null && columns.has('rep_id');
    const byTrip = scope.tripId != null && columns.has('trip_id');
    if (!byRep && !byTrip) return 0;
    let query = trxAny
      .selectFrom(table)
      .select(sql<number>`cast(count(*) as numeric)`.as('cnt'))
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'pending_approval');
    if (byRep && byTrip) {
      // Legacy swap rows can carry a null rep_id; the open trip
      // still names them.
      query = query.where((eb: any) => eb.or([eb('rep_id', '=', scope.repId), eb('trip_id', '=', scope.tripId)]));
    } else if (byRep) {
      query = query.where('rep_id', '=', scope.repId);
    } else {
      query = query.where('trip_id', '=', scope.tripId);
    }
    const row = await query.executeTakeFirst();
    return Number(row?.cnt || 0);
  };

  return {
    pendingReturns: await countPending('van_field_returns'),
    pendingSwaps: await countPending('van_damaged_swaps'),
  };
}

function formatPendingApprovalsLabel(pendingReturns: number, pendingSwaps: number): string {
  const parts: string[] = [];
  if (pendingReturns > 0) parts.push(`${pendingReturns} مرتجع ميداني`);
  if (pendingSwaps > 0) parts.push(`${pendingSwaps} استبدال تالف`);
  return parts.join(' و');
}

export async function countPendingRepApprovals(
  trxAny: any,
  tenantId: string,
  repId: number,
  openTripId?: number | null,
): Promise<{ pendingReturns: number; pendingSwaps: number }> {
  return countPendingApprovals(trxAny, tenantId, {
    repId,
    tripId: openTripId ?? null,
  });
}

export async function assertNoPendingTripApprovals(trxAny: any, tenantId: string, tripId: number): Promise<void> {
  const { pendingReturns, pendingSwaps } = await countPendingApprovals(trxAny, tenantId, { tripId });
  if (pendingReturns > 0 || pendingSwaps > 0) {
    const label = formatPendingApprovalsLabel(pendingReturns, pendingSwaps);
    throw new AppError(
      `يتعذر تصفية الرحلة حالياً: يوجد ${label} بانتظار الاعتماد. يرجى مراجعتها أولاً من تبويب «المرتجعات والتالف».`,
      'TRIP_HAS_PENDING_APPROVALS',
      409,
    );
  }
}

export async function assertNoPendingRepApprovals(
  trxAny: any,
  tenantId: string,
  repId: number,
  openTripId?: number | null,
): Promise<void> {
  const { pendingReturns, pendingSwaps } = await countPendingRepApprovals(trxAny, tenantId, repId, openTripId);
  if (pendingReturns > 0 || pendingSwaps > 0) {
    const label = formatPendingApprovalsLabel(pendingReturns, pendingSwaps);
    throw new AppError(
      `يتعذر إرجاع بضاعة السيارة حالياً: يوجد ${label} بانتظار الاعتماد. يرجى مراجعتها أولاً من تبويب «المرتجعات والتالف».`,
      'VAN_PENDING_APPROVALS_RETURN_LOCKED',
      409,
    );
  }
}
