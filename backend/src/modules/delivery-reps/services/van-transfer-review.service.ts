import { Inject, Injectable } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';

/**
 * Van non-cash transfers under accountant review (Neon review
 * item 3, migration 2040000000383).
 *
 * A card / wallet / InstaPay / bank-transfer amount a rep records
 * in the field (sale or collection) is stamped
 * transfer_review_status='pending_review' at write time: the sale
 * or collection posts normally (never blocked, reference optional,
 * customer balance drops), but the amount does not close as
 * confirmed collected in the rep's custody until an accountant
 * matches it against the bank/wallet statement and confirms it
 * here. Cash and credit rows carry NULL — nothing to match.
 * Confirming flips the row to 'confirmed' with the reviewer and
 * the server time; confirming an already-confirmed row is an
 * idempotent no-op that returns the original reviewer/time, and a
 * NULL-status row (cash/credit/historical) is refused, never
 * silently confirmed. Every read and write is tenant-scoped.
 */

export type VanTransferReviewKind = 'sale' | 'collection';

export interface TripTransferReviewTotals {
  /** All pending_review non-cash amounts on the trip (card included). */
  pendingReviewTotal: number;
  /** All confirmed non-cash amounts on the trip (card included). */
  confirmedReviewTotal: number;
  /**
   * The pending part of the trip's expectedBankTransfers base
   * (InstaPay/wallet/bank sales + non-cash collections). Card sales
   * never enter total_instapay_sales, so they are excluded here —
   * they still count in pendingReviewTotal above.
   */
  pendingBankTransfersTotal: number;
}

/**
 * Trip-scoped review totals, read on the caller's handle so
 * settleTrip can take them inside its locked transaction.
 */
export async function loadTripTransferReviewTotals(
  db: any,
  tenantId: string,
  tripId: number,
): Promise<TripTransferReviewTotals> {
  const saleRow = await db
    .selectFrom('sales')
    .select([
      sql<number>`cast(coalesce(sum(total) filter (where transfer_review_status = 'pending_review'), 0) as numeric)`.as(
        'pendingTotal',
      ),
      sql<number>`cast(coalesce(sum(total) filter (where transfer_review_status = 'confirmed'), 0) as numeric)`.as(
        'confirmedTotal',
      ),
      sql<number>`cast(coalesce(sum(total) filter (where transfer_review_status = 'pending_review' and coalesce(payment_channel, '') <> 'card'), 0) as numeric)`.as(
        'pendingBankTotal',
      ),
    ])
    .where('tenant_id', '=', tenantId)
    .where('van_trip_id', '=', tripId)
    .executeTakeFirst();
  const collectionRow = await db
    .selectFrom('customer_payments')
    .select([
      sql<number>`cast(coalesce(sum(amount) filter (where transfer_review_status = 'pending_review'), 0) as numeric)`.as(
        'pendingTotal',
      ),
      sql<number>`cast(coalesce(sum(amount) filter (where transfer_review_status = 'confirmed'), 0) as numeric)`.as(
        'confirmedTotal',
      ),
    ])
    .where('tenant_id', '=', tenantId)
    .where('van_trip_id', '=', tripId)
    .executeTakeFirst();
  const pendingCollections = Number(collectionRow?.pendingTotal || 0);
  return {
    pendingReviewTotal: Number(saleRow?.pendingTotal || 0) + pendingCollections,
    confirmedReviewTotal: Number(saleRow?.confirmedTotal || 0) + Number(collectionRow?.confirmedTotal || 0),
    pendingBankTransfersTotal: Number(saleRow?.pendingBankTotal || 0) + pendingCollections,
  };
}

/**
 * Settlement echo: pending/confirmed review totals plus the
 * expectedBankTransfers split. Confirmed is the remainder of the
 * expected base after the pending bank part (historical NULL rows
 * closed under the old rule, so they sit in confirmed), floored
 * at zero so a counter drift can never print a negative confirmed.
 */
export function buildTransferReviewSettlementEcho(
  totals: TripTransferReviewTotals | null,
  expectedBankTransfers: number,
  round: (value: number) => number,
) {
  const pendingBank = round(totals?.pendingBankTransfersTotal || 0);
  return {
    pendingReviewTotal: round(totals?.pendingReviewTotal || 0),
    confirmedReviewTotal: round(totals?.confirmedReviewTotal || 0),
    expectedBankTransfersPending: pendingBank,
    expectedBankTransfersConfirmed: round(Math.max(0, expectedBankTransfers - pendingBank)),
  };
}

