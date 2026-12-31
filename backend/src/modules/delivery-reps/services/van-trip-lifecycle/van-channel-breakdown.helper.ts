import { sql } from '../../../../database/kysely';

type BookDigits = 2 | 3;

export interface VanElectronicChannelBreakdown {
  instapaySales: number;
  instapayCollections: number;
  instapayTotal: number;
  walletSales: number;
  walletCollections: number;
  walletTotal: number;
  bankTransferSales: number;
  bankTransferCollections: number;
  bankTransferTotal: number;
  cardSales: number;
  cardCollections: number;
  cardTotal: number;
  totalElectronic: number;
}

export interface ActorOpenShiftSummary {
  id: number;
  docNo: string;
  branchId: number | null;
}

type ChannelBucket = 'instapay' | 'wallet' | 'bank_transfer' | 'card' | null;

export function normalizeElectronicChannel(raw: unknown): ChannelBucket {
  const ch = String(raw || '')
    .trim()
    .toLowerCase();
  if (ch === 'instapay') return 'instapay';
  if (ch === 'wallet' || ch === 'vodafone_cash' || ch === 'e_wallet') return 'wallet';
  if (ch === 'bank_transfer' || ch === 'bank' || ch === 'transfer') return 'bank_transfer';
  if (ch === 'card' || ch === 'visa' || ch === 'mastercard') return 'card';
  return null;
}

/**
 * Pure per-channel electronic breakdown for a van trip, computed from
 * the trip's non-cancelled sales (using sale_payments rows when split/mixed)
 * and non-reversed customer_payments. Read-only: never modifies trip counters
 * or GL postings.
 */
