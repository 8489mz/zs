import { Kysely, sql } from '../../../database/kysely';
import { updateBatchRow } from '../../../common/utils/batch-ledger-writer';
import { AppError } from '../../../common/errors/app-error';
import { Database } from '../../../database/database.types';
import { roundMoney, type MoneyDigits } from '../../../common/utils/money-minor-units.engine';
import { roundQty } from '../../../common/utils/financial-integrity';
import { assertUntrackedStockMutation } from './inventory-tracked-stock.helper';
import type { TransferBatchTrace, TransferSerialTrace } from './stock-transfer-trace.helper';

type Scope = { tenantId: string; accountId: string };

export type FinalIssuePostingPort = {
  postDomainJournal(
    queryable: Kysely<Database>,
    params: {
      sourceType: string;
      sourceId: number;
      tenantId: string;
      accountId: string | null;
      entryDate: Date | string;
      description: string;
      branchId?: number | null;
      locationId?: number | null;
      createdBy: number | null;
      postedBy?: number | null;
      reversalOfEntryId?: number | null;
      lines: {
        accountId: number;
        debit: number;
        credit: number;
        description: string;
        partnerType: string;
        partnerId: number | null;
        branchId?: number | null;
        locationId?: number | null;
        costCenterId?: number | null;
      }[];
    },
  ): Promise<number>;
};
type TracedItem = { product_id: number | string | null; serial_tracking?: unknown; batch_tracking?: unknown };

function parseTrace<T>(value: unknown): T[] {
  if (value == null || value === '') return [];
  const decoded = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (!Array.isArray(decoded)) throw new AppError('بيانات تتبع التحويل تالفة', 'TRANSFER_TRACE_CORRUPT', 409);
  return decoded as T[];
}

/**
 * Put back the exact serials and source batches a final issue consumed
 * (dispatchTrackedStock with no destination). Call after the product row is
 * locked, inside the reversal transaction. Fails closed on any mismatch.
 */
export async function restoreFinalIssueTracking(
  trx: Kysely<Database>,
  scope: Scope,
  item: TracedItem,
  fromLocationId: number,
  fromBranchId: number | null,
): Promise<void> {
  const productId = Number(item.product_id);
  const serials = parseTrace<TransferSerialTrace>(item.serial_tracking);
  const batches = parseTrace<TransferBatchTrace>(item.batch_tracking);
  if (!serials.length && !batches.length) {
    await assertUntrackedStockMutation(trx, scope, productId);
    return;
  }

  if (serials.length) {
    const ids = serials.map((serial) => Number(serial.id));
    const current = await trx
      .selectFrom('product_serials')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('id', 'in', ids)
      .where('status', '=', 'scrapped')
      .where('location_id', 'is', null)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    if (current.length !== ids.length) {
      throw new AppError(
        'سيريالات الصرف النهائي تغيرت بعد الصرف؛ لا يمكن عكس الإذن',
        'FINAL_ISSUE_REVERSAL_SERIAL_MISMATCH',
        409,
      );
    }
    await trx
      .updateTable('product_serials')
      .set({ status: 'in_stock', location_id: fromLocationId, branch_id: fromBranchId, updated_at: sql`NOW()` })
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('id', 'in', ids)
      .execute();
  }

  const trxAny = trx as unknown as Kysely<Record<string, Record<string, unknown>>>;
  for (const line of [...batches].sort((a, b) => Number(a.sourceBatchId) - Number(b.sourceBatchId))) {
    const table = line.batchKind === 'inventory' ? 'inventory_batches' : 'pharmacy_batches';
    const batch = await trxAny
      .selectFrom(table)
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('location_id', '=', fromLocationId)
      .where('id', '=', Number(line.sourceBatchId))
      .forUpdate()
      .executeTakeFirst();
    if (!batch) {
      throw new AppError(
        'تشغيلة المصدر غير موجودة؛ لا يمكن عكس الصرف النهائي',
        'FINAL_ISSUE_REVERSAL_BATCH_MISSING',
        409,
      );
    }
    await updateBatchRow(trxAny, table, scope.tenantId, Number(batch.id), {
      quantity: roundQty(Number(batch.quantity) + Number(line.qty)),
      status: batch.status === 'expired' ? 'expired' : 'active',
      updated_at: sql`NOW()`,
    });
  }
}

/** The amount the original issue credited to inventory (same figure as postInventoryAdjustment). */
export function finalIssueValue(
  out: { total_cost?: unknown },
  qty: number,
  unitCost: number,
  digits: MoneyDigits,
): number {
  const total = out.total_cost == null ? NaN : Number(out.total_cost);
  return roundMoney(Number.isFinite(total) && total >= 0 ? total : qty * unitCost, digits);
}

/** Post the flipped lines of the original issue journal; the original rows stay immutable. */
export async function mirrorFinalIssueJournal(
  trx: Kysely<Database>,
  accountingPosting: FinalIssuePostingPort,
  input: {
    scope: Scope;
    outMovementId: number;
    reversalMovementId: number;
    transferId: number;
    branchId: number | null;
    locationId: number | null;
    userId: number;
  },
): Promise<number | null> {
  const originalJournal = await trx
    .selectFrom('journal_entries')
    .select('id')
    .where('source_type', '=', 'inventory_adjustment')
    .where('source_id', '=', input.outMovementId)
    .where('tenant_id', '=', input.scope.tenantId)
    .executeTakeFirst();
  if (!originalJournal) return null;
  const originalLines = await trx
    .selectFrom('journal_entry_lines')
    .select([
      'account_id',
      'description',
      'debit',
      'credit',
      'partner_type',
      'partner_id',
      'branch_id',
      'location_id',
      'cost_center_id',
    ])
    .where('journal_entry_id', '=', Number(originalJournal.id))
    .where('tenant_id', '=', input.scope.tenantId)
    .orderBy('id', 'asc')
    .execute();
  if (!originalLines.length) return null;
  const reversedLines = originalLines.map((line) => ({
    accountId: Number(line.account_id),
    description: `عكس: ${line.description || ''}`,
    debit: Number(line.credit || 0),
    credit: Number(line.debit || 0),
    partnerType: (line.partner_type || 'none') as 'none' | 'customer' | 'supplier' | 'employee' | 'rep',
    partnerId: line.partner_id ? Number(line.partner_id) : null,
    branchId: line.branch_id ? Number(line.branch_id) : null,
    locationId: line.location_id ? Number(line.location_id) : null,
    costCenterId: line.cost_center_id ? Number(line.cost_center_id) : null,
  }));
  return accountingPosting.postDomainJournal(trx, {
    sourceType: 'inventory_adjustment',
    sourceId: input.reversalMovementId,
    tenantId: input.scope.tenantId,
    accountId: input.scope.accountId,
    entryDate: new Date(),
    description: `قيد عكس صرف نهائي TR-${input.transferId} - حركة #${input.reversalMovementId}`,
    branchId: input.branchId,
    locationId: input.locationId,
    createdBy: input.userId,
    postedBy: input.userId,
    reversalOfEntryId: Number(originalJournal.id),
    lines: reversedLines,
  });
}