export async function updateVanSaleTransferRow(
  queryable: any,
  tenantId: string,
  saleId: number,
  fields: {
    paymentType?: string;
    paymentChannel?: string;
    collectionStatus?: string | null;
    transferReference?: string | null;
    transferReviewStatus: string | null;
    transferReviewedBy: number | null;
    transferReviewedAt: any;
    updateChannelFields?: boolean;
  },
  opts?: { requirePendingReview?: boolean },
) {
  let qb = queryable
    .updateTable('sales')
    .set({
      payment_type: fields.updateChannelFields ? fields.paymentType : sql`payment_type`,
      payment_channel: fields.updateChannelFields ? fields.paymentChannel : sql`payment_channel`,
      collection_status: fields.updateChannelFields ? fields.collectionStatus : sql`collection_status`,
      transfer_reference: fields.updateChannelFields ? fields.transferReference : sql`transfer_reference`,
      transfer_review_status: fields.transferReviewStatus,
      transfer_reviewed_by: fields.transferReviewedBy,
      transfer_reviewed_at: fields.transferReviewedAt,
      updated_at: fields.updateChannelFields ? sql`NOW()` : sql`updated_at`,
    })
    .where('id', '=', saleId)
    .where('tenant_id', '=', tenantId);
  if (opts?.requirePendingReview) {
    qb = qb.where('transfer_review_status', '=', 'pending_review');
  }
  return qb
    .returning(['id', 'total', 'transfer_review_status', 'transfer_reviewed_by', 'transfer_reviewed_at'])
    .executeTakeFirst();
}