export async function computeTripElectronicChannelBreakdown(
  queryable: any,
  tenantId: string,
  tripId: number,
  bookDigits: BookDigits,
  round: (value: number, digits: BookDigits) => number,
): Promise<VanElectronicChannelBreakdown> {
  const totals = {
    instapaySales: 0,
    instapayCollections: 0,
    walletSales: 0,
    walletCollections: 0,
    bankTransferSales: 0,
    bankTransferCollections: 0,
    cardSales: 0,
    cardCollections: 0,
  };

  const addSale = (bucket: ChannelBucket, amt: number) => {
    if (!bucket || !(amt > 0)) return;
    if (bucket === 'instapay') totals.instapaySales += amt;
    else if (bucket === 'wallet') totals.walletSales += amt;
    else if (bucket === 'bank_transfer') totals.bankTransferSales += amt;
    else if (bucket === 'card') totals.cardSales += amt;
  };
  const addCollection = (bucket: ChannelBucket, amt: number) => {
    if (!bucket || !(amt > 0)) return;
    if (bucket === 'instapay') totals.instapayCollections += amt;
    else if (bucket === 'wallet') totals.walletCollections += amt;
    else if (bucket === 'bank_transfer') totals.bankTransferCollections += amt;
    else if (bucket === 'card') totals.cardCollections += amt;
  };

  const saleRows = await queryable
    .selectFrom('sales')
    .select(['id', 'total', 'paid_amount', 'payment_type', 'payment_channel'])
    .where('tenant_id', '=', tenantId)
    .where('van_trip_id', '=', tripId)
    .where((eb: any) => eb.or([eb('status', 'is', null), eb('status', 'not in', ['cancelled', 'voided'])]))
    .execute()
    .catch(() => []);

  const splitSaleIds: number[] = [];
  for (const s of saleRows as Array<Record<string, unknown>>) {
    const pType = String(s.payment_type || '').toLowerCase();
    const pChan = String(s.payment_channel || '').toLowerCase();
    if (pType === 'split' || pChan === 'mixed') {
      splitSaleIds.push(Number(s.id));
      continue;
    }
    const bucket = normalizeElectronicChannel(pChan || pType);
    if (bucket) {
      const paid = Number(s.paid_amount || 0);
      const amt = paid > 0 ? paid : Number(s.total || 0);
      addSale(bucket, amt);
    }
  }

  if (splitSaleIds.length > 0) {
    const spRows = await queryable
      .selectFrom('sale_payments')
      .select(['payment_channel', sql<number>`cast(coalesce(sum(amount), 0) as numeric)`.as('amt')])
      .where('tenant_id', '=', tenantId)
      .where('sale_id', 'in', splitSaleIds)
      .groupBy('payment_channel')
      .execute()
      .catch(() => []);
    for (const r of spRows as Array<{ payment_channel?: unknown; amt?: unknown }>) {
      addSale(normalizeElectronicChannel(r.payment_channel), Number(r.amt || 0));
    }
  }

  // Exclude collections that already have a posted reversal journal.
  const collectionRows = await sql<{ payment_channel: string | null; amt: number | string }>`
    SELECT COALESCE(cp.payment_channel, 'cash') AS payment_channel,
           COALESCE(SUM(cp.amount), 0) AS amt
    FROM customer_payments cp
    WHERE cp.tenant_id = ${tenantId}
      AND cp.van_trip_id = ${tripId}
      AND NOT EXISTS (
        SELECT 1 FROM journal_entries je
        WHERE je.tenant_id = cp.tenant_id
          AND je.source_type = 'van_field_collection_reversal'
          AND je.source_id = cp.id
          AND je.status = 'posted'
      )
    GROUP BY COALESCE(cp.payment_channel, 'cash')
  `
    .execute(queryable)
    .then((res: any) => res.rows || [])
    .catch(() => []);

  for (const r of collectionRows) {
    addCollection(normalizeElectronicChannel(r.payment_channel), Number(r.amt || 0));
  }

  const instapaySales = round(totals.instapaySales, bookDigits);
  const instapayCollections = round(totals.instapayCollections, bookDigits);
  const instapayTotal = round(instapaySales + instapayCollections, bookDigits);

  const walletSales = round(totals.walletSales, bookDigits);
  const walletCollections = round(totals.walletCollections, bookDigits);
  const walletTotal = round(walletSales + walletCollections, bookDigits);

  const bankTransferSales = round(totals.bankTransferSales, bookDigits);
  const bankTransferCollections = round(totals.bankTransferCollections, bookDigits);
  const bankTransferTotal = round(bankTransferSales + bankTransferCollections, bookDigits);

  const cardSales = round(totals.cardSales, bookDigits);
  const cardCollections = round(totals.cardCollections, bookDigits);
  const cardTotal = round(cardSales + cardCollections, bookDigits);

  const totalElectronic = round(instapayTotal + walletTotal + bankTransferTotal + cardTotal, bookDigits);

  return {
    instapaySales,
    instapayCollections,
    instapayTotal,
    walletSales,
    walletCollections,
    walletTotal,
    bankTransferSales,
    bankTransferCollections,
    bankTransferTotal,
    cardSales,
    cardCollections,
    cardTotal,
    totalElectronic,
  };
}

/**
 * Looks up ONLY the acting supervisor's OWN open cashier shift on the branch
 * (never another cashier's shift), so the admin settlement modal can offer
 * 'own_shift' only when the actor actually holds an open drawer.
 */
export async function loadActorOpenShift(
  queryable: any,
  tenantId: string,
  actorUserId: number | null | undefined,
  branchId: number | null,
): Promise<ActorOpenShiftSummary | null> {
  if (!actorUserId || !(actorUserId > 0)) return null;
  try {
    let qb = queryable
      .selectFrom('cashier_shifts')
      .select(['id', 'doc_no', 'branch_id'])
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'open')
      .where('opened_by', '=', actorUserId);
    if (branchId != null) {
      qb = qb.where('branch_id', '=', branchId);
    }
    const row = await qb.orderBy('id', 'desc').executeTakeFirst();
    if (!row?.id) return null;
    return {
      id: Number(row.id),
      docNo: String(row.doc_no || `SHIFT-${row.id}`),
      branchId: row.branch_id != null ? Number(row.branch_id) : null,
    };
  } catch {
    return null;
  }
}