@Injectable()
export class VanTransferReviewService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }

  /** The accountant's queue: every pending non-cash van amount. */
  async listPendingTransferReviews(
    tenantId: string,
    filters?: { repId?: number; tripId?: number; limit?: number; status?: string },
  ) {
    const limit = Math.min(Math.max(Number(filters?.limit || 200), 1), 500);
    let saleQuery = this.anyDb
      .selectFrom('sales as s')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 's.customer_id').onRef('c.tenant_id', '=', 's.tenant_id'),
      )
      .leftJoin('delivery_representatives as r', (join: any) =>
        join.onRef('r.id', '=', 's.delivery_rep_id').onRef('r.tenant_id', '=', 's.tenant_id'),
      )
      .select([
        's.id',
        's.doc_no',
        's.total as amount',
        's.payment_channel',
        's.transfer_reference',
        's.customer_id',
        'c.name as customer_name',
        's.delivery_rep_id as rep_id',
        'r.name as rep_name',
        's.van_trip_id as trip_id',
        's.created_at',
        's.transfer_review_status',
        's.transfer_reviewed_at',
      ])
      .where('s.tenant_id', '=', tenantId)
      .where(
        's.transfer_review_status',
        filters?.status === 'all' ? 'in' : '=',
        filters?.status === 'all'
          ? ['pending_review', 'confirmed']
          : filters?.status === 'confirmed'
            ? 'confirmed'
            : 'pending_review',
      );
    if (filters?.repId) saleQuery = saleQuery.where('s.delivery_rep_id', '=', filters.repId);
    if (filters?.tripId) saleQuery = saleQuery.where('s.van_trip_id', '=', filters.tripId);
    const saleRows = await saleQuery.orderBy('s.created_at', 'desc').execute();

    let collectionQuery = this.anyDb
      .selectFrom('customer_payments as p')
      .leftJoin('customers as c', (join: any) =>
        join.onRef('c.id', '=', 'p.customer_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('delivery_representatives as r', (join: any) =>
        join.onRef('r.id', '=', 'p.rep_id').onRef('r.tenant_id', '=', 'p.tenant_id'),
      )
      .select([
        'p.id',
        'p.amount',
        'p.payment_channel',
        'p.transfer_reference',
        'p.customer_id',
        'c.name as customer_name',
        'p.rep_id',
        'r.name as rep_name',
        'p.van_trip_id as trip_id',
        'p.created_at',
        'p.transfer_review_status',
        'p.transfer_reviewed_at',
      ])
      .where('p.tenant_id', '=', tenantId)
      .where(
        'p.transfer_review_status',
        filters?.status === 'all' ? 'in' : '=',
        filters?.status === 'all'
          ? ['pending_review', 'confirmed']
          : filters?.status === 'confirmed'
            ? 'confirmed'
            : 'pending_review',
      );
    if (filters?.repId) collectionQuery = collectionQuery.where('p.rep_id', '=', filters.repId);
    if (filters?.tripId) collectionQuery = collectionQuery.where('p.van_trip_id', '=', filters.tripId);
    const collectionRows = await collectionQuery.orderBy('p.created_at', 'desc').execute();

    const items = [
      ...saleRows.map((row: any) => ({ kind: 'sale' as const, ...normalizeReviewRow(row) })),
      ...collectionRows.map((row: any) => ({ kind: 'collection' as const, ...normalizeReviewRow(row) })),
    ].sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return {
      ok: true,
      count: items.length,
      pendingTotal: items.reduce((sum, item) => sum + item.amount, 0),
      items: items.slice(0, limit),
    };
  }

  /** Accountant matched the amount to the statement: confirm it. */
  async confirmTransferReview(tenantId: string, kind: VanTransferReviewKind, id: number, reviewerUserId: number) {
    if (kind !== 'sale' && kind !== 'collection') {
      throw new AppError('نوع التحويل غير صالح — sale أو collection فقط', 'TRANSFER_REVIEW_KIND_INVALID', 400);
    }
    const amountColumn = kind === 'sale' ? 'total' : 'amount';
    // Literal table names with the full tenant-scoped chain in each
    // branch (not a variable/ternary root) so the financial-tables
    // writer census and tenant-isolation AST see both updates.
    const confirmSet = {
      transfer_review_status: 'confirmed',
      transfer_reviewed_by: reviewerUserId > 0 ? reviewerUserId : null,
      transfer_reviewed_at: sql`NOW()`,
    };
    const updated =
      kind === 'sale'
        ? await updateVanSaleTransferRow(
            this.anyDb,
            tenantId,
            id,
            {
              transferReviewStatus: 'confirmed',
              transferReviewedBy: reviewerUserId > 0 ? reviewerUserId : null,
              transferReviewedAt: sql`NOW()`,
              updateChannelFields: false,
            },
            { requirePendingReview: true },
          )
        : await this.anyDb
            .updateTable('customer_payments')
            .set(confirmSet)
            .where('id', '=', id)
            .where('tenant_id', '=', tenantId)
            .where('transfer_review_status', '=', 'pending_review')
            .returning(['id', amountColumn, 'transfer_review_status', 'transfer_reviewed_by', 'transfer_reviewed_at'])
            .executeTakeFirst();
    if (updated) {
      return {
        ok: true,
        kind,
        id: Number(updated.id),
        amount: Number(updated[amountColumn] || 0),
        transferReviewStatus: 'confirmed',
        reviewedBy: updated.transfer_reviewed_by ?? null,
        reviewedAt: updated.transfer_reviewed_at ?? null,
        alreadyConfirmed: false,
      };
    }
    const existing =
      kind === 'sale'
        ? await this.anyDb
            .selectFrom('sales')
            .select(['id', amountColumn, 'transfer_review_status', 'transfer_reviewed_by', 'transfer_reviewed_at'])
            .where('id', '=', id)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()
        : await this.anyDb
            .selectFrom('customer_payments')
            .select(['id', amountColumn, 'transfer_review_status', 'transfer_reviewed_by', 'transfer_reviewed_at'])
            .where('id', '=', id)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst();
    if (!existing) {
      throw new AppError('التحويل غير موجود', 'TRANSFER_REVIEW_NOT_FOUND', 404);
    }
    if (existing.transfer_review_status === 'confirmed') {
      // Idempotent: a second confirm returns the original match.
      return {
        ok: true,
        kind,
        id: Number(existing.id),
        amount: Number(existing[amountColumn] || 0),
        transferReviewStatus: 'confirmed',
        reviewedBy: existing.transfer_reviewed_by ?? null,
        reviewedAt: existing.transfer_reviewed_at ?? null,
        alreadyConfirmed: true,
      };
    }
    throw new AppError(
      'هذا المبلغ ليس تحت المراجعة (نقدي أو آجل أو سابق لقاعدة المراجعة) فلا يحتاج تأكيد مطابقة',
      'TRANSFER_REVIEW_NOT_PENDING',
      422,
    );
  }
}

function normalizeReviewRow(row: any) {
  return {
    id: Number(row.id),
    docNo: row.doc_no ?? null,
    amount: Number(row.amount || 0),
    paymentChannel: row.payment_channel ?? null,
    transferReference: row.transfer_reference ?? null,
    customerId: row.customer_id != null ? Number(row.customer_id) : null,
    customerName: row.customer_name ?? null,
    repId: row.rep_id != null ? Number(row.rep_id) : null,
    repName: row.rep_name ?? null,
    tripId: row.trip_id != null ? Number(row.trip_id) : null,
    createdAt: row.created_at ?? null,
    transferReviewStatus: row.transfer_review_status ?? null,
    transferReviewedAt: row.transfer_reviewed_at ?? null,
  };
}
